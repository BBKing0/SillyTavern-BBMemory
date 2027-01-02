import { getSettings } from './memory-store.js';
import { newExtractionId } from './extraction-safety.js';
import { usageReport as report } from './usage-report.js';
import { usageScope, matchesScope, remember, persist, usageLog, usageHistory } from './usage-history.js';
export {usageLog};

const labels={auto:'自动提取',manual:'手动提取',switch:'换楼提取',retry:'单楼重提'};
const controls={
    自动提取:'extractOutputLimit',主动审核提取:'extractOutputLimit',手动提取:'extractOutputLimit',
    换楼提取:'extractOutputLimit',单楼重提:'extractOutputLimit',初始化:'extractOutputLimit',
    实时与日程:'realtimeOutputLimit',整理:'curationOutputLimit',时间线组织:'curationOutputLimit',
    剧情总结:'summaryOutputLimit',人物传记:'summaryOutputLimit',
};
const count=n=>Number.isSafeInteger(n)&&n>=0?n:undefined;
export function estimate(text){
    const n=(text.match(/[^\x00-\x7F]/g)||[]).length;
    return Math.ceil(n*1.1+(text.length-n)/3.5);
}
export function requestLimit(kind,current,settings=getSettings()){
    const cap=count(settings[controls[labels[kind]||kind]]);
    return cap?Math.min(cap,current||cap):current;
}
function captureUsage(row,data){
    const u=data?.usage;
    row.actualIn=count(u?.prompt_tokens??u?.input_tokens);
    row.actualOut=count(u?.completion_tokens??u?.output_tokens);
    row.cached=count(u?.prompt_tokens_details?.cached_tokens??u?.input_tokens_details?.cached_tokens??u?.cache_read_input_tokens);
    row.reasoning=count(u?.completion_tokens_details?.reasoning_tokens??u?.output_tokens_details?.reasoning_tokens);
    const reason=data?.choices?.[0]?.finish_reason??data?.stop_reason;
    row.finish=['stop','length','max_tokens','content_filter','end_turn','tool_calls'].includes(reason)?reason:reason?'其他':undefined;
}
const median=arr=>arr.sort((a,b)=>a-b)[Math.floor(arr.length/2)];
export async function monitored(model,parts,options,send){
    const s=getSettings(),scope=usageScope(),batch=options.batch||{};
    const kind=labels[options.kind]||(report.purposes.includes(options.kind)?options.kind:'其他');
    const chunks=Object.entries(parts).map(([label,value])=>[label,String(value||'')]);
    const sizes=chunks.map(([k,v])=>k+' '+v.length).join(' · ')+(options.detail?'（'+options.detail+'）':'');
    const input=chunks.reduce((n,[,v])=>n+estimate(v),0)+8;
    const windowSize=Math.max(1,Math.min(200,Number(s.guardWindow)||30));
    const history=usageLog().filter(r=>matchesScope(r,scope)&&r.model===model&&r.kind===kind&&r.status==='完成'&&!r.alert).slice(0,windowSize);
    const typical=median(history.map(r=>r.input));
    const limit=requestLimit(kind,options.maxTokens,s);
    const capacity=s.apiContextLimit>0&&input+(limit||0)>s.apiContextLimit;
    const reasons=[];
    if(capacity)reasons.push('预计超出模型容量（含预留输出），请缩小选材或调整容量');
    let today;
    if(s.apiGuard&&s.apiMonitor&&s.usageDailyBudget>0){
        try{today=await usageHistory();}catch{reasons.push('无法核对今日预算');}
    }
    const running=(batch.used||0)+input;
    if(s.apiGuard!==false){
        if(s.guardAbsolute>0&&input>s.guardAbsolute)reasons.push('单次超过 '+s.guardAbsolute);
        if(s.guardBatch>0&&running>s.guardBatch)reasons.push('本批累计超过 '+s.guardBatch);
        if(history.length>=Math.min(3,windowSize)&&s.guardRatio>0&&input>=s.guardMinimum&&input>typical*s.guardRatio)
            reasons.push('近 '+history.length+' 次中位数 '+typical+'，本次约 '+(input/typical).toFixed(1)+' 倍');
        if(today){
            const day=report.date(Date.now()),unique=new Map([...today,...usageLog().filter(r=>r.recorded)].map(r=>[r.requestId,r]));
            let used=0;
            for(const r of unique.values())if(r.status!=='暂缓'&&report.date(r.at)===day)
                used+=(r.actualIn??r.input)+(r.actualOut??r.estimateOut??0);
            if(used+input>s.usageDailyBudget)reasons.push('今日全账号已用约 '+used+'，加预计输入将超过 '+s.usageDailyBudget+'（未知输出未计）');
        }
    }
    batch.id??=newExtractionId();
    const row={...scope,kind,model,input,sizes,running,limit,requestId:options.requestId||newExtractionId(),
        status:'暂缓',at:Date.now(),batch:batch.id,exception:reasons.join('，'),recorded:!!s.apiMonitor,
        route:options.route||(kind==='向量'?'向量接口':'副 API'),floors:options.origin?.floors||options.floors||batch.floors||[],
        version:options.origin?.version||options.version,retry:Number(kind==='单楼重提'||!!options.retry),
        parallel:Number(!!batch.parallel),alert:Number(!!reasons.length)};
    if(s.apiMonitor!==false||s.apiGuard!==false)remember(row,Math.max(windowSize*8,100));
    if(reasons.length||options.confirmRetry){
        const msg=kind+' · 预计输入 '+input+' tokens · 本批 '+running+(limit?' · 输出上限 '+limit:'')+'\n字符数 '+sizes+'\n'+row.exception;
        if(capacity||!globalThis.confirm?.(msg+'\n'+(options.confirmRetry?'重新请求会产生费用，确认发送？':'确定仅允许本次，取消暂缓并重新选材。'))){
            await persist(row);
            throw Object.assign(Error('未发送。'+msg),{blocked:true});
        }
    }
    try{options.verify?.();}catch(e){row.exception='来源已变化';await persist(row);throw e;}
    batch.used=running;
    row.status='发送中';
    const start=Date.now();
    try{
        const value=await send(data=>captureUsage(row,data),limit);
        row.status='完成';
        if(row.actualOut==null&&typeof value==='string')row.estimateOut=estimate(value);
        const prior=history.map(r=>r.actualOut).filter(n=>n>0);
        const typicalOut=median(prior);
        if(s.apiGuard!==false&&row.actualOut>0&&(
            (s.guardOutput>0&&row.actualOut>s.guardOutput)||
            (prior.length>=Math.min(3,windowSize)&&s.guardOutputRatio>0&&row.actualOut>typicalOut*s.guardOutputRatio))){
            row.alert=1;
            row.exception=[row.exception,'实报输出 '+row.actualOut+' 异常'+(typicalOut?'，近期中位数 '+typicalOut:'')].filter(Boolean).join('，');
            globalThis.bbMemoryShowToast?.(kind+' · '+row.exception+'。请求已返回，请核对消耗。','warning');
            if(options.holdAnomaly)throw Object.assign(Error('输出异常，已暂停写入，请先核对'),{raw:value,held:true});
        }
        return value;
    }catch(error){
        if(!error.held)row.status=['length','max_tokens'].includes(row.finish)?'输出截断':'请求失败';
        if(row.status==='输出截断')row.alert=1;
        throw error;
    }finally{
        row.duration=Date.now()-start;
        await persist(row);
    }
}
