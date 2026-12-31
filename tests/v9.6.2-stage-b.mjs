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
const temp=await import('../temporary.js'),{displayText}=await import('../injection-display.js');
const {buildMemoryInjectionPrompt}=await import('../retriever.js');
const char=slots.getCharacterId();
await check('display scope, missing field fallback and literal',async()=>{
    const mem={id:'a',content:'private body',storyTime:'新年',summary:'摘要',title:'标题'};
    assert.equal(displayText(mem,'full',{mode:'timeSummary'}),'新年 · 摘要');
    assert.equal(displayText(mem,'full',{mode:'quote'}),'');
    assert.equal(displayText(mem,'full',{mode:'quote',fallback:'body'}),mem.content);
    mem.injectionDisplay={mode:'literal',text:'手工'};
    assert.equal(displayText(mem,'full',{mode:'body'}),'手工');
    const result=await buildMemoryInjectionPrompt({relevantResults:[{memory:mem,score:1,level:'L4'},
        {memory:{...mem,id:'b',injectionDisplay:{mode:'off'}},score:1,level:'L4'}],
        clueBoard:{nodes:[{id:'e',label:'作者',note:'小说'},{id:'f',label:'编辑'}],connections:[{id:'g',fromNodeId:'e',toNodeId:'f',type:'related',label:'同事'}]},
        realtimeEntries:[{id:'rt',kind:'detail',text:'昨天',settleState:'active',createdFloor:0},{id:'day',kind:'schedule',dayKey:'d',dayLabel:'昨天',text:'会面',settleState:'active'}],
        settings:{...store.getSettings(),realtimeEnabled:true,realtimeScheduleEnabled:true,tokenBudget:5000}});
    const ids=result.stats.fragments.map(f=>f.id);
    assert.ok(!ids.includes('b'));
    for(const id of ['a','e','f','g','rt','day'])assert.ok(ids.includes(id),id+' '+JSON.stringify(ids));
    for(const f of result.stats.fragments)for(const part of f.text.split('\n'))assert.ok((result.text+result.realtimeText).includes(part));
    assert.doesNotMatch(result.text,/private body/);
});
await check('temporary clone, isolation, paused extraction, promotion',async()=>{
    setup('main');await store.addNpcProfile(ctx.chatId,{name:'主线',role:'作者'});
    await slots.saveToSlot(char,ctx.chatId,'source',{syncCloud:false});
    setup('play');const row=await temp.startTemporary(char,'play','source');
    assert.equal(temp.bridge().extract,false);
    const calls=requests.length;await generator.onMessageReceived(4,{delay:0});assert.equal(requests.length,calls);
    assert.equal((await store.getNpcProfiles('play'))[0].role,'作者');
    await assert.rejects(slots.saveToSlot(char,'play','source',{force:true}));
    await assert.rejects(slots.loadFromSlot(char,'main',row.name));
    await assert.rejects(slots.deleteSlot(char,row.name));
    await assert.rejects(temp.discard(row));
    await assert.rejects(store.exportMemoriesToChatMetadata('play'));
    await store.addNpcProfile('play',{name:'支线'});
    await temp.promote(row,false);assert.equal(temp.bridge(),null);
    assert.equal(slots.getBoundSlotName(char,'play'),row.name);
    assert.equal((await store.getNpcProfiles('main')).length,1);
    assert.equal((await store.getNpcProfiles('play')).length,2);
});
await check('explicit deletion, failed host lookup, no new-chat metadata damage',async()=>{
    for(const remove of [false,true]){
        const chat='tmp'+remove;setup(chat);
        const row=await temp.startTemporary(char,chat,'');
        await store.addNpcProfile(chat,{name:'temporary'});
        setup('main');ctx.chatMetadata={untouched:1};
        const send=globalThis.fetch;const posts=[];let verified=false;
        ctx.getRequestHeaders=()=>({});
        globalThis.fetch=async(url,init)=>{
            if(!url.startsWith('/api/chats/'))return send(url,init);
            const body=JSON.parse(init.body);posts.push(body);
            return {ok:true,json:async()=>url.endsWith('get')?[{chat_metadata:{bb_temp_token:verified?row.token:'other'}}]:{ok:true}};
        };
        try{
            if(remove){await assert.rejects(temp.discard(row,true),/标识/);assert.equal(posts.length,1);assert.ok(temp.temporary(chat,char));verified=true;}
            await temp.discard(row,remove);
            assert.equal(temp.temporary(chat,char),undefined);assert.equal((await store.getNpcProfiles(chat)).length,0);
            assert.equal(slots.getBoundSlotName(char,chat),'');
            assert.equal(posts.length,remove?3:0);
            if(remove)assert.equal(posts.at(-1).chatfile,chat+'.jsonl');
            assert.deepEqual(ctx.chatMetadata,{untouched:1});
        }finally{globalThis.fetch=send;}
    }
});
