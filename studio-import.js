import {relaySchema,previewRelay} from './studio-transfer.js';
import { inspectVector, vectorReference, buildEmbeddingText } from './vector-rules.js';
import { fullSchema, partialSchema, patchSchema, structureSchema, previewStructured, parseFile, previewChanges, validateLinks, validateGroup } from './studio-format.js';
import { groups, rowsOf, same, checkCollection, referenceErrors } from './protection.js';
import { readLibrary, commitLibrary, librarySource, emptyGroup } from './library-ops.js';
import { watchSource } from './extraction-safety.js';
import { getVectorBank, importVectorPack, normalizeDataEmbeddingsToRefs, stripRuntimeEmbeddings } from './vector-store.js';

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
    if(next.timeline?.some(t=>t.storyKind))validateLinks(next);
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

// A standalone pack may fill existing references. New references require the exact
// same origin, row identity, current embedding text and expected previous reference.
export function previewVectors(prev,origin,file,bank){
    if(file.schema!==fullSchema||!Array.isArray(file.records))throw Error('无效向量包');
    const next=structuredClone(prev),records=new Map(file.records.map(r=>[r.id,r])),needed=new Map(),bindings=new Map(),changes=[];
    if(records.size!==file.records.length)throw Error('向量 ID 重复');
    if(file.bindings?.length){
        if(!origin?.chatId||['chatId','character','slot'].some(k=>file.origin?.[k]!==origin[k]))throw Error('向量包来源存档不一致');
        for(const b of file.bindings){
            const key=b.group+'/'+b.id;
            if(bindings.has(key))throw Error('重复的向量引用 '+key);
            bindings.set(key,b);
        }
    }
    for(const k of ['npc','items','milestones','timeline','memories','map'])for(const r of rowsOf(k,next[k])){
        const key=k+'/'+r.id,b=bindings.get(key);
        if(b){
            bindings.delete(key);
            const ref=b.ref,expected=vectorReference(buildEmbeddingText(r),ref.model,ref.dims);
            if(Object.keys(expected).some(f=>ref[f]!==expected[f])||!inspectVector({...r,embeddingRef:expected},records.get(ref.id)).vector)
                throw Error('向量与正文或维度不符 '+key);
            if(!same(r.embeddingRef,expected)){
                if(!same(r.embeddingRef??null,b.before??null))throw Error('向量引用已更新 '+key);
                r.embeddingRef=expected;delete r.embedding;changes.push(key+' → '+expected.id);
            }
        }
        const id=r.embeddingRef?.id,record=records.get(id);
        if(!record||!inspectVector(r,record).vector||inspectVector(r,bank.records[id]).vector)continue;
        if(bank.records[id]&&(bank.records[id].model!==record.model||bank.records[id].dims!==record.dims||
            (bank.records[id].textHash||'')!==(record.textHash||'')))throw Error('本地向量 ID 冲突 '+id);
        needed.set(id,record);
    }
    if(bindings.size)throw Error('找不到向量目标 '+bindings.keys().next().value);
    return {next,changes,records:[...needed.values()]};
}
async function importStandaloneVectors(chat,file,verify){
    const prev=await readLibrary(chat),bank=await getVectorBank(chat);
    verify();
    const {next,changes,records}=previewVectors(prev,librarySource(chat),file,bank);
    const count=changes.length+records.length;
    if(await ask('补入向量 '+records.length+' · 更新引用 '+changes.length,
        ['仅补齐本地向量库。撤销可恢复引用，缓存保留。',...changes,...records.map(r=>r.id+' · '+r.model+' · '+(r.dims||'旧版'))].join('\n'),
        count?{apply:'确认补入向量'}:{})!=='apply')return null;
    verify();
    const result=await importVectorPack(chat,{...file,records});
    if(result.imported!==records.length)throw Error('本地向量库发生变化，请重新导入核对');
    verify();
    if(changes.length)await commitLibrary(chat,prev,next,{verify});
    return count;
}

export async function importWithPreview(chat,text){
    const verify=watchSource(chat),file=parseFile(text);
    if(file?.schema===relaySchema){
        const prev=await readLibrary(chat);
        verify();
        const {next,applied,locks}=previewRelay(prev,librarySource(chat),file);
        const info=['来源 '+file.origin.chatId+' → '+chat,'保留锁与关联，不接续旧楼层、统计和实时场景。',...locks,...applied];
        if(await ask('新聊天接续 · '+applied.length+' 条',info.join('\n'),{apply:'确认接续到空白资料库'})!=='apply')return null;
        verify();
        const latest=await readLibrary(chat);
        if(!same(prev,latest))throw Error('预览后目标资料已变化，请重新核验');
        // The verified empty target has no pre-existing locks. Restore semantics also
        // let undo remove the imported locks if the journal still matches.
        await commitLibrary(chat,prev,next,{verify,restore:true});
        return applied.length;
    }
    if(file?.schema===fullSchema&&!file.data&&file.records)return importStandaloneVectors(chat,file,verify);
    if(!file?.schema){
        if(!Array.isArray(file)&&!groups.some(k=>Array.isArray(file?.[k])))throw Error('无法识别的旧存档');
        if(!await ask('旧版兼容导入','旧档没有稳定来源，将使用旧版合并规则。建议先导出备份。',{legacy:'确认合并'}))return null;
        verify();
        return (await import('./memory-store.js')).importMemories(chat,text);
    }
    if(![fullSchema,partialSchema,patchSchema,structureSchema].includes(file.schema))throw Error('未知格式。请导入存档或 Studio 修改清单。');
    const structured=file.schema===structureSchema,patch=structured||file.schema===patchSchema;
    const mode=patch?'patch':await ask('选择存档导入方式','追加只写入新 ID。恢复会替换文件中明确提供的集合，缺少的集合不动。\n'+
        '包含 '+Object.keys(file.data||{}).join('、')+'\n'+(file.vectorPack?'包含向量包':'只含引用或无向量，缺失向量可在管理器中补全。'),
        {append:'仅追加',restore:'恢复所列集合'});
    if(!mode)return null;
    verify();
    const prev=await readLibrary(chat);
    const {next,conflicts,applied,skipped,locks=[]}=structured?previewStructured(prev,librarySource(chat),file):patch?previewChanges(prev,librarySource(chat),file):previewArchive(prev,file,mode);
    const title='待应用 '+applied.length+' · 跳过 '+skipped+' · 冲突 '+conflicts.length;
    const choice=await ask(title,[...conflicts,...locks,...applied].join('\n')||'无变更',
        conflicts.length||!applied.length?{}:{apply:patch?'应用修改':mode==='restore'?'确认恢复':'确认追加'});
    if(choice!=='apply'||conflicts.length||!applied.length)return null;
    if(locks.length&&await ask('单独核验人工保护',locks.join('\n'),{approve:'确认以上保护变更'})!=='approve')return null;
    verify();
    if(!patch){
        await importVectorPack(chat,file.vectorPack);
        const incoming=Object.fromEntries(groups.filter(k=>file.data[k]!=null).map(k=>[k,next[k]]));
        await normalizeDataEmbeddingsToRefs(chat,incoming);
        Object.assign(next,stripRuntimeEmbeddings(incoming));
    }
    await commitLibrary(chat,prev,next,{verify,restore:locks.length>0});
    if(patch&&!structured){
        const scope={};
        const touched=new Map();
        for(const op of file.ops){
            if(op.action==='delete')continue;
            const k=op.group;
            if(!touched.has(k))touched.set(k,new Set());
            touched.get(k).add(op.id);
        }
        for(const [k,ids] of touched){
            const old=new Map(rowsOf(k,prev[k]).map(r=>[r.id,r]));
            for(const row of rowsOf(k,next[k]))if(ids.has(row.id)&&buildEmbeddingText(row)!==buildEmbeddingText(old.get(row.id)))
                (scope[k]??=new Set()).add(row.id);
        }
        if(!Object.keys(scope).length)return applied.length;
        const {scheduleSlotReembed}=await import('./memory-slots.js');
        await scheduleSlotReembed(chat,scope);
    }
    return applied.length;
}
