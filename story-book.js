import {storyReview} from './story-review.js';
import {storyPolicy} from './story-policy.js';
import {storyThemes} from './story-themes.js';
import {story} from './story-rules.js';
import {checkLocked} from './protection.js';

// One dialog for the standalone Studio and the extension. Raw rows are only exposed in author mode.
export function openStoryBook(api){
    const {data,settings,id}=api,studio=!id;
    let perspective=api.view||{};
    const prior=document.querySelector('#bb-story-book');prior?.close();prior?.remove();
    const add=(p,tag,t,cls)=>{const n=document.createElement(tag);if(t!=null)n.textContent=t;if(cls)n.className=cls;p.append(n);return n;};
    const d=add(document.body,'dialog');d.id='bb-story-book';
    add(d,'style',`
#bb-story-book{width:min(94vw,56rem);padding:0;background:#f6f8f4;color:#163d37;max-height:91dvh;overflow:auto;font:normal 1rem/1.55 system-ui,sans-serif;border:1px solid #adcbc1;border-radius:1rem;text-align:left}
#bb-story-book::backdrop{background:#081c1bd6}
#bb-story-book *{max-width:100%;min-width:0;box-sizing:border-box;overflow-wrap:anywhere}
#bb-story-book header,#bb-story-book section,#bb-story-book nav{display:flex;flex-wrap:wrap;gap:.5em;align-items:center}
#bb-story-book header{position:sticky;top:0;z-index:2;background:#103c36;color:#fff;padding:.8em 1.1em}
#bb-story-book header strong{flex:1;font-size:1.22em;letter-spacing:.18em}
#bb-story-book nav{padding:.9em 1em .2em;gap:.2em}
#bb-story-book main{padding:.7em 1em 1em;display:block}
#bb-story-book article{padding:.85em 1em;margin:.6em 0;border-radius:.7em;background:white;border:1px solid #d1dfd9}
#bb-story-book button,#bb-story-book :is(input,select,textarea){font:inherit;background:white;color:#153b36;border:1px solid #acc9be;border-radius:.45em;padding:.4em .65em;text-shadow:none;margin:0}
#bb-story-book label{flex:1 1 12em;font-size:.92em;display:block;margin:.4em 0}
#bb-story-book label>:is(input,select,textarea){width:100%;display:block}
#bb-story-book input[type=checkbox]{width:1em;display:inline;accent-color:#176355;margin-right:.5em}
#bb-story-book button{width:auto;cursor:pointer}
#bb-story-book nav button{border:none;background:transparent}
#bb-story-book button:is(.accept,[aria-pressed=true]){background:#156253;color:white}
#bb-story-book output{position:sticky;bottom:0;display:block;color:#174d45;background:#dfede6;padding:.7em 1em;font-size:.94em}
#bb-story-book small{color:#496b62;display:block;margin:.3em 0}
#bb-story-book p{white-space:pre-wrap;margin:.42em 0}
#bb-story-book h3{font:inherit;font-weight:bold;letter-spacing:.05em;margin:.25em 0}
@media(max-width:480px){#bb-story-book{font-size:.9rem}#bb-story-book main{padding:.45em .65em}#bb-story-book nav{padding:.5em}#bb-story-book nav button{padding:.44em}}
`);
    d.onclose=()=>d.remove();
    const header=add(d,'header'),nav=add(d,'nav'),main=add(d,'main'),out=add(d,'output');
    out.setAttribute('aria-live','polite');
    const say=t=>out.textContent=t;
    const bar=p=>add(p,'section');
    function button(p,text,run,primary){
        const b=add(p,'button',text,primary?'accept':'');b.type='button';
        b.onclick=async()=>{if(b.disabled)return;b.disabled=true;try{await run();}catch(e){say(e.message);}finally{b.disabled=false;}};
        return b;
    }
    function field(p,label,name,options,value){
        const l=add(p,'label',label),n=add(l,Array.isArray(options)?'select':'input');
        n.dataset.book=name;
        if(Array.isArray(options))for(const [k,v] of options)n.add(new Option(v,k));
        else n.type=options||'text';
        if(options==='checkbox'){n.checked=!!value;l.prepend(n);}
        else if(value!=null)n.value=value;
        return n;
    }
    add(header,'strong','故事手册');
    button(header,'手动建线',async()=>{await api.create();d.close();});
    button(header,'关闭',()=>d.close());
    const title=r=>r.name||r.title||r.event||r.label||r.text||r.id;
    const tabs=['世界纪事','阅读回顾','人物篇章','进行中故事','约定','已完结','待审核','视角与时间','作者校订','世界观报幕'];
    const controls=tabs.map(t=>button(nav,t,()=>render(t)));
    const actors=[['player','玩家'],['character','当前角色'],...(data.npc||[]).filter(n=>!n.knowledge&&story.visible(n,settings)).map(r=>['npc/'+r.id,r.name+' · '+r.id])];
    function render(tab){
        d.scrollTop=0;
        controls.forEach((b,i)=>b.setAttribute('aria-pressed',String(tab===tabs[i])));
        main.replaceChildren();say(studio?'本地工程 · 待审建议保存在酒馆本机':'浏览不推进剧情，不调用模型');
        if(tab==='作者校订')return author();
        if(tab==='世界观报幕')return theme();
        if(tab==='待审核')return review();
        const s={...settings,storyView:perspective},scoped=storyPolicy.scope(data,s);
        if(tab==='阅读回顾'){
            const {events}=storyReview.project(data,s),tools=bar(main);
            const sorting=field(tools,'阅读顺序','order',[['time','故事日期'],['floor','聊天楼层']]);
            const filter=field(tools,'搜索证据','search','search','');
            const panel=add(main,'div');
            function draw(){
                panel.replaceChildren();
                const rows=events.filter(e=>e.evidence.includes(filter.value.trim()));
                const chapters=[...storyReview.chapters(rows,sorting.value)];
                say('当前视角 · '+rows.length+' 条来源 · '+chapters.length+' 组 · 同一里程碑只列一次');
                if(!rows.length)add(panel,'p','没有可见证据。可更换关键词或检查视角与时间。');
                let offset=0;
                function more(){
                    for(const [label,list] of chapters.slice(offset,offset+20)){
                        const block=add(panel,'article');
                        add(block,'h3',label+' · '+list.length+' 条');
                        const turns=list.filter(e=>e.turn),open=list.filter(e=>['已提出','已接受','证据不足'].includes(e.status));
                        if(turns.length)add(block,'p','转折 · '+turns[0].text);
                        if(open.length)add(block,'p','待核对 · '+open.length+' 项');
                        for(const e of list){
                            const part=add(block,'details');
                            add(part,'summary',[storyReview.stamp(e),e.status,e.text.slice(0,64)].filter(Boolean).join(' · '));
                            add(part,'p',e.evidence);
                            add(part,'small',e.restricted?'仅供当前视角阅读':e.id);
                        }
                    }
                    offset+=20;
                    if(offset<chapters.length){
                        const next=button(panel,'继续阅读',()=>{next.remove();more();});
                    }
                }
                more();
            }
            sorting.onchange=filter.oninput=draw;draw();return;
        }
        if(tab==='视角与时间'){
            const p=add(main,'article'),row=bar(p);
            const actor=field(row,'当前视角','view',[['','公开视角'],...actors],perspective.actor||'');
            const time=field(row,'当前故事日期','time','text',perspective.time||'');
            add(p,'small','日期使用命中诊断中的月序或年月日。无法确定有效期时省略。知情限制只覆盖已标注的资料与显式引用。');
            button(p,studio?'保存模拟视角':'应用到本聊天与槽位',async()=>{
                const view={actor:actor.value,time:time.value.trim()};
                if(view.time&&story.dateKey({storyTime:view.time},s)==null)throw Error('日期无法识别，请检查自定义月序');
                await api.saveView(view);perspective=view;render(tab);say('已更新视角 · '+(studio?'仅在本工程模拟':'下轮生成生效'));
            },true);
            for(const r of scoped.data.memories||[])if(r._storyProjection)add(p,'p',r.content);
            return;
        }
        const lines=(scoped.data.timeline||[]).filter(r=>story.visible(r,s)),facts=(scoped.data.milestones||[]).filter(r=>story.visible(r,s));
        const closed=r=>['ended','resolved','closed'].includes(r.status)||['fulfilled','closed'].includes(r.plotState?.state)||scoped.resolved.has(r.id);
        const memories=(scoped.data.memories||[]).filter(r=>story.visible(r,s)&&!r._storyProjection);
        const pool=tab==='世界纪事'?[...lines.filter(l=>['world','lore'].includes(l.storyKind)),...facts]:
            tab==='人物篇章'?lines.filter(l=>['person','relationship'].includes(l.storyKind)):
            tab==='进行中故事'?lines.filter(l=>!closed(l)&&l.status!=='paused'):
            tab==='已完结'?[...lines,...facts,...memories].filter(closed):
            [...facts,...memories].filter(r=>!closed(r)&&(r.plotState?.state==='open'||r.status==='foreshadow'||/约定|承诺|待兑现/.test([r.title,r.event,r.content].join(' '))));
        add(main,'small','当前视角 · '+(actors.find(([k])=>k===perspective.actor)?.[1]||'公开')+'　'+(perspective.time||'未设日期'));
        if(!pool.length)add(main,'article','此页暂无可展示的故事。');
        const ordered=story.chronological(pool,s),events=new Map(facts.map(m=>[m.id,m]));
        let offset=0;
        const list=add(main,'div'),more=button(main,'继续翻阅',draw);
        function draw(){
            for(const r of ordered.slice(offset,offset+24)){
                const p=add(list,'article');add(p,'small',[r.storyTime,r.status,r.storyKind].filter(Boolean).join(' · '));
                add(p,'h3',title(r));if(r.summary||r.content)add(p,'p',r.summary||r.content);
                if(r.entries?.length){
                    const detail=add(p,'details');add(detail,'summary','查看节点');
                    for(const e of r.entries){
                        const m=events.get(e.refId);if(e.refId&&!m)continue;
                        add(detail,'p',[e.period||m?.storyTime||'时间未明',m?.event||e.event,e.note].filter(Boolean).join(' · '));
                    }
                }
            }
            offset+=24;more.hidden=offset>=ordered.length;
        }
        draw();
    }
    function review(){
        if(studio){add(main,'article','待审核建议只保存在酒馆当前账号和存档。请在酒馆决定收录、并入或忽略，再导出存档核对正式结果。');return;}
        const top=bar(main);
        button(top,'刷新手册',()=>{d.close();api.reload();});
        if(!api.pending.length&&!api.stale.length)add(main,'article','暂时没有需要确认的篇章。');
        if(id.theme.mode==='inbox'){
            add(main,'small','集中审核 · 已收录与待处理的篇章统一在此查看');
            for(const line of api.collected)add(main,'article','已收录 · '+title(line));
        }
        for(const line of api.stale)add(main,'article','来源回复或证据已变化，请核对已收录的「'+title(line)+'」。原线和保护已保留。');
        for(const item of api.pending){
            const p=add(main,'article');add(p,'h3',item.title);
            add(p,'small',item.counts.memories+' 条记忆 · '+item.counts.rounds+' 轮 · '+item.counts.milestones+' 条里程碑'+(item.locked?' · 含保护来源':''));
            for(const r of item.rows)add(p,'p',[r.storyTime||'时间未明',title(r),r.id].join(' · '));
            const target=field(p,'收录目标','merge',[['','新建正式篇章'],...api.lines.filter(l=>!['ended','paused'].includes(l.status)).map(l=>[l.id,'并入 '+l.name])]);
            const row=bar(p);
            const decide=async value=>{
                if(!confirm(value==='ignore'?'忽略这个候选并停止推荐？':'确认写入正式故事线？NPC 等级保持原样。'))return;
                say('正在核对来源并保存…');await api.choose(item,value);p.remove();
                say(value==='ignore'?'已忽略，不再推荐':'已收录 · 刷新手册查看正式线');
            };
            button(row,'确认收录',()=>decide(target.value),true);button(row,'忽略',()=>decide('ignore'));
        }
    }

    function author(){
        say('仅作者可查看原文。旧版客户端不识别限制，请先升级两端。');
        const row=bar(main),names=['人物','物品','里程碑','记忆','时间线','实时与日程','地图','线索'];
        const group=field(row,'集合','group',storyPolicy.groups.map((k,i)=>[k,names[i]]),'memories');
        const q=field(row,'搜索原文或 ID','find'),entry=field(main,'编辑条目','entry',[]),form=add(main,'div');
        function list(){
            entry.replaceChildren();const word=q.value.trim().toLowerCase();
            for(const r of storyPolicy.rows(data,group.value))if([title(r),r.content,r.description,r.id].join(' ').toLowerCase().includes(word))
                entry.add(new Option((storyPolicy.marked(r)?'◆ ':'')+title(r)+' · '+r.id,r.id));
            edit();
        }
        function edit(){
            const k=group.value,r=storyPolicy.rows(data,k).find(x=>x.id===entry.value);
            form.replaceChildren();if(!r)return;
            const a=add(form,'article');add(a,'p',r.content||r.description||r.summary||title(r));
            const restrict=field(a,'限制知情范围','restrict','checkbox',r.knowledge);
            const box=add(a,'div'),summary=field(box,'作者核准的公开摘要（留空则省略）','public',null,r.knowledge?.publicText);
            const slots=add(box,'div'),grants=[];
            function grant(g={}){
                const line=bar(slots),people=actors.slice();
                if(g.actor&&!people.some(([k])=>k===g.actor))people.push([g.actor,g.actor]);
                const actor=field(line,'视角','actor',people,g.actor),level=field(line,'知情程度','level',[['unknown','未知'],['clue','仅线索'],['inferred','推断'],['told','获知'],['witness','亲历']],g.level);
                const text=field(line,'此视角可见的部分','partial',null,g.text);
                const grant={actor,level,text};grants.push(grant);
                button(line,'移除',()=>{grants.splice(grants.indexOf(grant),1);line.remove();});
            }
            add(box,'small','亲历、获知未填部分文本时可见全文。推断和线索只给核准文本。未授权视角只用公开摘要。受限来源不参与公开总结。');
            for(const g of r.knowledge?.grants||[])grant(g);
            button(box,'添加知情人',()=>grant());
            restrict.onchange=()=>box.hidden=!restrict.checked;restrict.onchange();
            const z=add(form,'article'),period=bar(z);
            const state=field(period,'状态','state',[['','不限制'],['current','当前'],['past','过去'],['future','未来']],r.validity?.state);
            const from=field(period,'从该日期起','from',null,r.validity?.from),until=field(period,'截至该日之前','until',null,r.validity?.until);
            const plot=field(z,'伏笔状态','plot',[['','无'],['open','待兑现'],['fulfilled','兑现证据'],['closed','已结束']],r.plotState?.state);
            const rel=bar(z);rel.hidden=k!=='memories';
            const replaces=field(rel,'取代的旧记忆 ID','replaces',null,r.validity?.replaces);
            const resolves=field(rel,'兑现的原约定 ID','resolves',null,r.plotState?.resolves);
            button(form,'保存知情与状态',async()=>{
                const next=structuredClone(data),target=storyPolicy.rows(next,k).find(x=>x.id===r.id);
                if(restrict.checked)target.knowledge={publicText:summary.value.trim(),grants:grants.map(g=>({actor:g.actor.value,level:g.level.value,text:g.text.value.trim()}))};
                else if(r.knowledge)target.knowledge=null;
                if(from.value&&until.value){
                    const a=story.dateKey({storyTime:from.value},settings),b=story.dateKey({storyTime:until.value},settings);
                    if(a!=null&&b!=null&&a>=b)throw Error('截止日期须在生效日期之后');
                }
                if(!state.value&&(from.value||until.value||replaces.value))throw Error('有时间或取代关系时请选择状态');
                if(resolves.value&&plot.value!=='fulfilled')throw Error('请将状态设为兑现证据');
                if(state.value)target.validity={state:state.value,from:from.value.trim(),until:until.value.trim(),replaces:replaces.value.trim()};
                else if(r.validity)target.validity=null;
                if(plot.value)target.plotState={state:plot.value,resolves:resolves.value.trim()};
                else if(r.plotState)target.plotState=null;
                storyPolicy.validate(target);checkLocked(r,target);
                if(JSON.stringify(target)===JSON.stringify(r))throw Error('没有改动');
                for(const v of [resolves.value.trim(),replaces.value.trim()])if(v&&!data.memories?.some(m=>m.id===v))throw Error('目标记忆不存在 '+v);
                if(!confirm((r.knowledge&&!target.knowledge?'将解除此条目的知情限制。':'')+'确认保存到'+(studio?'工作副本':'当前聊天')+'？'))return;
                say('正在核验保护和关联…');await api.edit(next);d.close();
            },true);
        }
        group.onchange=q.oninput=list;entry.onchange=edit;list();
    }
    function theme(){
        const cfg=api.theme||id?.theme||storyThemes.defaults;
        const prefs=add(main,'article'),scopeBar=bar(prefs),book=id?.book||{};
        prefs.hidden=studio;
        const scope=field(scopeBar,'保存范围','scope',[['chat','当前聊天与槽位'],['role','当前角色或群组'],['world','世界预设'],['global','全局']]);
        const world=field(scopeBar,'角色绑定世界名','world',null,id?.world);
        add(prefs,'small','优先顺序为当前档、角色或群组、世界、全局。保存当前页面上的权限和报幕设置。');
        const permission=field(prefs,'新线权限','permission',[['manual','仅手动'],['suggest','建议后确认'],['auto','授权自动收录'],['inherit','沿用原配置（增强召回仅手动）']],book.permission==='legacy'?'inherit':book.permission);
        const signals=bar(prefs),counts={};
        for(const [k,t] of [['memories','关联记忆'],['rounds','独立轮次'],['milestones','里程碑']]){
            const n=counts[k]=field(signals,t,k,'number',book[k]);n.min=k==='rounds'?1:0;n.max=1000;
        }
        const toggles=bar(prefs),major=field(toggles,'重大变化提前推荐','major','checkbox',book.major);
        const person=field(toggles,'允许自动收录人物线','person','checkbox',book.autoPerson);
        const event=field(toggles,'允许自动收录事件线','event','checkbox',book.autoEvent);
        add(prefs,'small','自动收录须同时满足三项门槛。重大变化只能提前建议。与 NPC 等级独立。事件线按单个里程碑核验。集中审核模式打开手册直接进入待审核。');
        const box=add(main,'article'),row=bar(box),inputs={};
        inputs.theme=field(row,'世界观','theme',Object.entries(storyThemes.presets).map(([k,v])=>[k,v[0]]));
        inputs.mode=field(row,'显示方式','mode',[['silent','静默'],['fade','沉浸淡出'],['tap','轻互动'],['inbox','集中审核']]);
        inputs.position=field(row,'位置','position',[['top','上方'],['center','偏中（手机上方）']]);
        const line=bar(box);
        inputs.font=field(line,'字体','font',[['serif','衬线'],['sans-serif','无衬线'],['monospace','等宽']]);
        for(const [k,name,min,max] of [['duration','显示秒数',1,20],['cooldown','冷却秒数',0,3600]]){
            const n=inputs[k]=field(line,name,k,'number');n.min=min;n.max=max;
        }
        const colors=bar(box);
        inputs.bg=field(colors,'底色','bg','color');inputs.ink=field(colors,'字色','ink','color');
        inputs.ornament=field(colors,'装饰','ornament','checkbox');inputs.reduced=field(colors,'减少动态','reduced','checkbox');
        const types=bar(box),events={};
        for(const [key,label] of Object.entries(storyThemes.actions))events[key]=field(types,label,'action-'+key,'checkbox');
        const sample=field(box,'试播事件','sample',Object.entries(storyThemes.actions),'person'),stage=add(box,'div');
        function value(){
            const obj=Object.fromEntries(Object.entries(inputs).map(([k,x])=>[k,x.type==='number'?x.valueAsNumber:x.type==='checkbox'?x.checked:x.value]));
            obj.actions=Object.keys(events).filter(k=>events[k].checked);
            return storyThemes.clean(obj);
        }
        const preview=()=>stage.replaceChildren(storyThemes.card(value(),sample.value,true));
        const populate=v=>{
            const c=storyThemes.clean(v),palette=storyThemes.presets[c.theme];
            for(const [k,input] of Object.entries(inputs)){
                if(input.type==='checkbox')input.checked=c[k];else input.value=c[k]||({ink:palette[2],bg:palette[1]})[k]||c[k];
            }
            for(const k in events)events[k].checked=c.actions.includes(k);
            preview();
        };
        populate(cfg);
        inputs.theme.onchange=()=>populate({...value(),bg:'',ink:''});
        box.oninput=preview;
        const files=bar(main);
        button(files,'下载报幕主题',()=>{
            const url=URL.createObjectURL(new Blob([JSON.stringify(storyThemes.pack(value()),null,2)],{type:'application/json'}));
            const a=document.createElement('a');a.href=url;a.download='BB-story-theme.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),15000);
            say('已请求下载 · 只含表现设置');
        });
        const file=field(files,'导入主题预览','file','file');file.accept='.json';
        file.onchange=async()=>{try{populate(storyThemes.read(JSON.parse(await file.files[0].text())));say('已载入预览，尚未应用');}catch(e){say(e.message);}};
        function save(clear){
            const policy={permission:permission.value,major:major.checked,autoPerson:person.checked,autoEvent:event.checked};
            if(!studio)for(const [k,v] of Object.entries(counts)){if(!v.value||!v.checkValidity())throw Error('请检查推荐门槛');policy[k]=v.valueAsNumber;}
            if(!studio&&!confirm((clear?'清除本层覆盖':'保存权限和表现设置')+' · '+scope.selectedOptions[0].text+'？'))return;
            api.savePreferences({scope:scope.value,world:world.value.trim(),theme:value(),book:policy,clear});
            api.theme=value();if(id)id.book=policy;say(studio?'已保存在工程，下载主题可带回酒馆':'已保存 · 手册重新打开时读取实际生效设置');
        }
        button(files,studio?'保存工程主题':'应用权限与报幕',()=>save(false),true);
        if(!studio)button(files,'清除本层覆盖',()=>save(true));
        say('仅以虚构渡口事件试播。主题交换不包含档案、知情范围或自动收录授权。');
    }
    render(api.tab||tabs[0]);d.showModal();
}
