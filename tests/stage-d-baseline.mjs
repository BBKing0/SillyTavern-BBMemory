import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {epoch,profile,sample,questions} from './stage-d-fixture.mjs';
const ctx={extensionSettings:{},chat:{length:10},libs:{},saveSettingsDebounced(){}};
globalThis.SillyTavern={getContext:()=>ctx};
Date.now=()=>epoch;
const store=await import('../memory-store.js'),ret=await import('../retriever.js');
store.updateSettings(profile);
const source=readFileSync(new URL('../index.js',import.meta.url),'utf8').replaceAll('\r','');
const segment=(from,to)=>source.slice(source.indexOf(from),source.indexOf(to,source.indexOf(from)));
export const script=segment('function mergeResidentMemoryResults(', '\n}')+'\n}\n'+
    '(async()=>{'+segment('// 7. 检索各支柱','if(world){')+
    'return {candidates:merged.map(r=>[r.memory.id,r.level,r.score]),text,realtimeText,truncated,fragments:stats.fragments};})()';
export async function baseline(data=sample().data,userMessage=questions[0],queryEmbedding=null){
    const settings=store.getSettings();
    return JSON.parse(JSON.stringify(await vm.runInNewContext(script,{...ret,...data,userMessage,queryEmbedding,
        mapData:data.map,realtimeAll:data.realtime,activeClueBoard:data.clueBoard,chat:ctx.chat,
        settings,injectionSettings:settings,isReroll:false})));
}
if(process.argv.includes('--print')){
    const results=[];
    for(const q of questions)results.push({q,...await baseline(sample().data,q)});
    console.log(JSON.stringify({epoch,profile,missing:['Fuse','vectorPack','host context'],results},null,2));
}
