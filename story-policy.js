import {story} from './story-rules.js';

// A scoped view never mutates the archive. Authors can edit the unprojected original.
export const storyPolicy=(()=>{
    const groups=['npc','items','milestones','memories','timeline','realtime','map','clueBoard'];
    const rows=(d,k)=>k==='map'?Object.values(d.map?.locations||{}):k==='clueBoard'?[...(d.clueBoard?.nodes||[]),...(d.clueBoard?.connections||[])]:d[k]||[];
    const marked=r=>!!(r?.knowledge||r?.validity||r?.plotState);
    const fields=r=>Object.fromEntries(['knowledge','validity','plotState'].filter(k=>r?.[k]!=null).map(k=>[k,structuredClone(r[k])]));
    const levels=['witness','told','inferred','clue','unknown'];
    const plots=['open','fulfilled','closed'];
    function validate(r){
        const {knowledge:k,validity:v,plotState:p}=r;
        if(r.storyEvidence!=null&&(!Array.isArray(r.storyEvidence)||r.storyEvidence.some(e=>!groups.includes(e?.group)||typeof e.id!=='string'||!e.id)))throw Error('来源证据格式错误');
        if(k!=null&&(!Array.isArray(k.grants)||k.grants.some(g=>!g||typeof g.actor!=='string'||!g.actor||!levels.includes(g.level)||typeof (g.text??'')!=='string')||
            new Set(k.grants.map(g=>g.actor)).size!==k.grants.length||typeof (k.publicText??'')!=='string'))throw Error('知情范围格式无效或视角重复');
        if(v!=null&&(!['current','past','future'].includes(v.state)||[v.from,v.until,v.replaces].some(x=>x!=null&&typeof x!=='string')))throw Error('状态时段格式无效');
        if(p!=null&&(!plots.includes(p.state)||p.resolves!=null&&typeof p.resolves!=='string'))throw Error('伏笔关系格式无效');
    }
    function dependencies(k,r){
        const deps=[];
        const add=(key,id)=>{if(id)deps.push(key+'/'+id);};
        for(const id of r.relatedMemoryIds||[])add('memories',id);
        for(const id of r.relatedEventIds||[])add('milestones',id);
        for(const p of r.storyParticipants||[])if(p.type==='npc')add('npc',p.id);
        for(const e of r.entries||[])add('milestones',e.refId);
        for(const p of r.storyEvidence||[])if(groups.includes(p?.group))add(p.group,p.id);
        if(r.plotState?.resolves)add('memories',r.plotState.resolves);
        add('timeline',r.parentThreadId);add('timeline',r.timelineId);add('timeline',r.storySourceLine);
        if(r.isTimelineSummary)add('timeline',r.timelineGroupKey);
        if(k==='map'){add('map',r.parentId);for(const e of r.edges||[])add('map',e.toId);}
        if(k==='clueBoard'){
            add('clueBoard',r.fromNodeId);add('clueBoard',r.toNodeId);
            if(r.refId){
                add(({memory:'memories',mem:'memories',item:'items',milestone:'milestones',location:'map'})[r.refType]||r.refType,r.refId);
                if(r.refType==='timeline')add('milestones',r.refId);
            }
        }
        return deps;
    }
    const label={inferred:'推测，未证实',clue:'仅有线索',unknown:'公开信息',told:'听闻',witness:'亲历'};
    function scope(data,settings={},query='',derive=false){
        const source=groups.flatMap(k=>rows(data,k).map(r=>({k,r,key:k+'/'+r.id})));
        const view=settings.storyView||{},back=story.history(query)||/以前|曾经|那时候/.test(query)||view.history===true;
        const now=story.dateKey({storyTime:view.time},settings);
        const hidden=new Set(),reasons=new Map(),notes=[],publicRows=[],guarded=new Set();
        const hide=(key,why)=>{hidden.add(key);reasons.set(key,why);};
        const outgoing=new Map();
        for(const {k,r,key} of source){
            const {knowledge:know,validity:v}=r;
            const hardOff=r.allowInjection===false||r.injectionDisplay?.mode==='off'||r.injectionPolicy==='off';
            if(hardOff)hide(key,'关闭');
            if((r.entries||[]).some(e=>marked(e)||e.allowInjection===false))hide(key,'受限节点');
            if(marked(r)||r.storyEvidence){
                try{validate(r);}catch{hide(key,'规则无效');continue;}
            }
            if(v){
                const from=story.dateKey({storyTime:v.from},settings),until=story.dateKey({storyTime:v.until},settings);
                const unavailable=v.from&&(now==null||from==null||now<from)||v.until&&(now==null||until==null);
                if(unavailable||v.state==='future'&&from==null||!back&&(v.state==='past'||until!=null&&now>=until))hide(key,'不在有效期');
            }
            if(know){
                guarded.add(key);
                if(!hidden.has(key)){
                    const grant=know.grants.find(g=>g.actor===view.actor);
                    const full=['witness','told'].includes(grant?.level)&&!grant.text?.trim();
                    if(derive||!full){
                        hide(key,'受限');
                        const body=(grant?.level!=='unknown'&&grant?.text?.trim())||know.publicText?.trim();
                        if(!derive&&body&&story.visible(r,settings)&&r.settleState!=='settled'&&r.isActive!==false)
                            notes.push({key,body:'【'+(grant?.text?.trim()&&grant?.level!=='unknown'?label[grant.level]:label.unknown)+'】'+body});
                    }
                }
            }
            for(const dep of dependencies(k,r)){
                if(!outgoing.has(dep))outgoing.set(dep,[]);
                outgoing.get(dep).push(key);
            }
        }
        function spread(set,remove){
            for(const id of set)for(const ref of outgoing.get(id)||[])if(!set.has(ref)){
                if(remove)hide(ref,'引用受限');else set.add(ref);
            }
        }
        spread(hidden,true);spread(guarded,false);
        const resolved=new Set(),replaced=new Set(),historical=new Set();
        for(const {r,key} of source)if(!hidden.has(key)&&story.visible(r,settings)){
            if(r.plotState?.state==='fulfilled'&&r.plotState.resolves)resolved.add(r.plotState.resolves);
            if(r.validity?.replaces)(back?historical:replaced).add(r.validity.replaces);
        }
        for(const id of replaced)hide('memories/'+id,'已被取代');
        spread(hidden,true);
        const occupied=new Set((data.memories||[]).map(r=>r.id));
        let projection=0;
        for(const n of notes)if(reasons.get(n.key)==='受限'){
            while(occupied.has('bb_view_'+projection))projection++;
            publicRows.push({id:'bb_view_'+projection++,title:'视角信息',content:n.body,summary:n.body,
                memoryTier:'core',type:'fact',source:'manual',_storyProjection:true});
        }
        const out={...data};
        for(const k of groups){
            if(!data[k])continue;
            const list=rows(data,k).filter(r=>!hidden.has(k+'/'+r.id)).map(r=>{
                if(derive)return r;
                const prefix=[k==='memories'&&historical.has(r.id)||r.validity?.state==='past'||back&&r.validity?.until&&now!=null&&now>=story.dateKey({storyTime:r.validity.until},settings)?'历史状态':'',
                    k==='memories'&&resolved.has(r.id)?'已兑现':({open:'待兑现',fulfilled:'已兑现',closed:'已结束'})[r.plotState?.state]].filter(Boolean);
                if(!prefix.length)return r;
                const copy={...r};
                for(const field of ['title','summary','content','event','text','name','label','indexCard'])if(typeof r[field]==='string'&&r[field])
                    copy[field]='【'+prefix.join(' · ')+'】'+r[field];
                return copy;
            });
            if(k==='map'){
                out.map={...data.map,locations:Object.fromEntries(list.map(r=>[r.id,r]))};
                if([...hidden,...guarded].some(key=>key.startsWith('npc/')||key.startsWith('map/')))delete out.map.world;
            }else if(k==='clueBoard')out.clueBoard={...data.clueBoard,nodes:list.filter(r=>!r.fromNodeId),connections:list.filter(r=>r.fromNodeId)};
            else out[k]=list;
        }
        if(publicRows.length)out.memories=[...(out.memories||[]),...publicRows];
        return {data:out,hidden,guarded,resolved,reasons};
    }
    // Use the stricter side of a comparison. Never replay a newly restricted secret
    // from the unedited baseline simply because the policy was added in Studio.
    function baseline(base,work,settings,query){
        const copy=structuredClone(base),{hidden}=scope(work,settings,query);
        for(const k of groups)for(const r of rows(copy,k))if(hidden.has(k+'/'+r.id))r.allowInjection=false;
        return copy;
    }
    return {scope,baseline,groups,rows,validate,fields,marked,levels,plots};
})();
