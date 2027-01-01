import {getSettings,storyIdentity} from './memory-store.js';
import {getUserLocalForage} from './user-storage.js';
import {commitLibrary,readLibrary} from './library-ops.js';
import {watchSource,inOrder} from './extraction-safety.js';
import {cyrb53Hash} from './message-state.js';
import {story} from './story-rules.js';
import {storyPolicy} from './story-policy.js';
import {storyThemes} from './story-themes.js';
import {isProtected,same} from './protection.js';
import {validateLinks} from './studio-format.js';

const context=()=>globalThis.SillyTavern.getContext();
const storageKey=id=>'bb_story_book_'+id.key;
const fingerprint=r=>cyrb53Hash(JSON.stringify([r.id,r.event,r.title,r.content,r.storyTime,r.status,r.participants,r.truthStatus,r.manualLock]));
const floorStamp=i=>{
    const chat=context().chat,msg=chat?.[i];
    if(!Number.isInteger(i)||i<0||!msg?.mes||msg.is_user||msg.is_system&&!msg._bbmem_autoHidden&&msg._bbmem_hideSource!=='plugin')return '';
    let user=i-1;
    while(user>=0&&!chat[user]?.is_user)user--;
    if(user<0)return '';
    return cyrb53Hash(JSON.stringify([user,chat[user].mes,i,msg.swipe_id??0,msg.mes]));
};
const read=async id=>await getUserLocalForage().getItem(storageKey(id))||{pending:[],ignored:[],receipts:[],played:[]};
const write=(id,q,verify)=>getUserLocalForage().setItem(storageKey(id),q,{verify});
const publicEntry=(r,s)=>story.visible(r,s)&&!r.knowledge&&!['secret_true','unknown','false','rumor','misleading'].includes(r.truthStatus)&&r.injectionPolicy!=='off';
function evidence(data,settings){
    const safe=storyPolicy.scope(data,settings,'',true).data,idx=new Map();
    for(const k of ['npc','milestones','memories','timeline'])for(const r of safe[k]||[])if(publicEntry(r,settings))idx.set(k+'/'+r.id,r);
    return idx;
}
function valid(e,idx){
    const r=idx.get(e.key);
    return !!r&&floorStamp(e.floor)===e.stamp&&fingerprint(r)===e.version;
}
function hydrate(c,idx){
    const rows=c.refs.map(r=>idx.get(r.key)),npc=c.actor&&idx.get('npc/'+c.actor);
    const facts=c.refs.filter(r=>r.key.startsWith('milestones/')).map(r=>idx.get(r.key));
    const title=npc?npc.name+' · 人物篇章':facts[0]?.event;
    const counts={memories:rows.length-facts.length,milestones:facts.length,rounds:new Set(c.refs.map(r=>r.floor)).size};
    return {...c,npc,title,counts,facts,rows,locked:[npc,...rows].some(isProtected)};
}
const qualifies=(c,b)=>c.counts.rounds>0&&[c.counts.memories>=b.memories,c.counts.milestones>=b.milestones,c.counts.rounds>=b.rounds].filter(Boolean).length===3;
function reconcile(q,idx){
    for(const c of q.pending)c.refs=c.refs.filter(e=>valid(e,idx));
    q.pending=q.pending.filter(c=>c.refs.length&&(!c.actor||idx.has('npc/'+c.actor)));
}
function material(q,idx,id){
    const lines=[...idx].filter(([k])=>k.startsWith('timeline/')).map(([,l])=>l);
    const pending=q.pending.map(c=>hydrate(c,idx)).filter(c=>c.title&&!lines.some(l=>
        c.actor?l.storyKind==='person'&&l.storyParticipants?.some(p=>p.type==='npc'&&p.id===c.actor):
            l.entries?.some(e=>c.facts.some(f=>f.id===e.refId)))&&(qualifies(c,id.book)||
        id.book.major&&c.facts.some(m=>m.priority==='high'||m.status==='foreshadow'||m.status==='ended')));
    const stale=q.receipts.filter(x=>idx.has('timeline/'+x.line)&&x.refs.some(e=>!valid(e,idx))).map(x=>idx.get('timeline/'+x.line));
    const collected=lines.filter(l=>q.receipts.some(x=>x.line===l.id)&&!stale.includes(l));
    return {pending,stale,lines,collected};
}
function checkChat(chat){
    const id=storyIdentity(chat),verify=watchSource(chat);
    if(!id.owner)throw Error('需要稳定角色或群组身份');
    return {id,verify:()=>{verify();if(storyIdentity(chat).key!==id.key)throw Error('来源已变化');}};
}
export async function readHandbook(chat){
    const {id,verify}=checkChat(chat),q=await read(id),data=await readLibrary(chat);
    verify();
    const idx=evidence(data,getSettings());
    reconcile(q,idx);
    return {...material(q,idx,id),data,id};
}
function accept(data,q,c,target,settings){
    const lines=data.timeline??=[];
    let line=target&&lines.find(l=>l.id===target);
    if(target&&!line||line&&(!publicEntry(line,settings)||isProtected(line)||['paused','ended'].includes(line.status)))throw Error('目标线受保护、休眠或已变更');
    if(!line&&lines.some(l=>l.name===c.title||c.actor&&l.storyKind==='person'&&l.storyParticipants?.some(p=>p.id===c.actor)))throw Error('已有同名或人物线，请核对后并入');
    if(!line){
        line={id:'book_'+Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join(''),name:c.title,type:'plot',source:'manual',createdAt:Date.now(),storyKind:c.kind,
            status:'ongoing',priority:'medium',injectionPolicy:'summary',storyParticipants:c.actor?[{type:'npc',id:c.actor}]:[],entries:[],
            summary:c.facts.at(-1)?.event||c.rows.at(-1)?.summary||c.rows.at(-1)?.title||''};
        lines.push(line);
    }
    const nodes=line.entries??=[];
    for(const f of c.facts)if(!nodes.some(e=>e.refId===f.id))nodes.push({refId:f.id,period:f.storyTime||'',note:''});
    line.relatedMemoryIds=[...new Set([...(line.relatedMemoryIds||[]),...c.refs.filter(r=>r.key.startsWith('memories/')).map(r=>r.key.slice(9))])];
    line.entries=story.chronological(nodes,settings);
    line.embedding=null;line.embeddingRef=null;delete line._bbmemSourceRollback;
    q.receipts.push({line:line.id,refs:c.refs});
    q.pending=q.pending.filter(x=>x.key!==c.key);
    return line;
}
export async function decideStory(chat,item,target){
    const {id,verify}=checkChat(chat);
    return inOrder(storageKey(id),async()=>{
        const q=await read(id),before=await readLibrary(chat),data=structuredClone(before);
        verify();const settings=getSettings(),idx=evidence(data,settings);
        reconcile(q,idx);
        const c=material(q,idx,id).pending.find(x=>x.key===item.key);
        if(!c||!same(c.refs,item.refs)||!same(c.title,item.title))throw Error('证据已变化，请刷新手册');
        if(target==='ignore'){
            q.ignored.push(c.key);q.pending=q.pending.filter(x=>x.key!==c.key);
            await write(id,q,verify);return;
        }
        if(target&&!idx.has('timeline/'+target))throw Error('不能并入受限剧情线');
        const check=()=>{verify();if(!c.refs.every(e=>valid(e,idx)))throw Error('来源回复已变化');};
        const line=accept(data,q,c,target,settings);
        validateLinks(data);
        await commitLibrary(chat,before,data,{verify:check});
        const ref=c.refs.at(-1),token=c.key+'/approved/'+ref.stamp;
        const show=!target&&!q.played.includes(token)&&Date.now()-(q.last||0)>=id.theme.cooldown*1000;
        if(show){q.last=Date.now();q.played.push(token);}
        await write(id,q,check);check();
        if(show)play(chat,id,c.kind,ref.stamp,ref.floor);
        return line;
    });
}

let live,expires,timer;
export function clearAnnouncement(){
    clearInterval(expires);clearTimeout(timer);live?.remove();live=null;
}
function play(chat,id,action,stamp,floor){
    const cfg=id.theme;
    if(!globalThis.document||!['fade','tap'].includes(cfg.mode)||!cfg.actions.includes(action))return;
    clearAnnouncement();
    const current=()=>getSettings().enabled!==false&&String(context().chatId)===String(chat)&&storyIdentity(chat).key===id.key&&stamp===floorStamp(floor);
    timer=setTimeout(()=>{
        if(!current())return;
        const host=live=document.createElement('div');
        host.id='bb-story-banner';
        host.style.cssText='position:fixed;left:50%;transform:translateX(-50%);z-index:10020;width:min(92vw,26rem);pointer-events:none;top:'+
            (cfg.position==='center'&&innerWidth>480?'32dvh':'max(env(safe-area-inset-top),4dvh)');
        const banner=storyThemes.card(cfg,action);host.append(banner);
        if(cfg.mode==='tap'){
            const b=document.createElement('button');b.textContent='查看手册';
            b.style.cssText='pointer-events:auto;cursor:pointer;font:inherit;font-size:.9em;color:inherit;background:transparent;border:1px solid;border-radius:.5em;margin:auto;padding:.25em .65em';
            b.onclick=async()=>{if(!current())return;clearAnnouncement();await openHandbook(chat);};
            banner.append(b);
        }
        (document.getElementById('bb-story-book')||document.body).append(host);
        if(cfg.mode==='fade'&&!cfg.reduced&&!matchMedia('(prefers-reduced-motion: reduce)').matches)
            banner.animate?.([{opacity:1},{opacity:0}],{duration:420,delay:cfg.duration*1000-420,fill:'forwards'});
        const started=Date.now();
        expires=setInterval(()=>{
            if(!host.isConnected||!current()||Date.now()-started>=cfg.duration*1000)clearAnnouncement();
        },180);
    },240);
}
export function initStoryEvents(){
    const ctx=context(),ev=ctx.eventSource;
    for(const name of ['MESSAGE_EDITED','MESSAGE_SWIPED','MESSAGE_DELETED','CHAT_CHANGED']){
        const type=ctx.eventTypes?.[name]||ctx.event_types?.[name];
        if(ev&&type)ev.on(type,()=>{clearAnnouncement();document.getElementById('bb-story-book')?.close();});
    }
}

export async function recordStoryTurn(chat,sources,updates=[]){
    const {id,verify}=checkChat(chat),b=id.book;
    if(!['suggest','auto'].includes(b.permission)&&id.theme.mode==='silent')return;
    return inOrder(storageKey(id),async()=>{
        const q=await read(id),prev=await readLibrary(chat),data=structuredClone(prev),settings=getSettings();
        verify();
        const idx=evidence(data,settings);
        reconcile(q,idx);
        const npcs=(data.npc||[]).filter(n=>idx.has('npc/'+n.id)),actions=[];
        const lines=data.timeline||[],checks=[];
        const add=(key,actor,ref)=>{
            if(q.ignored.includes(key)||q.receipts.some(x=>x.refs.some(r=>r.key===ref.key)))return;
            let c=q.pending.find(x=>x.key===key);
            if(!c){c={key,actor,kind:actor?'person':'event',refs:[]};q.pending.push(c);}
            if(!c.refs.some(e=>e.key===ref.key))c.refs.push(ref);
        };
        const active=new Set();
        for(const source of sources){
            const floor=source?.sourceFloor,stamp=floorStamp(floor),msg=context().chat?.[floor];
            if(!stamp||source.sourceChatId!==chat||source.sourceMessageHash!==cyrb53Hash(msg.mes))continue;
            checks.push({stamp,floor});
            const notify=(type,key)=>actions.push({type,key:key+'/'+type+'/'+stamp,stamp,floor});
            const updated=new Set(updates.flatMap(op=>(op.ids||[]).map(id=>({mem:'memories',milestone:'milestones'}[op.pillar]||op.pillar)+'/'+id)));
            for(const [key,r] of idx){
                const isFresh=r.sourceFloor===floor&&r.sourceChatId===chat&&r.sourceMessageHash===source.sourceMessageHash;
                if(!isFresh&&!updated.has(key))continue;
                if(key.startsWith('timeline/')&&r.status==='ended')notify('ended',key);
                if(r.plotState?.state==='fulfilled')notify('fulfilled',key);
                const fact=key.startsWith('milestones/');
                if(fact&&['ended','foreshadow'].includes(r.status))notify('turn',key);
                if(!isFresh)continue;
                if(!['suggest','auto'].includes(b.permission)||!fact&&!key.startsWith('memories/'))continue;
                const body=[r.title,r.event,r.content,r.subject,r.target,...(r.participants||[])].filter(Boolean).join(' ');
                const ids=story.identities(npcs,body,settings);
                const ref={key,stamp,floor,version:fingerprint(r)};
                for(const actor of ids.hits){
                    if(lines.some(l=>l.storyKind==='person'&&l.storyParticipants?.some(p=>p.id===actor)))continue;
                    add('person/'+actor,actor,ref);active.add('person/'+actor);
                }
                if(fact&&!ids.hits.size&&!ids.ambiguous.size&&!r.timelineId){
                    add('event/'+r.id,null,ref);active.add('event/'+r.id);
                }
            }
        }
        if(!checks.length)return;
        const check=()=>{verify();if(!same(id.book,storyIdentity(chat).book)||checks.some(x=>floorStamp(x.floor)!==x.stamp))throw Error('本轮来源或权限已变化');};
        let changed=false;
        for(const c of material(q,idx,id).pending){
            if(!active.has(c.key))continue;
            let type='suggest';
            const unique=!c.npc||npcs.filter(n=>story.names(n).some(name=>story.names(c.npc).includes(name))).length===1;
            if(b.permission==='auto'&&(c.actor?b.autoPerson:b.autoEvent)&&!c.locked&&unique&&qualifies(c,b)
                &&!lines.some(l=>l.name===c.title)&&!c.rows.some(r=>r.hiddenNotes?.length)){
                accept(data,q,c,'',settings);
                changed=true;type=c.kind;
            }
            if(!c.notified||type!=='suggest'){
                if(type==='suggest')q.pending.find(x=>x.key===c.key).notified=true;
                const {floor,stamp}=c.refs.at(-1);
                actions.unshift({key:c.key+'/'+type+'/'+stamp,type,stamp,floor});
            }
        }
        check();
        if(changed){validateLinks(data);await commitLibrary(chat,prev,data,{verify:check});}
        const fresh=actions.filter(a=>!q.played.includes(a.key)&&id.theme.actions.includes(a.type));
        const action=fresh.find(a=>a.type==='person'||a.type==='event')||fresh[0];
        const show=action&&['fade','tap'].includes(id.theme.mode)&&Date.now()-(q.last||0)>=id.theme.cooldown*1000;
        if(show)q.last=Date.now();
        q.played=[...new Set([...q.played,...fresh.map(a=>a.key)])];
        await write(id,q,check);check();
        if(show)play(chat,id,action.type,action.stamp,action.floor);
    });
}
export async function openHandbook(chat){
    try{
        const {openStoryBook}=await import('./story-book.js');
        const {updateSettings}=await import('./memory-store.js');
        const {id,verify}=checkChat(chat),state=await readHandbook(chat);verify();
        openStoryBook({...state,settings:getSettings(),view:id.view,tab:id.theme.mode==='inbox'?'待审核':undefined,
            saveView:view=>{verify();updateSettings({storyViews:{...getSettings().storyViews,[id.key]:view}});},
            savePreferences:({scope,world,theme,book,clear})=>{
                verify();const s=getSettings(),themes={...s.storyThemeOverrides},books={...s.storyBookOverrides};
                const key=scope==='chat'?id.key:scope==='role'?id.role:scope==='world'?'world/'+world:'global';
                if(scope==='world'&&!world)throw Error('请填写世界预设名称');
                if(clear){delete themes[key];delete books[key];}else{themes[key]=theme;books[key]=book;}
                updateSettings({storyWorlds:{...s.storyWorlds,[id.role]:world},storyThemeOverrides:themes,storyBookOverrides:books});
                clearAnnouncement();
            },
            choose:async(c,target)=>{verify();await decideStory(chat,c,target);},
            reload:()=>openHandbook(chat),
            edit:async next=>{
                verify();validateLinks(next);
                await commitLibrary(chat,state.data,next,{verify});
                globalThis.bbMemoryShowToast?.('已保存知情范围与状态，下轮生成生效','success');
            },
            create:async()=>{
                const {openStoryDesk}=await import('./story-desk.js');
                const data=Object.fromEntries(storyPolicy.groups.map(k=>[k,state.data[k]??(k==='map'?{locations:{}}:k==='clueBoard'?{nodes:[],connections:[]}:[])]));
                verify();openStoryDesk({data,settings:getSettings(),origin:{character:id.owner},apply:async next=>{
                    verify();await commitLibrary(chat,state.data,next,{verify});
                    globalThis.bbMemoryShowToast?.('故事线已保存','success');
                }});
            }});
    }catch(e){if(globalThis.bbMemoryShowToast)globalThis.bbMemoryShowToast(e.message,'error');else alert(e.message);}
}
