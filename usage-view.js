import { usageReport } from './usage-report.js';

// Pure DOM presentation shared by the extension and Studio's offline report reader.
export function usageView(root,rows,{local=false,onReview,prices}={}){
    const stats=usageReport;
    const n=stats.number,s=stats.summarize(rows);
    const add=(parent,tag,text,cls)=>{
        const el=document.createElement(tag);
        if(text!=null)el.textContent=text;
        if(cls)el.className=cls;
        parent.append(el);
        return el;
    };
    const expandable=(parent,text)=>{
        const el=add(parent,'details');add(el,'summary',text);return el;
    };
    const panel=add(root,'div',null,'bb-meter');
    add(panel,'style',`
    .bb-meter{line-height:1.55;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
    .bb-meter .meter-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,9em),1fr));gap:.5em;margin:.75em 0}
    .bb-meter .meter-grid>div{border:1px solid #8698ab66;border-radius:.7em;padding:.55em .8em;background:#849bb810}
    .bb-meter .meter-grid strong{font-size:1.16em;display:block}
    .bb-meter .meter-bar{display:block;height:.38em;border-radius:1em;background:#37a393;margin:.25em 0 .65em}
    .bb-meter summary{cursor:pointer;padding:.35em 0}
    .bb-meter .meter-alert{border-left:.23em solid #cc873b;padding-left:.6em}
    .bb-meter .meter-row{padding:.65em 0;border-top:1px solid #8393a444}
    .bb-meter .meter-row p{margin:.25em 0}
    .bb-meter small{opacity:.86}
    @media(max-width:480px){.bb-meter .meter-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
    `);
    if(!rows.length){add(panel,'p','当前范围暂无记录。可调整时段或筛选条件。');return;}
    const grid=add(panel,'div',null,'meter-grid');
    for(const [label,value] of [['已发送 / 暂缓',s.sent+' / '+s.held],['实报输入',s.input.label],['实报输出',s.output.label],
        ['单次最大输出',n(s.peak)],['预计输入合计',n(s.estimated)],['异常 / 失败',s.unusual+' / '+s.failed],
        ['新增 / 更新',s.added+' / '+s.updated],['待审核条目',s.pending]]){
        const tile=add(grid,'div');add(tile,'small',label);add(tile,'strong',value);
    }
    if(prices)add(panel,'p',prices);
    add(panel,'small','单位为 tokens。未知用量不计入合计，暂缓不计发送。异常包含失败，新增与更新只统计已关联的提取和整理操作。');
    const ordered=[...rows].sort((a,b)=>b.at-a.at);
    const kinds=[...stats.group(ordered,'kind')].map(([kind,list])=>[kind,stats.summarize(list)]);
    kinds.sort((a,b)=>(b[1].output.total||0)-(a[1].output.total||0));
    const byKind=expandable(panel,'按用途核对 · '+kinds.length+' 类');
    byKind.open=true;
    for(const [kind,v] of kinds){
        add(byKind,'div',kind+' · '+v.sent+' 次发送 · 实报输入 '+v.input.label+' / 输出 '+v.output.label);
        if(v.output.total)add(byKind,'span',null,'meter-bar').style.width=(v.output.total/s.output.total*100)+'%';
    }
    if(s.output.total)add(byKind,'small','条形长度表示该用途占已知输出的比例。');
    const batches=[...stats.group(ordered,'batch').values()];
    const days=stats.group(ordered.map(r=>({...r,day:stats.date(r.at)})),'day');
    if(days.size>1){
        const history=expandable(panel,'按本地日期核对 · '+days.size+' 天');
        for(const [day,list] of days){
            const v=stats.summarize(list);
            add(history,'p',day+' · '+v.sent+' 次 · 输入 '+v.input.label+' / 输出 '+v.output.label+' · 峰值 '+n(v.peak));
        }
    }
    add(panel,'h4','请求明细 · '+batches.length+' 批');
    const list=add(panel,'div'),more=add(panel,'button','查看更多批次','menu_button');
    more.type='button';
    let index=0;
    function next(){
        const end=Math.min(index+30,batches.length);
        while(index<end){
            const batch=batches[index++],v=stats.summarize(batch);
            const stamp=new Date(batch[0].at).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
            const box=expandable(list,stamp+' · '+[...new Set(batch.map(r=>r.kind))].join(' / ')+' · '+v.sent+' 次发送'+
                (v.held?' · 暂缓 '+v.held:'')+' · 输出 '+v.output.label+' · 峰值 '+n(v.peak));
            if(v.unusual)box.classList.add('meter-alert');
            box.ontoggle=()=>{
                if(!box.open||box.childElementCount>1)return;
                for(const r of batch){
                    const item=add(box,'div',null,'meter-row');
                    const flags=[r.parallel?'并行':'',r.retry?'重试':'',r.repaired?'本地重解析 × '+r.repaired:''].filter(Boolean);
                    const prefix=local&&r.floors?.length?'第 '+r.floors.join('、')+' 楼 · ':'';
                    add(item,'strong',prefix+[r.kind,...flags,r.status,r.outcome].filter(Boolean).join(' · '));
                    add(item,'p',new Date(r.at).toLocaleString('zh-CN')+(r.duration!=null?' · '+r.duration+' ms':''));
                    if(local)add(item,'p',r.route+' · '+r.model+' · 聊天 '+(r.chat||'未指定')+' · 存档 '+r.slot);
                    add(item,'p','预计输入 '+n(r.input)+(r.limit?' · 输出上限 '+n(r.limit):'')+
                        (r.status==='暂缓'?' · 未发送':' · 实报输入 '+n(r.actualIn)+' / 输出 '+n(r.actualOut)));
                    if(r.estimateOut!=null)add(item,'small','可见文本估算输出 '+n(r.estimateOut)+'，未并入实报。');
                    if(r.cached!=null||r.reasoning!=null)add(item,'p','缓存 '+n(r.cached)+' · 推理 '+n(r.reasoning)+'（仅列明细，不重复累加）');
                    if(r.outcome)add(item,'p','新增 '+(r.added||0)+' · 更新 '+(r.updated||0)+' · 待审 '+(r.pending||0)+' · 保留 '+(r.kept||0));
                    if(local){
                        add(item,'p','输入构成（字符） '+r.sizes);
                        add(item,'small','请求 '+r.requestId+' · 批次 '+r.batch+(r.version?' · 来源版本 '+r.version:'')+(r.finish?' · 结束 '+r.finish:''));
                        if(r.exception)add(item,'p',r.exception,'meter-alert');
                        if(onReview&&r.floors?.length&&r.kind!=='向量'&&(r.pending||stats.failed(r))&&r.status!=='暂缓'){
                            const b=add(item,'button','查看本档提取待办','menu_button');
                            b.type='button';b.onclick=()=>onReview(r);
                        }
                    }else if(r.alert)add(item,'p','有用量提醒','meter-alert');
                }
            };
        }
        more.hidden=index===batches.length;
        more.style.display=more.hidden?'none':'';
    }
    more.onclick=next;
    next();
}
