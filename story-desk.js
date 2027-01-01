import {storyPolicy} from './story-policy.js';
import { story } from './story-rules.js';
import { checkLocked, isProtected, referenceErrors } from './protection.js';
import { validateLinks } from './studio-format.js';

// Both hosts provide an immutable baseline and their own guarded commit.
export function openStoryDesk({data,settings,origin,apply}){
    const d=document.createElement('dialog');
    d.id='bb-story';
    d.innerHTML=`<style>
#bb-story{box-sizing:border-box;width:min(94vw,54rem);max-height:90dvh;overflow:auto;padding:clamp(.8rem,3vw,1.55rem);border:1px solid #aac9bd;border-radius:1rem;background:#f6f9f6;color:#18392f;font:normal 1rem/1.55 system-ui,sans-serif;text-align:left}
#bb-story::backdrop{background:#0a211cb0}
#bb-story *{box-sizing:border-box;max-width:100%;min-width:0;overflow-wrap:anywhere}
#bb-story header,#bb-story nav,#bb-story section{display:flex;align-items:center;flex-wrap:wrap;gap:.5rem;margin:.45rem 0}
#bb-story strong{flex:1;font-size:1.2em}
#bb-story button,#bb-story input,#bb-story textarea,#bb-story select{font:inherit;background:white;color:#204d41;border:1px solid #b7d0c6;padding:.45em .65em;border-radius:.5em;box-shadow:none}
#bb-story button{cursor:pointer;width:auto}
#bb-story button[aria-pressed=true],#bb-story button.primary{background:#165849;color:white}
#bb-story button:disabled{opacity:.5}
#bb-story label{display:block;flex:1 1 11em;margin:.3em 0}
#bb-story label :is(input,textarea,select){display:block;width:100%}
#bb-story input[type=checkbox]{display:inline;width:1em;margin-right:.6em}
#bb-story .scroll{max-height:28dvh;overflow:auto;border-block:1px solid #bdd4c9;padding:.4em}
#bb-story article,#bb-story pre{background:white;color:#204036;border-radius:.6em;white-space:pre-wrap;padding:.8em;margin:.5em 0;font:inherit}
#bb-story output{display:block;position:sticky;bottom:0;background:#dceee6;padding:.6em;border-radius:.5em}
#bb-story [hidden]{display:none!important}
</style><header><strong>故事线与审核</strong><button data-action="close">关闭</button></header>
<nav><button data-view="line">人物与故事线</button><button data-view="digest">分层总结</button><button data-view="review">去重审核</button></nav>
<div class="view"></div><output aria-live="polite"></output>`;
    document.body.append(d);
    const $=sel=>d.querySelector(sel),view=$('.view'),tell=t=>$('output').textContent=t;
    const el=(parent,tag,t,cls)=>{
        const node=document.createElement(tag);if(t!=null)node.textContent=t;if(cls)node.className=cls;parent.append(node);return node;
    };
    const button=(parent,title,fn,cls)=>{
        const b=el(parent,'button',title,cls);
        b.onclick=async()=>{try{b.disabled=true;await fn();}catch(e){tell(e.message);}finally{b.disabled=false;}};
        return b;
    };
    const field=(parent,title,id,options,value)=>{
        const label=el(parent,'label',title),input=el(label,Array.isArray(options)?'select':options||'input');
        input.dataset.field=id;
        if(Array.isArray(options))for(const [k,v] of options)input.add(new Option(v,k));
        if(value!=null)input.value=value;
        return input;
    };
    const createId=()=>'studio_'+Date.now()+'_'+Math.random().toString(36).slice(2);
    const safe=storyPolicy.scope(data,settings,'',true).data;
    const lines=safe.timeline||[],people=safe.npc||[],memories=safe.memories||[];
    const enabled=r=>story.visible(r,settings);
    const options=lines.filter(enabled).map(r=>[r.id,r.name+' · '+r.id]);
    const stamp=()=>({id:createId(),createdAt:Date.now(),source:'manual'});
    let busy=false;
    async function submit(next,description){
        if(busy)return;
        validateLinks(next);
        const old=new Set(referenceErrors(data)),errors=referenceErrors(next).filter(x=>!old.has(x));
        if(errors.length)throw Error('缺失引用 '+errors.join('、'));
        if(!confirm(description+'？')){tell('已取消，未写入');return;}
        busy=true;tell('正在核对并保存…');
        try{await apply(next,description);d.close();}finally{busy=false;}
    }
    function lineForm(){
        const select=field(view,'选择故事线','line',[['','＋ 新建故事线'],...options]);
        const form=el(view,'div');
        function render(){
            form.replaceChildren();
            const prior=lines.find(l=>l.id===select.value);
            const row=el(form,'section');
            const kind=field(row,'类型','kind',[['person','个人经历'],['relationship','双人关系'],['world','世界主线'],['event','事件线'],['lore','世界观线']],prior?.storyKind||(prior?'event':'person'));
            const title=field(row,'线名','title',null,prior?.name||'');
            const policy=field(row,'常态注入','policy',[['index','索引'],['summary','阶段概述'],['detail','详细节点'],['off','关闭']],prior?.injectionPolicy||'summary');
            const cast=el(form,'section'),actors=people.filter(enabled).map(n=>[{type:'npc',id:n.id},[n.name,n.role,n.id].filter(Boolean).join(' · ')]);
            actors.push([{type:'player',id:'player'},'玩家']);
            if(origin?.character)actors.push([{type:String(origin.character).startsWith('group:')?'group':'character',id:origin.character},'当前角色或群组']);
            const actorOptions=[['','选择参与者'],...actors.map(([p,label])=>[JSON.stringify(p),label])];
            const a=field(cast,'参与者','actor',actorOptions,JSON.stringify(prior?.storyParticipants?.[0]));
            const b=field(cast,'另一位','partner',actorOptions,JSON.stringify(prior?.storyParticipants?.[1]));
            const update=()=>{cast.hidden=!['person','relationship'].includes(kind.value);b.parentElement.hidden=kind.value!=='relationship';};
            kind.onchange=update;update();
            const summary=field(form,'当前进度 / 阶段概述','progress','textarea',prior?.summary||'');
            const search=field(form,'选择旧事 · 里程碑按故事时间排序','search');
            search.placeholder='搜索时间、人物、事件或 ID';
            const list=el(form,'div',null,'scroll'),selected=new Map();
            for(const m of story.chronological((safe.milestones||[]).filter(enabled),settings)){
                const item=el(list,'div'),label=el(item,'label'),check=el(label,'input');
                check.type='checkbox';check.value=m.id;
                const old=prior?.entries?.find(e=>e.refId===m.id);
                check.checked=!!old;
                label.append((m.storyTime||'时间未明')+' · '+(m.event||m.summary||m.id)+' · '+m.id);
                const note=el(item,'input');note.placeholder='本线独有的影响或感受';note.style.width='100%';note.value=old?.note||'';
                const toggle=()=>{note.hidden=!check.checked;if(check.checked)selected.set(m.id,note);else selected.delete(m.id);};
                check.onchange=toggle;toggle();
            }
            if(!list.childElementCount)el(list,'small','没有可选择的里程碑，可以先保存空线。');
            search.oninput=()=>{for(const item of list.children)item.hidden=!item.textContent.includes(search.value.trim());};
            const preview=el(form,'pre');preview.hidden=true;
            function build(){
                const next=structuredClone(data),lines=next.timeline??=[];
                const people=cast.hidden?[]:[a,...(kind.value==='relationship'?[b]:[])].map(i=>{
                    if(!i.value)throw Error('请选择参与者');return JSON.parse(i.value);
                });
                if(!title.value.trim())throw Error('请填写线名');
                const entries=[];
                for(const old of prior?.entries||[]){
                    if(!old.refId||!data.milestones?.some(m=>m.id===old.refId&&enabled(m))){entries.push(old);continue;}
                    if(selected.has(old.refId)){
                        const note=selected.get(old.refId).value.trim();
                        const first=prior.entries.find(e=>e.refId===old.refId);
                        entries.push(first===old&&note!==(old.note||'')?{...old,note}:old);
                    }
                }
                for(const [id,input] of selected)if(!entries.some(e=>e.refId===id)){
                    const m=data.milestones.find(m=>m.id===id);
                    entries.push({refId:id,period:m.storyTime||'',note:input.value.trim(),status:m.status||'ongoing'});
                }
                const line={...(prior||{...stamp(),type:'plot',status:'ongoing',priority:'medium'}),storyKind:kind.value,
                    name:title.value.trim(),summary:summary.value.trim(),storyParticipants:people,injectionPolicy:policy.value,
                    entries:story.chronological(entries,settings)};
                if(prior){
                    checkLocked(prior,line);
                    if(JSON.stringify(line)===JSON.stringify(prior))throw Error('没有变化');
                    if(line.name!==prior.name||line.summary!==prior.summary||JSON.stringify(line.entries)!==JSON.stringify(prior.entries)){
                        delete line.embedding;line.embeddingRef=null;
                    }
                    lines[lines.findIndex(l=>l.id===line.id)]=line;
                }else lines.push(line);
                validateLinks(next);
                return {next,line};
            }
            const bar=el(form,'section');
            button(bar,'预览故事线',()=>{
                const {next,line}=build();
                preview.hidden=false;
                preview.textContent=[line.name+' · '+line.entries.length+' 个节点',line.summary,...line.entries.map(e=>[e.period||'时间未明',
                    next.milestones?.find(m=>m.id===e.refId)?.event,story.eventOf(e),e.note].filter(Boolean).filter((v,i,arr)=>arr.indexOf(v)===i).join(' · '))].join('\n');
                tell('按故事时间排序，未识别日期排在末尾。取消勾选只移除本线引用。');
            });
            button(bar,'保存故事线',()=>{
                const {next,line}=build();
                return submit(next,(prior?'更新':'新建')+'「'+line.name+'」 · '+line.entries.length+' 个节点 · 原里程碑与人物等级保持不变');
            },'primary');
            tell('共享事件只保存引用。请在酒馆设置选择全局剧情或精简召回以启用分层展开。');
        }
        select.onchange=render;render();
    }
    function digestForm(){
        const bar=el(view,'section');
        const line=field(bar,'来源','scope',[['','全部可用资料'],...options]);
        const group=field(bar,'分组','by',[['line','故事线'],['day','日期'],['month','月份'],['person','人物'],['relationship','关系'],['event','事件'],['chapter','章节 / 分类']]);
        const topic=field(view,'限定关键词（可选）','topic');
        const target=el(view,'div');
        const reset=()=>{target.replaceChildren();tell('本地按来源摘录，原话随来源保留。请先预览。');};
        for(const f of [line,group,topic])f.oninput=reset;
        reset();
        button(view,'生成分层预览',()=>{
            reset();
            const rows=story.material(safe,line.value,settings).filter(r=>!topic.value||[r.subject,r.target,r.event,r.line,r.verbatim,r.participants,r.storyTime,r.period].join(' ').includes(topic.value));
            if(!rows.length)throw Error('没有可用来源');
            const content=story.digest(rows,group.value,settings);
            const highlights=story.grouped(rows,group.value,settings).map(({key,items})=>key+' · '+story.eventOf(items.at(-1))).join('\n');
            const title=field(target,'新总结标题','summaryTitle',null,(lines.find(r=>r.id===line.value)?.name||'剧情')+' · '+group.selectedOptions[0].text);
            el(target,'small','按组摘录 · 原话与影响');el(target,'pre',content,'scroll');
            const overview=el(target,'details');el(overview,'summary','短摘要 · 各组末条进展');el(overview,'pre',highlights,'scroll');
            const details=el(target,'details');el(details,'summary','展开依据 · '+rows.length+' 条');
            el(details,'pre',rows.map(r=>[r.sourceId,r.content||story.eventOf(r)].join(' · ')).join('\n'),'scroll');
            button(target,'另存总结记忆',()=>{
                if(!title.value.trim())throw Error('请填写标题');
                if(memories.some(r=>r.isTimelineSummary&&r.content===content))throw Error('已有同内容总结');
                const next=structuredClone(data);
                (next.memories??=[]).push({...stamp(),title:title.value.trim(),content,summary:highlights,type:'event',memoryTier:'stable',
                    isTimelineSummary:true,timelineGroupKey:line.value,relatedMemoryIds:rows.map(r=>r.memoryId).filter(Boolean),
                    relatedEventIds:rows.filter(r=>data.milestones?.some(m=>m.id===r.sourceId)).map(r=>r.sourceId)});
                return submit(next,'另存一条总结记忆 · '+rows.length+' 条来源，保留原文');
            },'primary');
            tell('预览完成 · '+rows.length+' 条来源，'+content.length+' 字符。只读引用已合并。');
        },'primary');
    }
    function reviewForm(){
        const query=field(view,'限定长期记忆范围（可选）','filter');
        const limit=field(view,'相似度下限 0–1','threshold',null,settings.storyReviewThreshold??.68);
        limit.type='number';limit.min=0;limit.max=1;limit.step=.01;
        const panel=el(view,'div');
        button(view,'查找相似条目',async()=>{
            tell('正在本地比较…');panel.replaceChildren();await new Promise(resolve=>setTimeout(resolve,0));
            if(!limit.checkValidity()||!limit.value)throw Error('相似度下限需在 0–1 之间');
            const matches=story.pairs(memories.filter(r=>[r.title,r.content,r.summary].join(' ').includes(query.value)),{...settings,storyReviewThreshold:Number(limit.value)});
            let i=0;
            function draw(){
                panel.replaceChildren();const item=matches[i];
                if(!item){tell('当前范围没有待审核的相似条目');return;}
                const {a,b,score,label}=item;
                for(const r of [a,b])el(panel,'article',[r.title||r.id,r.storyTime,r.subject,r.content||r.summary,r.verbatim].filter(Boolean).join('\n'));
                const choice=field(panel,'关系判断（初判可改）','classification',story.labels.map(l=>[l,l]),label);
                const reason=field(panel,'保留依据','reason');
                const nav=el(panel,'section');
                button(nav,'上一对',()=>{i=(i+matches.length-1)%matches.length;draw();});
                button(nav,'下一对',()=>{i=(i+1)%matches.length;draw();});
                button(nav,'保留两条并不再提示',()=>{
                    const left=isProtected(a)?b:a,right=left===a?b:a;
                    if(isProtected(left))throw Error('两条均有保护，未写入审核记录');
                    if(!reason.value.trim())throw Error('请填写判断依据');
                    const next=structuredClone(data),r=next.memories.find(r=>r.id===left.id);
                    r.storyReviews=[...(r.storyReviews||[]).filter(x=>x.id!==right.id),{id:right.id,left:story.signature(left),right:story.signature(right),label:choice.value,reason:reason.value.trim()}];
                    return submit(next,'记录「'+choice.value+'」，保留两条原文，内容变化后重新判断');
                },'primary');
                tell((i+1)+' / '+matches.length+' · 文本相似度 '+score.toFixed(2)+' · 相似不代表可以合并');
            }
            draw();
        },'primary');
        tell('仅比较可用长期记忆，候选由文本重合度产生，不自动删除。');
    }
    function show(key){
        if(busy)return;
        view.replaceChildren();
        for(const b of d.querySelectorAll('[data-view]'))b.setAttribute('aria-pressed',String(b.dataset.view===key));
        ({line:lineForm,digest:digestForm,review:reviewForm})[key]();
    }
    for(const b of d.querySelectorAll('[data-view]'))b.onclick=()=>show(b.dataset.view);
    $('[data-action="close"]').onclick=()=>{if(!busy)d.close();};
    d.oncancel=e=>{if(busy)e.preventDefault();};d.onclose=()=>d.remove();
    show('line');d.showModal();
}
