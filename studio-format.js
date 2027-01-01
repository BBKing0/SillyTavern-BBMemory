import {storyPolicy} from './story-policy.js';
import { story } from './story-rules.js';
import { buildEmbeddingText } from './vector-rules.js';
import { groups, rowsOf, same, contentKeys, checkLocked, isProtected, referenceErrors } from './protection.js';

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
function invalidate(row,group,fields,prior){
    if(fields?.length===0)return;
    delete row._bbmemSourceRollback;
    if(prior&&typeof buildEmbeddingText==='function'&&buildEmbeddingText(prior)===buildEmbeddingText(row))return;
    if(fields&&!fields.some(f=>['title','name','summary','content','description','event','significance','role','personality','location','region','subject','target','entries','relationships','edges','tags'].includes(f)))return;
    if(!['clueBoard','realtime'].includes(group)){row.embedding=null;row.embeddingRef=null;}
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
            const prior={...row};row[field]=value;invalidate(row,k,[field],prior);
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
                    const prior={...row};row[field]=value;invalidate(row,k,[field],prior);
                }
            }
            applied.push(describe(op));
        }catch(e){conflicts.push(describe(op)+' · '+e.message);}
    }
    const existing=new Set(referenceErrors(prev));
    conflicts.push(...referenceErrors(next).filter(s=>!existing.has(s)).map(s=>'缺失引用 '+s));
    return {next,applied,conflicts,skipped};
}

// A structured edit carries just the touched fields. Live counters and embeddings never come from the file.
export const structureSchema='bb-studio-changes-v2';
const lockOf=r=>r?.manualLock??null;
const fieldsOf=r=>Object.fromEntries(contentKeys(r).map(f=>[f,r[f]]));
function assertToggle(before,after){
    const expected={fields:[],children:[],...before,all:!before?.all};
    if(!same(expected,after))throw Error('仅允许整条锁定或解锁，保留原有字段和节点保护');
}
export function validateLinks(data){
    const links=new Map();
    for(const k of groups)for(const row of rowsOf(k,data[k])){
        storyPolicy.validate(row);
        const refs=[row.validity?.replaces,row.plotState?.resolves].filter(Boolean);
        if(refs.length&&k!=='memories')throw Error('状态和兑现关系请指向长期记忆');
        if(refs.length)links.set(row.id,refs);
    }
    const done=new Set(),path=new Set();
    function visit(id){
        if(done.has(id))return;
        if(path.has(id))throw Error('取代或兑现关系不能自指或成环');
        path.add(id);for(const ref of links.get(id)||[])visit(ref);path.delete(id);done.add(id);
    }
    for(const id of links.keys())visit(id);
    const lines=data.timeline||[];
    if(lines.filter(l=>l.storyKind==='world'&&!l.archived&&l.status!=='archived').length>1)throw Error('同一存档只能有一条启用的世界主线');
    for(const l of lines)if(l.storyKind)story.validateLine(l);
    for(const [k,parent] of [['timeline','parentThreadId'],['map','parentId']]){
        const parents=new Map(rowsOf(k,data[k]).map(r=>[r.id,r[parent]])),done=new Set();
        for(const start of parents.keys()){
            const path=new Set();
            for(let id=start;id&&parents.has(id)&&!done.has(id);id=parents.get(id)){
                if(path.has(id))throw Error(k+' 父级形成循环 '+id);
                path.add(id);
            }
            for(const id of path)done.add(id);
        }
    }
}
export function checkShape(k,r){
    if(k==='timeline'&&(typeof r.name!=='string'||!r.name.trim()||!Array.isArray(r.entries)))throw Error('时间线需要名称和节点数组');
    const lock=r.manualLock;
    if(lock&&((lock.all!=null&&typeof lock.all!=='boolean')||(lock.fields||[]).some(f=>typeof f!=='string')||
        (lock.children||[]).some(c=>!c?.id||typeof c.key!=='string'||!Array.isArray(c.fields))))throw Error('保护格式无效');
    for(const key of ['entries','edges','relationships','tags','relatedMemoryIds','relatedEventIds']){
        if(r[key]!=null&&!Array.isArray(r[key]))throw Error(key+' 需要数组');
    }
    for(const e of r.entries||[]){
        if(!e||typeof e!=='object'||Array.isArray(e)||e.refId!=null&&typeof e.refId!=='string')throw Error('时间线节点格式错误');
    }
}
export function makeStructuredChanges(project){
    const {origin,exportedAt:baseline,data}=project.base,work=project.work.data,ops=[];
    if(!origin?.chatId||!baseline)throw Error('缺少来源，请从酒馆重新导出基线');
    if(!same(data.map?.world,work.map?.world))throw Error('世界状态请用工作副本单独恢复');
    for(const k of groups){
        if(!data[k])continue;
        validateGroup(k,work[k]);
        const current=new Map(rowsOf(k,work[k]).map(r=>[r.id,r]));
        for(const old of rowsOf(k,data[k])){
            const row=current.get(old.id),target={group:k,id:old.id,lock:lockOf(old)};
            current.delete(old.id);
            if(!row){checkLocked(old,null);ops.push({...target,action:'delete',before:fieldsOf(old)});continue;}
            const before={},value={};
            for(const f of new Set([...contentKeys(old),...contentKeys(row)]))if(!same(old[f],row[f])){
                if(!Object.hasOwn(row,f))throw Error('不支持移除字段 '+f);
                if(Object.hasOwn(old,f))before[f]=old[f];
                value[f]=row[f];
            }
            const lock=lockOf(row);
            if(!same(target.lock,lock))assertToggle(target.lock,lock);
            if(Object.keys(value).length||!same(target.lock,lock)){
                if(old.manualLock?.all&&Object.keys(value).length)throw Error('条目已锁定，请先在酒馆单独核验解锁，重新导出后再编辑');
                checkLocked(old,{...row,manualLock:old.manualLock});
                ops.push({...target,action:'edit',before,value,afterLock:lock});
            }
        }
        for(const [id,row] of current){
            const value={...fieldsOf(row),id,source:'manual',createdAt:row.createdAt??baseline};
            if(row.manualLock)value.manualLock=row.manualLock;
            ops.push({group:k,id,action:'add',value});
        }
    }
    const file={schema:structureSchema,origin,baseline,project:project.id,ops};
    const preview=previewStructured(data,origin,file);
    if(preview.conflicts.length)throw Error(preview.conflicts[0]);
    return file;
}
export function previewStructured(prev,origin,file){
    if(file.schema!==structureSchema||!file.baseline||!Array.isArray(file.ops)||!origin?.chatId||
        ['chatId','character','slot'].some(k=>file.origin?.[k]!==origin[k]))throw Error('来源存档或格式不一致，未写入');
    const next=structuredClone(prev),applied=[],conflicts=[],locks=[],targets=new Set(),maps=new Map();
    let skipped=0;
    for(const op of file.ops){
        const {group:k,id,action,before,value,lock,afterLock}=op,key=k+'/'+id;
        if(!groups.includes(k)||typeof id!=='string'||!id||unsafe(id)||targets.has(key)||
            !['edit','add','delete'].includes(action))throw Error('无效或重复操作 '+key);
        targets.add(key);
        if(!maps.has(k)){
            next[k]??=k==='map'?{locations:{}}:k==='clueBoard'?{nodes:[],connections:[]}:[];
            validateGroup(k,next[k]);
            maps.set(k,new Map(rowsOf(k,next[k]).map(r=>[r.id,r])));
        }
        const row=maps.get(k).get(id);
        try{
            if(action==='add'){
                if(value?.id!==id||value.source!=='manual'||!Number.isFinite(value.createdAt)||
                    Object.keys(value).some(f=>!['id','source','createdAt','manualLock'].includes(f)&&!contentKeys(value).includes(f)))throw Error('新增字段或来源无效');
                if(row){
                    if(same(fieldsOf(row),fieldsOf(value))&&same(lockOf(row),lockOf(value))&&row.createdAt===value.createdAt){skipped++;continue;}
                    throw Error('新增 ID 冲突，请重新匹配');
                }
                checkShape(k,value);
                if(value.manualLock)locks.push(key+' 新增保护 '+JSON.stringify(value.manualLock));
                mutate(next,k,op);
            }else if(action==='delete'){
                if(!row){skipped++;continue;}
                checkLocked(row,null);
                if(!same(lockOf(row),lock)||!same(fieldsOf(row),before))throw Error('删除目标已更新');
                mutate(next,k,{...op,before:row});
            }else{
                if(!row)throw Error('目标已消失');
                if(!value||typeof value!=='object'||Array.isArray(value)||!before||!Object.hasOwn(op,'afterLock'))throw Error('字段格式错误');
                const keys=Object.keys(value),changed=keys.filter(f=>!same(row[f],value[f]));
                if(keys.some(f=>unsafe(f)||!contentKeys(value).includes(f)))throw Error('禁止改写内部字段');
                if(!changed.length&&same(lockOf(row),afterLock)){skipped++;continue;}
                if(lock?.all&&changed.length)throw Error('请先在酒馆单独核验解锁');
                if(!same(lockOf(row),lock))throw Error('锁已变化');
                for(const f of changed){
                    if(!same(row[f],before[f]))throw Error(f+' 酒馆现值 '+JSON.stringify(row[f]));
                    if(row[f]!=null&&(typeof row[f]!==typeof value[f]||Array.isArray(row[f])!==Array.isArray(value[f])))throw Error(f+' 类型发生变化');
                }
                const updated={...row,...value};
                if(k==='clueBoard'&&!!row.fromNodeId!==!!updated.fromNodeId)throw Error('节点类型冲突');
                checkShape(k,updated);checkLocked(row,updated);
                if(!same(lock,afterLock)){
                    assertToggle(lock,afterLock);
                    locks.push(key+' '+(row.title||row.name||'')+(afterLock.all?' 加锁 ':' 解锁 ')+JSON.stringify(lock)+' → '+JSON.stringify(afterLock));
                    updated.manualLock=afterLock;
                }
                invalidate(updated,k,changed,row);Object.assign(row,updated);
                if(changed.length)delete row._bbmemSourceRollback;
            }
            applied.push(action+' '+describe(op));
        }catch(e){conflicts.push(key+' · '+e.message);}
    }
    for(const k of maps.keys())validateGroup(k,next[k]);
    validateLinks(next);
    const old=new Set(referenceErrors(prev));
    conflicts.push(...referenceErrors(next).filter(e=>!old.has(e)).map(e=>'缺失引用 '+e));
    return {next,applied,conflicts,locks,skipped};
}
