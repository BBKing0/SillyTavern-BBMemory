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
    const archive=await page.evaluate(async()=>{
        const db=new Map(),ctx={chatId:'story',characterId:0,characters:[{avatar:'test.png'}],chat:[],extensionSettings:{},chatMetadata:{},
            libs:{localforage:{getItem:async k=>structuredClone(db.get(k)??null),setItem:async(k,v)=>db.set(k,structuredClone(v)),keys:async()=>[...db.keys()],removeItem:async k=>db.delete(k)}},
            saveSettingsDebounced(){}};
        globalThis.SillyTavern={getContext:()=>ctx};
        const store=await import('./memory-store.js');
        store.updateSettings({autoBackupEnabled:false});
        await store.addNpcProfile('story',{name:'小明',role:'编辑'});
        const {openControlPanel}=await import('./control-panel.js');
        await openControlPanel('story','人工核验');
        return store.exportMemories('story');
    });
    const btn=text=>page.getByRole('button',{name:text,exact:true});
    await page.locator('#bb-control summary').first().click();
    await page.locator('#bb-control label').filter({hasText:'身份/职业'}).click();
    await btn('保存保护').click();
    await page.locator('#bb-control summary').filter({hasText:'🔒'}).waitFor();
    for(const tab of ['提取待办','人工核验','消耗','存储空间','设置']){
        await btn(tab).click();
        await page.waitForFunction(()=>document.querySelector('#bb-control output').textContent==='已完成');
        assert.ok(await page.locator('#bb-control').evaluate(d=>d.scrollWidth<=d.clientWidth+2));
    }
    await btn('保存设置').click();await btn('关闭').click();
    await page.goto('http://127.0.0.1/studio');
    const apiChecks=await page.evaluate(async()=>{
        document.querySelector('#apiEndpoint').value='https://mock.invalid';
        document.querySelector('#apiModel').value='fake';
        const send=window.fetch;
        let calls=0,finish='stop',content='{"memories":[]}';
        window.fetch=async()=>{calls++;return {ok:true,json:async()=>({choices:[{message:{content},finish_reason:finish}]})};};
        const run=()=>window.extractWithMemoryRetry('sample',['memories'],1,1,undefined);
        const rejects=async()=>{try{await run();return false;}catch{return true;}};
        try{
            const empty=await run(),one=calls;
            finish='length';const length=await rejects();
            finish='stop';content='{"memories":[{"c":"sample"}';const invalid=await rejects();
            content='{}';const missing=await rejects();
            const task=window.createQueueTask(['memories'],'test');
            window.eval('state.abortController=new AbortController()');
            await window.runExtractionTask(task,'sample',['sample'],1,false);
            const before=calls;
            await window.eval('state.errorReports[0]').resolveBatch(false,'{"memories":[]}');
            return {one,count:empty.incoming.memories.length,length,invalid,missing,local:calls===before,status:task.status};
        }finally{window.fetch=send;}
    });
    assert.deepEqual(apiChecks,{one:1,count:0,length:true,invalid:true,missing:true,local:true,status:'done'});
    await page.locator('#bb-studio-open').click();
    await page.locator('#studio-source').setInputFiles({name:'archive.json',mimeType:'application/json',buffer:Buffer.from(archive)});
    await page.locator('#studio-status').filter({hasText:'已载入'}).waitFor();
    await page.locator('#studio-build').click();
    const editor=page.locator('#studio-draft');
    const doc=JSON.parse(await editor.inputValue());
    assert.equal(doc.rows[0].fields.role,'编辑');
    doc.rows[0].fields.role='作者';
    await editor.fill(JSON.stringify(doc));
    await page.locator('#studio-preview').click();
    assert.match(await page.locator('#studio-diff').textContent(),/编辑.*作者/);
    await page.locator('#studio-apply').click();
    assert.ok(await page.locator('#studio-exchange').evaluate(d=>d.scrollWidth<=d.clientWidth+2));
    const download=page.waitForEvent('download');
    await page.locator('#studio-patch').click();
    const changes=JSON.parse(await readFile(await (await download).path(),'utf8'));
    assert.equal(changes.ops[0].value,'作者');
    const save=page.waitForEvent('download');
    await page.locator('#studio-save').click();
    const projectPath=await (await save).path();
    await page.reload();
    await page.locator('#bb-studio-open').click();
    await page.locator('#studio-source').setInputFiles(projectPath);
    await page.locator('#studio-status').filter({hasText:'第 1 版'}).waitFor();
    assert.equal(JSON.parse(await editor.inputValue()).rows[0].fields.role,'作者');
    await page.goto('http://127.0.0.1/');
    await page.evaluate(async({archive,changes})=>{
        const db=new Map(),ctx={chatId:'story',characterId:0,characters:[{avatar:'test.png'}],chat:[],extensionSettings:{},chatMetadata:{},
            libs:{localforage:{getItem:async k=>structuredClone(db.get(k)??null),setItem:async(k,v)=>db.set(k,structuredClone(v)),keys:async()=>[...db.keys()],removeItem:async k=>db.delete(k)}},
            saveSettingsDebounced(){}};
        globalThis.SillyTavern={getContext:()=>ctx};
        const store=await import('./memory-store.js');
        store.updateSettings({autoBackupEnabled:false,embeddingEnabled:false});
        await store.importMemories('story',archive);
        const {importWithPreview}=await import('./studio-import.js');
        window.applied=importWithPreview('story',JSON.stringify(changes));
    },{archive,changes});
    await btn('应用修改').click();
    assert.equal(await page.evaluate(()=>window.applied),1);
    assert.deepEqual(await page.evaluate(async()=>{
        const store=await import('./memory-store.js'),ops=await import('./library-ops.js');
        const value=async()=>(await store.getNpcProfiles('story'))[0].role;
        const applied=await value();await ops.undoLibrary('story');return [applied,await value()];
    }),['作者','编辑']);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'controls, lock, Studio preview, application and download');
    await page.close();
}
}finally{await browser.close();}
