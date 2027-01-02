import { getSettings } from './memory-store.js';

// Ephemeral counters only. Do not retain prompt, endpoint or model replies.
let records=[], owner, counter=0;
export function usageLog(){
    const account=SillyTavern.getContext().extensionSettings;
    if(account!==owner){owner=account;records=[];}
    return records.slice();
}
export function estimate(text){
    const n=(text.match(/[^\x00-\x7F]/g)||[]).length;
    return Math.ceil(n*1.1+(text.length-n)/3.5);
}
export async function monitored(model,parts,options,send){
    const s=getSettings(), kind=options.kind||'其他', batch=options.batch||{};
    const chunks=Object.entries(parts).map(([label,value])=>[label,String(value||'')]);
    const sizes=chunks.map(([k,v])=>k+' '+v.length).join(' · ')+(options.detail?'（'+options.detail+'）':'');
    const input=chunks.reduce((n,[,v])=>n+estimate(v),0)+8;
    const running=(batch.used||0)+input;
    const chat=String(SillyTavern.getContext().chatId);
    const count=Math.max(1,Math.min(200,Number(s.guardWindow)||30));
    const history=usageLog().filter(r=>r.chat===chat&&r.model===model&&r.kind===kind&&r.status==='完成'&&!r.exception)
        .slice(0,count).map(r=>r.input).sort((a,b)=>a-b);
    const median=history[Math.floor(history.length/2)];
    const capacity=s.apiContextLimit>0&&input+(options.maxTokens||0)>s.apiContextLimit;
    const reasons=[];
    if(capacity)reasons.push('预计超出模型容量（含预留输出），请缩小选材或调整容量');
    if(s.apiGuard!==false){
        if(s.guardAbsolute>0&&input>s.guardAbsolute)reasons.push('单次超过 '+s.guardAbsolute);
        if(s.guardBatch>0&&running>s.guardBatch)reasons.push('本批累计超过 '+s.guardBatch);
        if(history.length>=Math.min(3,count)&&s.guardRatio>0&&input>=s.guardMinimum&&input>median*s.guardRatio)
            reasons.push('近 '+history.length+' 次中位数 '+median+'，本次约 '+(input/median).toFixed(1)+' 倍');
    }
    batch.id??=++counter;
    const row={chat,kind,model,input,sizes,running,requestId:options.requestId,status:'暂缓',at:Date.now(),batch:batch.id,exception:reasons.join('，')};
    if(s.apiMonitor!==false||s.apiGuard!==false){
        records.unshift(row);records.length=Math.min(records.length,Math.max(count*8,100));
    }
    if(reasons.length){
        const msg=kind+' · 预计输入 '+input+' tokens · 本批 '+running+'\n字符数 '+sizes+'\n'+row.exception;
        if(capacity||!globalThis.confirm?.(msg+'\n确定仅允许本次，取消暂缓并重新选材。')){
            throw Object.assign(Error('未发送。'+msg),{blocked:true});
        }
    }
    options.verify?.();
    batch.used=running;
    row.status='发送中';
    try{
        const value=await send(data=>{
            row.actualIn=data?.usage?.prompt_tokens??data?.usage?.input_tokens;
            row.actualOut=data?.usage?.completion_tokens??data?.usage?.output_tokens;
        });
        row.status='完成';
        return value;
    }catch(error){row.status='请求失败';throw error;}
}
