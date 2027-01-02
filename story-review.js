import {story} from './story-rules.js';
import {storyPolicy} from './story-policy.js';

// One reading projection for the in-chat handbook and the standalone guide.
// Only public, explicitly selected evidence can be copied into a new document.
export const storyReview=(()=>{
    const join=values=>[...new Set(values.filter(v=>typeof v==='string'&&v.trim()))].join(' · ');
    const body=r=>join([r.title,r.name,r.event,r.content,r.text,r.description,r.label,r.summary,r.impact,r.verbatim]);
    const title=r=>r.name||r.title||r.label||r.id;
    const floor=r=>[r.sourceFloor,r.creationFloor,r.createdFloor,r.floor,r.aiIndex].find(n=>Number.isSafeInteger(n)&&n>=0);
    const date=r=>r.storyTime||r.period||r.date||r.dayLabel||'';
    function state(r,fulfilled){
        if(fulfilled||r.plotState?.state==='fulfilled'||r.status==='fulfilled')return '已兑现';
        if(r.plotState?.state==='closed'||['closed','ended','resolved'].includes(r.status))return '已关闭';
        if(r.status==='accepted')return '已接受';
        if(r.plotState?.state==='open'||['pending','foreshadow','proposed'].includes(r.status))return '已提出';
        return /约定|答应|说好|承诺|伏笔|未决|待查|线索/.test(body(r))?'证据不足':'';
    }
    function project(data,settings={}){
        const view={...settings,storyView:{...settings.storyView,history:true}};
        // Unscoped secrets have no reliable reader. Exclude their dependants as well.
        const archive={...data};
        for(const k of ['npc','memories','milestones','timeline','items','realtime']){
            if(!data[k])continue;
            archive[k]=data[k].map(r=>r.truthStatus==='secret_true'&&!r.knowledge||
                r.entries?.some(e=>e.truthStatus==='secret_true'||!story.visible(e,view))?{...r,allowInjection:false}:r);
        }
        const {data:safe,resolved,guarded}=storyPolicy.scope(archive,view);
        const list=k=>(safe[k]||[]).filter(r=>story.visible(r,view));
        const people=list('npc'),lines=list('timeline'),events=[],facts=new Map();
        function append(k,r,entry=r,index=null){
            const key=k+'/'+r.id,source=key+(index==null?'':'#'+(index+1));
            const when=date(entry),text=body(entry);
            if(!text)return;
            const item={key,id:source,k,rid:r.id,index,text,date:when,floor:floor(entry)??floor(r),
                time:story.dateKey({storyTime:when,storyTimeSort:entry.storyTimeSort},view),
                quote:entry.verbatim,status:state(entry,k==='memories'&&resolved.has(entry.id)),past:entry.validity?.state==='past',
                restricted:!!(guarded.has(key)||entry._storyProjection),lines:[],people:new Set(),
                turn:k==='milestones'||!!entry.impact,refs:[{group:k,id:r.id}]};
            if(k==='npc')item.people.add(r.id);
            for(const p of [...(entry.storyParticipants||[]),...(r.storyParticipants||[])])if(p.type==='npc')item.people.add(p.id);
            events.push(item);
            return item;
        }
        for(const k of ['milestones','memories','npc','items','realtime']){
            for(const r of list(k)){
                if(r.settleState==='settled'||r.isActive===false&&r.validity?.state!=='past')continue;
                const e=append(k,r);
                if(e&&k==='milestones')facts.set(r.id,e);
            }
        }
        for(const line of lines){
            if(!line.entries?.length)append('timeline',line);
            for(const [i,node] of (line.entries||[]).entries()){
                const item=node.refId?facts.get(node.refId):append('timeline',line,node,i);
                if(!item)continue;
                const note=join([node.impact,node.note,node.event,node.summary,node.verbatim].filter(s=>s&&!item.text.includes(s)));
                const prior=item.lines.find(l=>l.id===line.id);
                if(prior){prior.note=join([prior.note,note]);continue;}
                item.lines.push({id:line.id,label:title(line),note});
                if(node.refId){
                    item.refs.push({group:'timeline',id:line.id});
                    item.restricted||=guarded.has('timeline/'+line.id);
                    item.floor??=floor(node);
                    if(!item.date){item.date=date(node);item.time=story.dateKey(node,view);}
                }
                for(const p of line.storyParticipants||[])if(p.type==='npc')item.people.add(p.id);
            }
        }
        for(const item of events){
            const names=story.identities(people,item.text,view);
            if(item.k!=='npc')for(const id of names.hits)item.people.add(id);
            item.uncertain=[...names.ambiguous].filter(id=>!item.people.has(id));
            item.evidence=join([item.text,...item.lines.map(l=>l.label+(l.note?' · '+l.note:''))]);
        }
        return {events,people,lines,guarded};
    }
    function order(items,key='time'){
        if(!['time','floor'].includes(key))throw Error('排序方式无效');
        return [...items].sort((a,b)=>(a[key]??Infinity)-(b[key]??Infinity));
    }
    const stamp=e=>(e.date||'日期未知')+' · '+(e.floor==null?'楼层未知':'第 '+e.floor+' 楼');
    function chapter(e,key){
        if(e[key]==null)return '时间待核实';
        return key==='floor'?'第 '+e.floor+' 楼':e.date||'故事序号 '+e.time;
    }
    function chapters(items,key){
        const result=new Map();
        for(const e of order(items,key)){
            const label=chapter(e,key);
            if(!result.has(label))result.set(label,[]);
            result.get(label).push(e);
        }
        return result;
    }
    return {project,order,stamp,chapter,chapters,title};
})();
