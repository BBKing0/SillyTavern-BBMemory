// Pure display policy shared with the offline preview.
export const formats={off:'不注入',auto:'自动',body:'仅正文',summary:'仅摘要',quote:'仅原话',timeBody:'时间＋正文',timeSummary:'时间＋摘要',fields:'自选字段',literal:'指定文本'};
export const displayFields={title:'标题',storyTime:'时间',content:'正文',summary:'摘要',verbatim:'原话',subject:'主体',target:'对象',indexCard:'索引卡',truthStatus:'真实性'};
export function displayText(row,automatic,defaults={}){
    const cfg=row?.injectionDisplay?.mode?row.injectionDisplay:defaults||{};
    if(cfg.mode==='off'||row?.allowInjection===false)return '';
    if(!cfg.mode||cfg.mode==='auto'||!Object.hasOwn(formats,cfg.mode))return automatic;
    const text=v=>typeof v==='string'?v.trim():'';
    const body=text(row.content);
    const fallback=cfg.fallback==='body'?body:cfg.fallback==='auto'?automatic:'';
    const date=text(row.storyTime);
    let value;
    switch(cfg.mode){
        case 'literal':return text(cfg.text)||fallback;
        case 'fields':return (Array.isArray(cfg.fields)?cfg.fields:[]).filter(k=>Object.hasOwn(displayFields,k)&&text(row[k]))
            .map(k=>displayFields[k]+' · '+text(row[k])).join(' ｜ ')||fallback;
        case 'quote':return text(row.verbatim)||fallback;
        case 'summary':case 'timeSummary':value=text(row.summary);break;
        default:value=body;
    }
    if(!value)return fallback;
    return cfg.mode.startsWith('time')&&date?date+' · '+value:value;
}
export function traceFragments(selected,realtime){
    const found=new Map();
    function record(pillar,id,text){
        if(!id||!pillar||!text)return;
        const key=pillar+':'+id;
        if(!found.has(key))found.set(key,{pillar,id,parts:new Set()});
        found.get(key).parts.add(text);
    }
    for(const item of selected){
        if(item.refs?.length){for(const ref of item.refs)record(ref.pillar,ref.id,item.text);continue;}
        if(item.collection==='map')for(const id of item.ids||[])record('map',id,item.text);
        record(item.collection,item.id,item.text);
    }
    for(const line of realtime)for(const id of line.ids||[])record(line.kind==='schedule'?'schedule':'realtime',id,line.text);
    return [...found.values()].map(({pillar,id,parts})=>({pillar,id,text:[...parts].join('\n')}));
}
