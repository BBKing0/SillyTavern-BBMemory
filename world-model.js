// Shared by the extension and the offline Studio. No host or network access.
export const periods=['清晨','上午','中午','下午','傍晚','夜晚','深夜'];
export const motion=['在场','抵达','在途','计划','离开','未知'];
export const emptyWorld=()=>({version:1,events:[],people:{},sites:{}});
const validKey=x=>typeof x==='string'&&x.length>0&&x.length<=200&&!['__proto__','prototype','constructor'].includes(x);
const validDay=x=>Number.isSafeInteger(x)&&x>0&&x<=1000000;
const placeIn=(map,k)=>validKey(k)&&Object.hasOwn(map.locations,k)&&!map.locations[k].archived;
export function plainStory(text){
    return String(text??'').replace(/\[(BB_WORLD|BBP_CONTROL)\][\s\S]*?(?:\[\/\1\]|$)/gi,'').trimEnd();
}
export function inlineReport(text){
    const parts=[...String(text).matchAll(/\[BB_WORLD\]([\s\S]*?)\[\/BB_WORLD\]/g)];
    if(parts.length!==1||parts[0][1].length>6000||String(text).split('[BB_WORLD]').length!==2)return null;
    try{return JSON.parse(parts[0][1]);}catch{return null;}
}
export function parseReport(raw,map,npcs){
    if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!['day','period','place','people'].includes(k)))throw Error('世界回报字段无效');
    const {day,period,place,people=[]}=raw;
    if(day!=null&&!validDay(day)||period!=null&&!periods.includes(period)||!Array.isArray(people)||people.length>64)throw Error('世界回报时间或人数无效');
    function resolve(value,rows){
        if(!validKey(value))throw Error('缺少地点或人物');
        const matches=rows.filter(r=>!r.archived&&(r.id===value||r.name===value));
        if(matches.length!==1||!validKey(matches[0].id))throw Error('地点或人物不存在或重名');
        return matches[0].id;
    }
    const loc=v=>resolve(v,Object.values(map.locations));
    const result={day:day??null,period:period??null,place:place?loc(place):null,people:[]};
    const seen=new Set();
    for(const part of people){
        if(!Array.isArray(part)||part.length!==3||!motion.includes(part[1]))throw Error('移动记录格式有误');
        const [who,state,where]=part,id=resolve(who,npcs);
        if(seen.has(id))throw Error('同一人物的回报重复');
        seen.add(id);
        const target=where?loc(where):state==='在场'?result.place:null;
        if(!target&&!['未知','离开'].includes(state)||state==='在场'&&result.place&&target!==result.place)throw Error('人物地点与回报不符');
        result.people.push([id,state,target]);
    }
    if(!day&&!period&&!place&&!people.length)throw Error('回报中没有有效变化');
    return result;
}
export function validateWorld(w){
    if(w==null)return;
    const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
    const test=(ok,label)=>{if(!ok)throw Error('世界资料格式错误 · '+label);};
    test(w.version===1&&Array.isArray(w.events)&&object(w.people)&&object(w.sites),'版本或集合');
    for(const [id,p] of Object.entries(w.people)){
        test(validKey(id)&&object(p)&&(!p.home||validKey(p.home))&&(!p.goal||typeof p.goal==='string'&&p.goal.length<=150)&&Array.isArray(p.routines||[]),'常驻地');
        for(const r of p.routines||[])test(object(r)&&periods.includes(r.period)&&validKey(r.place)&&(!r.day||validDay(r.day)),'活动规律');
    }
    for(const [id,s] of Object.entries(w.sites)){
        test(validKey(id)&&object(s)&&Array.isArray(s.open||[])&&(s.open||[]).every(p=>periods.includes(p))&&(!s.icon||typeof s.icon==='string'&&s.icon.length<=12),'地点');
        if(s.background)test(typeof s.background==='string'&&s.background.length<=1500000&&/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(s.background),'背景仅允许小型本地图片');
    }
    const seen=new Set();
    for(const e of w.events){
        test(object(e)&&validKey(e.id)&&!seen.has(e.id)&&(e.day==null||validDay(e.day))&&(e.period==null||periods.includes(e.period))&&
            (!e.place||validKey(e.place))&&Array.isArray(e.people)&&e.people.length<=64,'状态记录');
        seen.add(e.id);
        for(const a of e.people)test(Array.isArray(a)&&a.length===3&&validKey(a[0])&&motion.includes(a[1])&&(!a[2]||validKey(a[2])),'移动');
        if(e.source)test(typeof e.source.chat==='string'&&Number.isInteger(e.source.floor)&&e.source.floor>=0&&typeof e.source.hash==='string','来源');
    }
}
export function worldView(map,npcs,valid=e=>!e.inactive,latest=null){
    const w=map.world||emptyWorld();validateWorld(w);
    const sites=w.sites;
    const visible=id=>{
        const seen=new Set();
        while(id){
            if(!placeIn(map,id)||seen.has(id)||sites[id]?.known===false)return false;
            seen.add(id);id=map.locations[id].parentId;
        }
        return seen.size>0;
    };
    const locations=Object.fromEntries(Object.entries(map.locations).filter(([id])=>visible(id)).map(([id,loc])=>
        [id,{...loc,edges:(loc.edges||[]).filter(e=>visible(e.toId))}]));
    let day=1,period=periods[0],place=null,last=null;
    const states=new Map();
    for(const e of w.events){
        if(!valid(e))continue;
        if(e.day)day=e.day;
        if(e.period)period=e.period;
        if(e.place||e.place===''&&!e.source)place=e.place||null;
        for(const [id,state,target] of e.people){
            const prev=states.get(id)||{};
            if(state==='计划')states.set(id,{...prev,plan:target});
            else states.set(id,{state,target,event:e.id,day,period});
        }
        last=e;
    }
    const stale=latest!=null&&(!last||last.source&&last.source.floor!==latest||!last.source&&last.floor!=null&&last.floor<latest);
    const name=id=>locations[id]?.name||'未知';
    const people=[];
    for(const npc of npcs){
        if(npc.archived||!validKey(npc.id))continue;
        const cfg=w.people[npc.id]||{};
        if(cfg.known===false)continue;
        const fixed=npc.manualLock?.all||npc.manualLock?.fields?.includes('location');
        const confirmed=fixed?Object.values(locations).find(l=>l.id===npc.location||l.name===npc.location):null;
        const info=fixed?{}:states.get(npc.id)||{};
        const current=!!info.event&&info.event===last?.id&&!stale;
        const home=visible(cfg.home)?cfg.home:null;
        const schedule=(cfg.routines||[]).filter(r=>r.period===period&&(!r.day||day===r.day)&&visible(r.place));
        const planned=schedule.find(r=>r.day)||schedule[0];
        const target=visible(info.target)?info.target:null;
        const arrived=target&&['在场','抵达'].includes(info.state);
        const parts=[];
        if(confirmed)parts.push('人工核验地点'+confirmed.name);
        if(arrived)parts.push((current?'当前位置':'最后已知位置')+name(target));
        else if(info.state==='在途'&&target)parts.push((current?'在途，前往':'上次在途，前往')+name(target));
        else if(info.state)parts.push('当前位置未知');
        if(visible(info.plan))parts.push('计划去'+name(info.plan)+'，未确认抵达');
        if(home)parts.push('通常在'+name(home));
        if(planned)parts.push('日程预计在'+name(planned.place));
        if(cfg.goal)parts.push('目标（计划）'+cfg.goal);
        people.push({id:npc.id,name:npc.name,home,place:confirmed?.id||(arrived?target:null),current:!!confirmed||!!(current&&arrived),
            planned:planned?.place,description:parts.join('，'),tier:npc.npcTier});
    }
    return {locations,people,day,period,place:visible(place)?place:null,stale:!!stale,
        open:id=>!sites[id]?.open?.length||sites[id].open.includes(period),name,last:last?.id};
}
export function travelEstimate(view,to,pace=4){
    const start=view.place;
    if(!start||!view.locations[to])return '';
    if(start===to)return '当前场景';
    const queue=[{id:start,steps:[]}],seen=new Set([start]);
    for(const node of queue){
        for(const edge of view.locations[node.id].edges||[]){
            if(seen.has(edge.toId))continue;
            seen.add(edge.toId);
            const d=String(edge.distance||'').trim();
            const match=/^(\d+(?:\.\d+)?)\s*(km|公里|千米|m|米|分钟|min|小时|h)$/i.exec(d);
            const unit=match?.[2].toLowerCase(),num=Number(match?.[1]);
            const mins=!match?null:num*(['h','小时'].includes(unit)?60:['min','分钟'].includes(unit)?1:60/pace*(['m','米'].includes(unit)?0.001:1));
            const steps=[...node.steps,{mins,text:[view.name(edge.toId),edge.pathType,d].filter(Boolean).join(' ')}];
            if(edge.toId===to){
                const duration=steps.every(s=>s.mins!=null)?'约 '+Math.ceil(steps.reduce((n,s)=>n+s.mins,0))+' 分钟':'耗时未知';
                return steps.map(s=>s.text).join(' → ')+' · '+duration;
            }
            queue.push({id:edge.toId,steps});
        }
    }
    return '未登记连通路线';
}
export function worldCue(view,settings,query=''){
    const immersion=settings.worldMode!=='casual';
    const lines=['【世界状态 · '+(immersion?'沉浸':'休闲')+'】第'+view.day+'天 '+view.period+' · '+(view.stale?'上次记录':'场景')+' '+view.name(view.place),
        immersion?'世界连续运行，NPC独立行动，限时机会可错过。只叙述角色有来源的信息。':'NPC照常生活，重要节点等待或自然提醒，普通机会可错过。',
        '计划、常驻与日程不证明在场。路程仅估算，按正文实际跳时与移动为准。不能代玩家决定。'];
    const entries=[];
    let length=lines.join('\n').length;
    const add=(pillar,id,text)=>{
        if(length+text.length+1>(settings.worldChars||900))return;
        length+=text.length+1;
        lines.push(text);entries.push({pillar,id,text});
    };
    const priority=p=>query.includes(p.name)?0:p.current?1:p.planned&&p.planned===view.place?2:p.tier==='core'?3:4;
    const nearby=new Set((view.locations[view.place]?.edges||[]).map(e=>e.toId));
    for(const loc of Object.values(view.locations).sort((a,b)=>Number(query.includes(b.name))-Number(query.includes(a.name)))){
        if(loc.id!==view.place&&!nearby.has(loc.id)&&!query.includes(loc.name))continue;
        add('map',loc.id,loc.name+' · '+(view.open(loc.id)?'可进入':'非开放时段')+' · '+travelEstimate(view,loc.id,settings.worldPace));
    }
    for(const p of view.people.filter(p=>p.description).sort((a,b)=>priority(a)-priority(b)))add('npc',p.id,p.name+' · '+p.description);
    return {text:lines.join('\n'),entries};
}
