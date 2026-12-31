import { groups, rowsOf, same, checkLocked, isProtected, referenceErrors } from './protection.js';

import { validateWorld } from './world-model.js';
// This pure module is also embedded verbatim in the standalone HTML.
export const fullSchema='bb-memory-vector-ref-v1', partialSchema='bb-studio-partial-v1';
export const projectSchema='bb-studio-project-v1', patchSchema='bb-studio-changes-v1';
export const compactSchema='bb-studio-compact-v1';
const textFields=('title content summary name role label note notes description text event impact status storyTime period '+
    'category dayLabel personality biography appearance location significance owner indexCard subject target verbatim value relation reason region').split(' ');
const unsafe=k=>['__proto__','prototype','constructor'].includes(k);
export function parseFile(text){
    return JSON.parse(text,(k,v)=>{
        if(unsafe(k))throw Error('不支持的字段 '+k);
        return v;
    });
}
export function validateGroup(k,v){
    if(!groups.includes(k))throw Error('未知集合 '+k);
    if(k==='map'?(!v?.locations||typeof v.locations!=='object'||Array.isArray(v.locations)):
        k==='clueBoard'?(!Array.isArray(v?.nodes)||!Array.isArray(v?.connections)):!Array.isArray(v))throw Error('集合结构异常 '+k);
    if(k==='map'&&v.world!=null)validateWorld(v.world);
    const ids=new Set();
    for(const row of rowsOf(k,v)){
        if(!row?.id||typeof row.id!=='string'||unsafe(row.id)||ids.has(row.id)||k==='map'&&v.locations[row.id]!==row)
            throw Error(k+' 存在缺失、重复或错误 ID');
        ids.add(row.id);
        const lock=row.manualLock;
        if(lock&&(!Array.isArray(lock.fields||[])||!Array.isArray(lock.children||[])))throw Error('保护格式无效');
    }
}
function cleanCopy(data){
    return JSON.parse(JSON.stringify(data,(k,v)=>/^(?:.*apiKey|authorization|accessToken|password|secret|bearer|apiToken)$/i.test(k)?undefined:v));
}
export function openProject(file){
    if(file.schema===projectSchema){
        if(!file.id||!file.base||!file.work)throw Error('工程不完整');
        openProject(file.base);openProject(file.work);
        if(!same(file.base.origin,file.work.origin))throw Error('工程来源不一致');
        return cleanCopy(file);
    }
    if(![fullSchema,partialSchema].includes(file.schema)||!file.data)throw Error('请载入 BB-Memory 导出的完整 JSON、分类文件或 Studio 工程');
    const scope=groups.filter(k=>Object.hasOwn(file.data,k));
    if(!scope.length)throw Error('文件没有可识别的集合');
    for(const k of scope)validateGroup(k,file.data[k]);
    const base=cleanCopy(file);
    return {schema:projectSchema,id:'studio-'+Date.now()+'-'+Math.random().toString(36).slice(2,9),base,
        work:structuredClone(base),history:[],draft:'',progress:0,settings:{scope:scope[0]}};
}
export function selectGroups(project,scope){
    const data={};
    for(const k of scope){
        if(!groups.includes(k)||!Object.hasOwn(project.work.data,k))throw Error('集合不可用');
        data[k]=project.work.data[k];
    }
    return {schema:partialSchema,origin:project.base.origin,scope,exportedAt:Date.now(),dependencies:referenceErrors(data),data};
}
const optionalText=['category','biography','summary','storyTime','verbatim','indexCard','note','description'];
function editable(row,key){
    if(!textFields.includes(key)||(typeof row[key]!=='string'&&!(row[key]==null&&optionalText.includes(key)))||row.allowInjection===false)return false;
    try{checkLocked(row,{...row,[key]:row[key]+' '});return true;}catch{return false;}
}
export function compact(project,group){
    if(!groups.includes(group))throw Error('无效分组');
    return {schema:compactSchema,project:project.id,group,revision:project.progress,
        rows:rowsOf(group,project.work.data[group]).map((row,i)=>{
            const fields={},readOnly={};
            if(row.allowInjection!==false)for(const k of textFields)if(typeof row[k]==='string'&&row[k])
                (editable(row,k)?fields:readOnly)[k]=row[k];
            return {id:'r'+(i+1),fields,...(Object.keys(readOnly).length?{readOnly}:{})};
        })};
}
function invalidate(row,group){
    if(!['clueBoard','realtime'].includes(group)){row.embedding=null;row.embeddingRef=null;}
    delete row._bbmemSourceRollback;
}
function describe(op){
    return op.group+'/'+op.id+(op.field?'.'+op.field:'')+' '+JSON.stringify(op.before??'∅')+' → '+JSON.stringify(op.value??'∅');
}
function mutate(data,k,op){
    const v=data[k],remove=op.action==='delete';
    if(k==='map'){
        if(remove)delete v.locations[op.id];else v.locations[op.id]=structuredClone(op.value);
        return;
    }
    const row=remove?op.before:op.value;
    const list=k==='clueBoard'?(row.fromNodeId?v.connections:v.nodes):v;
    if(remove){
        const index=list.findIndex(r=>r.id===op.id);
        if(index<0)throw Error('找不到删除目标');
        list.splice(index,1);
    }else list.push(structuredClone(row));
}
export function applyCompact(project,file){
    const k=file.group;
    if(file.schema!==compactSchema||file.project!==project.id||file.revision!==project.progress||
        !groups.includes(k)||!project.work.data[k]||!Array.isArray(file.rows))throw Error('项目、版本或分组不符，请重新导出精简资料');
    const result=structuredClone(project),data=result.work.data,rows=rowsOf(k,data[k]),seen=new Set(),log=[],extra=[];
    for(const item of file.rows){
        const row=/^r[1-9]\d*$/.test(item.id)?rows[Number(item.id.slice(1))-1]:null;
        if(!row||seen.has(item.id))throw Error('未知或重复短 ID '+item.id);
        seen.add(item.id);
        for(const [field,value] of Object.entries(item.fields||{})){
            if(same(row[field],value))continue;
            if(typeof value!=='string'||!editable(row,field))throw Error('不可编辑 '+item.id+'.'+field);
            log.push(describe({group:k,id:row.id,field,before:row[field],value}));
            row[field]=value;invalidate(row,k);
        }
        if(item.action==='delete'){
            if(isProtected(row))throw Error('禁止删除已保护条目');
            extra.push({action:'delete',id:row.id,before:row});log.push('明确删除 '+item.id+' '+row.id);
        }
    }
    for(const op of extra)mutate(data,k,op);
    for(const fields of file.add||[]){
        if(['map','clueBoard','realtime','timeline'].includes(k))throw Error('关联集合请在酒馆内新建');
        if(!Object.keys(fields).length||Object.entries(fields).some(([f,v])=>!textFields.includes(f)||typeof v!=='string')||
            !(k==='memories'?fields.content:k==='milestones'?fields.event:fields.name)?.trim())throw Error('新增需填写有效正文、事件或名称');
        const id='studio_'+Date.now()+'_'+Math.random().toString(36).slice(2);
        data[k].push({...fields,id,source:'manual',createdAt:Date.now()});log.push('新增 '+JSON.stringify(fields));
    }
    if(log.length){result.progress++;result.history.push({at:Date.now(),log});result.draft='';}
    return {result,log};
}
export function makeChanges(project){
    const {origin,exportedAt}=project.base;
    if(!origin?.chatId||!exportedAt)throw Error('旧文件缺少来源，请从新版本扩展重新导出基线，或仅保存工程与分类文件');
    const ops=[];
    for(const k of groups){
        if(!project.base.data[k])continue;
        validateGroup(k,project.work.data[k]);
        const current=new Map(rowsOf(k,project.work.data[k]).map(r=>[r.id,r]));
        for(const before of rowsOf(k,project.base.data[k])){
            const row=current.get(before.id), target={group:k,id:before.id,lock:before.manualLock??null};
            checkLocked(before,row);
            if(!row)ops.push({...target,action:'delete',before});
            else for(const field of textFields)if(!same(before[field],row[field]))
                ops.push({...target,action:'set',field,before:before[field],value:row[field]});
            current.delete(before.id);
        }
        for(const [id,value] of current)ops.push({group:k,id,action:'add',value});
    }
    return {schema:patchSchema,origin,baseline:exportedAt,project:project.id,ops:ops.map((op,i)=>({...op,opId:project.id+'-'+project.progress+'-'+i}))};
}
export function previewChanges(prev,origin,file){
    if(file.schema!==patchSchema||!file.baseline||!Array.isArray(file.ops)||!origin?.chatId||
        ['chatId','character','slot'].some(k=>file.origin?.[k]!==origin[k]))throw Error('来源存档或格式不一致，未写入');
    const next=structuredClone(prev),applied=[],conflicts=[],seen=new Set(),targets=new Set();
    let skipped=0;
    const maps=new Map();
    for(const op of file.ops){
        const {group:k,id,field,value,action}=op;
        const token=JSON.stringify([k,id,field]);
        if(!groups.includes(k)||typeof id!=='string'||!id||unsafe(id)||!op.opId||seen.has(op.opId)||targets.has(token)||
            !['add','delete','set'].includes(action))throw Error('无效或重复操作');
        seen.add(op.opId);targets.add(token);
        if(!maps.has(k)){
            if(next[k]==null)next[k]=k==='map'?{locations:{}}:k==='clueBoard'?{nodes:[],connections:[]}:[];
            validateGroup(k,next[k]);maps.set(k,new Map(rowsOf(k,next[k]).map(r=>[r.id,r])));
        }
        const row=maps.get(k).get(id);
        try{
            if(action==='add'){
                if(!value||value.id!==id||!id.startsWith('studio_')||value.source!=='manual'||!Number.isFinite(value.createdAt)||
                    Object.entries(value).some(([f,v])=>!['id','createdAt','source'].includes(f)&&(!textFields.includes(f)||typeof v!=='string'))||
                    ['map','timeline','clueBoard','realtime'].includes(k))throw Error('新增字段或来源无效');
                if(row){if(same(row,value)){skipped++;continue;}throw Error('新增 ID 冲突');}
                mutate(next,k,op);maps.get(k).set(id,rowsOf(k,next[k]).at(-1));
            }else{
                if(!row){if(action==='delete'){skipped++;continue;}throw Error('目标已消失');}
                if(action==='set'&&same(row[field],value)){skipped++;continue;}
                if(!same(row.manualLock??null,op.lock))throw Error('锁已变化');
                if(action==='delete'){
                    checkLocked(row,null);
                    if(!same(row,op.before))throw Error('删除目标已更新');
                    mutate(next,k,op);maps.get(k).delete(id);
                }else{
                    if(!editable(row,field)||typeof value!=='string'||typeof op.before!=='string'&&!(op.before==null&&optionalText.includes(field)))throw Error('字段不可编辑或已锁定');
                    if(!same(row[field],op.before))throw Error('酒馆现值 '+JSON.stringify(row[field]));
                    row[field]=value;invalidate(row,k);
                }
            }
            applied.push(describe(op));
        }catch(e){conflicts.push(describe(op)+' · '+e.message);}
    }
    const existing=new Set(referenceErrors(prev));
    conflicts.push(...referenceErrors(next).filter(s=>!existing.has(s)).map(s=>'缺失引用 '+s));
    return {next,applied,conflicts,skipped};
}
