// Pure rules shared by the extension and the standalone Studio. No host, storage or API calls.
export const story = (()=>{
    const enabled=s=>['global','focused'].includes(s?.storyMode);
    const visible=(r,s={})=>!!r&&!r.archived&&r.status!=='archived'&&r.status!=='deleted'&&r.memoryTier!=='archived'
        &&r.allowInjection!==false&&r.injectionDisplay?.mode!=='off'&&(!r.category||!Object.values(s.enabledCategories||{}).includes(true)||s.enabledCategories[r.category]===true);
    const names=r=>[...new Set([r.name,...(Array.isArray(r.aliases)?r.aliases:[])].map(x=>String(x?.name||x||'').trim()).filter(Boolean))];
    const text=r=>[r.name,r.title,r.subject,r.target,r.content,r.event,r.note,r.summary,r.verbatim,...(r.tags||[]).map(t=>t?.name||t)].filter(Boolean).join(' ');
    const history=q=>/当时|之前|过去|回忆|最初|原来|当年|为什么|曾经|那时|怎么会/.test(q);
    const past=r=>/从前|当时|曾经|担心|等待|尚未|待定|未决|断供中/.test(text(r));
    const resolved=r=>r.status==='ended'||/已经|终于|已恢复|获准|获允|准许|结案|兑现|搬到|现住|现任|改名|不再/.test(text(r));
    const canon=v=>String(v||'').trim().toLowerCase();
    function mentions(q,name){
        q=canon(q);name=canon(name);
        if(!name)return false;
        if(/^[a-z0-9 ]+$/.test(name))return (' '+q.replace(/[^a-z0-9 ]/g,' ')+' ').includes(' '+name+' ');
        if([...name].length>1)return q.includes(name);
        for(let i=q.indexOf(name);i!==-1;i=q.indexOf(name,i+1)){
            if((!i||/[\s，。！？、：「『“叫问找和向与给对见是说]/.test(q[i-1]))&&
               (!q[i+1]||/[\s，。！？、：」』”的呢吗在说要会还想跟和去到今现当为住怎已曾]/.test(q[i+1])))return true;
        }
        return false;
    }
    function identities(npcs,query,s){
        const hits=new Set(),ambiguous=new Set(),aliases=new Set(),table=new Map();
        for(const n of npcs.filter(n=>visible(n,s)))for(const name of names(n)){
            const key=canon(name);
            if(!table.has(key))table.set(key,[]);
            table.get(key).push(n);
        }
        const matches=[...table.keys()].filter(name=>mentions(query,name));
        for(const name of matches){
            if(matches.some(long=>long!==name&&long.includes(name)&&!mentions(canon(query).replaceAll(long,' '),name)))continue;
            const rows=table.get(name);
            const specific=rows.filter(r=>[r.role,r.location,...names(r).filter(x=>table.get(canon(x))?.length===1)].some(v=>v&&mentions(query,v)));
            if(rows.length===1||specific.length===1)hits.add((rows.length===1?rows:specific)[0].id);
            else rows.forEach(r=>ambiguous.add(r.id));
        }
        for(const n of npcs)if(hits.has(n.id)){
            ambiguous.delete(n.id);
            for(const name of names(n))if(table.get(canon(name))?.length===1)aliases.add(name);
        }
        return {hits,ambiguous,aliases:[...aliases]};
    }
    // Only compare explicit story dates. Never infer a calendar from a timestamp.
    function number(v){
        if(!v)return 0;
        if(/^\d+$/.test(v))return Number(v);
        const digit=x=>'零一二三四五六七八九'.indexOf(x);
        if(v.includes('十')){
            const [a,b]=v.split('十');
            return (a?digit(a):1)*10+(b?digit(b):0);
        }
        return digit(v);
    }
    function dateKey(row,s={}){
        if(Number.isFinite(row.storyTimeSort))return row.storyTimeSort;
        const raw=String(row.storyTime||row.period||row.date||row.time||'').trim();
        if(!raw)return null;
        const iso=raw.match(/(\d{1,6})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
        const months=String(s.storyMonths||'').split(/[,，、]/).map(x=>x.trim()).filter(Boolean);
        let year=Number(raw.match(/(\d+)年/)?.[1]||0),month,day;
        if(iso)[year,month,day]=iso.slice(1).map(Number);
        else{
            const custom=months.filter(m=>raw.includes(m)).sort((a,b)=>b.length-a.length)[0];
            const m=raw.match(/([一二三四五六七八九十\d]+)月/);
            if(!custom&&!m)return null;
            month=custom?months.indexOf(custom)+1:number(m[1]);
            const rest=raw.split(custom||m[0]).at(-1);
            day=number(rest.match(/^\s*初?([一二三四五六七八九十\d]+)/)?.[1]);
        }
        const clock=raw.match(/(\d{1,2}):(\d\d)/);
        const hour=clock?Number(clock[1])*60+Number(clock[2]):/夜|晚/.test(raw)?1200:/午后|下午/.test(raw)?900:/正午|中午/.test(raw)?720:/晨|早/.test(raw)?420:0;
        return ((year*100+month)*100+day)*1500+hour;
    }
    function chronological(rows,s){
        return [...rows].sort((a,b)=>(dateKey(a,s)??Infinity)-(dateKey(b,s)??Infinity));
    }
    const grams=q=>{
        const out=new Set();
        for(const word of canon(q).split(/[\s，。！？、：,.!?]+/))for(let i=1;i<word.length;i++)out.add(word.slice(i-1,i+1));
        return out;
    };
    const overlap=(a,b)=>[...a].some(g=>b.includes(g));
    function ranks(rows,q,npcs,s){
        const ids=identities(npcs,q,s),terms=grams(q),map=new Map(),back=history(q);
        const direct=rows.filter(r=>visible(r,s)&&(ids.aliases.some(a=>mentions(text(r),a))||overlap(terms,canon(text(r)))));
        const ordered=chronological(direct.filter(r=>dateKey(r,s)!=null),s);
        const times=new Map([...new Set(ordered.map(r=>dateKey(r,s)))].map((v,i)=>[v,i]));
        const recent=/明天|明日|约定|答应|承诺|接下来/.test(q);
        for(const r of direct){
            const t=times.get(dateKey(r,s)),time=t==null||times.size<2?0:t/(times.size-1);
            const state=(resolved(r)?1:0)-(past(r)?1:0);
            const relevant=ids.aliases.some(a=>mentions(text(r),a));
            const promise=recent&&/约定|明日|明天|承诺|答应|将要/.test(text(r));
            const bonus=(relevant?.26:.16)+(back?-1:1)*(.19*state+.16*time)+(promise?.25:0);
            map.set(r.id,{bonus,reason:promise?'近期约定':back?'历史证据':state>0?'状态更新':relevant?'人物与别名':'故事时间'});
        }
        for(const r of direct)for(const id of r.relatedMemoryIds||[])if(!map.has(id))map.set(id,{bonus:.11,reason:'一层关联'});
        return map;
    }
    const eventOf=e=>e.event||e.title||e.summary||e.note||'';
    const modes=['index','summary','detail','off'];
    const kinds=['world','person','relationship','event','lore'];
    function validateLine(line){
        if(!line.storyKind)return;
        if(!kinds.includes(line.storyKind)||line.injectionPolicy&&!modes.includes(line.injectionPolicy))throw Error('故事线类型或注入策略无效');
        const people=line.storyParticipants||[];
        if(!Array.isArray(people)||people.some(p=>!p?.id||typeof p.id!=='string'||!['npc','player','character','group'].includes(p.type)))throw Error('参与者身份无效');
        if(new Set(people.map(p=>p.type+'/'+p.id)).size!==people.length||line.storyKind==='person'&&people.length!==1||line.storyKind==='relationship'&&people.length!==2)throw Error('个人线需一位参与者，关系线需两位不同参与者');
    }
    function timeline(lines,maxActive,{query='',npc=[],milestones=[],settings:s={},header}){
        const ids=identities(npc,query,s),terms=grams(query),back=history(query);
        const known=new Set(milestones.map(m=>m.id));
        const facts=new Map(milestones.filter(m=>visible(m,s)).map(m=>[m.id,m]));
        const order={resident:0,high:1,medium:2,low:3};
        const rows=lines.filter(l=>visible(l,s)&&l.injectionPolicy!=='off').map(line=>{
            const world=line.storyKind==='world',full=line.injectionPolicy==='detail'||line.priority==='resident'||line.status==='resident'||line.resident||['core','eternal'].includes(line.memoryTier);
            const actor=line.storyParticipants?.some(p=>p.type==='npc'&&ids.hits.has(p.id));
            const relates=e=>!!e&&(overlap(terms,canon(text(e)))||ids.aliases.some(a=>mentions(text(e),a)));
            const entries=(line.entries||[]).filter(e=>visible(e,s)&&(!known.has(e.refId)||facts.has(e.refId)));
            const uncertain=line.storyParticipants?.some(p=>p.type==='npc'&&ids.ambiguous.has(p.id));
            const hit=actor||!uncertain&&(relates(line)||entries.some(e=>relates(e)||e.refId&&relates(facts.get(e.refId))));
            return {line,entries,full,world,hit,actor};
        }).sort((a,b)=>Number(b.world)-Number(a.world)||Number(b.actor)-Number(a.actor)||Number(b.hit)-Number(a.hit)||
            (order[a.line.priority]??2)-(order[b.line.priority]??2)||(b.line.updatedAt||0)-(a.line.updatedAt||0));
        let used=0;
        const selected=rows.filter(r=>s.storyMode==='global'||r.world||r.full||used++<maxActive);
        const blocks=[],shared=new Map(),summary=[],details=[];
        for(const {line,entries,world,full,hit} of selected){
            const title=line.name||line.id,policy=line.injectionPolicy||'summary';
            const push=(to,value,priority,extra={})=>to.push({timeline:line,text:value,priority,...extra});
            push(blocks,'-'+title,world?-4:-3);
            if((policy!=='index'||full)&&line.summary)push(summary,title+' · '+line.summary,world?-2:hit?-1:1);
            const ordered=chronological(entries,s);
            const focus=ordered.filter(e=>overlap(terms,canon(text(e)))||facts.has(e.refId)&&overlap(terms,canon(text(facts.get(e.refId)))));
            const depth=Math.max(1,Math.min(30,Number(s.storyDepth)||3));
            const recent=back?ordered.slice(0,depth):ordered.slice(-depth);
            const nodes=full?ordered:hit?chronological([...new Set([...(back?focus:focus.slice().reverse()),...(back?recent:recent.slice().reverse())])].slice(0,depth),s):[];
            for(const e of nodes){
                const fact=facts.get(e.refId),period=e.period||e.storyTime||fact?.storyTime||'时间未明';
                const priority=full?0:hit?1:2;
                if(fact){
                    if(!shared.has(fact.id)){
                        const block={timeline:line,text:[fact.storyTime||period,fact.event||fact.summary||eventOf(e),fact.verbatim].filter(Boolean).join(' · '),priority,refId:fact.id,owners:[]};
                        shared.set(fact.id,block);details.push(block);
                    }
                    const block=shared.get(fact.id);
                    if(!block.owners.includes(title))block.owners.push(title);
                    block.priority=Math.min(priority,block.priority);
                    const note=[...new Set([e.note,e.event,e.verbatim].filter(x=>x&&x!==fact.event&&x!==fact.summary&&x!==fact.verbatim))].join(' · ');
                    if(note)push(details,title+' · '+note,priority);
                }else if(eventOf(e))push(details,title+' · '+period+' · '+[...new Set([eventOf(e),e.note,e.verbatim].filter(Boolean))].join(' · '),priority);
            }
        }
        for(const b of shared.values())b.text=b.owners.join(' / ')+' · '+b.text;
        blocks.push(...summary,...details);
        const timeline=selected.map(r=>r.line);
        return {timeline,threads:timeline,blocks,header,text:blocks.length?[header,...blocks.map(b=>b.text)].join('\n'):'',
            shared:[...shared.keys()],ambiguous:[...ids.ambiguous],omitted:rows.filter(r=>!selected.includes(r)).map(r=>r.line.id)};
    }
    function continueLines(result,context,settings){
        if(!enabled(settings))return;
        const lines=(context.entries?.timeline||[]).filter(l=>visible(l,settings)&&l.injectionPolicy!=='off');
        const appended=new Map(),kept=[];
        for(const input of result.timeline||[]){
            const target=String(input.existingId||'').trim();
            const matches=lines.filter(l=>target?l.id===target:canon(input.name)===canon(l.name));
            if(!matches.length&&!target){
                const actors=identities(context.entries?.npc||[],input.name,settings);
                const linked=lines.filter(l=>l.storyKind==='person'&&l.storyParticipants?.some(p=>p.type==='npc'&&actors.hits.has(p.id)));
                if(actors.ambiguous.size||linked.length>1)throw Error('人物线身份有歧义，需核对续写目标');
                if(!linked.length){kept.push(input);continue;}
                matches.push(linked[0]);
            }
            if(matches.length!==1)throw Error('续写目标未注入或有同名歧义，已停止新建');
            const l=matches[0];
            if(!target&&!l.storyKind)continue;
            if(l.status==='paused'||l.status==='ended')throw Error('休眠或结案线需要人工重新开启');
            if(!appended.has(l.id))appended.set(l.id,{l,entries:[...(l.entries||[])]});
            const {entries}=appended.get(l.id);
            for(const e of input.entries||[]){
                const event=String(e?.event||e?.title||'').trim(),period=String(e?.period||e?.storyTime||'').trim();
                if(!event||entries.some(old=>eventOf(old)===event&&(old.period||old.storyTime||'')===period))continue;
                if(e.refId&&!(context.entries?.milestone||[]).some(m=>m.id===e.refId))throw Error('续写引用了未注入的里程碑');
                entries.push({event,period,...(e.refId?{refId:e.refId}:{}),...(e.note?{note:String(e.note)}:{})});
            }
        }
        for(const {l,entries} of appended.values())if(entries.length>(l.entries||[]).length){
            if(result.ops.some(o=>o?.pillar==='timeline'&&[o.ids??o.id].flat().includes(l.id)))throw Error('同一时间线不能同时改写和追加');
            result.ops.push({op:'rewrite',pillar:'timeline',ids:[l.id],result:{entries},reason:'续写「'+l.name+'」 · '+entries.slice((l.entries||[]).length).map(eventOf).join('、')});
        }
        result.threads=result.timeline=kept;
    }
    function grouped(rows,by,s){
        const map=new Map();
        for(const r of chronological(rows,s)){
            const date=r.period||r.storyTime||'时间未明';
            const key=by==='day'?date.replace(/(?:清晨|早晨|中午|下午|夜晚|夜|晚|晨|\s*\d{1,2}:\d\d).*$/,'')||date:
                by==='month'?date.match(/^.*?月/)?.[0]||date.match(/^\d{4}[-/]\d+/)?.[0]||date:
                by==='event'?eventOf(r)||r.title:by==='person'?r.subject||r.participants?.join('、')||'未标明人物':
                by==='relationship'?[r.subject,r.target].filter(Boolean).sort().join(' ↔ ')||r.participants?.join(' ↔ ')||'未标明关系':
                by==='chapter'?r.chapter||r.category||'未标明章节':r.line||'未分线';
            if(!map.has(key))map.set(key,[]);
            map.get(key).push(r);
        }
        return [...map].map(([key,items])=>({key,items}));
    }
    function material(data,lineId,s){
        const lines=(data.timeline||[]).filter(l=>visible(l,s)&&(!lineId||l.id===lineId));
        const events=new Map(),rows=[];
        for(const m of data.milestones||[])if(visible(m,s))events.set(m.id,m);
        const shared=new Map();
        for(const l of lines)for(const e of l.entries||[]){
            if(!visible(e,s))continue;
            const m=events.get(e.refId);
            if(e.refId&&!m)continue;
            if(!m){rows.push({...e,line:l.name,sourceId:l.id});continue;}
            if(!shared.has(m.id)){
                const row={...m,sourceId:m.id,line:l.name,impacts:[]};
                shared.set(m.id,row);rows.push(row);
            }
            const note=[...new Set([e.event,e.note,e.verbatim].filter(x=>x&&x!==m.event))].join(' · ');
            if(note)shared.get(m.id).impacts.push(l.name+' · '+note);
        }
        for(const m of events.values())if(!shared.has(m.id)&&(!lineId||m.timelineId===lineId))
            rows.push({...m,line:lines.find(l=>l.id===m.timelineId)?.name,sourceId:m.id});
        for(const r of data.memories||[])if(!r.isTimelineSummary&&visible(r,s)&&(!lineId||r.timelineGroupKey===lineId||r.relatedEventIds?.some(id=>shared.has(id))))
            rows.push({...r,event:r.summary||r.content||r.title,sourceId:r.id,memoryId:r.id});
        return rows;
    }
    function digest(rows,by,s){
        return grouped(rows,by,s).map(({key,items})=>'【'+key+'】\n'+items.map(r=>{
            const fact=eventOf(r),quote=r.verbatim&& !fact.includes(r.verbatim)?'「'+r.verbatim+'」':'';
            return [r.storyTime||r.period||'时间未明',fact,quote,...(r.impacts||[])].filter(Boolean).join(' · ');
        }).join('\n')).join('\n\n');
    }
    const labels=['重复','视角差异','前后发展','历史取代','伏笔兑现','情感呼应','无关','矛盾'];
    // Review markers store only an edit fingerprint, never a second copy of the dialogue.
    function signature(r){
        const source=JSON.stringify([r.title,r.content,r.summary,r.verbatim,r.subject,r.target,r.storyTime,r.truthStatus,r.status,r.relatedEventIds,r.type,r.tags,r.cognitiveType]);
        let hash=2166136261;
        for(let i=0;i<source.length;i++)hash=Math.imul(hash^source.charCodeAt(i),16777619);
        return source.length+'-'+(hash>>>0).toString(36);
    }
    const reviewed=(a,b)=>Array.isArray(a.storyReviews)&&a.storyReviews.some(x=>x.id===b.id&&x.left===signature(a)&&x.right===signature(b));
    function classify(a,b){
        if(a.truthStatus&&b.truthStatus&&a.truthStatus!==b.truthStatus)return '矛盾';
        if(a.subject&&b.subject&&a.subject!==b.subject)return '视角差异';
        if(a.type==='emotion'||b.type==='emotion'||a.cognitiveType==='emotion'||b.cognitiveType==='emotion')return '情感呼应';
        if(past(a)&&resolved(b)||past(b)&&resolved(a))return /伏笔|承诺|约定/.test(text(a)+text(b))?'伏笔兑现':'历史取代';
        if(a.storyTime!==b.storyTime||a.status!==b.status||a.target!==b.target)return '前后发展';
        if(a.verbatim!==b.verbatim)return '视角差异';
        return '重复';
    }
    function pairs(rows,s){
        const threshold=Math.min(1,Math.max(0,Number(s.storyReviewThreshold??.68)));
        const active=rows.filter(r=>visible(r,s)),found=[],index=new Map();
        const sets=active.map(r=>grams(r.content||r.event||r.summary||r.title));
        for(const [i,a] of active.entries()){
            const counts=new Map();
            for(const term of sets[i]){
                const prior=index.get(term)||[];
                for(const j of prior)counts.set(j,(counts.get(j)||0)+1);
                prior.push(i);index.set(term,prior);
            }
            for(const [j,n] of counts){
                const b=active[j],score=2*n/(sets[i].size+sets[j].size);
                if(score<threshold||reviewed(a,b)||reviewed(b,a))continue;
                found.push({a:b,b:a,score,label:classify(b,a)});
            }
        }
        return found.sort((a,b)=>b.score-a.score);
    }
    return {continueLines,material,grouped,digest,labels,signature,reviewed,classify,pairs,enabled,visible,names,mentions,identities,ranks,history,chronological,dateKey,eventOf,modes,kinds,validateLine,timeline};
})();
