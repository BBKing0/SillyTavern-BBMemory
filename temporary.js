import {getSettings,updateSettings,saveChatMetadata,clearAllData} from './memory-store.js';
import {initializeUserStorage} from './user-storage.js';
import {getCharacterId,getBoundSlotName,getSlotOwnerChatId,clearChatSlotBinding,createEmptySlot,cloneSlot,loadFromSlot,saveToSlot,verifyTemporarySlot,removeLocalTemporary} from './memory-slots.js';

const ctx=()=>SillyTavern.getContext();
const all=()=>getSettings().temporarySlots||[];
const active=r=>r.chat===String(ctx().chatId)&&r.character===getCharacterId();
export function temporary(chat=ctx().chatId,character=getCharacterId()){
    return all().find(r=>r.chat===String(chat)&&r.character===character);
}
export function bridge(){
    const current=temporary();
    return current?{...current}:null;
}
function persist(row,drop=false){
    const others=all().filter(r=>r.token!==row.token);
    updateSettings({temporarySlots:drop?others:[...others,row]});
    if(typeof document!=='undefined')refreshTemporary();
}
const toast=(msg,type='info')=>globalThis.bbMemoryShowToast?.(msg,type);
function verify(row){
    if(temporary(row.chat,row.character)?.token!==row.token||getBoundSlotName(row.character,row.chat)!==row.name)throw Error('临时档归属已改变，操作已停止');
}
export async function startTemporary(character,chat,source,extract=false){
    const token=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join(''),name='小剧场-'+token.slice(0,12);
    const row={character,chat:String(chat),source,name,token,extract,presets:false,created:Date.now()};
    if(!active(row)||getBoundSlotName(character,chat)||temporary(chat,character))throw Error('聊天已切换或已有绑定');
    if(source)await cloneSlot(character,source,name,{syncCloud:false,boundChatId:chat,temporaryToken:token});
    else await createEmptySlot(character,name,{localOnly:true,temporaryToken:token});
    if(!active(row))throw Error('聊天已切换，未加载副本');
    await loadFromSlot(character,chat,name);
    if(!active(row)||await getSlotOwnerChatId(character,name)!==row.chat)throw Error('未能确认聊天和临时档的绑定');
    persist(row);
    const c=ctx();
    if(c.chatMetadata){
        c.chatMetadata.bb_temp_token=token;
        try{if(!await saveChatMetadata(c))throw Error();}catch{toast('本地临时档已建立，聊天标识未确认，自动删除聊天将受限','warning');}
    }
    return row;
}
export async function promote(row,keep){
    verify(row);
    if(await getSlotOwnerChatId(row.character,row.name)!==row.chat)throw Error('请在原设备上转正，本机缺少匹配副本');
    const r=await saveToSlot(row.character,row.chat,row.name,{syncCloud:false,expectChatId:row.chat,bindChat:false});
    verify(row);
    if(!r.data||await getSlotOwnerChatId(row.character,row.name)!==row.chat)throw Error('未能核实保存结果，临时标识已保留');
    if(keep&&row.presets){
        if(!globalThis.bbPresetsTemporary?.keep)throw Error('需要兼容的 BBPresets 才能保留联动');
        await globalThis.bbPresetsTemporary.keep({...row,stamp:r.data._slotCreatedAt});
    }
    verify(row);
    persist(row,true);
    if(active(row)&&ctx().chatMetadata?.bb_temp_token===row.token){delete ctx().chatMetadata.bb_temp_token;await saveChatMetadata(ctx()).catch(()=>toast('转正成功，聊天标识更新待确认','warning'));}
    return '已转为本地长期档，保留原 ID 与绑定。可在存档页提交云端。';
}
async function removeNative(row,check){
    if(!row.character.startsWith('char:')||!row.chat||/[\\/\x00-\x1f]/.test(row.chat)||!ctx().getRequestHeaders)throw Error('无法安全定位原生单人聊天，已保留待清理');
    const avatar_url=row.character.slice(5);
    if(!ctx().characters?.some(c=>c.avatar===avatar_url))throw Error('原角色已变化，保留待清理');
    const post=async(path,body)=>{
        check();
        const r=await fetch('/api/chats/'+path,{method:'POST',headers:ctx().getRequestHeaders(),body:JSON.stringify({avatar_url,...body}),signal:AbortSignal.timeout(15000)});
        if(!r.ok)throw Error('酒馆未确认操作，保留待清理');
        return r.json();
    };
    const data=await post('get',{file_name:row.chat});
    if(!Array.isArray(data)||data[0]?.chat_metadata?.bb_temp_token!==row.token)throw Error('旧聊天标识不符，未执行删除');
    if((await post('delete',{chatfile:row.chat+'.jsonl'}))?.ok!==true)throw Error('酒馆未确认删除，保留待清理');
}
export async function discard(row,removeChat=false){
    const check=()=>{
        verify(row);
        if(!ctx().chatId||row.chat===String(ctx().chatId))throw Error('请离开该聊天后再清理');
        const bindings=getSettings().chatSlotBindings?.entries?.[row.character]||{};
        if(Object.entries(getSettings().chatSlotBindings?.entries||{}).some(([id,v])=>id!==row.character&&v[row.chat]))throw Error('不同角色存在同名聊天，已停止清理');
        if(Object.entries(bindings).some(([chat,v])=>chat!==row.chat&&v.slotName===row.name))throw Error('此档还有其他聊天绑定，已停止清理');
    };
    check();await initializeUserStorage({verify:true});
    await verifyTemporarySlot(row);
    if(removeChat&&!row.nativeDeleted){
        await removeNative(row,check);
        row={...row,nativeDeleted:true};persist(row);
    }
    check();
    await clearAllData(row.chat,{localOnly:true});
    check();await removeLocalTemporary(row);
    clearChatSlotBinding(row.character,row.chat);
    persist(row,true);
    let linked='';
    if(row.hadPresets||row.presets){
        try{
            if(!globalThis.bbPresetsTemporary?.drop)throw Error('未检测到兼容的 BBPresets');
            const count=await globalThis.bbPresetsTemporary.drop(row);
            linked=' · '+count+' 个联动副本移至 BBPresets 已删除';
        }catch(e){linked=' · 联动副本清理待确认，'+e.message;}
    }
    return '本地临时档已清理 · 未上传临时槽 · 聊天'+(row.nativeDeleted?'已删除':'保留')+linked;
}
function button(parent,title,cb){
    const b=document.createElement('button');b.type='button';b.className='menu_button';b.textContent=title;
    b.onclick=async()=>{
        const panel=b.closest('dialog');
        if(panel?.dataset.busy)return;
        if(panel)panel.dataset.busy='1';
        b.disabled=true;b.textContent='处理中…';
        try{const msg=await cb();if(msg){panel?.close();toast(msg,'success');}}
        catch(e){toast(e.message,'error');if(panel)panel.querySelector('output').textContent=e.message;}
        finally{if(panel)delete panel.dataset.busy;b.disabled=false;b.textContent=title;}
    };parent.append(b);return b;
}
function checkbox(d,text,on=false){
    const label=document.createElement('label'),input=document.createElement('input');
    input.type='checkbox';input.checked=on;label.append(input,' '+text);d.append(label);return input;
}
export function showTemporary(row){
    const d=document.createElement('dialog');d.className='bb-temp-dialog';
    const heading=document.createElement('h3');heading.textContent='临时小剧场 · '+row.name;
    const p=document.createElement('p');p.textContent='聊天 '+row.chat+' · '+row.character+' · 来源 '+(row.source||'空档')+'。暂留可随时继续，转正沿用当前绑定。';
    d.append(heading,p,document.createElement('output'));
    if(active(row)){
        const auto=checkbox(d,'允许本档自动提取（仍遵守全局开关）',row.extract);
        const linked=checkbox(d,'启用独立的灵感和世界任务副本',row.presets);
        linked.disabled=!globalThis.bbPresetsTemporary;
        if(!globalThis.bbPresetsTemporary)d.append(' 未检测到兼容的 BBPresets。旧版不支持自动暂停，请先停用旧版联动。');
        button(d,'保存选项',async()=>{
            verify(row);
            const next={...row,extract:auto.checked,presets:linked.checked,hadPresets:row.hadPresets||linked.checked};
            persist(next);
            try{await globalThis.bbPresetsTemporary?.refresh?.();}
            catch(e){verify(next);persist(row);throw e;}
            return '临时档选项已保存';
        });
    }
    const keep=row.presets&&checkbox(d,'转正时保留联动副本绑定',true);
    button(d,'转长期',()=>promote(row,!!keep?.checked));
    button(d,'暂留',()=>d.close());
    if(!active(row)){
        const chat=checkbox(d,row.nativeDeleted?'原聊天已删除，仅重试本地清理':'同时删除对应酒馆聊天「'+row.chat+'」');
        chat.disabled=!!row.nativeDeleted;
        if(row.hadPresets||row.presets)d.append('删除临时档也会尝试把未绑定的联动副本移至 BBPresets 已删除。');
        button(d,'删除临时档',async()=>{
            if(!confirm('确认删除 '+row.character+' 的临时档「'+row.name+'」'+(chat.checked?'以及聊天「'+row.chat+'」？':'？酒馆聊天将保留。')))return;
            return discard(row,chat.checked);
        });
    }
    document.body.append(d);d.oncancel=e=>{if(d.dataset.busy)e.preventDefault();};d.showModal();return new Promise(resolve=>{d.onclose=()=>{d.remove();resolve();};});
}
export function refreshTemporary(){
    const hub=document.getElementById('bb_hub_temporary');
    if(hub){
        const row=temporary();hub.style.display=row?'flex':'none';
        hub.textContent=row?'临时 · '+(row.source||'空档')+' · '+(row.extract?'随全局':'暂停提取')+' / 转长期':'';
        hub.onclick=row?()=>showTemporary(row):null;
    }
    const root=document.getElementById('bb_temporary_slots');if(!root)return;
    root.replaceChildren();
    for(const row of all())button(root,(active(row)?'当前 · ':'暂留 · ')+row.name,()=>{showTemporary(row);});
}
