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
await check('bad response keeps floor visible and prevents repeated billing',async()=>{
    setup('bad'); await generator.onMessageReceived(4,{delay:0});
    assert.ok(!ctx.chat[1]._bbmem_extracted&&!ctx.chat[1].is_system);
    await generator.onMessageReceived(4,{delay:0});assert.equal(requests.length,1);
});
await check('concurrent realtime writes',async()=>{
    setup('parallel');
    await Promise.all(['First','Second'].map((text,i)=>rt.saveRealtimeDetailsWithSlots(ctx.chatId,[{kind:'detail',text}],{settings:store.getSettings(),floor:i+1,sceneKey:'S'})));
    assert.deepEqual((await store.getRealtimeMemories(ctx.chatId)).map(e=>e.text).sort(),['First','Second']);
});
await check('candidate belongs to original chat',async()=>{
    setup('B');
    const rows=generator.buildExtractedCandidates({memories:[{title:'A',content:'only A'}]},'A',{sourceChatId:'A'});
    await assert.rejects(generator.saveExtractedCandidates('B',rows));
    assert.equal((await store.getMemories('B')).length,0);
});
await check('slot includes schedules, edges, timeline and related references',async()=>{
    setup('slot');
    await store.addRealtimeMemories('slot',[{text:'rt-fake',kind:'detail'},{text:'fake schedule',kind:'schedule',dayLabel:'Monday'}]);
    const m=await store.addMemory('slot',{title:'first',content:'First'});
    await store.addMemory('slot',{title:'second',content:'Second',relatedMemoryIds:[m.id]});
    const t=await store.upsertTimeline('slot',{name:'Story',entries:[]});
    await store.addMilestone('slot',{event:'story begins',timelineId:t.id});
    await lfUser.setItem('bb_map_chat_slot',{locations:{a:{id:'a',name:'city',edges:[{toId:'b'}]},b:{id:'b',name:'home',parentId:'a',edges:[]}}});
    await lfUser.setItem('bb_clue_board_slot',{nodes:[{id:'n',refType:'mem',refId:m.id}],connections:[]});
    const saved=await slots.saveToSlot('player','slot','Test');
    assert.ok(saved.cloudDataSynced);
    assert.ok(Object.values(ctx.chatMetadata).some(x=>String(x).includes('fake schedule')));
    const {data}=await slots.loadFromSlot('player','slot','Test');
    assert.equal(data.realtime.length,2);
    assert.equal(data.milestones[0].timelineId,data.timeline[0].id);
    assert.equal(data.memories[1].relatedMemoryIds[0],data.memories[0].id);
});
await check('1001 memories and 500 core milestones',async()=>{
    setup('long');
    const seed=await store.addMemory('long',{title:'rice',content:'a bowl of rice',hiddenNotes:[{content:'DO_NOT_SEND',allowInjection:false}]});
    const mm=await store.addMilestone('long',{event:'cafe',memoryTier:'core'});
    await lfUser.setItem('bb_mem_chat_long',Array.from({length:1001},(_,i)=>({...seed,id:'mem'+i,storyTime:'day'+i})));
    answer='{"memories":[]}';
    for (const n of [0,100,500]) {
        const rows=Array.from({length:n},(_,i)=>({...mm,id:'milestone-'+i,event:'He went to a cafe. '+i}));
        await lfUser.setItem('bb_milestone_chat_long',rows);
        contextApi.captureInjectionContext('long',ctx.chat[0],{milestone:rows});
        contextApi.bindInjectionContextToResponse('long',ctx.chat[1],ctx.chat[0]);
        await generator.extractFromContext('long','Hello Hi.',{floors:[1]});
        console.log(n,'core, chars',requests.at(-1).length);
    }
    assert.ok(!requests.at(-1).includes('DO_NOT_SEND'));
    assert.ok(requests.at(-1).length<100000);
});

const ops=await import('../library-ops.js'),rules=await import('../protection.js');
const fmt=await import('../studio-format.js'),imp=await import('../studio-import.js');
const meter=await import('../api-monitor.js'),safety=await import('../extraction-safety.js');
await check('guard, approve once, actual usage and identical unmonitored message',async()=>{
    setup('guard');store.updateSettings({guardAbsolute:12,apiMonitor:true,apiGuard:true});
    const n=requests.length, text='a'.repeat(100);
    globalThis.confirm=()=>false;
    await assert.rejects(generator.callCustomApi(text),/未发送/);
    assert.equal(requests.length,n);
    globalThis.confirm=()=>true;
    await generator.callCustomApi(text);
    assert.equal(meter.usageLog()[0].actualIn,333);
    assert.equal(meter.usageLog()[0].actualOut,9);
    globalThis.confirm=()=>false;
    await assert.rejects(generator.callCustomApi(text),/未发送/);
    assert.equal(requests.length,n+1);
    store.updateSettings({guardAbsolute:64000,apiMonitor:false});
    await generator.callCustomApi(text);
    assert.equal(requests.at(-1),requests.at(-2));
    store.updateSettings({apiMonitor:true,guardBatch:100});
    const batch={};
    await generator.callCustomApi(text,{batch});
    await assert.rejects(generator.callCustomApi(text,{batch}),/未发送/);
    store.updateSettings({guardBatch:96000});
});
await check('bad envelopes, isolated repair and swipe protection',async()=>{
    setup('bad');
    for(const bad of ['','{}','{"memories": [', '{"npc":{} }','{"timeline":[null]}'])assert.throws(()=>safety.parseEnvelope(bad));
    assert.deepEqual(safety.parseEnvelope('{"memories":[],}'),{memories:[]});
    const n=requests.length;
    await generator.reextractFloor('bad',1,{repair:'{"memories":[]}'});
    assert.equal((await safety.readQueue('bad')).issues.length,0);
    assert.equal(requests.length,n);
    const verify=safety.watchSource('bad',[0,1]);
    ctx.chat[1].swipe_id=1;
    assert.throws(verify);
});
await check('time field, all groups, child removal and lock metadata protection',async()=>{
    setup('locks');
    const old={id:'test',storyTime:'Monday',storyTimeSort:1,content:'rice',manualLock:{fields:['storyTime']}};
    rules.checkLocked(old,{...old,content:'dinner'});
    assert.throws(()=>rules.checkLocked(old,{...old,storyTimeSort:3}));
    for(const k of rules.groups){
        const row={...old,manualLock:{all:true}};
        const g=v=>k==='map'?{locations:{test:v}}:k==='clueBoard'?{nodes:[v],connections:[]}:[v];
        const key=rules.libraryKeys[k]+'locks';
        await lfUser.setItem(key,g(row));
        await assert.rejects(lfUser.setItem(key,g({...row,content:'no rice'})));
        await assert.rejects(lfUser.setItem(key,g({...row,manualLock:null})));
        await assert.rejects(lfUser.setItem(key,ops.emptyGroup(k)));
        await lfUser.setItem(key,g({...row,hitScore:4}));
        await ops.editManual('locks',k,'test',{content:'lunch'});
        assert.equal(rules.rowsOf(k,await lfUser.getItem(key))[0].manualLock.all,true);
    }
    for(const key of ['edges','entries']){
        const r={id:'t',[key]:[{id:'a',text:'rice'}],manualLock:{children:[{key,id:'a',fields:[]}]}};
        assert.throws(()=>rules.checkLocked(r,{...r,[key]:[]}));
        assert.throws(()=>rules.checkLocked(r,null));
    }
});
await check('Studio parity, correct author only, three-way conflicts, idempotence and undo',async()=>{
    setup('author');
    const {readFileSync}=await import('node:fs');
    const source=f=>readFileSync(new URL(f,import.meta.url),'utf8').replace(/\r\n/g,'\n');
    const html=source('../../tools/bbmemory-initializer.html');
    const shared=html.split('// BEGIN SHARED FORMAT\n')[1].split('\n// END SHARED FORMAT')[0];
    assert.equal(shared,['../protection.js','../studio-format.js'].map(f=>source(f).replace(/^import .*?;\n/gm,'').replace(/^export /gm,'')).join('\n'));
    const studio=new Function(shared+'\nreturn {openProject,compact,applyCompact,makeChanges};')();
    await store.addNpcProfile('author',{name:'Alex',role:'编辑'});
    const archive=JSON.parse(await store.exportMemories('author'));
    const project=studio.openProject(archive),small=studio.compact(project,'npc');
    assert.equal(small.rows[0].fields.role,'编辑');
    small.rows[0].fields.role='作者';
    const {result}=studio.applyCompact(project,small);
    const patch=studio.makeChanges(result);
    assert.equal(patch.ops.length,1);
    assert.deepEqual(patch,fmt.makeChanges(result));
    for(let i=0;i<10;i++)await store.addMemory('author',{content:'story '+i});
    const prev=await ops.readLibrary('author'),origin=ops.librarySource('author');
    const {next,conflicts}=fmt.previewChanges(prev,origin,patch);
    assert.deepEqual(conflicts,[]);
    assert.throws(()=>fmt.previewChanges(prev,{...origin,slot:'different'},patch));
    for(const edit of [{role:'记者'},{manualLock:{fields:['name']}}]){
        const copy=structuredClone(prev);Object.assign(copy.npc[0],edit);
        assert.equal(fmt.previewChanges(copy,origin,patch).conflicts.length,1);
    }
    await ops.commitLibrary('author',prev,next);
    assert.equal((await store.getNpcProfiles('author'))[0].role,'作者');
    assert.equal((await store.getMemories('author')).length,10);
    assert.equal(fmt.previewChanges(await ops.readLibrary('author'),origin,patch).skipped,1);
    await ops.undoLibrary('author');
    assert.equal((await store.getNpcProfiles('author'))[0].role,'编辑');
    await ops.commitLibrary('author',prev,next);
    await ops.editManual('author','npc',next.npc[0].id,{role:'记者'});
    assert.ok((await store.getNpcProfiles('author'))[0].manualLock.fields.includes('role'));
    await assert.rejects(ops.undoLibrary('author'),/已变化/);
    const part=fmt.selectGroups(project,['map']);
    assert.equal(imp.previewArchive(prev,part,'restore').next.memories.length,10);
});
await check('interrupted two-key commit reverts the first write',async()=>{
    setup('crash');
    const prev=await ops.readLibrary('crash'),next={...prev,npc:[{id:'1'}],items:[{id:'2'}]};
    const save=lf.setItem;
    lf.setItem=async(k,v)=>{if(k.endsWith('bb_item_chat_crash'))throw Error('mock disk full');return save(k,v);};
    try{await assert.rejects(ops.commitLibrary('crash',prev,next),/mock disk full/);}
    finally{lf.setItem=save;}
    assert.deepEqual(await ops.readLibrary('crash'),prev);
    assert.equal(await lfUser.getItem('bb_library_pending_crash'),null);
});

await check('locked proposal is durable without applying or requesting again',async()=>{
    setup('proposal');
    const npc=await store.addNpcProfile('proposal',{name:'Alex',role:'编辑'});
    await ops.editManual('proposal','npc',npc.id,{role:'作者'});
    const row=(await store.getNpcProfiles('proposal'))[0];
    const context={entries:{npc:[row]},fingerprints:{npc:{[npc.id]:contextApi.extractionEntryFingerprint(row)}}};
    const n=requests.length;
    await updates.processExtractionUpdates('proposal',[{op:'update',pillar:'npc',ids:[row.id],result:{role:'记者'},reason:'叙述明确表示更换了工作',changeKind:'identity'}],context);
    const pending=await safety.readQueue('proposal');
    assert.equal(pending.suggestions[0].op.result.role,'记者');
    assert.equal(requests.length,n);
    assert.equal((await store.getNpcProfiles('proposal'))[0].role,'作者');
});
await check('whole archive and server backup preserve locks, schedules and references on empty device',async()=>{
    setup('slot');
    const row=(await store.getMemories('slot'))[0];
    await ops.editManual('slot','mem',row.id,{content:'Reviewed'});
    const json=await store.exportMemories('slot');
    const data=JSON.parse(json).data;
    assert.ok(data.memories[0].manualLock.fields.includes('content'));
    assert.equal(data.realtime.length,2);
    assert.deepEqual(rules.referenceErrors(data),[]);
    const backup=await store.exportMemoriesToChatMetadata('slot');
    assert.equal(backup.skipped,false);
    for(const [id,load] of [['fresh-json',()=>store.importMemories('fresh-json',json)],['fresh-cloud',()=>store.importMemoriesFromChatMetadata('fresh-cloud')]]){
        setup(id);await load();await load();
        const library=await ops.readLibrary(id);
        assert.equal(library.realtime.length,2);
        assert.equal(library.memories.length,2);
        assert.deepEqual(library.memories[0].manualLock,data.memories[0].manualLock);
        assert.deepEqual(rules.referenceErrors(library),[]);
    }
});
await check('cloud cap and save failure retain previous data, remote restore from empty LF',async()=>{
    setup('cloud');
    const old=store.getSettings().chatMetadataBackupMaxKb;
    store.updateSettings({chatMetadataBackupMaxKb:128});
    await store.addRealtimeMemory('cloud',{text:'cloud original',kind:'schedule',dayLabel:'day one'});
    await slots.saveToSlot('char:player.png','cloud','Cloud');
    const key=Object.keys(ctx.chatMetadata).find(k=>String(ctx.chatMetadata[k]).includes('cloud original'));
    assert.ok(key);
    const original=ctx.chatMetadata[key];
    ctx.saveMetadata=async()=>{throw Error('mock service offline');};
    const offline=await slots.saveToSlot('char:player.png','cloud','Cloud');
    assert.equal(offline.cloudDataSynced,false);delete ctx.saveMetadata;
    assert.equal(ctx.chatMetadata[key],original);
    await store.addMemory('cloud',{content:'测'.repeat(60000)});
    assert.equal((await slots.saveToSlot('char:player.png','cloud','Cloud')).cloudDataSynced,false);
    assert.equal(ctx.chatMetadata[key],original);
    await lfUser.removeItem('bb_memory_slot_char:player.png_Cloud');
    await lfUser.removeItem('bb_rt_chat_cloud');
    const restored=await slots.loadFromSlot('char:player.png','cloud','Cloud');
    assert.ok(restored.pulledFromCloud);
    assert.equal(restored.data.realtime[0].text,'cloud original');
    await lfUser.setItem('bb_memory_slot_char:player.png_Old',{memories:[]});
    await slots.loadFromSlot('char:player.png','cloud','Old');
    assert.equal((await store.getRealtimeMemories('cloud'))[0].text,'cloud original');
    store.updateSettings({chatMetadataBackupMaxKb:old});
});
await check('failed extraction batch cannot leave new NPC behind',async()=>{
    setup('disk');
    const save=lf.setItem;
    lf.setItem=async(k,v)=>{if(k.endsWith('bb_mem_chat_disk'))throw Error('mock disk full');return save(k,v);};
    answer=JSON.stringify({npc:[{n:'Alex',r:'editor'}],memories:[{t:'first',c:'author ate rice'}]});
    try{
        const result=await generator.extractFromContext('disk','hello',{floors:[1]});
        assert.equal(result.failed,true);
        assert.match(result.error,/disk full/);
        assert.equal((await store.getNpcProfiles('disk')).length,0);
    }finally{lf.setItem=save;}
});
await check('realtime details and schedule are saved together, no partial JSON',async()=>{
    setup('schedule');
    const settings={...store.getSettings(),realtimeEnabled:true,realtimeExtractEnabled:true,realtimeScheduleEnabled:true};
    const ex={aiIndex:1,aiMessage:'In the morning Alex went to school.',hash:'fake'};
    const broken=await rt.extractRealtimeDetails('schedule',ex,{settings,repair:'{"details":[],"schedule":['});
    assert.ok(broken.error);
    const repair=JSON.stringify({details:[{kind:'detail',text:'a blue coat'}],schedule:[{day:'第三天',period:'早上',action:'小明去学校'}]});
    const result=await rt.extractRealtimeDetails('schedule',ex,{settings,repair});
    assert.ok(result.ok,result.error);
    assert.ok((await store.getRealtimeMemories('schedule')).some(r=>r.kind==='schedule'));
});

await check('active confirmation persists until reviewed, stale swipe cannot be saved',async()=>{
    setup('active');
    store.updateSettings({extractionConfirmMode:'active',activeConfirmStyle:'toast',batchExtractionCount:1});
    answer=JSON.stringify({memories:[{n:'test',c:'a single bowl of rice'}]});
    await generator.onMessageReceived(4,{delay:0});
    const pending=await generator.getPendingAutoCandidates('active');
    assert.equal(pending.length,1);
    assert.equal((await store.getMemories('active')).length,0);
    ctx.chat[1].swipe_id=1;
    await assert.rejects(generator.saveExtractedCandidates('active',pending),/来源已变化/);
    ctx.chat[1].swipe_id=0;
    await generator.saveExtractedCandidates('active',pending);
    await generator.clearPendingAutoCandidates('active',pending);
    assert.equal((await store.getMemories('active')).length,1);
    assert.deepEqual(await generator.getPendingAutoCandidates('active'),[]);
    store.updateSettings({extractionConfirmMode:'semi'});
});
await check('main, retry, manual and switch scopes retain only intended sources',async()=>{
    setup('scope');
    const one=await store.addNpcProfile('scope',{name:'FirstOnly'}),two=await store.addNpcProfile('scope',{name:'SecondOnly'});
    for(const [i,row] of [[0,one],[2,two]]){
        contextApi.captureInjectionContext('scope',ctx.chat[i],{npc:[row]});
        contextApi.bindInjectionContextToResponse('scope',ctx.chat[i+1],ctx.chat[i]);
    }
    answer='{"memories":[]}';
    const start=requests.length;
    await generator.extractFromContext('scope','selected',{mode:'switch',floor:1,floors:[1,3]});
    assert.ok(requests.at(-1).includes(one.id)&&!requests.at(-1).includes(two.id));
    await generator.extractFromContext('scope','selected',{mode:'manual',floors:[1,3]});
    assert.ok(requests.at(-1).includes(one.id)&&requests.at(-1).includes(two.id));
    await generator.reextractFloor('scope',1);
    assert.ok(requests.at(-1).includes(one.id)&&!requests.at(-1).includes(two.id));
    assert.equal(requests.length-start,3);
});
await check('explicit length finish reason and rolling spike block',async()=>{
    setup('limits');
    const send=globalThis.fetch;
    globalThis.fetch=async()=>({ok:true,json:async()=>({choices:[{message:{content:'{"memories":[]}'},finish_reason:'length'}]})});
    try{await assert.rejects(generator.callCustomApi('test',{isMerged:true}),/截断/);}finally{globalThis.fetch=send;}
    store.updateSettings({guardMinimum:100,guardRatio:3,guardAbsolute:0});
    for(let i=0;i<3;i++)await generator.callCustomApi('a');
    const n=requests.length;
    await assert.rejects(generator.callCustomApi('测'.repeat(1000)),/中位数/);
    assert.equal(requests.length,n);
    store.updateSettings({guardMinimum:16000,guardRatio:5,guardAbsolute:64000});
});
await check('slot and metadata timeout preserve the last known local backup',async()=>{
    setup('timeout');
    store.updateSettings({backupTimeoutSeconds:1});
    await store.addMemory('timeout',{content:'test'});
    await store.exportMemoriesToChatMetadata('timeout');
    const old=ctx.chatMetadata.bb_memory_v5_backup;
    ctx.saveMetadata=()=>new Promise(()=>{});
    await store.addMemory('timeout',{content:'second'});
    try{await assert.rejects(store.exportMemoriesToChatMetadata('timeout'),/超时/);}
    finally{delete ctx.saveMetadata;}
    assert.equal(ctx.chatMetadata.bb_memory_v5_backup,old);
});
