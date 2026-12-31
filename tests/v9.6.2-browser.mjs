import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const {chromium}=createRequire(process.env.BB_PLAYWRIGHT_MODULE||import.meta.url)('playwright');
const browser=await chromium.launch({headless:true,...(process.env.BB_BROWSER_CHANNEL?{channel:process.env.BB_BROWSER_CHANNEL}:{})});
try{
for(const width of [1280,390]){
    const page=await browser.newPage({viewport:{width,height:824}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.route('**/*',async route=>{
        const url=new URL(route.request().url()),name=url.pathname;
        if(url.hostname!=='127.0.0.1')return route.abort();
        if(name==='/api/users/me')return route.fulfill({json:{handle:'fixture',created:1}});
        if(name==='/studio')return route.fulfill({contentType:'text/html',body:await readFile(new URL('../../tools/bbmemory-initializer.html',import.meta.url))});
        if(/^\/[a-z0-9-]+\.js$/.test(name))return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('..'+name,import.meta.url))});
        return route.fulfill({contentType:'text/html',body:'<body></body>'});
    });
    await page.goto('http://127.0.0.1/');
    const btn=text=>page.getByRole('button',{name:text,exact:true});
    page.on('dialog',d=>d.accept());
    await page.addStyleTag({content:await readFile(new URL('../style.css',import.meta.url),'utf8')});
    await page.evaluate(async()=>{
        const db=new Map(),ctx={chatId:'story',characterId:0,characters:[{avatar:'test.png'}],chat:[],extensionSettings:{},chatMetadata:{},
            libs:{localforage:{getItem:async k=>structuredClone(db.get(k)??null),setItem:async(k,v)=>db.set(k,structuredClone(v)),keys:async()=>[...db.keys()],removeItem:async k=>db.delete(k)}},
            saveSettingsDebounced(){}};
        globalThis.SillyTavern={getContext:()=>ctx};
        const store=await import('./memory-store.js');
        store.updateSettings({autoBackupEnabled:false});
        await store.addNpcProfile('story',{name:'小明',role:'编辑'});
        const {renderHits}=await import('./hit-editor.js');
        const root=document.createElement('div');document.body.append(root);
        const id=(await store.getNpcProfiles('story'))[0].id;
        renderHits(root,{chatId:'story',fragments:[{id,pillar:'npc',text:'小明 · 编辑'}],memoryNotInjectedCount:3});
    });
    await page.locator('.bb-hit-groups summary').click();await btn('小明 · 编辑').click();
    await page.locator('dialog textarea').evaluateAll(inputs=>{inputs.find(i=>i.value==='编辑').value='作者';});
    await btn('保存纠错').click();
    await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
    assert.equal(await page.evaluate(async()=>(await (await import('./memory-store.js')).getNpcProfiles('story'))[0].role),'作者');
    await btn('小明 · 编辑').click();
    await page.evaluate(async()=>{(await import('./hit-editor.js')).resetHits();});
    assert.equal(await page.locator('dialog[open]').count(),0);
    const source=(await readFile(new URL('../index.js',import.meta.url),'utf8')).replace(/\r/g,'');
    const getFn=name=>{const start=source.indexOf('function '+name+'(');return source.slice(start,source.indexOf('\n}\n',start)+2);};
    await page.addScriptTag({content:getFn('buildDefaultSlotName')+'\n'+getFn('showChatSwitchSlotDialog')+
        '\nconst escapeHtml=x=>x;window.choice=showChatSwitchSlotDialog({sourceSlot:"main",sourceCount:12,currentChatId:"if",existingSlots:[{name:"main"}]});'});
    await page.locator('#bb_temp_mode').check();
    assert.ok(await page.locator('#bb_slot_switch_existing').isDisabled());
    await page.locator('#bb_slot_switch_branch').click();
    const choice=await page.evaluate(()=>window.choice);
    assert.ok(choice.temporary&&!choice.extract&&choice.action==='branch');
    await page.evaluate(async()=>{
        const ctx=SillyTavern.getContext();ctx.chatId='side';
        const api=await import('./temporary.js');
        const row=await api.startTemporary('char:test.png','side','');
        ctx.chatId='story';window.dialogGone=api.showTemporary(row);
    });
    assert.ok(!await page.locator('.bb-temp-dialog input').isChecked());
    await btn('暂留').click();await page.evaluate(()=>window.dialogGone);
    assert.ok(await page.evaluate(async()=>!!(await import('./temporary.js')).temporary('side','char:test.png')));
        await page.goto('http://127.0.0.1/studio');
    const resumed=await page.evaluate(async()=>{
        document.getElementById('apiEndpoint').value='https://mock.invalid';
        document.getElementById('apiModel').value='fixture';
        const original=window.fetch;
        let count=0;
        window.fetch=async()=>{count++;return {ok:true,json:async()=>({choices:[{message:{content:'{"memories":[]}'} }]})};};
        try{
            const task=createQueueTask(['memories'],'继续');
            task.completed=[0];task.inputKey=batchIdentity(['first','second']);
            restoreQueueCheckpoint({schema:'bb-studio-queue-v1',tasks:[task],draft:emptyDraft()});
            const restored=window.eval('state.queue[0]');
            window.eval('state.abortController=new AbortController()');
            try{await runExtractionTask(restored,'different',['first','changed'],1,false);return null;}catch{}
            await runExtractionTask(restored,'sample',['first','second'],1,false);
            return [count,restored.completed,restored.status];
        }finally{window.fetch=original;}
    });
    assert.deepEqual(resumed,[1,[0,1],'done']);
    const $=s=>page.locator('#studio-'+s);
    await page.locator('#bb-studio-open').click();
    const data={schema:'bb-memory-vector-ref-v1',origin:{chatId:'主线'},exportedAt:1,data:{
        memories:Array.from({length:1205},(_,i)=>({id:'m'+i,title:'人物'+i,content:i===1204?'编辑':'散步',category:null,storyTime:'新年',tags:[i%2?'城堡':'港口']})),
        map:{locations:{port:{id:'port',name:'港口'}}}}};
    const file=x=>({name:'长篇.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(x))});
    await $('source').setInputFiles(file(data));
    await $('local').filter({hasText:'已自动保存'}).waitFor();
    assert.equal(await $('list').locator('button').count(),24);
    await $('next').click();assert.match(await $('pages').textContent(),/2 \/ 51/);
    await $('sort').selectOption('tags');await $('bucket').selectOption('港口');assert.match(await $('pages').textContent(),/603 条/);
    await $('query').fill('编辑');await $('build').click();
    assert.equal(JSON.parse(await $('draft').inputValue()).rows[0].id,'r1205');
    await $('snapshot').click();
    await $('category').fill('职业');await $('assign').click();
    await $('status').filter({hasText:'已应用'}).waitFor();
    await $('list').locator('button').first().click();
    assert.equal(JSON.parse(await $('row').inputValue()).category,'职业');
    await $('undo').click();await $('list').locator('button').first().click();
    const row=JSON.parse(await $('row').inputValue());assert.equal(row.category,null);
    row.content='作者';await $('row').fill(JSON.stringify(row));await $('update').click();
    await $('query').fill('作者');await $('build').click();
    await $('local').filter({hasText:'已自动保存'}).waitFor();
    const original=await $('projects').inputValue();
    await $('copy').click();await $('local').filter({hasText:'副本 · 已自动保存'}).waitFor();
    assert.notEqual(await $('projects').inputValue(),original);
    await $('restore').click();await $('local').filter({hasText:'已自动保存'}).waitFor();
    await page.reload();await page.locator('#bb-studio-open').click();
    await $('local').filter({hasText:'2 个工程'}).waitFor();await $('projects').selectOption(original);await $('switch').click();
    await $('status').filter({hasText:'已载入'}).waitFor();assert.equal(JSON.parse(await $('draft').inputValue()).rows[0].fields.content,'作者');
    await page.evaluate(()=>{
        for(const key of ['api','embedding']){
            document.getElementById(key+'Endpoint').value='https://mock.invalid';
            document.getElementById(key+'Model').value='fixture';
        }
        window.fetch=async(url,options)=>{
            const body=JSON.parse(options.body);
            if(body.input)return {ok:true,json:async()=>({data:[{embedding:[0.2,-0.3,1]}]})};
            const data=JSON.parse(body.messages.at(-1).content.split('\n').at(-1));
            if(data.rows.length!==1)throw Error('scope');
            data.rows[0].fields.content='小说家';
            return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(data)}}]})};
        };
    });
    await page.locator('summary').filter({hasText:'AI 整理'}).click();await $('run').click();
    assert.match(await $('status').textContent(),/已收到整理结果/);
    await $('preview').click();assert.match(await $('diff').textContent(),/小说家/);
    await $('vectors').click();
    assert.match(await $('status').textContent(),/已应用/);
    const download=page.waitForEvent('download');await $('full').click();
    const output=JSON.parse(await readFile(await (await download).path(),'utf8'));
    assert.equal(output.vectorPack.records[0].encoding,'f16-base64');assert.equal(output.vectorPack.records.length,1);
    assert.equal(output.data.memories.at(-1).content,'作者');
        await $('group').selectOption('map');await $('query').fill('');await $('sort').selectOption('');
    await page.getByText('跨存档分类包',{exact:false}).first().click();
    await $('mergefile').setInputFiles(file({schema:'bb-studio-partial-v1',scope:['map'],origin:{chatId:'番外'},data:{map:{locations:{gate:{id:'gate',name:'入口',parentId:'old'}}}}}));
    await $('links').filter({hasText:'old'}).waitFor();
    await $('remap').fill('{"old":"port"}');await $('merge').click();
    await $('list').getByText('入口',{exact:false}).click();assert.equal(JSON.parse(await $('row').inputValue()).parentId,'port');
    assert.ok(await $('exchange').evaluate(d=>d.scrollWidth<=d.clientWidth+2));
    await page.evaluate(()=>{IDBObjectStore.prototype.put=()=>{throw new DOMException('容量不足','QuotaExceededError');};});
    await $('query').fill('入口');await $('local').filter({hasText:'本地保存失败'}).waitFor();
    await $('close').click();
    assert.deepEqual(errors,[]);console.log('PASS',width,'hit edit, 1205 rows, grouping, category, undo, copy, restore, reload, remap');
    await page.close();
}
}finally{await browser.close();}
