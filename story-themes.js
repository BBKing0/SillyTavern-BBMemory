// Portable presentation settings. Never interpret imported CSS, markup or story text.
export const storyThemes=(()=>{
    const schema='bb-story-theme-v1';
    const presets={
        lotus:['古文明 · 莲与日轮','#0c4145','#f7d995','𓆸','日轮铭记','河风记下了这一天。'],
        scroll:['仙侠 · 山河行卷','#faf1d7','#753c2e','印','山河行卷','自此，山河有记。'],
        orbit:['科幻 · 航行档案','#0c213e','#9beef9','✧','航行记录更新','本次进展已归档。'],
        quiet:['极简 · 旁白','#23262b','#ffffff','','故事手册','已记入手册。']
    };
    const actions={suggest:'发现一段新故事',person:'人物篇章开启',event:'故事篇章开启',turn:'关键转折',fulfilled:'伏笔兑现',ended:'篇章完结'};
    const defaults={theme:'lotus',mode:'silent',font:'serif',position:'top',duration:4,cooldown:12,ornament:true,reduced:false,
        bg:'',ink:'',actions:Object.keys(actions)};
    function clean(v={}){
        const c={...defaults};
        for(const [k,choices] of Object.entries({theme:Object.keys(presets),mode:['silent','fade','tap','inbox'],font:['serif','sans-serif','monospace'],position:['top','center']}))
            if(choices.includes(v?.[k]))c[k]=v[k];
        for(const k of ['ornament','reduced'])if(typeof v?.[k]==='boolean')c[k]=v[k];
        for(const k of ['bg','ink'])if(/^#[\da-f]{6}$/i.test(v?.[k])&&typeof v[k]==='string')c[k]=v[k];
        for(const [k,min,max] of [['duration',1,20],['cooldown',0,3600]])if(Number.isFinite(v?.[k]))c[k]=Math.max(min,Math.min(max,Math.round(v[k])));
        if(Array.isArray(v?.actions))c.actions=Object.keys(actions).filter(k=>v.actions.includes(k));
        return c;
    }
    const pack=v=>({schema,theme:clean(v)});
    const read=x=>{if(x?.schema!==schema||!x.theme||!Object.hasOwn(presets,x.theme.theme))throw Error('请选择报幕主题文件');return clean(x.theme);};
    function card(value,action,preview=false){
        const c=clean(value),[,bg,ink,symbol,title,footer]=presets[c.theme],root=document.createElement('div');
        root.setAttribute('role','status');
        root.dataset.banner=c.theme;
        root.style.cssText='box-sizing:border-box;display:grid;gap:.3em;text-align:center;line-height:1.6;position:relative;overflow:hidden;isolation:isolate;border:1px solid;padding:1.2em 1.6em;margin:auto;box-shadow:0 .7em 2em #00151c30;max-width:100%;width:min(26rem,92vw);font-size:clamp(.85rem,2.7vw,1rem)';
        Object.assign(root.style,{fontFamily:c.font,color:c.ink||ink,backgroundColor:c.bg||bg,borderRadius:c.theme==='orbit'?'.2em':'.8em'});
        const motion=!c.reduced&&!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const el=(tag,content,css='')=>{const e=document.createElement(tag);e.style.cssText=css;e.textContent=content;root.append(e);return e;};
        if(c.ornament&&c.theme!=='quiet'){
            const art=el('div','','position:absolute;inset:0;z-index:-1;pointer-events:none;opacity:.18');
            art.setAttribute('aria-hidden','true');
            if(c.theme==='lotus'){
                for(let i=-3;i<=3;i++){
                    const petal=document.createElement('i');
                    petal.style.cssText='position:absolute;width:18%;height:75%;left:41%;bottom:-12%;border:1px solid;border-radius:100% 0;transform-origin:bottom left;transform:rotate('+(i*22-30)+'deg)';
                    art.append(petal);
                }
                if(motion)art.animate?.([{transform:'scale(.6)',opacity:0},{transform:'scale(1)',opacity:.18}],900);
            }else if(c.theme==='scroll'){
                art.style.background='currentColor';art.style.clipPath='polygon(0 65%,12% 45%,25% 74%,30% 67%,46% 95%,70% 56%,80% 78%,95% 41%,100% 63%,100% 100%,0 100%)';
                el('b',symbol,'position:absolute;right:5%;bottom:15%;padding:.12em .27em;border:2px solid;transform:rotate(-6deg);color:#b74131');
            }else{
                art.style.backgroundImage='linear-gradient(currentColor 1px,transparent 1px),linear-gradient(90deg,currentColor 1px,transparent 1px)';
                art.style.backgroundSize='1.5em 1.5em';
                if(motion)el('i','','position:absolute;inset:0;border-top:1px solid;opacity:.55').animate?.([{transform:'translateY(0)'},{transform:'translateY(100%)'}],1000);
            }
        }
        el('small',title,'letter-spacing:.27em;color:inherit;font:inherit;font-size:.8em');
        const opening={lotus:'人物篇章开启',scroll:'人物志 · 新卷初展',orbit:'人物档案 · 新航段',quiet:'人物故事已收录'};
        el('b',action==='person'?opening[c.theme]:actions[action]||actions.suggest,'font:inherit;font-weight:bold;font-size:1.22em;letter-spacing:.12em');
        el('span',action==='suggest'?'稍后可在手册查看':preview?'渡口学徒第一次独自掌舵':footer,'font-size:.9em');
        if(motion)root.animate?.([{opacity:0,transform:'translateY(-.4em)'},{opacity:1,transform:'translateY(0)'}],360);
        return root;
    }
    return {schema,defaults,presets,actions,clean,pack,read,card};
})();
