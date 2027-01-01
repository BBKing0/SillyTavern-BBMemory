// Pure data rules. Studio embeds the same code and verifies parity in tests.
export const libraryKeys = {
    npc:'bb_npc_chat_', items:'bb_item_chat_', milestones:'bb_milestone_chat_', timeline:'bb_timeline_chat_',
    memories:'bb_mem_chat_', realtime:'bb_rt_chat_', map:'bb_map_chat_', clueBoard:'bb_clue_board_'
};
export const groups = Object.keys(libraryKeys);
export const same = (a,b)=>JSON.stringify(a)===JSON.stringify(b);
const timeFields = ['storyTime','storyTimeSort','period','date','time','dayKey','dayLabel','dayOrder','actionOrder','startTime','endTime','startDate','endDate','startTimeSort','endTimeSort'];
const internal = /^(?:_|id$|source|embedding|hitCount$|hitScore$|createdAt$|createdFloor$|creationFloor$|lastHit|lastSeen|lastPromoted|updatedAt$|curatedAt$|dedupReview$|lastSummarizedAt$|manualLock$|x$|y$)/;
export const contentKeys = row=>Object.keys(row||{}).filter(k=>!internal.test(k));
export const isProtected = e=>!!(e?.manualLock?.all||e?.manualLock?.fields?.length||e?.manualLock?.children?.length);
export function rowsOf(group,data) {
    if(group==='map')return Object.values(data?.locations||{});
    if(group==='clueBoard')return [...(data?.nodes||[]),...(data?.connections||[])];
    return Array.isArray(data)?data:[];
}
export function changedFields(before,after) {
    return [...new Set([...contentKeys(before),...contentKeys(after)])].filter(k=>!same(before[k],after[k]));
}
export function checkLocked(before,after) {
    if(!before)return;
    const lock=before.manualLock;
    if(after && !same(lock,after.manualLock))throw Error('仅人工核验面板可以调整保护');
    if(!isProtected(before))return;
    const blocked=()=>{throw Error('人工锁定：'+(before.title||before.name||before.id)+'，请在人工核验中处理');};
    if(!after)blocked();
    const fields=lock.fields||[];
    for(const k of changedFields(before,after)){
        if((k==='settleState'||k==='settleReason')&&after.settleState==='settled'&&!after.promotedTo)continue;
        if(lock.all||fields.includes(k)||['archived','memoryTier','status'].includes(k)&&
            (k==='archived'||after[k]==='archived')||timeFields.includes(k)&&fields.some(x=>timeFields.includes(x)))blocked();
    }
    for(const {key,id,fields:parts} of lock.children||[]) {
        const find=row=>(row[key]||[]).filter(c=>(c._bbNodeId||c.id||c.toId)===id);
        const a=find(before), b=find(after);
        if(a.length!==1||b.length!==1||(!parts.length?!same(a[0],b[0]):changedFields(a[0],b[0]).some(k=>
            parts.includes(k)||timeFields.includes(k)&&parts.some(x=>timeFields.includes(x)))))blocked();
    }
}
export function checkCollection(group,prev,next) {
    const rows=rowsOf(group,prev);
    if(!rows.some(r=>r?.manualLock)&&!rowsOf(group,next).some(r=>r?.manualLock))return;
    const map=new Map(rowsOf(group,next).map(e=>[e.id,e]));
    for(const r of rows)if(r?.manualLock||map.get(r.id)?.manualLock)checkLocked(r,map.get(r.id));
}
export function referenceErrors(data) {
    const sets=Object.fromEntries(groups.map(k=>[k,new Set(rowsOf(k,data[k]).map(e=>e.id))]));
    const errors=[];
    const aliases={item:'items',mem:'memories',memory:'memories',milestone:'milestones',location:'map'};
    function test(from,type,id) {
        if(id&&sets[aliases[type]||type]&&!sets[aliases[type]||type].has(id))errors.push(from.id+' → '+type+'/'+id);
    }
    for(const k of groups)for(const r of rowsOf(k,data[k])){
        for(const e of r.storyEvidence||[])test(r,e.group,e.id);
        for(const g of r.knowledge?.grants||[])if(g.actor?.startsWith('npc/'))test(r,'npc',g.actor.slice(4));
        for(const id of [r.validity?.replaces,r.plotState?.resolves])test(r,'memories',id);
        for(const id of r.relatedMemoryIds||[])test(r,'memories',id);
        for(const id of r.relatedEventIds||[])test(r,'milestones',id);
        for(const p of r.storyParticipants||[])if(p.type==='npc')test(r,'npc',p.id);
        if(r.isTimelineSummary&&r.storySourceLine)test(r,'timeline',r.storySourceLine);
        test(r,'timeline',r.timelineId);test(r,'timeline',r.parentThreadId);
        for(const e of r.entries||[])test(r,'milestones',e.refId);
        if(k==='map'){
            test(r,'map',r.parentId);
            for(const e of r.edges||[])test(r,'map',e.toId);
        }
        if(k==='clueBoard'){
            test(r,'clueBoard',r.fromNodeId);test(r,'clueBoard',r.toNodeId);
            test(r,r.refType==='timeline'&&!sets.timeline.has(r.refId)?'milestones':r.refType,r.refId);
        }
        if(r.promotedTo)test(r,r.promotedTo.pillar,r.promotedTo.id);
    }
    return errors;
}
