import { getStableCharacterId } from './slot-identity.js';
import { getUserLocalForage } from './user-storage.js';
import { getSettings } from './memory-store.js';
import { cyrb53Hash } from './message-state.js';

export const newExtractionId=()=>Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('');
const chains = new Map();
export function inOrder(key, work) {
    const run = (chains.get(key) || Promise.resolve()).catch(() => {}).then(work);
    chains.set(key, run);
    return run.finally(() => { if (chains.get(key) === run) chains.delete(key); });
}
const current = () => SillyTavern.getContext();
export function slotOf(chatId) {
    const s = getSettings(), bindings = s.chatSlotBindings?.entries || s.chatSlotBindings || {};
    const binding=bindings[getStableCharacterId()]?.[chatId];
    return String(binding?.slotName||binding||'default');
}
export function sourceVersion(chatId, floors) {
    const ctx = current();
    if (String(ctx.chatId) !== String(chatId)) throw Error('聊天已切换，停止旧任务');
    return cyrb53Hash(JSON.stringify([ctx.characterId,slotOf(chatId), floors.map(i=>{
        const m=ctx.chat?.[i];
        return [i,m?.is_user,m?.swipe_id ?? 0,m?.mes];
    })]));
}
export function watchSource(chatId, floors=[]) {
    const ctx=current(), owner=ctx.extensionSettings;
    const version=sourceVersion(chatId,floors);
    const refs=floors.map(i=>ctx.chat?.[i]);
    const verify=()=>{
        if (current().extensionSettings!==owner || version!==sourceVersion(chatId,floors)
            || floors.some((i,n)=>current().chat?.[i]!==refs[n])) throw Error('账号、存档或来源楼层已变化，请重新提取');
    };
    verify.version=version;
    return verify;
}
export const queueKey = chatId => 'bb_review_queue_chat_'+chatId;
// Last resort if even the recovery record cannot be persisted (e.g. quota exceeded).
const transientIssues=new Map();
const sameIssue=(a,b)=>a.version===b.version&&a.part===b.part;
export function clearTransientIssues(chatId){transientIssues.delete(queueKey(chatId));}
export async function readQueue(chatId) {
    const key=queueKey(chatId);
    const q=(await getUserLocalForage().getItem(key)) || { candidates:[], issues:[] };
    for(const issue of transientIssues.get(key)||[]){
        q.issues=q.issues.filter(r=>!sameIssue(r,issue));
        q.issues.push({...issue,temporary:true});
    }
    return q;
}
export function changeQueue(chatId, fn, verify) {
    const key=queueKey(chatId);
    return inOrder(key,async()=>{
        const q=await readQueue(chatId);
        verify?.();
        fn(q);
        for(const i of q.issues)delete i.temporary;
        await getUserLocalForage().setItem(key,q,{verify});
        transientIssues.delete(key);
        globalThis.bbMemoryRefreshInbox?.(chatId);
        return q;
    });
}
export function rowVersion(chatId,ex) {
    return sourceVersion(chatId,[ex.userIndex,ex.aiIndex]);
}
export async function storeIssue(chatId,item,verify) {
    try{
        await changeQueue(chatId,q=>{
            q.issues=q.issues.filter(i=>!sameIssue(i,item));
            q.issues.push(item);
        },verify);
    }catch(error){
        verify?.();
        const key=queueKey(chatId);
        transientIssues.set(key,[...(transientIssues.get(key)||[]).filter(i=>!sameIssue(i,item)),item]);
        globalThis.bbMemoryRefreshInbox?.(chatId);
        globalThis.bbMemoryShowToast?.('待办无法持久保存，请在刷新前打开提取待办复制回复：'+error.message,'error');
    }
}
export async function saveIssue(chatId,ex,part,error,raw='') {
    const version=ex.version || rowVersion(chatId,ex);
    const item={version,part,slot:ex.origin?.slot??slotOf(chatId),origin:ex.origin,requestId:part==='main'?ex.requestId:ex.rtRequestId,at:Date.now(),floor:ex.aiIndex,user:ex.userIndex,hash:ex.hash,
        reason:String(error?.message||error).slice(0,400),raw:String(raw||error?.raw||(part==='main'&&ex.responseText)||'')};
    await storeIssue(chatId,item);
    globalThis.bbMemoryShowToast?.('第 '+item.floor+' 楼'+(part==='main'?'主提取':'实时抓取')+'已暂停，可在「提取待办」处理','warning');
}
export function removeIssue(chatId, version, part) {
    return changeQueue(chatId,q=>{ q.issues=q.issues.filter(i=>i.version!==version || i.part!==part); });
}
export function parseEnvelope(input) {
    const text=String(input??'').trim().replace(/^\x60\x60\x60(?:json)?\s*/i,'').replace(/\s*\x60\x60\x60$/,'');
    const clean=text.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, token=>token.startsWith(',')?'':token);
    let data;
    try { data=JSON.parse(clean); }
    catch { throw Error(text?'提取 JSON 无效或不完整，可手动补全':'模型返回为空'); }
    if(Array.isArray(data)&&data.length===1)data=data[0];
    const fields=['memories','memory','mem','npc','items','timeline','threads','timelineThreads','timeThreads','milestones','milestone','locations','map','ops','operations'];
    const keys=fields.filter(k=>Object.hasOwn(data??{},k));
    if(!keys.length)throw Error('没有识别到提取结果字段');
    for(const key of keys) {
        if(['ops','operations'].includes(key)){
            // A malformed operation must never become an automatic write, or discard valid additions.
            if(!Array.isArray(data[key]))data[key]=[{invalidEnvelope:data[key]}];
            continue;
        }
        if(!Array.isArray(data[key])||data[key].some(e=>!e||typeof e!=='object'||Array.isArray(e)))throw Error(key+' 必须是对象数组');
    }
    return data;
}
