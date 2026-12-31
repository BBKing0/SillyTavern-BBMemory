import {getSettings,getNpcProfiles,scheduleAutoBackup,updateSettings} from './memory-store.js';
import {getMap} from './map-store.js';
import {watchSource,inOrder} from './extraction-safety.js';
import {getUserLocalForage} from './user-storage.js';
import {cyrb53Hash} from './message-state.js';
import {periods,plainStory,inlineReport,parseReport,emptyWorld,validateWorld,worldView,worldCue} from './world-model.js';

const context=()=>SillyTavern.getContext();
const notify=(text,kind='info')=>globalThis.bbMemoryShowToast?.(text,kind);
export function signalWorld(){
    if(typeof globalThis.dispatchEvent==='function')globalThis.dispatchEvent(new CustomEvent('bb-memory-world-change'));
}
const key=chat=>'bb_map_chat_'+chat;
const sourceHash=m=>String(cyrb53Hash(JSON.stringify([m.send_date,m.swipe_id??0,m.mes])));
const isReply=m=>!!m&&!m.is_user&&(!m.is_system||m._bbmem_hideSource==='plugin')&&!!m.mes;
const latest=()=>context().chat?.findLastIndex(isReply)??-1;
const active=()=>getSettings().enabled&&getSettings().worldEnabled;
const paused=()=>globalThis.bbMemoryTemporary?.()?.extract===false;
const contract='只报告本轮明确发生且玩家可知的状态，缺项省略。day是故事日整数，period选'+periods.join('/')+'。地点与人名用原称。people每人一行，状态选在场/抵达/在途/计划/离开/未知。计划不是抵达。示例结构 {"day":2,"period":"上午","place":"广场","people":[["祭司","抵达","广场"]]}。不要照抄示例。';
function validSource(e,chat){
    if(!e.source)return true;
    if(e.source.chat!==String(chat))return !e.inactive;
    const m=context().chat[e.source.floor];
    return isReply(m)&&sourceHash(m)===e.source.hash;
}
export function projectWorld(chat,map,npcs){
    return worldView(map,npcs,e=>validSource(e,chat),latest());
}
export async function worldSnapshot(){
    const {chatId}=context();
    if(!chatId||!active())return null;
    const verify=watchSource(chatId);
    const map=await getMap(chatId);verify();
    const v=projectWorld(chatId,map,[]);
    const s=getSettings();
    const budget=Object.fromEntries(['apiGuard','guardAbsolute','guardBatch','guardRatio','guardMinimum','guardWindow','apiContextLimit'].map(k=>[k,s[k]]));
    return {budget,day:v.day,period:v.period,mode:s.worldMode,protection:s.worldProtection,reveal:s.worldReveal,place:v.name(v.place),stale:v.stale};
}
export function prepareWorld(chat,map,npcs,query,settings){
    const view=projectWorld(chat,map,npcs);
    const people=new Map(view.people.map(p=>[p.id,p]));
    const visible=npcs.filter(n=>people.has(n.id)).map(n=>{
        const p=people.get(n.id);
        return {...n,location:p.current?view.name(p.place):''};
    });
    const cue=worldCue(view,settings,query);
    if(settings.worldReport==='inline'&&!paused())cue.text+='\n正文后如有变化附 [BB_WORLD]严格JSON[/BB_WORLD]，放在可选的 [BBP_CONTROL] 之前。'+contract;
    return {npcs:visible,map:{...map,locations:view.locations},cue};
}

async function change(chat,verify,work){
    return inOrder('world:'+chat,async()=>{
        const lf=getUserLocalForage();
        for(let i=0;i<3;i++){
            verify();
            const before=await lf.getItem(key(chat)),map=structuredClone(before||{locations:{}});
            map.world??=emptyWorld();
            if(work(map)===false)return false;
            validateWorld(map.world);
            try{await lf.setItem(key(chat),map,{expected:before,verify});}
            catch(e){if(i<2&&e.message.includes('资料已变化'))continue;throw e;}
            scheduleAutoBackup(chat);signalWorld();return true;
        }
    });
}
const attempted=new Set();
export async function receiveWorld(floor,type='normal',fresh=true){
    if(!active()||paused()||getSettings().worldReport==='manual'||['quiet','impersonate','first_message'].includes(type))return;
    const {chatId,chat}=context(),m=chat?.[floor];
    if(!chatId||!Number.isInteger(floor)||!isReply(m))return;
    const hash=sourceHash(m),id='reply-'+cyrb53Hash(String(chatId))+'-'+floor+'-'+hash;
    const guard=watchSource(chatId,[floor]),method=getSettings().worldReport;
    const verify=()=>{guard();if(!active()||paused()||sourceHash(m)!==hash||method!==getSettings().worldReport)throw Error('来源已变化，忽略旧世界回报');};
    let raw;
    if(method==='separate'){
        if(!fresh||floor!==latest())return;
        const attempt=JSON.stringify([chatId,guard.version,id]);
        if(attempted.has(attempt))return;
        attempted.add(attempt);
        const map=await getMap(chatId);
        if(map.world?.events.some(e=>e.id===id))return;
        const {callApi,cleanAiMessage}=await import('./auto-generator.js');
        const text=cleanAiMessage(m.mes);
        if(!text.trim())return;
        verify();notify('正在独立提取世界状态…');
        const view=projectWorld(chatId,map,[]);
        const prompt=contract+'没有变化返回 {}。当前第'+view.day+'天 '+view.period+'，'+view.name(view.place)+'。只返回 JSON。\n正文\n'+text;
        raw=JSON.parse(await callApi(prompt,{kind:'独立世界回报',rejectTruncated:true,verify}));
        if(raw&&Object.keys(raw).length===0){notify('世界状态没有变化');return;}
    }else{
        raw=inlineReport(m.mes);
        if(!raw){if(m.mes.includes('[BB_WORLD]'))throw Error('世界回报不完整，保留最后已知状态');return;}
    }
    const npcs=await getNpcProfiles(chatId);
    let locked=0;
    const saved=await change(chatId,verify,map=>{
        const w=map.world;
        if(w.events.some(e=>e.id===id&&e.source?.chat===String(chatId)))return false;
        const delta=parseReport(raw,map,npcs);
        delta.people=delta.people.filter(([who])=>{
            const n=npcs.find(n=>n.id===who);
            if(w.people[who]?.known===false)return false;
            if(n.manualLock?.all||n.manualLock?.fields?.includes('location')){locked++;return false;}
            return true;
        });
        if(!delta.day&&!delta.period&&!delta.place&&!delta.people.length)return false;
        const event={id,...delta,source:{chat:String(chatId),floor,hash}};
        const index=w.events.findIndex(e=>(e.source?.chat===String(chatId)&&e.source.floor>floor)||(e.chat===String(chatId)&&e.floor>=floor));
        w.events.splice(index<0?w.events.length:index,0,event);
    });
    if(locked)notify('有 '+locked+' 项位置已锁定，未接受变更','warning');
    if(saved)notify('世界状态已更新 · 第 '+floor+' 楼','success');
}
export async function reconcileWorld(){
    const {chatId}=context();if(!chatId||!active())return;
    await change(chatId,watchSource(chatId),map=>{
        let dirty=false;
        for(const event of map.world.events)if(event.source?.chat===String(chatId)){
            const inactive=!validSource(event,chatId);
            if(!!event.inactive!==inactive){event.inactive=inactive;dirty=true;}
        }
        return dirty;
    });
}
export function filterWorld(){
    const settings=context().extensionSettings;
    if(!settings)return;
    const id='bb-memory-world-v1',list=Array.isArray(settings.regex)?settings.regex:[];
    const filter={id,scriptName:'BB-Memory · 世界回报隐藏',findRegex:'/\\[BB_WORLD\\][\\s\\S]*?(?:\\[\\/BB_WORLD\\]|$)/g',replaceString:'',trimStrings:[],placement:[2],disabled:false,markdownOnly:true,promptOnly:true,runOnEdit:true,substituteRegex:0,minDepth:null,maxDepth:null};
    if(active()||list.some(r=>r.id===id))settings.regex=[filter,...list.filter(r=>r.id!==id)];
}
export function initWorld(){
    filterWorld();signalWorld();
    const ctx=context(),ev=ctx.eventSource,types=ctx.eventTypes||ctx.event_types||{};
    const warn=e=>notify('世界状态 · '+e.message,'warning');
    if(ev&&types.MESSAGE_RECEIVED)ev.on(types.MESSAGE_RECEIVED,(i,type)=>{void receiveWorld(Number(i),type).catch(warn);});
    for(const name of ['MESSAGE_EDITED','MESSAGE_SWIPED','MESSAGE_DELETED'])if(ev&&types[name])ev.on(types[name],i=>{
        void reconcileWorld().then(()=>name!=='MESSAGE_DELETED'&&receiveWorld(Number(i),'edit',false)).catch(warn);
    });
}
export async function openWorld(chat){
    if(!chat)throw Error('请先打开聊天');
    const verify=watchSource(chat),[map,npcs,{mountAtlas}]=await Promise.all([getMap(chat),getNpcProfiles(chat),import('./world-ui.js')]);
    verify();
    const dialog=document.createElement('dialog');dialog.className='bb-atlas';
    document.body.append(dialog);dialog.onclose=()=>dialog.remove();
    const settings=getSettings();
    mountAtlas(dialog,{map,npcs,settings,view:m=>projectWorld(chat,m,npcs),floor:latest(),chat,
        close:()=>dialog.close(),save:async(next,options)=>{
            verify();
            await change(chat,verify,current=>{
                if(JSON.stringify(current.world)!==JSON.stringify(map.world||emptyWorld())||JSON.stringify(current.locations)!==JSON.stringify(map.locations))
                    throw Error('地图已变化，请关闭重开后编辑');
                current.world=next.world;
            });
            verify();updateSettings(options);filterWorld();signalWorld();
            dialog.close();notify('世界设置已保存，下次生成生效','success');
            await openWorld(chat);
        }});
    dialog.showModal();
}
