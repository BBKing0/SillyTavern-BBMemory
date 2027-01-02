import { getSettings, updateSettings } from './memory-store.js';
import { getUserLocalForage } from './user-storage.js';
import { usageLog } from './api-monitor.js';
import { priceEditor, showUsage } from './usage-panel.js';
import { usageHistory, noteUsage } from './usage-history.js';
import { inbox, resolveSuggestion, proposedChanges, undoSuggestion } from './extraction-review.js';
import { verifyExtractionOrigin, reviewPendingExtractionUpdates } from './extraction-updates.js';
import { changeQueue, storeIssue, removeIssue, watchSource, sourceVersion } from './extraction-safety.js';
import { editManual, readLibrary, recoverCommit, undoLibrary } from './library-ops.js';
import { groups, contentKeys, isProtected, rowsOf, same } from './protection.js';
import { CORRECTION_FIELDS } from './memory-correction.js';

const labels={npc:'人物',items:'物品',milestones:'里程碑',memories:'记忆',timeline:'时间线',map:'地图',clueBoard:'线索',realtime:'实时与日程'};
const size=value=>value==null?0:new Blob([JSON.stringify(value)]).size;
const bytes=n=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KiB':(n/1048576).toFixed(2)+' MiB';
const make=(root,tag,text,cls)=>{
    const el=document.createElement(tag);
    if(text!=null)el.textContent=text;
    if(cls)el.className=cls;
    root.append(el);
    return el;
};
function check(root,title,value){
    const label=make(root,'label',title);
    const input=make(label,'input');input.type='checkbox';input.checked=!!value;
    label.prepend(input);
    return input;
}
function section(root,title){
    const box=make(root,'details');make(box,'summary',title);return box;
}
const titleOf=r=>r.title||r.name||r.event||r.text||r.label||r.id;
export async function openControlPanel(chat,tab,review,focusId){
    document.querySelector('#bb-control')?.remove();
    const dialog=make(document.body,'dialog');dialog.id='bb-control';
    make(dialog,'style',`
    #bb-control{background:var(--SmartThemeBlurTintColor,#24252b);color:var(--SmartThemeBodyColor,#eee);border:1px solid #8887;border-radius:1em;width:min(94vw,48rem);height:min(85dvh,48rem);padding:1em;text-align:left;overflow-wrap:anywhere;backdrop-filter:blur(24px)}
    #bb-control[open]{display:flex;flex-direction:column;gap:.6em} #bb-control::backdrop{background:#0008}
    #bb-control nav{display:flex;gap:.35em;flex-wrap:wrap} #bb-control button{display:inline-flex;align-items:center;width:auto;font-size:.94em;margin:.2em}
    #bb-control button.active{border-color:currentColor} #bb-control main{overflow:auto;flex:1} #bb-control details{border-top:1px solid #8886;padding:.6em}
    #bb-control summary{cursor:pointer} #bb-control label{display:inline-flex;align-items:center;gap:.25em;margin:.4em;flex-wrap:wrap}
    #bb-control input[type=number]{width:7em} #bb-control textarea{min-height:9em;width:100%} #bb-control p{white-space:pre-wrap;margin:.55em 0}
    #bb-control pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:32dvh;overflow:auto;font-size:.9em}
    #bb-control textarea{box-sizing:border-box;width:100%;min-height:4em;resize:vertical}
    #bb-control .bb-inbox-card label{display:block;margin:.5em 0}
    #bb-control .bb-inbox-card[open]{border:1px solid #869cbb88;border-radius:.6em;margin:.5em 0}
    #bb-control .bb-inbox-reason{background:#d79b281f;padding:.5em;border-left:.2em solid #d79b28}
    #bb-control summary{overflow-wrap:anywhere}
    #bb-control output{font-size:.9em;max-height:5em;overflow:auto} #bb-control input[type=search]{width:100%}`);
    const nav=make(dialog,'nav'),status=make(dialog,'output'),body=make(dialog,'main');
    status.setAttribute('aria-live','polite');
    dialog.onclose=()=>dialog.remove();
    dialog.showModal();
    const verify=chat?watchSource(chat):()=>{throw Error('请先进入聊天');};
    let busy=false;
    function button(root,label,fn,refresh=true){
        const el=make(root,'button',label,'menu_button');
        el.onclick=async()=>{
            if(busy)return;
            busy=true;el.disabled=true;status.textContent='正在处理…';
            try{
                if(chat)verify();
                const result=await fn();
                if(refresh&&dialog.open)await render();
                status.textContent=result||'已完成';
            }catch(e){status.textContent=e.message||String(e);}
            finally{el.disabled=false;busy=false;}
        };
        return el;
    }
    const tabs={'提取待办':tasks,'人工核验':locks,'消耗':usage,'存储空间':storage,'设置':settings};
    const links=Object.keys(tabs).map(name=>button(nav,name,()=>{tab=name;}));
    const close=make(nav,'button','关闭','menu_button');close.onclick=()=>dialog.close();
    async function render(){
        links.forEach(a=>a.classList.toggle('active',a.textContent===tab));
        body.replaceChildren();
        if(tab!=='设置')verify();
        await tabs[tab]();
    }
    function settings(){
        const s=getSettings(),inputs={};
        for(const [k,label] of Object.entries({autoLockEdits:'手动编辑后保护改动字段',apiMonitor:'记录本机消耗历史',apiGuard:'启用异常用量保护'}))
            inputs[k]=check(body,label,s[k]);
        make(body,'p','记录本机用量不增加模型调用。关闭后停止保存新统计，异常保护可继续使用本页计数。今日预算需要开启记录。');
        const limits=section(body,'输出上限与预算保护');
        limits.open=true;
        make(limits,'p','发送前检查预计输入和模型容量。输出上限随请求发送，0 沿用原设置。已有更低上限时取较低值。主 API 是否采用上限由酒馆与模型决定。');
        const storage=section(body,'统计保留与待办原文');
        make(storage,'p','按本地日期清理过期统计。待办原文只提醒，不自动删除。清理后无法恢复原始输出。');
        function numeric(host,k,label,min=0,max=10000000){
            const el=make(make(host,'label',label),'input',null,'text_pole');
            Object.assign(el,{type:'number',min,max,value:s[k]});inputs[k]=el;
        }
        for(const [k,label] of Object.entries({extractOutputLimit:'主提取和初始化',realtimeOutputLimit:'实时与日程',curationOutputLimit:'整理与时间线组织',summaryOutputLimit:'剧情总结与传记'}))numeric(limits,k,label);
        make(limits,'p','今日预算按本机当前账号计算，使用实报或可用估算。未知输出不计。超过时发送前询问。0 关闭。');
        numeric(limits,'usageDailyBudget','今日 tokens 提醒预算',0,10000000000);
        make(limits,'p','以下为返回后的实报输出提醒。超出时提取结果留待核对，已发生的费用无法撤回。0 关闭。');
        numeric(limits,'guardOutput','单次输出提醒');
        numeric(limits,'guardOutputRatio','相对近期输出中位数倍数');
        numeric(storage,'usageDays','历史保留天数',1,3650);
        numeric(storage,'reviewReminderDays','待办原文清理提醒天数（0 关闭）',0,3650);
        const getPrices=priceEditor(body,make,section);
        make(body,'h4','输入保护与常规设置');
        for(const [k,label] of Object.entries({backupTimeoutSeconds:'酒馆保存超时秒数（1–600）',shortReplyChars:'短回复提醒（字符）',longEmptyChars:'长文无新增提醒（字符）',guardAbsolute:'单次输入',guardBatch:'整批输入',guardRatio:'相对中位数倍率',guardMinimum:'倍率报警最低输入',guardWindow:'历史样本数（1–200）',apiContextLimit:'模型容量含预留输出（未知填 0）'})){
            const input=make(make(body,'label',label),'input',null,'text_pole');
            Object.assign(input,{type:'number',min:['backupTimeoutSeconds','guardWindow'].includes(k)?1:0,max:k==='guardWindow'?200:k==='backupTimeoutSeconds'?600:10000000,value:s[k]});
            inputs[k]=input;
        }
        make(body,'br');
        button(body,'保存设置',async()=>{
            const patch={usagePrices:getPrices()};
            for(const [k,v] of Object.entries(inputs)){
                if(v.type==='number'&&(!v.value||!v.checkValidity()))throw Error('请检查 '+v.parentElement.textContent);
                patch[k]=v.type==='number'?v.valueAsNumber:v.checked;
            }
            if(patch.usageDays<s.usageDays&&!confirm('缩短期限将清除过期消耗统计，待办不受影响。确认保存？'))return '已取消';
            updateSettings(patch);
            if(patch.apiMonitor)await usageHistory();
            return '已保存设置';
        });
    }
    function usage(){
        return showUsage({body,button,make,verify,review:id=>{
            focusId=id;tab='提取待办';
            void render().catch(e=>{status.textContent=e.message;});
        }});
    }
    async function storage(){
        const lf=getUserLocalForage(),library=await readLibrary(chat);
        let total=0,rollback=0;
        for(const k of groups){
            const v=library[k],rows=rowsOf(k,v),n=size(v);
            total+=n;for(const r of rows)rollback+=size(r._bbmemSourceRollback);
            make(body,'p',labels[k]+' · '+rows.length+' 项 · '+bytes(n));
        }
        make(body,'p','当前库 '+bytes(total)+'（内含回滚约 '+bytes(rollback)+'） · 聊天备份上限 '+getSettings().chatMetadataBackupMaxKb+' KiB');
        const totals={'共享向量（本账号）':0,'槽副本（本账号）':0,'撤销':0,'待办与草稿':0,'未完成写入':0};
        let pending=false;
        for(const key of await lf.keys()){
            const label=key.startsWith('bb_vec_bank_')?'共享向量（本账号）':key.startsWith('bb_memory_slot_')?'槽副本（本账号）':
                ['bb_curate_undo_','bb_rt_settle_undo_','bb_library_undo_','bb_review_undo_'].some(p=>key===p+chat)?'撤销':
                ['bb_review_queue_chat_','bb_extraction_update_drafts_chat_','bb_joint_summary_draft_chat_'].some(p=>key===p+chat)||
                ['','_tags','_merge'].some(s=>key==='bb_timeline_organization_draft_chat_'+chat+s)?'待办与草稿':
                key==='bb_library_pending_'+chat?'未完成写入':null;
            if(label)totals[label]+=size(await lf.getItem(key));
            if(label==='未完成写入')pending=true;
        }
        for(const [label,n] of Object.entries(totals))make(body,'p',label+' · '+bytes(n));
        make(body,'p','按 JSON 的 UTF-8 字节估算。向量单列，清理不涉及向量和正文。');
        if(pending)button(body,'恢复中断前的数据',async()=>{if(!confirm('确定恢复上次未完成写入前的数据？'))return '已取消';await recoverCommit(chat);});
        const key='bb_library_undo_'+chat, undo=await lf.getItem(key);
        if(undo){
            button(body,'撤销最近导入',async()=>{if(!confirm('确定撤销最近一次整库或 Studio 导入？'))return '已取消';await undoLibrary(chat);return '已撤销，请刷新管理器';});
            button(body,'清理导入撤销副本 · '+bytes(size(undo)),async()=>{
                if(!confirm('释放约 '+bytes(size(undo))+'，此后无法撤销最近导入。确认删除副本？'))return '已取消';
                if(!same(await lf.getItem(key),undo))throw Error('副本已变化，请刷新');
                await lf.removeItem(key);
            });
        }
    }
    async function tasks(){
        const q=await inbox(chat);
        verify();
        make(body,'p','新增待审 '+q.candidates.length+' · 变更待审 '+q.updates+' · 保护或异常建议 '+q.suggestions.length+' · 待修复 '+q.issues.length);
        const days=getSettings().reviewReminderDays;
        const due=days&&[...q.suggestions,...q.issues].filter(r=>(r.createdAt||r.at)<Date.now()-days*86400000).length;
        if(due)make(body,'p',due+' 项待办已保留至少 '+days+' 天。请先核对，清理原文后无法恢复。','bb-inbox-reason');
        if(q.undo)button(body,'撤销上次建议写入',async()=>{
            if(!confirm('撤销最近一次人工采纳或另存的记忆？'))return '已取消';
            await undoSuggestion(chat,q.undo);return '已撤销上次建议写入';
        });
        if(q.updates)button(body,'审核已有条目变更',async()=>{
            dialog.close();
            try{const r=await reviewPendingExtractionUpdates(chat);globalThis.bbMemoryShowToast?.(r.summary,'info');}
            catch(e){globalThis.bbMemoryShowToast?.(e.message,'error');}
        },false);
        if(q.candidates.length)button(body,'审核新增候选',()=>{dialog.close();review(chat,q.candidates);},false);
        for(const i of q.issues){
            const names={manual:'手动提取',main:'主提取',rt:'实时与日程',schedule:'日程',details:'实时细节'};
            const box=section(body,(i.floor==null?'':'第 '+i.floor+' 楼 · ')+names[i.part]+' · '+i.reason);
            const clear=()=>removeIssue(chat,i.version,i.part);
            const current=()=>sourceVersion(chat,i.origin?.floors||[i.user,i.floor])===i.version;
            if(focusId&&(i.requestId||i.origin?.requestId)===focusId)box.open=true;
            make(section(box,'原始回复'),'pre',i.raw||'未收到或旧版未保存原文');
            if(i.raw)button(box,'清除这份原始回复',async()=>{
                if(!confirm('清除后需自行粘贴 JSON 或重新请求。保留待办记录，继续清除？'))return '已取消';
                await changeQueue(chat,data=>{
                    const record=data.issues.find(r=>r.part===i.part&&r.version===i.version&&r.raw===i.raw);
                    if(!record)throw Error('记录已变，请刷新');
                    record.raw='';
                },verify);
                return '已清理原始回复';
            });
            if(i.temporary)make(box,'p','本机存储写入失败，此记录暂存于页面，刷新前请复制回复。');
            if(!current()){
                button(box,'来源已变化，移除此记录',async()=>{await clear();});continue;
            }
            const input=make(box,'textarea',null,'text_pole');
            input.placeholder='可粘贴完整 JSON 在本地校验并接收';input.value=i.raw;
            const run=async repair=>{
                if(!current())throw Error('来源已变，请刷新');
                if(i.part==='manual'){
                    verifyExtractionOrigin(chat,i.origin);
                    const {extractFromContext}=await import('./auto-generator.js');
                    const r=await extractFromContext(chat,'',{mode:i.mode,sourceInfo:i.sourceInfo,
                        floors:i.origin.floors,sourceFloors:i.origin.floors,floor:i.floor,repair,originalRequestId:i.origin.requestId});
                    if(r.failed)throw Error(r.error);
                    if(i.mode==='switch'){
                        const {markExchangeExtracted}=await import('./message-state.js');
                        await markExchangeExtracted(i.origin.floors[0],i.floor,i.sourceInfo.sourceExchange,i.origin.floors.slice(1,-1));
                    }
                    await clear();
                }else if(i.part==='main'){
                    const {reextractFloor}=await import('./auto-generator.js');
                    await reextractFloor(chat,i.floor,{repair,confirmRetry:repair==null,originalRequestId:repair!=null?i.requestId:undefined});
                }else{
                    const {extractRealtimeDetails}=await import('./realtime-memory.js');
                    const exchange={aiIndex:i.floor,aiMessage:SillyTavern.getContext().chat[i.floor].mes,hash:i.hash,version:i.version};
                    const result=await extractRealtimeDetails(chat,exchange,
                        {settings:getSettings(),verify:watchSource(chat,[i.user,i.floor]),only:i.part,repair,confirmRetry:repair==null,originalRequestId:repair!=null?i.requestId:undefined});
                    if(result.error&&repair==null&&result.raw){
                        verify();
                        if(!current())throw Error('来源已变，请刷新');
                        await storeIssue(chat,{...i,raw:result.raw,at:Date.now(),reason:result.error,requestId:exchange.rtRequestId},watchSource(chat,[i.user,i.floor]));
                    }
                    if(result.error||!result.ok)throw Error(result.error||result.reason||'未启用');
                    await clear();
                }
                return '本项已完成';
            };
            button(box,'校验并接收',()=>run(input.value));
            if(getSettings().embeddingEnabled)make(box,'small','本地校验不重发提取，保存时可能调用向量接口。');
            if(i.part!=='manual')button(box,'重新请求本项',async()=>{
                try{return await run(undefined);}
                catch(error){
                    // A failed retry may have supplied a new partial reply and a new request ID.
                    if(dialog.open&&current())await render();
                    throw error;
                }
            });
            else make(box,'p','如需重新调用模型，请在原楼层范围重新手动提取。');
            button(box,'跳过',async()=>{
                if(!current())throw Error('来源已变，请刷新');
                if(!confirm('跳过本项，不再重试？'))return '已取消';
                if(i.part==='main'||i.mode==='switch'){
                    const {markExchangeMetaSkipped}=await import('./message-state.js');
                    await markExchangeMetaSkipped(i.user??i.origin?.floors[0],i.floor,i.hash??i.sourceInfo?.sourceExchange,'manual',i.origin?.floors.slice(1,-1));
                }
                await clear();
                await noteUsage(i.requestId||i.origin?.requestId,{outcome:'已跳过'});
            });
        }
        for(const item of q.suggestions){
            const {op,base,id,origin,raw,reason}=item;
            const floors=origin?.floors||[];
            const title=titleOf(base)||'目标待核对';
            const box=section(body,(floors.length?'第 '+floors.join('、')+' 楼':'提取建议')+' · '+title+
                (base.memoryTier==='eternal'?' · 永恒':'')+' · '+({rewrite:'改写',merge:'合并',delete:'删除'}[op.op]||'待修正'));
            box.className='bb-inbox-card';
            make(box,'p',reason||'与人工保护内容冲突','bb-inbox-reason');
            make(box,'p','模型依据　'+(raw?.reason||op.reason||'未提供'));
            const show=(label,text)=>make(section(box,label),'pre',text||'未保存原文');
            let stale=false;
            if(floors.length){
                try{
                    verifyExtractionOrigin(chat,origin);
                    show('查看来源楼层',floors.map(f=>'第 '+f+' 楼\n'+(SillyTavern.getContext().chat[f]?.mes||'未找到')).join('\n\n'));
                }catch{stale=true;make(box,'p','来源已变化，仅可核对或移除。');}
            }
            const values=proposedChanges(item),fields=Object.keys(values);
            const edits={};
            for(const field of fields){
                const format=v=>typeof v==='string'?v:JSON.stringify(v,null,2);
                make(box,'strong',CORRECTION_FIELDS[field]||field);
                make(box,'p','原文　'+(format(base[field])??'（未填写）'));
                const input=make(make(box,'label','建议　'),'textarea',null,'text_pole');
                input.value=format(values[field]);
                input.readOnly=typeof values[field]!=='string';
                edits[field]=input;
            }
            if(!fields.length&&item.targets?.length)show('核对关联目标',JSON.stringify(item.targets,null,2));
            if(op.keepId)make(box,'p','校验后的合并保留方　'+op.keepId);
            show('模型原始操作',JSON.stringify(raw??op,null,2));
            show('查看同次完整输出',q.outputs[origin?.requestId]);
            if(q.outputs[origin?.requestId])button(box,'清理同次完整输出',async()=>{
                if(!confirm('同一请求的所有建议都将不再显示完整回复。保留各项操作及修改依据，确认清理？'))return '已取消';
                await changeQueue(chat,data=>{if(data.outputs)delete data.outputs[origin.requestId];},verify);
                return '已清理完整输出';
            });
            const usage=getSettings().apiMonitor&&origin?.requestId&&usageLog().find(r=>r.chat===String(chat)&&r.requestId===origin.requestId);
            if(usage)make(box,'p','本次提取 · 预计输入 '+usage.input+' · 实报输入 / 输出 '+(usage.actualIn??'未知')+' / '+(usage.actualOut??'未知')+' tokens');
            else make(box,'small','当前会话没有可关联的请求统计。');
            make(box,'br');
            button(box,'保留原文',()=>resolveSuggestion(chat,id,'dismiss'));
            if(stale)continue;
            button(box,'另存为新记忆',()=>{
                const content=prompt('确认要另存的正文。原条目保持不变。',edits.content?.value||values.summary||values.event||JSON.stringify(raw?.result||values));
                return content?.trim()?resolveSuggestion(chat,id,'save',content):'已取消';
            });
            if(fields.length)button(box,'确认覆盖',()=>{
                const patch=Object.fromEntries(fields.map(k=>[k,edits[k].readOnly?values[k]:edits[k].value]));
                if(!confirm('确认用以下内容覆盖「'+title+'」？原等级和保护保持不变。\n'+JSON.stringify(patch,null,2)))return '已取消';
                return resolveSuggestion(chat,id,'apply',patch);
            });
            const fix=section(box,'修正操作或重新指定目标');
            make(fix,'p','可在人工核验页查找条目 ID。修正后须再次审核。受保护的删除和合并需先在管理器处理保护。');
            const input=make(fix,'textarea',null,'text_pole');
            input.rows=7;input.value=JSON.stringify(raw??op,null,2);
            button(fix,'重新校验操作',()=>resolveSuggestion(chat,id,'repair',JSON.parse(input.value)));
            if(focusId&&origin?.requestId===focusId)box.open=true;
        }
        if(!q.total)make(body,'p','当前存档没有待处理的提取结果。');
        if(focusId)body.querySelector('details[open]')?.scrollIntoView({block:'nearest'});
    }
    async function locks(){
        const data=await readLibrary(chat);
        const rows=groups.flatMap(k=>rowsOf(k,data[k]).map(row=>({k,row})));
        const search=make(body,'input',null,'text_pole');search.type='search';search.placeholder='搜索正文、名称、分类或 ID';
        const only=check(body,'只看已锁定',false);
        make(body,'p','修改字段默认自动保护。时间相关字段联动保护。解除整条锁后，已勾选的字段仍受保护。');
        const list=make(body,'div');
        function draw(limit=40){
            list.replaceChildren();
            const matches=rows.filter(({k,row})=>(!only.checked||isProtected(row))&&(labels[k]+row.id+
                contentKeys(row).map(key=>JSON.stringify(row[key])).join(' ')).toLowerCase().includes(search.value.trim().toLowerCase()));
            make(list,'p','共 '+matches.length+' 项');
            for(const {k,row} of matches.slice(0,limit)){
                const lock=row.manualLock||{};
                const box=section(list,labels[k]+' · '+(isProtected(row)?'🔒 ':'')+String(titleOf(row)).slice(0,100));
                box.ontoggle=()=>{
                    if(!box.open||box.childElementCount>1)return;
                    make(box,'p','ID　'+row.id);
                    const all=check(box,'整条锁定',lock.all);
                    make(box,'br');
                    const fields=contentKeys(row).map(key=>[key,check(box,(CORRECTION_FIELDS[key]||key)+' · '+String(JSON.stringify(row[key])).slice(0,60),lock.fields?.includes(key))]);
                    const children=[],patch={};
                    for(const key of ['entries','edges']){
                        if(!Array.isArray(row[key]))continue;
                        const entries=structuredClone(row[key]);
                        for(const child of entries){
                            const id=child._bbNodeId||child.id||child.toId||('node-'+Date.now()+'-'+Math.random());
                            const prior=lock.children?.find(c=>c.key===key&&c.id===id);
                            const sub=section(box,'子项 · '+String(child.text||child.name||child.toId||JSON.stringify(child)).slice(0,80));
                            const full=check(sub,'保护整个子项',prior&&!prior.fields.length);
                            const parts=contentKeys(child).map(f=>[f,check(sub,CORRECTION_FIELDS[f]||f,prior?.fields.includes(f))]);
                            children.push(()=>{
                                const keys=full.checked?[]:parts.filter(([,el])=>el.checked).map(([f])=>f);
                                if(!full.checked&&!keys.length)return;
                                if(!child._bbNodeId&&!child.id&&!child.toId){child._bbNodeId=id;patch[key]=entries;}
                                return {key,id,fields:keys};
                            });
                        }
                    }
                    make(box,'br');
                    button(box,'保存保护',async()=>{
                        const next={all:all.checked,fields:fields.filter(([,el])=>el.checked).map(([key])=>key),children:children.map(f=>f()).filter(Boolean)};
                        await editManual(chat,k,row.id,patch,{expected:row,lock:next});
                        return '已保存 '+titleOf(row);
                    });
                };
            }
            if(matches.length>limit)button(list,'显示更多',()=>draw(limit+40),false);
        }
        search.oninput=only.onchange=()=>draw();draw();
    }
    try{await render();}catch(e){status.textContent=e.message;}
}
