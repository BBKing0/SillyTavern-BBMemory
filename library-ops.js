import { getStableCharacterId } from './slot-identity.js';
import { slotOf } from './extraction-safety.js';
import { groups, libraryKeys, rowsOf, checkCollection, same, changedFields, referenceErrors } from './protection.js';
import { getUserLocalForage } from './user-storage.js';
import { getSettings, scheduleAutoBackup } from './memory-store.js';
import { inOrder, watchSource } from './extraction-safety.js';

export const groupName = p=>({mem:'memories',memory:'memories',item:'items',milestone:'milestones',clue:'clueBoard',connection:'clueBoard'}[p]||p);
export const emptyGroup = k=>k==='map'?{locations:{}}:k==='clueBoard'?{nodes:[],connections:[]}:[];
export async function readLibrary(chat) {
    const lf=getUserLocalForage();
    return Object.fromEntries(await Promise.all(groups.map(async k=>[k,await lf.getItem(libraryKeys[k]+chat)])));
}
export function librarySource(chatId) {
    return {chatId:String(chatId),character:String(getStableCharacterId()||''),slot:slotOf(chatId)};
}
const journalKey=chat=>'bb_library_pending_'+chat;
const undoKey=(chat,review)=> (review?'bb_review_undo_':'bb_library_undo_')+chat;

// One recoverable local commit. Never roll back a field group changed by a later writer.
export async function recoverCommit(chat,rollback) {
    const lf=getUserLocalForage(), journal=rollback||await lf.getItem(journalKey(chat));
    if(!journal)return;
    for(const [k,{before,after}] of Object.entries(journal.changes)){
        const key=libraryKeys[k]+chat, current=await lf.getItem(key);
        if(same(current,before))continue;
        if(!same(current,after))throw Error('恢复遇到后续修改，已保留恢复副本：'+k);
        if(before==null)await lf.removeItem(key);
        else await lf.setItem(key,before,{expected:current,explicitRestore:true});
    }
    await lf.removeItem(journalKey(chat));
}
export function commitLibrary(chat,prev,next,{restore=false,undo=true,reviewId,reviewUsage,verify=watchSource(chat)}={}) {
    return inOrder('commit:'+chat,async()=>{
        const lf=getUserLocalForage();
        verify();
        if(await lf.getItem(journalKey(chat)))throw Error('有未完成的写入，请到存储空间恢复');
        const changes={};
        for(const k of groups){
            if(next[k]==null||same(prev[k],next[k]))continue;
            if(!restore)checkCollection(k,prev[k],next[k]);
            changes[k]={before:prev[k]??null,after:next[k]};
        }
        const keys=Object.keys(changes);
        if(!keys.length)return 0;
        const oldErrors=new Set(referenceErrors(prev));
        const fresh=referenceErrors(next).filter(x=>!oldErrors.has(x));
        if(fresh.length)throw Error('缺失关联，请先补齐依赖：'+fresh.slice(0,3).join('、'));
        for(const k of keys)if(!same(await lf.getItem(libraryKeys[k]+chat),prev[k]??null))throw Error('资料已变化，请刷新 '+k);
        const journal={changes,restore,reviewId,reviewUsage,at:Date.now(),source:librarySource(chat)};
        await lf.setItem(journalKey(chat),journal);
        const written={};
        try {
            for(const k of keys){
                const key=libraryKeys[k]+chat;
                await lf.setItem(key,next[k],{expected:prev[k]??null,explicitRestore:restore,verify});
                written[k]=changes[k];
                if(!same(await lf.getItem(key),next[k]))throw Error('写入校验失败：'+k);
            }
            verify();
            if(undo)await lf.setItem(undoKey(chat,reviewId),journal,{verify});
            await lf.removeItem(journalKey(chat));
        } catch(error) {
            await recoverCommit(chat,{...journal,changes:written});
            throw error;
        }
        if(undo)scheduleAutoBackup(chat);
        return keys.length;
    });
}
export async function undoLibrary(chat,reviewId) {
    const lf=getUserLocalForage(), last=await lf.getItem(undoKey(chat,reviewId));
    if(reviewId&&last?.reviewId!==reviewId)throw Error("审核记录已变化，请刷新");
    if(!last||!same(last.source,librarySource(chat)))throw Error('当前存档没有可撤销的导入');
    const prev=await readLibrary(chat), next={...prev};
    for(const [k,{before,after}] of Object.entries(last.changes)){
        const semantic=v=>JSON.stringify(v,(key,value)=>['updatedAt','embedding','embeddingRef'].includes(key)?undefined:value);
        if(semantic(prev[k])!==semantic(after))throw Error('保存后 '+k+' 已变化，撤销会覆盖新内容');
        next[k]=before??emptyGroup(k);
    }
    await commitLibrary(chat,prev,next,{undo:false,restore:last.restore===true});
    await lf.removeItem(undoKey(chat,reviewId));
    scheduleAutoBackup(chat);
}

// Only explicit UI operations use this entry. AI writes stay on guarded CRUD.
export async function editManual(chat,pillar,id,patch,options={}) {
    const k=groupName(pillar), key=libraryKeys[k]+chat;
    const verify=watchSource(chat),lf=getUserLocalForage(), before=await lf.getItem(key);
    const value=structuredClone(before), row=rowsOf(k,value).find(r=>r.id===id);
    if(!row)throw Error('条目已不存在');
    if(options.expected && (!same(row.manualLock,options.expected.manualLock)||
        changedFields(options.expected,row).some(field=>options.lock||Object.hasOwn(patch,field))))throw Error('条目已更新，请重新打开');
    const old={...row};
    for(const [field,v] of Object.entries(patch)){
        if(!['__proto__','prototype','constructor','manualLock','id','createdAt','source'].includes(field)&&v!==undefined)row[field]=v;
    }
    const changed=changedFields(old,row);
    if(options.lock)row.manualLock=options.lock;
    else if(changed.length && getSettings().autoLockEdits!==false){
        row.manualLock={...row.manualLock,fields:[...new Set([...(row.manualLock?.fields||[]),...changed])]};
    }
    if(changed.length){
        delete row._bbmemSourceRollback;
        if(!['realtime','clueBoard'].includes(k)){
            row.embedding=null;row.embeddingRef=null;
        }
    }
    row.updatedAt=Date.now();
    await lf.setItem(key,value,{manual:true,expected:before,verify});
    scheduleAutoBackup(chat);
    return row;
}

// Scope staging to a particular extraction. Other tabs and manual editors never see partial inserts.
export async function prepareInserts(chat,verify=watchSource(chat)){
    verify();
    const prev=await readLibrary(chat), data={};
    for(const k of groups)data[k]=structuredClone(prev[k]??emptyGroup(k));
    async function flush(){
        verify();
        const changed={};
        for(const k of groups){
            if(!same(data[k],prev[k]??emptyGroup(k)))changed[k]=data[k];
        }
        if(!Object.keys(changed).length)return;
        const {normalizeDataEmbeddingsToRefs,stripRuntimeEmbeddings}=await import('./vector-store.js');
        await normalizeDataEmbeddingsToRefs(chat,changed);
        const next={...prev,...stripRuntimeEmbeddings(changed)};
        await commitLibrary(chat,prev,next,{verify,undo:false});
        scheduleAutoBackup(chat);
    }
    return {data,flush};
}
