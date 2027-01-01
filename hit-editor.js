import {getSettings,updateSettings,getMemories} from './memory-store.js';
import {loadCorrectionRows,correctionFields,buildCorrectionPatch,saveCorrection,CORRECTION_LABELS} from './memory-correction.js';
import {watchSource} from './extraction-safety.js';
import {editManual} from './library-ops.js';
import {displayText,formats,displayFields} from './injection-display.js';
import {formatMemoryLine} from './retriever.js';

function el(parent,tag,text,cls){
    const node=document.createElement(tag);
    if(text!=null)node.textContent=text;
    if(cls)node.className=cls;
    parent.append(node);return node;
}
const message=(text,type='info')=>globalThis.bbMemoryShowToast?.(text,type);
function action(root,label,work){
    const b=el(root,'button',label,'menu_button');
    b.type='button';
    b.onclick=async event=>{
        event.stopPropagation();b.disabled=true;const old=b.textContent;b.textContent='处理中…';
        try{await work();}catch(e){message(e.message,'error');const output=b.closest('dialog')?.querySelector('output');if(output)output.textContent=e.message;}
        finally{b.disabled=false;b.textContent=old;}
    };return b;
}
function popup(title){
    const d=el(document.body,'dialog',null,'bb-edit-hit');
    const header=el(d,'header');el(header,'strong',title);action(header,'关闭',()=>d.close());
    el(d,'output').setAttribute('aria-live','polite');
    d.onclose=()=>d.remove();d.showModal();return d;
}
export function resetHits(){
    const stamp=document.getElementById('bb_hit_timestamp'),count=document.getElementById('bb_hub_hit_count');
    if(stamp)stamp.textContent='';
    if(count)count.textContent='-';
    document.querySelectorAll('.bb-edit-hit').forEach(d=>d.close());
    for(const id of ['bb_sidebar_hit_list','bb_hub_hit_list']){
        const box=document.getElementById(id);if(box)box.textContent='暂无本轮命中';
    }
}
export function renderHits(root,result){
    root.replaceChildren();
    const verify=watchSource(result.chatId);
    const list=el(root,'div',null,'bb-hit-groups');
    el(list,'small','本轮已发送 '+result.fragments.length+' 项 · 记忆候选中未发送 '+result.memoryNotInjectedCount+' 条。仅表示插件提供了这些资料。点击查看原文。');
    const report=result.stats?.story;
    if(report&&report.mode!=='legacy'){
        const details=el(list,'details');
        el(details,'summary','故事线 · 实发 '+result.stats.timelineIds.length+' / '+report.indexed+' 候选 · 最低索引约 '+report.indexCost+' token');
        el(details,'p','常驻条目约 '+report.residentTokens+' token（不含段落标题）');
        if(report.ambiguous.length)el(details,'p','同名待确认 · '+report.ambiguous.join('、'));
        if(report.omitted.length)el(details,'p','精简模式未选 · '+report.omitted.join('、'));
        if(report.missing.length)el(details,'p','预算未发线 · '+report.missing.join('、'));
        for(const x of result.stats.excluded||[])if(x.pillar==='timeline')el(details,'small',x.id+' · '+x.reason+' · 约 '+x.tokens+' token');
    }
    const sections=new Map();
    for(const item of result.fragments){
        const pillar=item.pillar==='schedule'?'realtime':item.pillar;
        if(!sections.has(item.pillar)){
            const box=el(list,'details');el(box,'summary',(item.pillar==='schedule'?'日程':CORRECTION_LABELS[pillar]||pillar)+' · '+result.fragments.filter(x=>x.pillar===item.pillar).length);
            sections.set(item.pillar,box);
        }
        const b=action(sections.get(item.pillar),item.text,async()=>{
            verify();
            const row=(await loadCorrectionRows(result.chatId)).find(r=>r.pillar===pillar&&r.entry.id===item.id);
            verify();
            if(!row)throw Error('条目已不存在，请重新生成后查看');
            const d=popup('纠错 · '+row.title);
            el(d,'strong','本轮注入 · 保存后保留此快照');el(d,'p',item.text);
            if(pillar==='mem')action(d,'单条注入格式',()=>openDisplay(result.chatId,row.entry.id));
            el(d,'h4','库内原文');
            const inputs=correctionFields(row.entry,pillar,{includeEmpty:true}).map(f=>{
                const label=el(d,'label',f.label);
                const field=el(label,typeof f.value==='boolean'?'select':'textarea',null,'text_pole');
                if(typeof f.value==='boolean')field.add(new Option('是','true')),field.add(new Option('否','false'));
                field.value=String(f.value);return field;
            });
            action(d,'保存纠错',async()=>{
                verify();
                const patch=buildCorrectionPatch(row,inputs.map(f=>f.value));
                const saved=await saveCorrection(result.chatId,row,patch,{manual:true,verify});
                message(saved.changed?'原条目已保存，下轮生成生效':'没有改动','success');d.close();
            });
        });
        b.title=item.id;b.classList.add('bb-hit-link');
        if(['map','schedule','realtime','connection','clue'].includes(item.pillar)){
            const rows=result.titles?.[pillar];
            if(rows?.[item.id])b.textContent=rows[item.id]+' · '+item.text;
            else b.textContent=item.id+' · '+item.text;
        }
    }
}
export async function openDisplay(chat,id){
    const verify=chat?watchSource(chat):()=>{};
    const rows=chat?await getMemories(chat):[];
    verify();
    const settings=getSettings(),d=popup('记忆条目 · 注入格式');
    const select=(label,options)=>{
        const f=el(el(d,'label',label),'select',null,'text_pole');
        for(const [k,name] of Object.entries(options))f.add(new Option(name,k));return f;
    };
    const scope=select('适用范围',{'':'全局默认'});
    for(const row of rows)scope.add(new Option((row.title||row.content||row.id).slice(0,65)+' · '+row.id,row.id));
    scope.value=id||'';
    const mode=select('发送内容',{'':'继承全局',...formats});
    const fallback=select('缺少所选内容时',{skip:'跳过这条',body:'改用正文',auto:'改用自动格式'});
    const box=el(d,'div'),fields=Object.entries(displayFields).map(([k,label])=>{
        const input=el(el(box,'label',label),'input');input.type='checkbox';input.value=k;return input;
    });
    const literal=el(d,'textarea',null,'text_pole');literal.placeholder='明确指定最终正文，原记忆仍保留';
    el(d,'h4','预览 · 自动模式以 L2 为例，实际随命中等级变化');
    const preview=el(d,'p');
    const target=()=>rows.find(r=>r.id===scope.value);
    const read=()=>({mode:mode.value,fallback:fallback.value,fields:fields.filter(f=>f.checked).map(f=>f.value),text:literal.value});
    function draw(){
        box.hidden=mode.value!=='fields';literal.hidden=mode.value!=='literal';
        const row={...(target()||rows[0]||{content:'示例正文',summary:'示例摘要',storyTime:'第一天'}),injectionDisplay:read()};
        preview.textContent=displayText(row,formatMemoryLine(row,0,'L2',settings),settings.memoryDisplay)||'字段为空，本条将不发送';
    }
    function load(){
        const cfg=(scope.value?target()?.injectionDisplay:settings.memoryDisplay)||{};
        mode.options[0].disabled=!scope.value;mode.value=cfg.mode||(scope.value?'':'auto');
        mode.querySelector('[value="literal"]').disabled=!scope.value;
        fallback.value=cfg.fallback||'skip';literal.value=cfg.text||'';
        fields.forEach(f=>f.checked=Array.isArray(cfg.fields)&&cfg.fields.includes(f.value));draw();
    }
    scope.onchange=load;d.oninput=draw;load();
    action(d,'保存格式',async()=>{
        verify();const cfg=read();
        if(cfg.mode==='literal'&&!cfg.text.trim()||cfg.mode==='fields'&&!cfg.fields.length)throw Error('请填写文本或选择字段');
        if(scope.value){
            const row=target();if(!row)throw Error('条目不存在');
            const saved=await editManual(chat,'mem',row.id,{injectionDisplay:cfg},{expected:row});
            Object.assign(row,saved);
        }else updateSettings({memoryDisplay:cfg});
        message('注入格式已保存，下轮生效','success');d.close();
    });
}
