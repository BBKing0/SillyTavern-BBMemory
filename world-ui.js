import {periods,motion,emptyWorld,worldView,travelEstimate,validateWorld} from './world-model.js';

// Mounted in a native dialog by BB-Memory and Studio.
export function mountAtlas(root,{map,npcs,settings,view=m=>worldView(m,npcs),save,close,floor,chat}){
    const data=structuredClone(map),w=data.world??=emptyWorld();
    const v=view(data),sites=v.locations;
    const add=(parent,tag,text,cls)=>{
        const n=document.createElement(tag);
        if(text!=null)n.textContent=text;if(cls)n.className=cls;parent.append(n);return n;
    };
    const group=(parent,cls='row')=>add(parent,'div',null,cls);
    function button(parent,text,act){
        const b=add(parent,'button',text);b.type='button';
        b.onclick=async()=>{
            b.disabled=true;
            try{await act();}catch(e){info.textContent=e.message;}finally{b.disabled=false;}
        };return b;
    }
    function field(parent,title,type,value,choices){
        const label=add(parent,'label',title+' ');
        const input=add(label,choices?'select':'input');
        input.setAttribute('aria-label',title);
        if(choices)for(const [k,t] of choices)input.add(new Option(t,k));else input.type=type;
        if(type==='checkbox')input.checked=!!value;else input.value=value??'';
        return input;
    }
    const select=(p,t,v,options)=>field(p,t,null,v,options);
    const details=(title)=>{const d=add(form,'details');add(d,'summary',title);return d;};
    const periodList=periods.map(p=>[p,p]);
    const choices=Object.values(data.locations).filter(l=>!l.archived).map(l=>[l.id,l.name]);
    const locationOptions=[['','未设定'],...choices];
    add(root,'style',`
.bb-atlas{width:min(94vw,64rem);max-height:90dvh;box-sizing:border-box;overflow:auto;margin:auto;padding:clamp(.7rem,2vw,1.4rem);border:1px solid #839b9966;border-radius:1rem;background:#13292d;color:#f2ecda;text-align:left;line-height:1.5;overflow-wrap:anywhere}
.bb-atlas::backdrop{background:#071318bb}
.bb-atlas .row{display:flex;align-items:center;gap:.5em;flex-wrap:wrap;margin:.5em 0}
.bb-atlas h2{color:#f4d599;margin:0;flex:1;font-size:1.35em}
.bb-atlas :is(button,select,input){border:1px solid #aac7bf66;border-radius:.5em;color:inherit;background:#203f42;max-width:100%;box-sizing:border-box;min-width:0;padding:.45em .7em;font:inherit}
.bb-atlas input[type=number]{width:6em}.bb-atlas input[type=checkbox]{width:auto;accent-color:#e3b864}
.bb-atlas label{display:block;min-width:0;margin:.4em 0}
.bb-atlas button,.bb-atlas summary{cursor:pointer}.bb-atlas button:hover,.bb-atlas button.active{background:#ebcd90;color:#102626}
.bb-atlas details{border-top:1px solid #89aca544;padding:.75em 0}.bb-atlas summary{color:#ebcd90;font-weight:600}
.bb-atlas .atlas-frame{overflow:auto;border-radius:.8em;max-height:46dvh}
.bb-atlas .terrain{position:relative;min-height:19em;background:radial-gradient(ellipse at 20% 70%,#456f56,transparent 60%),linear-gradient(130deg,#243f42,#375758 62%,#273e30);background-size:cover;background-position:center}
.bb-atlas .terrain button{position:absolute;transform:translate(-50%,-50%);max-width:30%;font-size:.9em;line-height:1.3;box-shadow:0 .2em .6em #06161977}
.bb-atlas .atlas-card{background:#0c2024;padding:.75em;border-radius:.7em;margin:.6em 0}
.bb-atlas output{display:block;color:#ffdc94;flex:1}
.bb-atlas .atlas-actions{position:sticky;bottom:0;background:#13292d;padding:.65em 0}
.bb-atlas small{color:#bdd5cc}
@media(max-width:480px){.bb-atlas .terrain button{padding:.35em}.bb-atlas .row{gap:.35em}.bb-atlas .terrain{min-height:17em}.bb-atlas label{max-width:100%}}
`);
    const head=group(root);add(head,'h2','世界地图');button(head,'关闭',close);
    add(root,'div','第 '+v.day+' 天 · '+v.period+'　'+(v.stale?'最后已知场景 · ':'')+v.name(v.place)+(chat?'':'　· 离线存档快照'));
    const bar=group(root),frame=group(root,'atlas-frame'),card=group(root,'atlas-card'),form=group(root,'atlas-form');
    const actions=group(root,'row atlas-actions'),info=add(actions,'output','点击地点仅查看，不会移动或推进时间。');
    let parent='',focus='',zoom=1,asList=false,filter='all';
    const children=id=>Object.values(sites).filter(l=>(l.parentId||'')===id);
    function show(id){
        const l=sites[id];if(!l)return;
        focus=id;card.replaceChildren();
        add(card,'strong',l.name+' · '+(v.open(id)?'开放':'非开放时段'));
        add(card,'div',l.description||l.region||'暂无地点说明');
        add(card,'small','从记录场景出发 · '+(travelEstimate(v,id,settings?.worldPace||4)||'起点未确认')+'，以剧情为准');
        const nearby=v.people.filter(p=>p.place===id||p.home===id||p.planned===id);
        for(const p of nearby)add(card,'div',p.name+' · '+p.description);
        if(!nearby.length)add(card,'div','暂无可知人物记录');
        const links=group(card);
        if(children(id).length)button(links,'进入区域 ›',()=>{parent=id;focus='';draw();});
        for(const edge of l.edges||[])button(links,'→ '+v.name(edge.toId),()=>{parent=sites[edge.toId].parentId||'';focus=edge.toId;draw();});
        for(const b of frame.querySelectorAll('button'))b.classList.toggle('active',b.dataset.id===id);
    }
    function draw(){
        bar.replaceChildren();frame.replaceChildren();card.replaceChildren();
        button(bar,'世界',()=>{parent=focus='';draw();});
        const path=[];for(let k=parent;k;k=sites[k].parentId)path.unshift(k);
        for(const id of path)button(bar,'› '+v.name(id),()=>{parent=id;focus='';draw();});
        button(bar,asList?'地图':'列表',()=>{asList=!asList;draw();});
        for(const dir of [-1,1])button(bar,dir===1?'＋':'−',()=>{zoom=Math.min(3,Math.max(1,zoom+dir*.5));draw();});
        select(bar,'标记',filter,[['all','全部'],['open','开放'],['people','已知在场'],['plan','预计活动']]).onchange=e=>{filter=e.target.value;focus='';draw();};
        const layer=group(frame,asList?'row':'terrain');
        if(!asList){
            layer.style.width=100*zoom+'%';layer.style.height=19*zoom+'em';
            const bg=w.sites[parent||'@world']?.background;
            if(bg)layer.style.backgroundImage='url("'+bg+'")';
        }
        const rows=children(parent).filter(l=>filter==='all'||(filter==='open'?v.open(l.id):v.people.some(p=>filter==='people'?p.current&&p.place===l.id:p.planned===l.id)));
        if(!rows.length)add(layer,'p',choices.length?'当前筛选下没有可见地点':'请先在逻辑地图中添加地点与道路。');
        const pins=new Map();
        rows.forEach((loc,i)=>{
            const icon=w.sites[loc.id]?.icon||(children(loc.id).length?'◆':'◇');
            const b=button(layer,icon+' '+loc.name+(v.place===loc.id?' ◎':'')+(v.open(loc.id)?'':' · 休'),()=>show(loc.id));
            b.dataset.id=loc.id;
            const pct=(x,fallback)=>Math.min(84,Math.max(16,(Number.isFinite(x)?x:fallback)*100))+'%';
            if(!asList){
                b.style.left=pct(loc.x,(i%3+1)/4);b.style.top=pct(loc.y,((i/3|0)+1)/(Math.ceil(rows.length/3)+1));
                pins.set(loc.id,[b.style.left,b.style.top]);
            }
        });
        if(!asList&&pins.size){
            const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
            svg.style.cssText='width:100%;height:100%;position:absolute;inset:0;pointer-events:none';
            layer.prepend(svg);
            const drawn=new Set();
            for(const loc of rows)for(const edge of loc.edges||[]){
                if(!pins.has(edge.toId))continue;
                const pair=JSON.stringify([loc.id,edge.toId].sort());if(drawn.has(pair))continue;drawn.add(pair);
                const line=document.createElementNS(svg.namespaceURI,'line');
                const [x1,y1]=pins.get(loc.id),[x2,y2]=pins.get(edge.toId);
                for(const [k,value] of Object.entries({x1,y1,x2,y2,stroke:'#e7cf9e','stroke-width':'2','stroke-dasharray':'5 5'}))line.setAttribute(k,value);
                svg.append(line);
            }
        }
        if(focus)show(focus);else add(card,'small','◎ 记录场景　◆ 可进入区域　◇ 地点　· 重叠时请切换列表');
    }
    draw();
    let options=()=>({});
    if(settings){
        const d=details('世界运行 · 模式与关键选择');d.open=!settings.worldEnabled;
        const enabled=field(d,'启用世界状态','checkbox',settings.worldEnabled);
        const mode=select(d,'难度',settings.worldMode,[['immersive','沉浸 · 独立行动，机会有时限'],['casual','休闲 · 重要事件等待或提醒']]);
        const protect=select(d,'关键事件',settings.worldProtection,[['choice','保护玩家关键决定'],['all','保护全部重要事件'],['rules','允许未介入事件按规则结算']]);
        const reveal=select(d,'任务显示',settings.worldReveal,[['task','按任务'],['all','公开目标'],['hint','模糊提示'],['hidden','隐藏'],['ai','交给 AI']]);
        add(d,'small','联动需 BBPresets v0.6.4。隐藏任务也遵守保护。明确表态始终由玩家决定，未介入不等于拒绝。');
        const report=select(d,'状态回报',settings.worldReport,[['inline','随正文 · 不另发请求'],['separate','独立提取 · 每轮额外请求一次'],['manual','仅手动']]);
        const chars=field(d,'状态注入字符上限','number',settings.worldChars),pace=field(d,'估算速度 km/h','number',settings.worldPace);
        const clue=select(d,'线索板叙事',settings.clueNarrative,[['fixed','固定真相'],['dynamic','动态真相'],['free','自由叙事']]);
        add(d,'small','默认第 1 天清晨。独立提取使用当前提取连接。回报缺失时不自动重试，酒馆正则停用时控制块可能可见。');
        options=()=>{
            if(!(chars.valueAsNumber>=300&&chars.valueAsNumber<=8000&&pace.valueAsNumber>=0.1&&pace.valueAsNumber<=1000))throw Error('请设置 300–8000 字符、0.1–1000 km/h');
            return {worldEnabled:enabled.checked,worldMode:mode.value,worldReport:report.value,worldProtection:protect.value,worldReveal:reveal.value,
                worldChars:chars.valueAsNumber,worldPace:pace.valueAsNumber,clueNarrative:clue.value};
        };
    }
    const clock=details('校准时间、场景与移动');
    const day=field(clock,'故事日','number',v.day),period=select(clock,'时段',v.period,periodList),scene=select(clock,'场景',v.place||'',locationOptions);
    button(clock,'下一时段',()=>{const i=periods.indexOf(period.value);if(i===6)day.value=Number(day.value)+1;period.value=periods[(i+1)%7];info.textContent='时间待保存';});
    const persons=npcs.filter(n=>!n.archived).map(n=>[n.id,n.name]);
    const who=select(clock,'登记一次移动','',[['','不登记'],...persons]),state=select(clock,'状态','抵达',motion.map(m=>[m,m])),where=select(clock,'地点','',locationOptions);
    const actor=details('NPC · 常驻地与活动规律'),person=select(actor,'人物','',[['','请选择'],...persons]),actorFields=group(actor,'atlas-fields');
    const site=details('地点标记、开放时段与背景'),siteId=select(site,'地点','@world',[['@world','世界背景'],...choices]),siteFields=group(site,'atlas-fields');
    let loading=false;
    function changeLabel(){info.textContent='待保存 · 浏览视图在保存后刷新';}
    form.addEventListener('input',changeLabel);
    function renderPerson(){
        actorFields.replaceChildren();const id=person.value;if(!id)return;
        const cfg=w.people[id]||{},npc=npcs.find(n=>n.id===id);
        const home=select(actorFields,'常驻地',cfg.home||'',locationOptions);
        const known=field(actorFields,'玩家可知','checkbox',cfg.known!==false);
        const more=add(actorFields,'details');add(more,'summary','重要 NPC · 目标和日程');more.open=['core','important'].includes(npc.npcTier);
        const goal=field(more,'活动目标','text',cfg.goal);goal.maxLength=150;
        const routines=group(more,'atlas-fields');
        const saveActor=()=>{w.people[id]={...cfg,home:home.value,known:known.checked,goal:goal.value,routines:[...routines.children].map(r=>r.read()).filter(r=>r.place)};changeLabel();};
        function routine(r){
            const row=group(routines);
            const d=field(row,'第几天（空为每天）','number',r.day||''),t=select(row,'时段',r.period||periods[0],periodList),p=select(row,'地点',r.place||'',locationOptions);
            row.read=()=>({day:Number(d.value)||null,period:t.value,place:p.value});
            button(row,'移除',()=>{row.remove();saveActor();});
        }
        for(const r of cfg.routines||[])routine(r);
        button(more,'添加日程',()=>routine({}));
        actorFields.oninput=saveActor;actorFields.onchange=saveActor;
    }
    person.onchange=renderPerson;
    function renderSite(){
        siteFields.replaceChildren();const id=siteId.value;
        const cfg=w.sites[id]||{};
        const edit=patch=>{w.sites[id]={...w.sites[id],...patch};changeLabel();};
        if(id!=='@world'){
            const icon=field(siteFields,'图标','text',cfg.icon);icon.maxLength=12;icon.oninput=()=>edit({icon:icon.value});
            const known=field(siteFields,'地图可见','checkbox',cfg.known!==false);known.onchange=()=>edit({known:known.checked});
            const open=group(siteFields);add(open,'small','开放时段（全不选为全天）');
            const checks=periods.map(p=>field(open,p,'checkbox',cfg.open?.includes(p)));
            open.onchange=()=>edit({open:periods.filter((_,i)=>checks[i].checked)});
        }
        const file=field(siteFields,'本层背景 · 本地图片 ≤ 1 MB','file','');file.accept='image/png,image/jpeg,image/webp';
        file.onchange=()=>{
            const f=file.files[0];if(!f)return;
            if(f.size>1048576||loading){info.textContent='请等待加载完成或选择更小的图片';return;}
            loading=true;const reader=new FileReader();
            reader.onload=()=>{edit({background:reader.result});loading=false;};
            reader.onerror=()=>{loading=false;info.textContent='图片读取失败';};reader.readAsDataURL(f);
        };
        button(siteFields,'清除本层背景',()=>edit({background:''}));
        add(siteFields,'small','背景随地图保存，会增加存档体积。坐标和道路可在原地图编辑。');
    }
    siteId.onchange=renderSite;renderSite();
    const history=details('最近状态来源');
    for(const e of w.events.slice(-20).reverse())add(history,'div',(e.source?'楼层 '+e.source.floor:'人工')+(e.inactive?' · 已失效':'')+' · '+[e.day&&'第'+e.day+'天',e.period,e.place&&v.name(e.place)].filter(Boolean).join(' '));
    button(actions,'保存世界',async()=>{
        if(loading)throw Error('请等待图片读取完成');
        const opts=options(),next=structuredClone(data);
        if(day.valueAsNumber!==v.day||period.value!==v.period||scene.value!==(v.place||'')||who.value||!w.events.length){
            if(who.value&&state.value==='在场'&&scene.value&&where.value!==scene.value)throw Error('在场人物需与当前场景一致');
            if(who.value&&!where.value&&!['未知','离开'].includes(state.value))throw Error('请指定移动地点');
            next.world.events.push({id:'manual-'+Date.now(),chat,floor,day:day.valueAsNumber,period:period.value,place:scene.value,
                people:who.value?[[who.value,state.value,where.value||null]]:[]});
        }
        validateWorld(next.world);info.textContent='正在保存…';await save(next,opts);
    });
}
