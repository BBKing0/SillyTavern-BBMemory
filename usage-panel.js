import { getSettings } from './memory-store.js';
import { usageHistory, usageScope, clearUsage, matchesScope, estimateCost } from './usage-history.js';
import { usageReport } from './usage-report.js';
import { usageView } from './usage-view.js';

export function priceEditor(root,make,section){
    const box=section(root,'模型单价 · 可选');
    make(box,'p','每百万 tokens 单价。模型名需与消耗明细一致，主接口使用「主 API」。按实报输入输出估算，不单独折算缓存或推理折扣。更改单价会重新估算历史。');
    const list=make(box,'div'),add=make(box,'button','添加模型','menu_button');
    const fields={model:'模型名',currency:'币种代码',input:'输入单价',output:'输出单价'};
    function append(price={}){
        const row=make(list,'fieldset');
        row.style.cssText='min-width:0;border:1px solid #8797aa70;border-radius:.45em;margin:.6em 0';
        for(const [k,v] of Object.entries(fields)){
            const input=make(make(row,'label',v),'input',null,'text_pole');
            input.name=k;input.required=true;
            if(k==='input'||k==='output')Object.assign(input,{type:'number',min:0,max:1e9,step:'any'});
            input.value=price[k]??'';
            if(k==='currency')input.placeholder='如 CNY';
        }
        make(row,'button','移除','menu_button').onclick=()=>row.remove();
    }
    const saved=getSettings().usagePrices;
    if(Array.isArray(saved))for(const price of saved)if(price)append(price);
    add.onclick=()=>append();
    return ()=>{
        const prices=[];
        for(const row of list.children){
            const price={};
            for(const input of row.querySelectorAll('input')){
                if(!input.checkValidity()||!input.value.trim())throw Error('请补全模型、币种和非负单价');
                price[input.name]=input.type==='number'?input.valueAsNumber:input.value.trim();
            }
            price.currency=price.currency.toUpperCase();
            if(!/^[A-Z]{3}$/.test(price.currency)||prices.some(r=>r.model===price.model))throw Error('币种请填三个英文字母，模型名不能重复');
            prices.push(price);
        }
        return prices;
    };
}

export async function showUsage({body,button,make,verify,review}){
    const s=getSettings();
    make(body,'h3','消耗中心');
    make(body,'p','仅统计本机 BB-Memory 已接入的请求。主 API 可能额外拼接上下文。当前记忆预算 '+s.tokenBudget+' · 单次输入保护 '+(s.apiGuard&&s.guardAbsolute||'关'));
    const filters=make(body,'div');
    make(body,'style','#bb-control .meter-filter{max-width:100%;min-width:0;flex-wrap:wrap} #bb-control .meter-filter input,#bb-control .meter-filter select{font:inherit;max-width:100%;width:auto;min-width:0}');
    let all=await usageHistory();
    verify();
    const current=usageScope();
    if(!s.apiMonitor)make(body,'p','新请求统计已关闭。仍可查看和清理已保存的历史。');
    function select(label,items){
        const el=make(make(filters,'label',label,'meter-filter'),'select',null,'text_pole');
        for(const [key,name] of items)make(el,'option',name).value=key;
        el.onchange=draw;return el;
    }
    const scope=select('范围',[['slot','当前聊天的当前存档'],['chat','当前聊天全部存档'],['account','本机当前账号']]);
    const period=select('时段',[['today','今天'],['all','全部保留期'],['range','自选时段']]);
    const times=make(filters,'div');times.hidden=true;
    const stamp=at=>{const d=new Date(at);return new Date(at-d.getTimezoneOffset()*60000).toISOString().slice(0,16);};
    const makeTime=(name,value)=>{
        const el=make(make(times,'label',name,'meter-filter'),'input',null,'text_pole');
        el.type='datetime-local';el.value=value;el.onchange=draw;return el;
    };
    const start=makeTime('起',usageReport.date(Date.now())+'T00:00'),end=makeTime('止',stamp(Date.now()));
    const kinds=select('用途',[['','全部'],...usageReport.purposes.map(k=>[k,k])]);
    const status=select('查看',[['all','全部状态'],['alert','有提醒或失败'],['failed','失败或待修复'],['pending','待审核'],['held','未发送']]);
    const tools=make(body,'div'),result=make(body,'div');
    let selected=[];
    const refresh=async()=>{all=await usageHistory();verify();draw();};
    button(tools,'刷新统计',refresh,false);
    const download=button(tools,'导出脱敏报告',()=>{
        if(!confirm('导出所选 '+selected.length+' 条记录？含分钟时间、匿名批次、用途、用量、异常与处理数量。无楼层、模型名、正文、账号或地址。'))return '已取消';
        const data=usageReport.pack(selected);
        const link=document.createElement('a');
        link.href=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:'application/json'}));
        link.download='bb-usage-'+usageReport.date(Date.now())+'.json';
        link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
        return '已导出 '+selected.length+' 条，可在 Studio 打开消耗报告';
    },false);
    const clear=button(tools,'清除筛选结果',async()=>{
        const ids=new Set(selected.map(r=>r.requestId));
        if(!confirm('只清除筛选出的 '+ids.size+' 条消耗记录？无法撤销，待办与记忆不受影响。清除会改变今日预算统计。'))return '已取消';
        await clearUsage(ids);await refresh();
        return '已清除 '+ids.size+' 条统计';
    },false);
    function draw(){
        times.hidden=period.value!=='range';
        result.replaceChildren();
        const from=Date.parse(start.value),to=Date.parse(end.value);
        if(!times.hidden&&(!Number.isFinite(from)||!Number.isFinite(to)||to<from)){
            selected=[];clear.disabled=download.disabled=true;make(result,'p','请检查起止时段。');return;
        }
        const today=usageReport.date(Date.now());
        selected=all.filter(r=>matchesScope(r,current,scope.value)
            &&(period.value==='all'||(period.value==='today'?usageReport.date(r.at)===today:r.at>=from&&r.at<to+60000))
            &&(!kinds.value||r.kind===kinds.value)
            &&({all:true,alert:usageReport.unusual(r),failed:usageReport.failed(r),pending:r.pending>0,held:r.status==='暂缓'})[status.value]);
        clear.disabled=download.disabled=!selected.length;
        const {totals,missing}=estimateCost(selected,s.usagePrices);
        const prices=totals.size?'已知部分估费 '+[...totals].map(([c,n])=>c+' '+Number(n.toPrecision(6))).join(' / ')+(missing?'，另有 '+missing+' 次缺用量或单价':'')
            :'未估费。可在「设置」填写模型单价，实报缺失时不估费。';
        usageView(result,selected,{local:true,prices,onReview:r=>{
            if(!matchesScope(r,usageScope()))return globalThis.bbMemoryShowToast?.('请先切换至对应聊天及存档','warning');
            review(r.requestId);
        }});
    }
    draw();
}
