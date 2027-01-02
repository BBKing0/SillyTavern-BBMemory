import { getSettings } from './memory-store.js';
import { getUserLocalForage } from './user-storage.js';
import { inOrder, slotOf } from './extraction-safety.js';
import { getStableCharacterId } from './slot-identity.js';
import { usageReport as report } from './usage-report.js';

const prefix='bb_api_usage_v1_';
const dayKey=at=>prefix+report.date(at);
let records=[], owner, pruned='', warned=false;
const saved=new WeakSet();
const queue='bb_usage_write';
const current=()=>SillyTavern.getContext().extensionSettings;
function account(){
    if(current()!==owner){owner=current();records=[];pruned='';warned=false;}
    return owner;
}
export function usageScope(){
    const chat=String(SillyTavern.getContext().chatId??'');
    return {chat,slot:slotOf(chat),character:getStableCharacterId()||''};
}
export function matchesScope(row,scope,mode='slot'){
    return mode==='account'||row.character===scope.character&&(mode==='chat'?row.chat===scope.chat:row.slot===scope.slot&&row.chat===scope.chat);
}
function firstDay(){
    const date=new Date(Date.now());
    date.setDate(date.getDate()-Math.max(1,Math.min(3650,Number(getSettings().usageDays)||30))+1);
    return dayKey(date);
}
export function usageLog(){
    account();
    return records.slice();
}
async function keys(lf){
    const cutoff=firstDay();
    const keys=(await lf.keys()).filter(k=>k.startsWith(prefix));
    for(const k of keys)if(k<cutoff)await lf.removeItem(k);
    records=records.filter(r=>dayKey(r.at)>=cutoff);
    pruned=cutoff;
    return keys.filter(k=>k>=cutoff).sort().reverse();
}
function warn(){
    if(!warned)globalThis.bbMemoryShowToast?.('消耗历史未能写入本机，当前会话仍可查看。请检查存储空间。','warning');
    warned=true;
}
// A billing record must never turn a successful model response or library write into a retry.
function recordWork(fn){
    const expected=account();
    return inOrder(queue,async()=>{
        if(expected!==current())return;
        const lf=getUserLocalForage();
        if(pruned!==firstDay())await keys(lf);
        await fn(lf);
    }).catch(warn);
}
export function remember(row,limit){
    account();
    records.unshift(row);
    if(records.length>limit)records.length=limit;
}
export function persist(row){
    if(!getSettings().apiMonitor||!records.includes(row))return;
    const entry=structuredClone(row);
    return recordWork(async lf=>{
        const key=dayKey(entry.at);
        if(key<firstDay())return;
        const prev=await lf.getItem(key);
        await lf.setItem(key,[entry,...(prev||[]).filter(r=>r.requestId!==entry.requestId)],{expected:prev});
        saved.add(row);
    });
}
export async function usageHistory(){
    const expected=account();
    return inOrder(queue,async()=>{
        const lf=getUserLocalForage(),rows=new Map();
        for(const k of await keys(lf))for(const r of await lf.getItem(k)||[])rows.set(r.requestId,r);
        if(current()!==expected)throw Error('账号已变化，请重新打开');
        // Once persisted, another tab can review or clear a row. Do not revive stale copies.
        records=records.filter(r=>!saved.has(r)||rows.has(r.requestId));
        for(const r of records){
            if(saved.has(r))Object.assign(r,rows.get(r.requestId));
            else if(r.recorded)rows.set(r.requestId,r);
        }
        return [...rows.values()].sort((a,b)=>b.at-a.at);
    });
}
export async function clearUsage(ids){
    const expected=account();
    return inOrder(queue,async()=>{
        const lf=getUserLocalForage();
        for(const k of await keys(lf)){
            if(current()!==expected)throw Error('账号已变化');
            const prev=await lf.getItem(k);
            const keep=(prev||[]).filter(r=>!ids.has(r.requestId));
            if(keep.length!==prev?.length)await lf.setItem(k,keep,{expected:prev});
        }
        records=records.filter(r=>!ids.has(r.requestId));
    });
}
function update(row,patch){
    if(row.status==='暂缓')return;
    if(patch.outcome&&report.results.includes(patch.outcome))row.outcome=patch.outcome;
    for(const k of ['added','updated','pending','kept','repaired']){
        if(Number.isSafeInteger(patch[k]))row[k]=Math.max(0,(row[k]||0)+patch[k]);
    }
    if(patch.resolve){
        row.outcome=row.pending?'待审核':(row.added||row.updated?'已保存':row.kept?'已保留':'无新增');
    }
}
// No new row for local parsing or review. Lookup also works after reopening the browser.
export async function noteUsage(id,patch){
    if(!id||!getSettings().apiMonitor)return;
    const row=usageLog().find(r=>r.requestId===id);
    if(row&&!saved.has(row)){
        if(!row.recorded)return;
        update(row,patch);
        return persist(row);
    }
    return recordWork(async lf=>{
        const days=row?[dayKey(row.at)]:await keys(lf);
        for(const key of days){
            const prev=await lf.getItem(key);
            const rows=structuredClone(prev||[]);
            const match=rows.find(r=>r.requestId===id);
            if(!match)continue;
            update(match,patch);
            await lf.setItem(key,rows,{expected:prev});
            if(row)Object.assign(row,match);
            break;
        }
    });
}
export function estimateCost(rows,prices){
    const totals=new Map();
    let missing=0;
    for(const r of rows){
        if(r.status==='暂缓')continue;
        const price=Array.isArray(prices)&&prices.find(p=>p?.model===r.model&&Number.isFinite(p.input)&&Number.isFinite(p.output));
        if(!price||r.actualIn==null||(r.actualOut==null&&r.kind!=='向量')){missing++;continue;}
        const value=(price.input*r.actualIn+price.output*(r.actualOut||0))/1000000;
        totals.set(price.currency,(totals.get(price.currency)||0)+value);
    }
    return {totals,missing};
}
