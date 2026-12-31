import assert from 'node:assert/strict';

const bank = new Map();
const lf = {
    async getItem(key) { return structuredClone(bank.get(key) ?? null); },
    async setItem(key, value) { bank.set(key, structuredClone(value)); return value; },
    async removeItem(key) { bank.delete(key); },
    async keys() { return [...bank.keys()]; },
    async iterate(fn) { for (const [key, value] of bank) { const result = fn(structuredClone(value), key); if (result !== undefined) return result; } },
};
const ctx = { chatId: 'extract', characterId: 0, characters: [{ name: 'player', avatar: 'player.png' }],
    chat: [], chatMetadata: {}, extensionSettings: {}, libs: { localforage: lf },
    saveSettingsDebounced() {}, saveMetadataDebounced() {}, saveChatDebounced() {} };
globalThis.SillyTavern = { getContext: () => ctx };
globalThis.window = globalThis;
globalThis.toastr = { info() {}, warning() {}, success() {}, error() {} };
globalThis.bbMemoryShowToast = () => {};
globalThis.fetch = async url => {
    assert.equal(url, '/api/users/me');
    return { ok: true, json: async () => ({ handle: 'extraction-test', created: 1 }) };
};
const storage = await import('../user-storage.js');
await storage.initializeUserStorage();
const store = await import('../memory-store.js');
const contextApi = await import('../extraction-context.js');
const updates = await import('../extraction-updates.js');
const generator = await import('../auto-generator.js');
const curator = await import('../memory-curator.js');
store.updateSettings({ autoBackupEnabled: false, embeddingEnabled: false, autoGenMode: 'main',
    extractionUpdateConfirm: false, extractionRecentMemoryCount: 5 });

const rt=await import('../realtime-memory.js'), slots=await import('../memory-slots.js');
const lfUser=storage.getUserLocalForage();
let failures=0;
async function check(name,fn) {
    try { await fn(); console.log('PASS',name); }
    catch(error) { failures++; console.error('FAIL',name,error.stack); process.exitCode=1; }
}
globalThis.BroadcastChannel=undefined;
globalThis.document={querySelector:()=>null,querySelectorAll:()=>[],getElementById:()=>null};
store.updateSettings({autoGenMode:'custom',autoGenEndpoint:'https://mock.invalid',autoGenEnabled:true,contextWindowExchanges:1,realtimeEnabled:false});
let answer='not-json', requests=[];
globalThis.fetch=async(url,options)=>{
    if(url==='/api/users/me')return {ok:true,json:async()=>({handle:'extraction-test',created:1})};
    assert.equal(new URL(url).hostname,'mock.invalid');
    requests.push(JSON.parse(options.body).messages.at(-1).content);
    return {ok:true,json:async()=>({usage:{prompt_tokens:333,completion_tokens:9},choices:[{message:{content:answer}}]})};
};
function setup(id) {
    ctx.chatId=id;
    ctx.chat=[{is_user:true,mes:id},{mes:'the reply'},{is_user:true,mes:'user'},{mes:'another reply'},{is_user:true,mes:'go'}];
}
const api=await import('../world.js'),model=await import('../world-model.js');
const {getMap}=await import('../map-store.js');
const {buildClueBoardInjection}=await import('../clue-board.js');
const map={locations:{
    city:{id:'city',name:'王城'},
    church:{id:'church',name:'教堂',parentId:'city',edges:[{toId:'square',distance:'2 km',pathType:'步行'}]},
    square:{id:'square',name:'广场',parentId:'city'},private:{id:'private',name:'密室'}
},world:{...model.emptyWorld(),people:{p:{home:'church',routines:[{day:2,period:'夜晚',place:'square'}]},hidden:{known:false}},
    sites:{private:{known:false},church:{open:['上午']}}}};
const npcs=[{id:'p',name:'祭司',npcTier:'core',location:'教堂'},{id:'hidden',name:'影子'}];
const report=r=>'场景正文[BB_WORLD]'+JSON.stringify(r)+'[/BB_WORLD][BBP_CONTROL]{"secret":"幕后计划"}[/BBP_CONTROL]';
const getView=async()=>api.projectWorld('stage',await getMap('stage'),npcs);
ctx.chatId='stage';ctx.chat=[{is_user:true,mes:'跨年'}];
await lfUser.setItem('bb_map_chat_stage',map);
await lfUser.setItem('bb_npc_chat_stage',npcs);
await check('old archives opt out, extraction strips both protocols',async()=>{
    assert.equal(await api.worldSnapshot(),null);
    assert.equal(generator.cleanAiMessage(report({day:1})),'场景正文');
    assert.equal(model.plainStory('正文[BB_WORLD]{'),'正文');
    store.updateSettings({worldEnabled:true});api.filterWorld();api.filterWorld();
    assert.equal(ctx.extensionSettings.regex.length,1);
    const regex=ctx.extensionSettings.regex[0].findRegex;
    assert.equal(report({}).replace(new RegExp(regex.slice(1,-2),'g'),'').includes('BB_WORLD'),false);
});
await check('plans, actual arrival, day schedule, visibility and travel',async()=>{
    ctx.chat.push({mes:report({day:2,period:'夜晚',place:'教堂',people:[['祭司','计划','广场']]})});
    await api.receiveWorld(1);
    const initial=await getView();
    assert.equal(initial.people.length,1);assert.equal(initial.people[0].planned,'square');
    assert.equal(initial.people[0].place,null);assert.equal(initial.open('church'),false);
    assert.match(model.travelEstimate(initial,'square'),/30 分钟/);
    const ai={mes:report({place:'广场',people:[['祭司','抵达','广场']]}),swipe_id:0};
    ctx.chat.push(ai);
    await Promise.all([api.receiveWorld(2),api.receiveWorld(2)]);
    assert.equal((await getMap('stage')).world.events.length,2);
    const result=api.prepareWorld('stage',await getMap('stage'),npcs,'广场',store.getSettings());
    assert.equal(result.npcs[0].location,'广场');
    await lfUser.setItem('bb_map_chat_stage',map,{manual:true});
    assert.equal((await getView()).place,'square','stale map write must preserve new receipts');
    const verified=structuredClone(npcs);
    verified[0].manualLock={all:true};
    const locked=api.prepareWorld('stage',await getMap('stage'),verified,'祭司',store.getSettings());
    assert.equal(locked.npcs[0].location,'教堂');
    assert.match(locked.cue.text,/人工核验地点教堂/);
    assert.doesNotMatch(locked.cue.text,/当前位置广场/);
    assert.match(result.cue.text,/当前位置广场，通常在教堂/);assert.doesNotMatch(result.cue.text,/影子|密室/);
    assert.equal(requests.length,0);
});
await check('missing, swipe, return, edit, delete and old response',async()=>{
    const original=ctx.chat[2].mes;
    ctx.chat[2].mes='没有回报';ctx.chat[2].swipe_id=1;
    await api.reconcileWorld();
    assert.equal((await getView()).place,'church');assert.ok((await getView()).stale);
    ctx.chat[2].mes=report({place:'教堂',people:[['祭司','在途','广场']]});
    await api.receiveWorld(2,'edit',false);
    assert.match((await getView()).people[0].description,/在途/);
    ctx.chat[2].mes=original;ctx.chat[2].swipe_id=0;
    await api.reconcileWorld();
    assert.equal((await getView()).place,'square');
    ctx.chat.push({mes:'无新消息'});assert.match((await getView()).people[0].description,/最后已知位置广场/);
    ctx.chat.splice(2);await api.reconcileWorld();assert.equal((await getView()).place,'church');
    assert.equal(requests.length,0);
});
await check('manual mode, paid single flight, invalid and late response',async()=>{
    ctx.chat.push({mes:report({day:77})});
    store.updateSettings({worldReport:'manual'});await api.receiveWorld(2);
    assert.equal((await getView()).day,2);
    store.updateSettings({worldReport:'separate'});answer='{"day":4,"period":"上午"}';
    await Promise.all([api.receiveWorld(2),api.receiveWorld(2)]);
    assert.equal(requests.length,1);assert.equal((await getView()).day,4);
    assert.doesNotMatch(requests[0],/幕后计划|BB_WORLD|77/);
    ctx.chat.push({mes:'晚归'});answer='{"day":';await assert.rejects(api.receiveWorld(3));
    assert.equal((await getView()).day,4);
    const send=globalThis.fetch;
    globalThis.fetch=async(url,opts)=>{if(url.includes('mock.invalid'))ctx.chat[4].mes='已编辑';return send(url,opts);};
    ctx.chat.push({mes:'旧回复'});answer='{"day":100}';
    await assert.rejects(api.receiveWorld(4));globalThis.fetch=send;
    assert.equal((await getView()).day,4);
});
await check('world archive, lock, branch, map-only export and malformed settings',async()=>{
    const full=JSON.parse(await store.exportMemories('stage'));
    const {selectGroups,openProject}=await import('../studio-format.js');
    const part=selectGroups(openProject(full),['map']);
    assert.equal(part.data.map.world.people.p.home,'church');
    const {previewArchive}=await import('../studio-import.js');
    assert.equal(previewArchive({map:{locations:{}}},part,'append').next.map.world.events.length,full.data.map.world.events.length);
    const char=slots.getCharacterId();
    await slots.saveToSlot(char,'stage','story',{syncCloud:false});
    await slots.cloneSlot(char,'story','if',{syncCloud:false,boundChatId:'other'});
    await assert.rejects(slots.loadFromSlot(char,'other','if'),/聊天已切换/);
    ctx.chatId='other';
    const copy=await slots.loadFromSlot(char,'other','if');
    assert.equal(copy.data.map.world.people.p.home,'church');
    part.data.map.world.sites.city={background:'javascript:test'};
    assert.throws(()=>openProject(part),/背景/);
});
await check('three investigation policies preserve player hypotheses',async()=>{
    const board={nodes:[{id:'a',label:'证据',note:'怀疑A'}],connections:[]};
    for(const [clueNarrative,title] of [['fixed','固定真相'],['dynamic','动态真相'],['free','自由叙事']]){
        store.updateSettings({clueNarrative});
        const text=buildClueBoardInjection(board);
        assert.ok(text.includes(title)&&text.includes('玩家推测不是事实'));
    }
});
