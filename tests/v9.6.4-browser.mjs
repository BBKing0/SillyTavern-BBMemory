import {sample,profile} from './stage-d-fixture.mjs';
import {retrievalProfile} from '../retrieval-profile.js';
import {DEFAULT_SETTINGS} from '../memory-store.js';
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

    const archive=sample();
    const setup=async data=>page.evaluate(async data=>{
        const db=new Map(),ctx={chatId:'port-A',characterId:0,characters:[{avatar:'boat.png'}],chat:[],extensionSettings:{},chatMetadata:{},
            libs:{localforage:{getItem:async k=>structuredClone(db.get(k)??null),setItem:async(k,v)=>db.set(k,structuredClone(v)),keys:async()=>[...db.keys()],removeItem:async k=>db.delete(k)}},
            saveSettingsDebounced(){}};
        globalThis.SillyTavern={getContext:()=>ctx};
        const store=await import('./memory-store.js');
        store.updateSettings({autoBackupEnabled:false,embeddingEnabled:false,embeddingModel:'fixture'});
        const ops=window.ops=await import('./library-ops.js');
        const chat=ctx.chatId;
        const storage=await import('./user-storage.js');await storage.initializeUserStorage();
        await ops.commitLibrary(chat,await ops.readLibrary(chat),data,{undo:false});
        const {importWithPreview}=await import('./studio-import.js');
        window.preview=file=>{window.pending=importWithPreview(chat,JSON.stringify(file))};
        window.read=()=>ops.readLibrary(chat);
        return ops.librarySource(chat);
    },data);
    archive.origin=await setup(archive.data);
    await page.goto('http://127.0.0.1/studio');
    let approve=true;
    page.on('dialog',d=>approve?d.accept():d.dismiss());
    const $=id=>page.locator('#studio-'+id);
    const button=text=>page.getByRole('button',{name:text,exact:true});
    const tab=key=>page.locator('[data-desk="'+key+'"]').click();
    const upload=(key,file)=>$(key).setInputFiles({name:key+'.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(file))});
    const save=async id=>{
        const dl=page.waitForEvent('download');await $(id).click();
        return JSON.parse(await readFile(await (await dl).path(),'utf8'));
    };
    const fits=async()=>assert.ok(await $('exchange').evaluate(d=>d.scrollWidth<=d.clientWidth+2));
    await page.locator('#bb-studio-open').click();
    await upload('source',archive);
    await $('status').filter({hasText:'已载入'}).waitFor();
    await tab('probe');
    await upload('profile',retrievalProfile({...DEFAULT_SETTINGS,...profile},{chat:{length:10}}));
    await $('profile-note').filter({hasText:'已载入'}).waitFor();
    assert.equal(await $('budget').inputValue(),'240');
    await $('dialogue').fill('远舟现在住哪里');await $('replay').click();
    try{await $('replay-output').waitFor();}catch(e){throw Error(await $('status').textContent()+' '+errors+' '+e.message);}
    assert.match(await $('long-prompt').textContent(),/远舟/);
    assert.ok(await $('decisions').locator('button').count()>0);
    await fits();
    await tab('library');
    await $('group').selectOption('timeline');await $('list').locator('button').first().click();
    await button('锁定整条').click();
    await $('create').click();
    await $('row').fill(JSON.stringify({name:'水手',entries:[{event:'新名字',refId:'e'}],status:'ongoing'}));
    await $('update').click();
    const changes=await save('patch');
    assert.equal(changes.schema,'bb-studio-changes-v2');
    assert.equal(changes.ops.length,2);
    await fits();
    await $('group').selectOption('memories');
    await $('query').fill('小七改名远舟');
    await page.locator('#studio-exchange summary').filter({hasText:'AI 整理、传记'}).click();
    await $('inspect-vectors').click();
    assert.match(await $('vector-health').textContent(),/缺少数据/);
    await page.evaluate(()=>{
        document.querySelector('#embeddingEndpoint').value='https://mock.invalid';
        document.querySelector('#embeddingModel').value='fixture';
        window.calls=0;
        window.fetch=async()=>{window.calls++;return {ok:true,json:async()=>({data:[{embedding:[1,0,0]}]})};};
    });
    approve=false;await $('vectors').click();
    assert.equal(await page.evaluate(()=>window.calls),0);
    approve=true;await $('vectors').click();
    await $('status').filter({hasText:'已保存向量'}).waitFor();
    await $('vectors').click();
    assert.equal(await page.evaluate(()=>window.calls),1);
    const pack=await save('export-vectors');
    assert.equal(pack.bindings.length,1);
    await fits();
    await $('query').fill('木船停在西岸');
    await page.evaluate(()=>{
        document.querySelector('#embeddingParallelLimit').value='1';
        let n=0;
        window.fetch=async(url,{signal})=>{
            if(++n===2){
                window.waiting=true;
                await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('stop','AbortError'))));
            }
            return {ok:true,json:async()=>({data:[{embedding:[1,0,0]}]})};
        };
    });
    await $('vectors').click();
    await page.waitForFunction(()=>window.waiting);
    await $('stop').click();
    await $('status').filter({hasText:'可续跑'}).waitFor();
    const partial=await save('export-vectors');
    assert.equal(partial.recordCount,2);
    await $('query').fill('木船停在西岸。5');
    await $('vectors').click();
    await $('status').filter({hasText:'可下载向量包'}).waitFor();
    assert.ok((await save('export-vectors')).recordCount>2);
    if(process.argv[2]){
        await upload('source',JSON.parse(await readFile(process.argv[2],'utf8')));
        await $('status').filter({hasText:'已载入'}).waitFor();
        await tab('probe');await $('dialogue').fill('我还记得那一天。');await $('replay').click();
        await $('replay-output').waitFor();
        assert.ok((await $('long-prompt').textContent()).length>10);
        await fits();
        console.log('PASS private archive, offline replay',width);
    }
    await page.goto('http://127.0.0.1/');
    await setup(archive.data);
    const submit=file=>page.evaluate(f=>window.preview(f),file);
    await submit(changes);await button('应用修改').click();await button('关闭').click();
    assert.equal(await page.evaluate(()=>window.pending),null);
    await submit(changes);await button('应用修改').click();await button('确认以上保护变更').click();
    assert.equal(await page.evaluate(()=>window.pending),2);
    assert.deepEqual(await page.evaluate(async()=>{const {timeline}=await window.read();return [timeline.length,timeline[0].manualLock.all];}),[2,true]);
    assert.match(await page.evaluate(async()=>{
        const ret=await import('./retriever.js'),store=await import('./memory-store.js');
        const timeline=ret.getTimelineForInjection(await store.getTimeline('port-A'));
        const result=await ret.buildMemoryInjectionPrompt({npcProfiles:[],items:[],milestones:{ongoing:[],ended:[],foreshadow:[]},timeline,
            relevantResults:[],settings:store.getSettings(),chatLength:10});
        return result.text;
    }),/水手[\s\S]*新名字/);
    await page.evaluate(()=>ops.undoLibrary('port-A'));
    assert.equal(await page.evaluate(async()=>(await window.read()).timeline.length),1);
    await submit(pack);await button('确认补入向量').click();
    assert.equal(await page.evaluate(()=>window.pending),2);
    assert.equal(await page.evaluate(async()=>(await window.read()).memories[0].embeddingRef.model),'fixture');
    await page.evaluate(()=>ops.undoLibrary('port-A'));
    assert.equal(await page.evaluate(async()=>(await window.read()).memories[0].embeddingRef),undefined);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'Studio replay, consent, incremental vectors, lock review, new timeline, undo and vector pack');
    await page.close();
}
}finally{await browser.close();}
