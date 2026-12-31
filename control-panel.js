import { getSettings, updateSettings, addMemory } from './memory-store.js';
import { getUserLocalForage } from './user-storage.js';
import { usageLog } from './api-monitor.js';
import { changeQueue, readQueue, removeIssue, watchSource, sourceVersion, slotOf } from './extraction-safety.js';
import { editManual, readLibrary, recoverCommit, undoLibrary } from './library-ops.js';
import { groups, contentKeys, isProtected, rowsOf, same, changedFields } from './protection.js';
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
export async function openControlPanel(chat,tab,review){
    document.querySelector('#bb-control')?.remove();
    const dialog=make(document.body,'dialog');dialog.id='bb-control';
    make(dialog,'style',`
    #bb-control{background:var(--SmartThemeBlurTintColor,#24252b);color:var(--SmartThemeBodyColor,#eee);border:1px solid #8887;border-radius:1em;width:min(94vw,48rem);height:min(85dvh,48rem);padding:1em;text-align:left;overflow-wrap:anywhere;backdrop-filter:blur(24px)}
    #bb-control[open]{display:flex;flex-direction:column;gap:.6em} #bb-control::backdrop{background:#0008}
    #bb-control nav{display:flex;gap:.35em;flex-wrap:wrap} #bb-control button{display:inline-flex;align-items:center;width:auto;font-size:.94em;margin:.2em}
    #bb-control button.active{border-color:currentColor} #bb-control main{overflow:auto;flex:1} #bb-control details{border-top:1px solid #8886;padding:.6em}
    #bb-control summary{cursor:pointer} #bb-control label{display:inline-flex;align-items:center;gap:.25em;margin:.4em;flex-wrap:wrap}
    #bb-control input[type=number]{width:7em} #bb-control textarea{min-height:9em;width:100%} #bb-control p{white-space:pre-wrap;margin:.55em 0}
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
        for(const [k,label] of Object.entries({autoLockEdits:'手动编辑后保护改动字段',apiMonitor:'显示请求统计',apiGuard:'启用异常用量保护'}))
            inputs[k]=check(body,label,s[k]);
        make(body,'p','仅本机估算，无额外模型调用。关闭统计显示时，保护仍可在本页会话内保留有限计数。0 表示关闭相应门槛。');
        for(const [k,label] of Object.entries({backupTimeoutSeconds:'酒馆保存超时秒数（1–600）',shortReplyChars:'短回复提醒（字符）',longEmptyChars:'长文无新增提醒（字符）',guardAbsolute:'单次输入',guardBatch:'整批输入',guardRatio:'相对中位数倍率',guardMinimum:'倍率报警最低输入',guardWindow:'历史样本数（1–200）',apiContextLimit:'模型容量含预留输出（未知填 0）'})){
            const input=make(make(body,'label',label),'input',null,'text_pole');
            Object.assign(input,{type:'number',min:['backupTimeoutSeconds','guardWindow'].includes(k)?1:0,max:k==='guardWindow'?200:k==='backupTimeoutSeconds'?600:10000000,value:s[k]});
            inputs[k]=input;
        }
        make(body,'br');
        button(body,'保存设置',()=>{
            const patch={};
            for(const [k,v] of Object.entries(inputs)){
                if(v.type==='number'&&(!v.value||!v.checkValidity()))throw Error('请检查 '+v.parentElement.textContent);
                patch[k]=v.type==='number'?v.valueAsNumber:v.checked;
            }
            updateSettings(patch);return '已保存设置';
        });
    }
    function usage(){
        const s=getSettings();
        make(body,'p','主对话记忆预算 '+s.tokenBudget+'（'+s.tokenBudgetMode+'） · 单次保护 '+(s.apiGuard?s.guardAbsolute||'关闭':'关闭')+' · 模型容量 '+(s.apiContextLimit||'未知'));
        if(!s.apiMonitor){make(body,'p','统计显示已关闭');return;}
        const rows=usageLog().filter(r=>r.chat===String(chat));
        make(body,'p','本页会话近期 '+rows.length+' 次尝试。仅统计扩展提交的内容，主 API 可能另外拼接上下文。');
        for(const batch of new Set(rows.map(r=>r.batch))){
            const list=rows.filter(r=>r.batch===batch),sent=list.filter(r=>r.status!=='暂缓');
            const box=section(body,'批次 '+batch+' · '+sent.length+' 次发送 · 预计输入 '+sent.reduce((n,r)=>n+r.input,0)+' tokens · '+list[0].kind);
            for(const r of list)make(box,'p',[new Date(r.at).toLocaleTimeString(),r.kind,r.model,r.status,'估算 '+r.input,'实报输入 / 输出 '+(r.actualIn??'—')+' / '+(r.actualOut??'—'),r.sizes+' 字符',r.exception].filter(Boolean).join(' · '));
        }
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
                ['bb_curate_undo_','bb_rt_settle_undo_','bb_library_undo_'].some(p=>key===p+chat)?'撤销':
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
        const q=await readQueue(chat);
        make(body,'p',q.candidates.length+' 条待审核 · '+q.issues.length+' 项待处理 · '+(q.suggestions?.length||0)+' 条保护建议');
        if(q.candidates.length)button(body,'审核新增候选',()=>{dialog.close();review(chat,q.candidates);},false);
        for(const i of q.issues){
            const names={main:'主提取',rt:'实时与日程',schedule:'日程',details:'实时细节'};
            const box=section(body,'第 '+i.floor+' 楼 · '+names[i.part]+' · '+i.reason);
            const clear=()=>removeIssue(chat,i.version,i.part);
            const current=()=>sourceVersion(chat,[i.user,i.floor])===i.version;
            if(!current()){
                button(box,'来源已变化，移除此记录',async()=>{await clear();});continue;
            }
            const input=make(box,'textarea',null,'text_pole');
            input.placeholder='可粘贴完整 JSON 在本地校验并接收';input.value=i.raw;
            const run=async repair=>{
                if(!current())throw Error('来源已变，请刷新');
                if(i.part==='main'){
                    const {reextractFloor}=await import('./auto-generator.js');
                    await reextractFloor(chat,i.floor,{repair});
                }else{
                    const {extractRealtimeDetails}=await import('./realtime-memory.js');
                    const result=await extractRealtimeDetails(chat,{aiIndex:i.floor,aiMessage:SillyTavern.getContext().chat[i.floor].mes,hash:i.hash},
                        {settings:getSettings(),verify:watchSource(chat,[i.user,i.floor]),only:i.part,repair});
                    if(result.error||!result.ok)throw Error(result.error||result.reason||'未启用');
                    await clear();
                }
                return '本项已完成';
            };
            button(box,'校验并接收',()=>run(input.value));
            button(box,'重新请求本项',()=>run(undefined));
            button(box,'跳过',async()=>{
                if(!current())throw Error('来源已变，请刷新');
                if(!confirm('跳过本项，不再重试？'))return '已取消';
                if(i.part==='main'){
                    const {markExchangeMetaSkipped}=await import('./message-state.js');
                    await markExchangeMetaSkipped(i.user,i.floor,i.hash,'manual');
                }
                await clear();
            });
        }
        for(const {op,base,id,slot} of q.suggestions||[]){
            const box=section(body,'保护建议 · '+titleOf(base)+' · '+op.op);
            make(box,'p',op.reason);
            const keys=contentKeys(op.result).filter(k=>!['constructor','prototype','__proto__'].includes(k)&&!same(base[k],op.result[k]));
            const values=Object.fromEntries(keys.map(k=>[k,op.result[k]]));
            make(box,'p','原值 '+JSON.stringify(Object.fromEntries(keys.map(k=>[k,base[k]]))));
            const input=make(box,'textarea',null,'text_pole');input.value=JSON.stringify(values,null,2);
            const dismiss=async()=>{await changeQueue(chat,q=>{q.suggestions=q.suggestions.filter(r=>r.id!==id);});};
            button(box,'保留原文',dismiss);
            if(op.op==='rewrite'&&keys.length)button(box,'采纳编辑后的建议并保留锁',async()=>{
                const patch=JSON.parse(input.value);
                if(slot!==slotOf(chat)||!patch||!Object.keys(patch).length||Object.keys(patch).some(k=>!keys.includes(k)||typeof patch[k]!==typeof values[k]))throw Error('来源或字段不符');
                await editManual(chat,op.pillar,base.id,patch,{expected:base,lock:base.manualLock});
                await dismiss();
            });
            button(box,'另存为记忆',async()=>{
                if(slot!==slotOf(chat))throw Error('来源存档不符');
                const content=prompt('请确认要新增的正文',input.value);
                if(!content?.trim())return '已取消';
                await addMemory(chat,{title:String(titleOf(base)),content,source:'manual'});
                await dismiss();
            });
        }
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
