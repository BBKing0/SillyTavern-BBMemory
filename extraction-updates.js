import { noteUsage } from './usage-history.js';
import { checkLocked, isProtected, same } from './protection.js';
import { newExtractionId, changeQueue, readQueue, slotOf, watchSource, sourceVersion, inOrder } from './extraction-safety.js';
/** Explicit AI changes use the existing review UI, snapshots and reference repair. */
import { getSettings, getMemories, getNpcProfiles, getItems, getMilestones, getTimeline } from './memory-store.js';
import { isDailyMemory } from './memory-tags.js';
import { extractionEntryFingerprint, normalizeExtractionPillar } from './extraction-context.js';
import { cyrb53Hash } from './message-state.js';
import { librarySource } from './library-ops.js';
import { getUserLocalForage } from './user-storage.js';

const LOADERS = { mem: getMemories, npc: getNpcProfiles, item: getItems, milestone: getMilestones, timeline: getTimeline };
const IDENTITY_FIELDS = ['role', 'personality', 'appearance', 'relationships'];
let writeChain = Promise.resolve();
let reviewChain = Promise.resolve();
let draftChain = Promise.resolve();
const reviewObservers = new Map();

const draftKey = chatId => `bb_extraction_update_drafts_chat_${chatId}`;
export async function listPendingExtractionUpdates(chatId) {
    const batches = await getUserLocalForage().getItem(draftKey(chatId));
    return Array.isArray(batches) ? batches : [];
}

function updateDrafts(chatId, transform, verify) {
    const run = draftChain.then(async () => {
        const batches = await listPendingExtractionUpdates(chatId);
        const next = transform(batches);
        await getUserLocalForage().setItem(draftKey(chatId), next,{verify});
        return next;
    });
    draftChain = run.catch(() => {});
    return run;
}

export function serializeExtractionWrite(task) {
    const run = writeChain.then(task);
    writeChain = run.catch(() => {});
    return run;
}

function notify(message, type = 'info') {
    globalThis.bbMemoryShowToast?.(message, type);
    globalThis.bbMemoryRecordActivity?.(type, '提取条目变更', message);
}

export async function parseExtractionUpdates(rawOps, context) {
    const curator = await import('./memory-curator.js');
    const rejected = [];
    const eligible = [];
    for (const [index,raw] of (Array.isArray(rawOps) ? rawOps : []).entries()) {
        if(raw&&Object.hasOwn(raw,'invalidEnvelope')){
            rejected.push({index,reason:'ops 应为操作数组，请核对原始回复'});continue;
        }
        const op = String(raw?.op || raw?.action || '').toLowerCase();
        if (!['update', 'rewrite', 'merge', 'delete'].includes(op)) {
            rejected.push({ index, reason: `提取不支持操作 ${op || '(空)'}` }); continue;
        }
        if (!String(raw.reason || '').trim()) { rejected.push({ index, reason: '条目变更缺少剧情证据 reason' }); continue; }
        if (normalizeExtractionPillar(raw.pillar) === 'npc' && ['update', 'rewrite'].includes(op)
            && !['identity', 'attitude', 'relationship', 'persistent_trait', 'persistent_status'].includes(raw.changeKind)) {
            rejected.push({ index, reason: 'NPC 更新缺少明确的身份、态度、关系或稳定特征变化类型' }); continue;
        }
        eligible.push({ ...raw, index, op: op === 'update' ? 'rewrite' : op, pillar: normalizeExtractionPillar(raw.pillar) });
    }
    const parsed = curator.parseCurationOps(JSON.stringify({ ops: eligible }), { entries: context?.entries || {}, allowEmptyOps: true, trackPositions:true });
    const ops = [];
    for (const op of parsed.ops) {
        const raw = eligible[op.position];
        const index = op.index = raw.index;
        op.changeKind = raw?.changeKind || '';
        const targets = (context?.entries?.[op.pillar] || []).filter(entry => op.ids.includes(String(entry.id)));
        // Invalid references cannot be approved as a simple protected rewrite.
        if(op.pillar==='milestone'&&op.result?.timelineId&&!context.entries.timeline?.some(r=>r.id===op.result.timelineId)){
            rejected.push({index,reason:'里程碑所属时间线不在本次候选中，已拦截未知标签'});continue;
        }
        const reason = validateProtectedTargets(op, targets);
        if (reason) { rejected.push({ index, op: op.op, pillar: op.pillar, ids: op.ids, reason, proposal:op }); continue; }
        op.extractionFingerprints = Object.fromEntries(op.ids.map(id => [id, context?.fingerprints?.[op.pillar]?.[id] || '']));
        op.issueCategory = op.issueCategory === '其他' ? '剧情状态更新' : op.issueCategory;
        ops.push(op);
    }
    return { ops, rejected: [...rejected, ...parsed.rejected.map(r=>({...r,index:eligible[r.position]?.index}))].sort((a,b)=>a.index-b.index) };
}

function validateProtectedTargets(op, targets) {
    if (targets.some(entry => entry.memoryTier === 'eternal')) return '永恒条目不会由提取流程改动';
    if (targets.some(entry => entry.keepPermanent === true && (op.op === 'delete'
        || op.op === 'merge' && String(entry.id) !== String(op.keepId)))) return '永久保留物品禁止删除或作为合并被吸收方';
    if (op.pillar === 'mem' && targets.some(isDailyMemory)) return '日常记忆保留原记录，不执行更新、合并或删除';
    if (op.pillar === 'npc' && op.op === 'rewrite') {
        const base = targets[0];
        const persistent = IDENTITY_FIELDS.some(field => Object.prototype.hasOwnProperty.call(op.result || {}, field)
            && JSON.stringify(op.result[field]) !== JSON.stringify(base?.[field]))
            || op.changeKind === 'persistent_status' && op.result?.status !== base?.status
                && Boolean(String(op.result?.status || '').trim());
        if (!persistent) return 'NPC 只有动作、位置或临时状态变化，不更新人物档案';
    }
    return '';
}

async function validateCurrentOps(chatId, ops) {
    if (String(globalThis.SillyTavern?.getContext?.()?.chatId || '') !== String(chatId)) throw new Error('聊天已切换，请回到原聊天应用变更');
    const pools = {};
    for (const pillar of new Set(ops.map(op => op.pillar))) pools[pillar] = await LOADERS[pillar](chatId);
    for (const op of ops) {
        const targets = op.ids.map(id => pools[op.pillar].find(entry => String(entry.id) === String(id)));
        if (targets.some(entry => !entry)) throw new Error('候选条目已经删除，须重新提取后确认');
        if (targets.some(entry => extractionEntryFingerprint(entry) !== op.extractionFingerprints?.[entry.id])) {
            throw new Error('候选条目已被编辑或另一轮提取修改，须重新提取后确认');
        }
        const reason = validateProtectedTargets(op, targets);
        if (reason) throw new Error(reason);
    }
}

export async function applyExtractionUpdates(chatId, ops, options = {}) {
    return serializeExtractionWrite(async () => {
        const curator = await import('./memory-curator.js');
        options.verify?.();
        await validateCurrentOps(chatId, ops);
        return curator.applyCurationOps(chatId, ops, { ...options, forceAuth: 'auto', source: 'extraction',
            validateOp: op => {options.verify?.();return validateCurrentOps(chatId, [op]);},
        });
    });
}

// Source provenance travels with both normal drafts and protected suggestions.
export function extractionOrigin(chatId, floors=[], requestId=newExtractionId()) {
    floors=[...new Set(floors.filter(Number.isInteger))];
    return {...librarySource(chatId),floors,version:sourceVersion(chatId,floors),requestId};
}
export function verifyExtractionOrigin(chatId, origin) {
    if(!origin)return;
    const {floors,version,requestId}=origin;
    if(!same(origin,extractionOrigin(chatId,floors,requestId)))throw Error('存档或来源回复已变化，请核对原文后重新提取');
}
const signature=op=>JSON.stringify([op.pillar,op.op,op.ids]);
const snapshot=({embedding,_bbmemSourceRollback,...data})=>data;
function suggestionFor(raw, index, reason, proposal, context, origin, key) {
    const pillar=normalizeExtractionPillar(raw?.pillar)||'mem';
    const ids=[raw?.ids??raw?.id].flat().filter(id=>id!=null).map(v=>String(v?.id??v));
    const op=proposal||{op:raw?.op||raw?.action,pillar,ids,reason:raw?.reason};
    const targets=(Object.hasOwn(LOADERS,op.pillar)?context.entries[op.pillar]||[]:[])
        .filter(entry=>op.ids.includes(String(entry.id))).map(snapshot);
    return {id:newExtractionId(),key,origin,slot:origin.slot,raw:raw?.invalidEnvelope??raw,index,reason,op,targets,base:targets[0]||{},createdAt:Date.now()};
}

export async function processExtractionUpdates(chatId, rawOps, context, options = {}) {
    if(!rawOps?.length)return {ops:[],rejected:[],applied:0,pending:0,suggestions:0};
    const origin=options.origin||extractionOrigin(chatId);
    const verify=()=>{options.verify?.();verifyExtractionOrigin(chatId,origin);};
    const keyFor=index=>cyrb53Hash(JSON.stringify([origin.character,origin.version,options.correctedId,index,rawOps[index]]));
    return inOrder('updates:'+chatId,async()=>{
        verify();
        const queue=await readQueue(chatId);
        const drafts=await listPendingExtractionUpdates(chatId);
        const seen=new Set([...(queue.completedOps||[]),...(queue.suggestions||[]).map(s=>s.key),
            ...drafts.flatMap(d=>d.ops.map(op=>op.extractionKey))]);
        const parsed=await parseExtractionUpdates(rawOps,context);
        const suggestions=[];
        const collect=(index,reason,proposal)=>{
            const key=keyFor(index);
            if(seen.has(key))return;
            suggestions.push(suggestionFor(rawOps[index],index,reason,proposal,context,origin,key));
            seen.add(key);
        };
        parsed.ops=parsed.ops.filter(op=>{
            op.extractionKey=keyFor(op.index);
            if(seen.has(op.extractionKey))return false;
            const locked=context.entries[op.pillar].filter(r=>op.ids.includes(String(r.id))&&isProtected(r));
            if(op.pillar==='mem'&&op.op==='rewrite'&&op.result?.verbatim!==undefined){
                const base=context.entries.mem.find(r=>String(r.id)===op.ids[0]);
                if(base?.verbatim&&op.result.verbatim!==base.verbatim){
                    collect(op.index,'原话发生变化，请先核对原文',op);
                    return false;
                }
            }
            if(!locked.length)return true;
            try{
                if(op.op!=='rewrite')throw Error('保护条目不自动合并或删除');
                checkLocked(locked[0],{...locked[0],...op.result});
                return true;
            }catch(e){
                collect(op.index,e.message,op);
                return false;
            }
        });
        for(const r of parsed.rejected)collect(r.index,r.reason,r.proposal);
        verify();
        if(suggestions.length){
            await changeQueue(chatId,q=>{
                (q.suggestions??=[]).push(...suggestions);
                if(options.responseText)(q.outputs??={})[origin.requestId]=options.responseText;
            },verify);
            if(!options.correctedId)await noteUsage(origin.requestId,{pending:suggestions.length,outcome:'待审核'});
        }
        const result={...parsed,applied:0,pending:suggestions.length,suggestions:suggestions.length};
        if(!parsed.ops.length)return result;
        if(options.requireReview||getSettings().extractionUpdateConfirm!==false){
            const entries=Object.fromEntries(Object.entries(context.entries).map(([k,list])=>[k,
                list.filter(r=>parsed.ops.some(op=>op.pillar===k&&op.ids.includes(String(r.id))||
                    k==='timeline'&&op.result?.timelineId===r.id)).map(snapshot)]));
            const batch={id:newExtractionId(),origin,chatId:String(chatId),slot:origin.slot,createdAt:Date.now(),ops:parsed.ops,context:{entries}};
            await updateDrafts(chatId,batches=>[...batches,batch],verify);
            globalThis.bbMemoryRefreshInbox?.(chatId);
            result.pending+=parsed.ops.length;
            if(!options.correctedId)await noteUsage(origin.requestId,{pending:parsed.ops.length,outcome:'待审核'});
            // Direct callers have no generator completion event to open the review.
            if(!options.origin)void reviewPendingExtractionUpdates(chatId,options).catch(e=>notify(e.message,'error'));
            return result;
        }
        const applied=await applyExtractionUpdates(chatId,parsed.ops,{...options,verify});
        const completed=new Set(applied.applied.map(signature));
        await changeQueue(chatId,q=>{
            (q.completedOps??=[]).push(...parsed.ops.filter(op=>completed.has(signature(op))).map(op=>op.extractionKey));
        },verify);
        await noteUsage(origin.requestId,{updated:completed.size,resolve:true});
        if(applied.failed.length)throw Error('条目变更部分失败，已应用 '+completed.size+' 项。可在提取待办恢复剩余项');
        return {...result,applied:completed.size,applyResult:applied};
    });
}

export function reviewPendingExtractionUpdates(chatId, options = {}) {
    const run = reviewChain.then(async () => {
        const curator = await import('./memory-curator.js');
        const batches = await listPendingExtractionUpdates(chatId);
        const reviews = [];
        for (const batch of batches) {
            if(batch.slot&&batch.slot!==slotOf(chatId)||batch.origin&&batch.origin.character!==librarySource(chatId).character)continue;
            if (String(globalThis.SillyTavern?.getContext?.()?.chatId || '') !== String(chatId)) break;
            if (globalThis.document?.getElementById('bb_curate_review_overlay')) {
                notify('已有审核窗口，提取变更已保存；关闭该窗口后可重新打开提取变更审核');
                scheduleReviewAfterOverlay(chatId, options);
                break;
            }
            const review = await curator.openCurationReviewPanel(chatId, batch.ops, {
                title: '提取条目变更确认', settings: getSettings(), apply: (...args)=>{
                    if(batch.slot&&batch.slot!==slotOf(chatId))throw Error('审核期间存档已切换');
                    const verify=()=>verifyExtractionOrigin(chatId,batch.origin);
                    verify();
                    return applyExtractionUpdates(args[0],args[1],{...args[2],verify});
                },
                validateOp: op => {
                    const targets = (batch.context.entries[op.pillar] || []).filter(entry => op.ids.includes(String(entry.id)));
                    const reason = validateProtectedTargets(op, targets);
                    if (reason) throw new Error(reason);
                    if (op.pillar === 'milestone' && op.result?.timelineId
                        && !(batch.context.entries.timeline || []).some(entry => entry.id === op.result.timelineId)) {
                        throw new Error('里程碑所属时间线不在本次候选中');
                    }
                },
            });
            reviews.push(review);
            options.onComplete?.(review);
            if (review.closed) {
                notify('已保留提取变更草稿，可稍后重新打开审核');
                break;
            }
            const done=new Set(review.applyResult?.applied.map(signature)??batch.ops.map(signature));
            await changeQueue(chatId,q=>{(q.completedOps??=[]).push(...batch.ops.filter(op=>done.has(signature(op))).map(op=>op.extractionKey).filter(Boolean));});
            await noteUsage(batch.origin?.requestId,{pending:-done.size,updated:review.applyResult?done.size:0,kept:review.applyResult?0:done.size,resolve:true});
            if (review.applyResult) {
                const applied = new Set((review.applyResult.applied || []).map(op => `${op.pillar}|${op.op}|${op.ids.join(',')}`));
                await updateDrafts(chatId, list => list.map(entry => entry.id !== batch.id ? entry : {
                    ...entry, ops: entry.ops.filter(op => !applied.has(`${op.pillar}|${op.op}|${op.ids.join(',')}`)),
                }).filter(entry => entry.ops.length));
            } else {
                // Explicit rejection discards the draft; closing the window preserves it above.
                await updateDrafts(chatId, list => list.filter(entry => entry.id !== batch.id));
            }
        }
        globalThis.bbMemoryRefreshInbox?.(chatId);
        const pending = (await listPendingExtractionUpdates(chatId)).filter(b=>!b.slot||b.slot===slotOf(chatId)).reduce((sum, batch) => sum + batch.ops.length, 0);
        const applied = reviews.reduce((sum, review) => sum + (review.applyResult?.applied?.length || 0), 0);
        const summary = pending ? `仍有 ${pending} 项提取变更待审核` : applied ? `已应用 ${applied} 项提取变更`
            : reviews.length ? '提取变更已拒绝' : '暂无待审核变更';
        return { reviews, pending, applied, summary };
    });
    reviewChain = run.catch(() => {});
    return run;
}

function scheduleReviewAfterOverlay(chatId, options) {
    if (reviewObservers.has(String(chatId)) || !globalThis.MutationObserver || !globalThis.document?.documentElement) return;
    const observer = new MutationObserver(() => {
        if (document.getElementById('bb_curate_review_overlay')) return;
        observer.disconnect(); reviewObservers.delete(String(chatId));
        if (String(globalThis.SillyTavern?.getContext?.()?.chatId || '') === String(chatId)) {
            void reviewPendingExtractionUpdates(chatId, options).catch(error => notify(`变更审核失败：${error.message}`, 'error'));
        }
    });
    reviewObservers.set(String(chatId), observer);
    observer.observe(document.documentElement, { childList: true, subtree: true });
}
