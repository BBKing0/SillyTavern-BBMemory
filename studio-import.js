import { fullSchema, partialSchema, patchSchema, parseFile, previewChanges, validateGroup } from './studio-format.js';
import { groups, rowsOf, same, checkCollection, referenceErrors } from './protection.js';
import { readLibrary, commitLibrary, librarySource, emptyGroup } from './library-ops.js';
import { watchSource } from './extraction-safety.js';
import { importVectorPack, normalizeDataEmbeddingsToRefs, stripRuntimeEmbeddings } from './vector-store.js';

export function previewArchive(prev,file,mode){
    if(![fullSchema,partialSchema].includes(file.schema)||!file.data||!['append','restore'].includes(mode))throw Error('未知存档或操作');
    const next=structuredClone(prev),applied=[],conflicts=[];
    let skipped=0;
    const scope=groups.filter(k=>Object.hasOwn(file.data,k));
    if(!scope.length||file.schema===partialSchema&&(!Array.isArray(file.scope)||!same([...file.scope].sort(),[...scope].sort())))throw Error('集合范围无效');
    for(const k of scope){
        const value=structuredClone(file.data[k]);
        validateGroup(k,value);
        const before=rowsOf(k,prev[k]),old=new Map(before.map(r=>[r.id,r]));
        if(mode==='append'&&!prev[k]&&['map','clueBoard'].includes(k))next[k]={...value,...emptyGroup(k)};
        if(k==='map'&&mode==='append'&&value.world&&!prev.map?.world){
            (next.map??=emptyGroup(k)).world=value.world;
            applied.push('map · 恢复世界状态');
        }
        const target=next[k]??=emptyGroup(k);
        for(const row of rowsOf(k,value)){
            let existing=old.get(row.id);
            // Older slot copies sometimes reused a schedule id for a different day.
            if(mode==='append'&&existing?.kind==='schedule'&&row.kind==='schedule'&&
                (row.dayKey||row.dayLabel)!==(existing.dayKey||existing.dayLabel)){
                if(before.some(r=>r.kind==='schedule'&&r.text===row.text&&(r.dayKey||r.dayLabel)===(row.dayKey||row.dayLabel))){
                    skipped++;continue;
                }
                row.id+='_'+Date.now()+'_'+Math.random().toString(36).slice(2);
                existing=null;
            }
            old.delete(row.id);
            if(mode==='append'&&existing&&k==='timeline'&&Number.isFinite(row.lastSummarizedAt)&&
                row.lastSummarizedAt>(Number(existing.lastSummarizedAt)||0)){
                target.find(t=>t.id===row.id).lastSummarizedAt=row.lastSummarizedAt;
                applied.push(k+'/'+row.id+' 更新最近总结时间');continue;
            }
            if(existing&&(mode==='append'||same(existing,row))){skipped++;continue;}
            applied.push(k+'/'+row.id+' '+(existing?'覆盖':'新增')+' '+(row.name||row.title||row.text||row.event||''));
            if(mode==='restore')continue;
            if(k==='map')target.locations[row.id]=row;
            else if(k==='clueBoard')(row.fromNodeId?target.connections:target.nodes).push(row);
            else target.push(row);
        }
        if(mode==='restore'){
            for(const id of old.keys())applied.push(k+'/'+id+' 删除');
            next[k]=value;
            if(!same(prev[k],value)&&['map','clueBoard'].includes(k))applied.push(k+' 恢复集合配置');
        }
        try{checkCollection(k,prev[k],next[k]);}catch(e){conflicts.push(e.message);}
    }
    const oldErrors=new Set(referenceErrors(prev));
    conflicts.push(...referenceErrors(next).filter(x=>!oldErrors.has(x)).map(x=>'缺失引用 '+x));
    return {next,applied,conflicts,skipped};
}

function ask(title,details,choices){
    return new Promise(resolve=>{
        const d=document.createElement('dialog');
        d.style.cssText='max-width:min(95vw,48rem);max-height:85dvh;background:var(--SmartThemeBlurTintColor,#202028);color:inherit;border-radius:1em;padding:1em';
        const h=document.createElement('h3'),pre=document.createElement('pre');
        h.textContent=title;pre.textContent=details;
        pre.style.cssText='white-space:pre-wrap;overflow:auto;max-height:55dvh;overflow-wrap:anywhere;text-align:left';
        d.append(h,pre);
        for(const [value,label] of Object.entries({...choices,cancel:'关闭'})){
            const button=document.createElement('button');button.className='menu_button';button.textContent=label;
            button.style.cssText='display:inline-flex;width:auto;margin:.4em';
            button.onclick=()=>d.close(value);d.append(button);
        }
        d.onclose=()=>{d.remove();resolve(d.returnValue==='cancel'?null:d.returnValue);};
        document.body.append(d);d.showModal();
    });
}

export async function importWithPreview(chat,text){
    const verify=watchSource(chat),file=parseFile(text);
    if(!file?.schema){
        if(!Array.isArray(file)&&!groups.some(k=>Array.isArray(file?.[k])))throw Error('无法识别的旧存档');
        if(!await ask('旧版兼容导入','旧档没有稳定来源，将使用旧版合并规则。建议先导出备份。',{legacy:'确认合并'}))return null;
        verify();
        return (await import('./memory-store.js')).importMemories(chat,text);
    }
    if(![fullSchema,partialSchema,patchSchema].includes(file.schema))throw Error('未知格式。请导入存档或 Studio 修改清单。');
    const patch=file.schema===patchSchema;
    const mode=patch?'patch':await ask('选择存档导入方式','追加只写入新 ID。恢复会替换文件中明确提供的集合，缺少的集合不动。\n'+
        '包含 '+Object.keys(file.data||{}).join('、')+'\n'+(file.vectorPack?'包含向量包':'只含引用或无向量，缺失向量可在管理器中补全。'),
        {append:'仅追加',restore:'恢复所列集合'});
    if(!mode)return null;
    verify();
    const prev=await readLibrary(chat);
    const {next,conflicts,applied,skipped}=patch?previewChanges(prev,librarySource(chat),file):previewArchive(prev,file,mode);
    const title='待应用 '+applied.length+' · 跳过 '+skipped+' · 冲突 '+conflicts.length;
    const choice=await ask(title,[...conflicts,...applied].join('\n')||'无变更',
        conflicts.length||!applied.length?{}:{apply:patch?'应用修改':mode==='restore'?'确认恢复':'确认追加'});
    if(!choice)return null;
    verify();
    if(!patch){
        await importVectorPack(chat,file.vectorPack);
        const incoming=Object.fromEntries(groups.filter(k=>file.data[k]!=null).map(k=>[k,next[k]]));
        await normalizeDataEmbeddingsToRefs(chat,incoming);
        Object.assign(next,stripRuntimeEmbeddings(incoming));
    }
    await commitLibrary(chat,prev,next,{verify});
    if(patch){
        const scope={};
        for(const op of file.ops)if(op.action!=='delete')(scope[op.group]??=new Set()).add(op.id);
        const {scheduleSlotReembed}=await import('./memory-slots.js');
        await scheduleSlotReembed(chat,scope);
    }
    return applied.length;
}
