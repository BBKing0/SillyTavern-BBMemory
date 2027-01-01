import {groups, rowsOf, referenceErrors, isProtected} from './protection.js';
import {checkShape,validateGroup,validateLinks} from './studio-format.js';

// No live scene, old floor coordinates, local vector data or private rollback snapshots.
export const relaySchema='bb-studio-continuation-v1';
export const relayGroups=['npc','items','milestones','timeline','memories','map','clueBoard'];
export function relayRow(input){
    const row=structuredClone(input);
    for(const k of Object.keys(row))if(/^(_|embedding|lastHit|lastPromoted|hitCount|hitScore|missStreak|source|creationFloor|createdFloor|lastSeenFloor|storyReviews|dedupReview)/.test(k))delete row[k];
    for(const e of row.entries||[])for(const k of Object.keys(e))
        if(/^(?:_bbmemSourceRollback|source|creationFloor|createdFloor|lastSeenFloor|embedding|lastHit|hitCount|hitScore|missStreak)/.test(k))delete e[k];
    row.source='manual';
    return row;
}
export function relayFile(file,selection){
    const data={};
    for(const k of relayGroups){
        const rows=rowsOf(k,file.data[k]).filter(r=>selection.has(k+'/'+r.id)).map(relayRow);
        if(!rows.length)continue;
        data[k]=k==='map'?{locations:Object.fromEntries(rows.map(r=>[r.id,r]))}:
            k==='clueBoard'?{nodes:rows.filter(r=>!r.fromNodeId),connections:rows.filter(r=>r.fromNodeId)}:rows;
        validateGroup(k,data[k]);
        for(const row of rows)checkShape(k,row);
    }
    if(!Object.keys(data).length)throw Error('请勾选要接续的资料');
    if(typeof file.origin?.chatId!=='string'||!file.origin.chatId.trim()||typeof file.origin.character!=='string'||!file.origin.character.trim())throw Error('缺少角色或聊天来源，请从酒馆重新导出');
    const missing=referenceErrors(data);
    if(missing.length)throw Error('请一并选择关联资料 '+missing.slice(0,6).join('、'));
    validateLinks(data);
    const {chatId,character,slot}=file.origin;
    return {schema:relaySchema,origin:{chatId,character,slot},exportedAt:Date.now(),data};
}
export function previewRelay(prev,origin,file){
    if(file?.schema!==relaySchema||!file.data||!origin?.character||!origin.chatId||typeof file.origin?.chatId!=='string'||
        origin.character!==file.origin.character||file.origin.chatId===origin.chatId)throw Error('接续包只用于同角色或群组的另一个新聊天');
    if(groups.some(k=>rowsOf(k,prev[k]).length)||prev.map?.world)throw Error('目标资料库非空，请切换至空白聊天与空槽');
    const ids=new Set();
    for(const [k,v] of Object.entries(file.data)){
        if(!relayGroups.includes(k))throw Error('未知接续集合 '+k);
        validateGroup(k,v);
        for(const row of rowsOf(k,v))ids.add(k+'/'+row.id);
    }
    const clean=relayFile(file,ids),next={...prev,...clean.data},applied=[],locks=[];
    for(const [k,v] of Object.entries(clean.data))for(const row of rowsOf(k,v)){
        const label=k+'/'+row.id+' · '+(row.title||row.name||row.event||row.label||row.text||'');
        applied.push(label);
        if(isProtected(row))locks.push('保留保护 '+label);
    }
    return {next,applied,locks};
}
