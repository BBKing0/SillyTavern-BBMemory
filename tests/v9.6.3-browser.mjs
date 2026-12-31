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
        const {setMap}=await import('./map-store.js');
        const {openWorld,worldSnapshot}=await import('./world.js');
        const npc=await store.addNpcProfile('story',{name:'祭司',npcTier:'core'});
        await setMap('story',{locations:{region:{id:'region',name:'旧城',x:.3,y:.6},square:{id:'square',name:'广场',parentId:'region',x:.6,y:.5},church:{id:'church',name:'教堂',parentId:'region',x:.2,y:.6}}});
        globalThis.bbMemoryWorld=worldSnapshot;
        await openWorld('story');
    });
    const root=page.locator('.bb-atlas'),summary=text=>root.locator('summary').filter({hasText:text});
    const fit=async()=>assert.ok(await root.evaluate(d=>d.scrollWidth<=d.clientWidth+2));
    await fit();
    await root.getByLabel('启用世界状态').check();
    assert.equal(await root.getByLabel('难度').inputValue(),'immersive');
    await summary('校准时间').click();await root.getByLabel('故事日').fill('3');
    await root.getByLabel('场景',{exact:true}).selectOption('square');
    await root.getByLabel('登记一次移动').selectOption({label:'祭司'});
    await root.getByLabel('地点',{exact:true}).first().selectOption('square');
    await summary('常驻地与活动规律').click();await root.getByLabel('人物',{exact:true}).selectOption({label:'祭司'});
    await root.getByLabel('常驻地',{exact:true}).selectOption('church');
    await btn('保存世界').click();
    await root.getByText('第 3 天',{exact:false}).first().waitFor();
    await root.getByRole('button',{name:/旧城/}).click();await btn('进入区域 ›').click();
    await root.getByRole('button',{name:/广场/}).click();
    assert.match(await root.locator('.atlas-card').textContent(),/当前位置广场，通常在教堂/);
    await btn('＋').click();await btn('列表').click();await fit();
    assert.equal(await page.evaluate(async()=>{const c=await bbMemoryWorld();return c.day===3&&c.place==='广场'&&!SillyTavern.getContext().chat.length;}),true);
    const file=await page.evaluate(async()=>(await import('./memory-store.js')).exportMemories('story'));
    await page.goto('http://127.0.0.1/studio');await page.locator('#bb-studio-open').click();
    await page.locator('#studio-source').setInputFiles({name:'world.json',mimeType:'application/json',buffer:Buffer.from(file)});
    await page.locator('#studio-status').filter({hasText:'已载入'}).waitFor();await page.locator('#studio-atlas').click();
    await fit();await summary('校准时间').click();await btn('下一时段').click();await root.getByRole('button',{name:'保存世界'}).click();
    await page.locator('#studio-status').filter({hasText:'已应用'}).waitFor();
    const download=page.waitForEvent('download');await page.locator('#studio-full').click();
    const archive=JSON.parse(await readFile(await (await download).path(),'utf8'));
    assert.equal(archive.data.map.world.events.at(-1).period,'上午');
    assert.equal(Object.values(archive.data.map.world.people)[0].home,'church');
    assert.deepEqual(errors,[]);console.log('PASS',width,'World atlas, browsing without actions, clock, Studio export');
    await page.close();
}
}finally{await browser.close();}
