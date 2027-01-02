// The review queue belongs to the local account. Never persist model replies to a chat backup.
import { noteUsage } from './usage-history.js';
import { changeQueue, inOrder, readQueue, watchSource } from './extraction-safety.js';
import { extractionOrigin, listPendingExtractionUpdates, parseExtractionUpdates, processExtractionUpdates,
    serializeExtractionWrite, verifyExtractionOrigin } from './extraction-updates.js';
import { extractionEntryFingerprint, normalizeExtractionPillar } from './extraction-context.js';
import { groupName, readLibrary, commitLibrary, librarySource, undoLibrary } from './library-ops.js';
import { addMemory } from './memory-store.js';
import { getUserLocalForage } from './user-storage.js';
import { same } from './protection.js';

export async function inbox(chat,{countOnly=false}={}) {
    const [queue,drafts,undo]=await Promise.all([readQueue(chat),listPendingExtractionUpdates(chat),
        countOnly?null:getUserLocalForage().getItem('bb_review_undo_'+chat)]);
    const source=librarySource(chat);
    const here=r=>(!r.slot||r.slot===source.slot)&&(!r.origin||r.origin.character===source.character);
    const candidates=queue.candidates.filter(here),issues=queue.issues.filter(here);
    const suggestions=(queue.suggestions||[]).filter(here);
    const updates=drafts.filter(here).reduce((n,d)=>n+d.ops.length,0);
    return {candidates,issues,suggestions,updates,outputs:queue.outputs||{},
        undo:same(undo?.source,source)?undo.reviewId:null,total:candidates.length+issues.length+suggestions.length+updates};
}

const fingerprint=({_bbmemSourceRollback,...row})=>extractionEntryFingerprint(row);
const allowed=['mem','npc','item','milestone','timeline'];
export function proposedChanges(item) {
    const {op,base}=item;
    if(op.op!=='rewrite'||!base?.id||!op.result)return {};
    return Object.fromEntries(Object.entries(op.result).filter(([k,v])=>!same(v,base[k])));
}

async function finish(chat,item,verify) {
    await changeQueue(chat,q=>{
        q.suggestions=q.suggestions.filter(s=>s.id!==item.id);
        if(item.key)(q.completedOps??=[]).push(item.key);
        const id=item.origin?.requestId;
        if(id&&q.outputs&&!q.suggestions.some(s=>s.origin?.requestId===id))delete q.outputs[id];
    },verify);
}

// Repairs always go through validation again. A different target requires a fresh preview.
async function repair(chat,item,raw,before,verify) {
    const pillar=normalizeExtractionPillar(raw?.pillar);
    if(!allowed.includes(pillar))throw Error('请填写有效的 pillar');
    const ids=[raw.ids??raw.id].flat().map(String);
    const entries={[pillar]:(before[groupName(pillar)]||[]).filter(r=>ids.includes(String(r.id)))};
    if(pillar==='milestone')entries.timeline=(before.timeline||[]).filter(r=>r.id===raw.result?.timelineId);
    const fingerprints=Object.fromEntries(Object.entries(entries).map(([k,list])=>[k,
        Object.fromEntries(list.map(r=>[r.id,extractionEntryFingerprint(r)]))]));
    const context={entries,fingerprints};
    const parsed=await parseExtractionUpdates([raw],context);
    if(!parsed.ops.length&&!parsed.rejected[0]?.proposal)throw Error(parsed.rejected[0]?.reason||'操作无效');
    if(!parsed.ops.length&&parsed.rejected[0].proposal.op!=='rewrite')throw Error('受保护的合并或删除请到管理器单独处理');
    const origin=item.origin||extractionOrigin(chat);
    const result=await processExtractionUpdates(chat,[raw],context,{origin,verify,requireReview:true,correctedId:item.id});
    if(!result.pending)throw Error('已存在相同的修正建议，请查看待办');
    await finish(chat,item,verify);
    return '修正后已重新校验，请在待办中审核，尚未写入';
}

export function resolveSuggestion(chat,id,action,value) {
    const guard=watchSource(chat);
    return inOrder('review:'+chat,async()=>{
        const q=await inbox(chat),item=q.suggestions.find(s=>s.id===id);
        guard();
        if(!item)throw Error('建议已经处理或不属于当前档');
        if(action==='dismiss'||q.undo===id){
            await finish(chat,item,guard);
            if(q.undo!==id)await noteUsage(item.origin?.requestId,{pending:-1,kept:1,resolve:true});
            return q.undo===id?'已完成之前的保存，未重复写入':'已保留原文';
        }
        const verify=()=>{guard();verifyExtractionOrigin(chat,item.origin);};
        verify();
        const {op,base}=item;
        const before=await readLibrary(chat);
        verify();
        if(action==='repair')return repair(chat,item,value,before,verify);
        return serializeExtractionWrite(async()=>{
            const next=structuredClone(before);
            const targets=item.targets||[base];
            const group=allowed.includes(op.pillar)?groupName(op.pillar):null;
            for(const original of targets){
                const current=next[group]?.find(r=>r.id===original.id);
                if(!current||fingerprint(current)!==fingerprint(original))throw Error('目标内容或锁已变化，请重新核对');
            }
            if(action==='save'){
                if(typeof value!=='string'||!value.trim())throw Error('请填写要另存的正文');
                next.memories??=[];
                await addMemory(chat,{title:base.title||base.name||base.event||'提取建议',content:value,source:'manual'},{data:next});
            }else if(action==='apply'){
                const diff=proposedChanges(item);
                if(!value||!Object.keys(value).length||Object.keys(value).some(k=>!Object.hasOwn(diff,k)))throw Error('只能修改预览中的字段');
                const row=next[group].find(r=>r.id===base.id);
                if(op.pillar==='timeline'&&value.entries){
                    for(const e of row.entries||[])if((e.refId||e.note||e.verbatim)&&!value.entries.some(n=>
                        (!e.refId||n.refId===e.refId)&&(!e.note||String(n.note||'').includes(e.note))&&
                        (!e.verbatim||String(n.verbatim||'').includes(e.verbatim))))throw Error('时间线将丢失共享引用、影响或原话，请修正操作');
                }
                for(const [k,v] of Object.entries(value)){
                    const expected=diff[k];
                    if(!same(v,expected)&&(typeof v!=='string'||!v.trim()||typeof expected!=='string'))throw Error('复杂字段请用修正操作重新校验');
                    if(row[k]!=null&&typeof row[k]!==typeof v)throw Error('字段类型不符，请修正操作');
                    row[k]=v;
                }
                delete row._bbmemSourceRollback;
                row.embedding=null;row.embeddingRef=null;row.updatedAt=Date.now();
            }else throw Error('未知审核操作');
            // Only this single explicitly reviewed rewrite can override a field lock.
            await commitLibrary(chat,before,next,{reviewId:id,reviewUsage:{requestId:item.origin?.requestId,action},restore:action==='apply',verify});
            await noteUsage(item.origin?.requestId,{pending:-1,added:action==='save'?1:0,updated:action==='apply'?1:0,resolve:true});
            await finish(chat,item,verify);
            return action==='apply'?'已应用，保留原等级与保护，可撤销':'已另存为新记忆，原文未变，可撤销';
        });
    });
}

export function undoSuggestion(chat,id){
    return inOrder('review:'+chat,async()=>{
        const last=await getUserLocalForage().getItem('bb_review_undo_'+chat);
        await undoLibrary(chat,id);
        const u=last?.reviewUsage;
        if(u)await noteUsage(u.requestId,{outcome:'已撤销',added:u.action==='save'?-1:0,updated:u.action==='apply'?-1:0});
    });
}
