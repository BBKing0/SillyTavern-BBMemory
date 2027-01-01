// Synthetic split save. Never load a real chat here.
export const epoch=1800000000000;
export const questions=['远舟现在住哪里','小七为什么不愿离开','明日训练','灯塔还断供吗'];
export const profile={tokenBudget:240,tokenBudgetMode:'strict_total',maxResults:6,enabledCategories:{正篇:true},embeddingEnabled:false};
export function sample(branch='A'){
    const memories=Array.from({length:1005},(_,i)=>({id:'m'+i,title:'渡口旧事'+i,content:'木船停在西岸。'+i,
        memoryTier:'transient',createdAt:epoch-86400000*(1+i),sourceFloor:-1,tags:['木船'],hitCount:0}));
    Object.assign(memories[0],{title:'小七改名远舟',content:'远舟留在东港。',tags:['远舟'],relatedMemoryIds:['m1']});
    Object.assign(memories[1],{title:'小七等待决定',content:'当时他还担心离开。',tags:['小七']});
    Object.assign(memories[2],{title:'灯塔恢复供给',content:'灯塔已恢复供给。',tags:['灯塔'],memoryTier:'stable'});
    memories[3].category='番外';memories[3].manualLock={fields:['content']};
    memories[4].embeddingRef={id:'missing',model:'fixture',dims:3};
    return {schema:'bb-memory-vector-ref-v1',version:'9.6.3',origin:{chatId:'port-'+branch,slot:'main',character:'char:boat'},exportedAt:epoch,
        data:{memories,npc:[{id:'n',name:'远舟',aliases:['小七'],role:'水手',npcTier:'core',location:'东港'}],
        items:[{id:'i',name:'灯油',itemTier:'key',status:'held'}],
        milestones:[{id:'e',event:'新名登记',storyTime:'春月初二',timelineId:'t'}],
        timeline:[{id:'t',name:'东港',status:'ongoing',entries:[{period:'春月初二',event:'新名登记',refId:'e'}]}],
        realtime:[{id:'r',kind:'time',text:'明日先练左手',createdFloor:8,lastSeenFloor:9,settleState:'active'}],
        map:{locations:{port:{id:'port',name:'东港',edges:[]}}},clueBoard:{nodes:[],connections:[]}}};
}
