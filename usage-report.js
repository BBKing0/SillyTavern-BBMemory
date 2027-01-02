// Shared with Studio. Only enumerated labels and numeric observations cross the export boundary.
export const usageReport=(()=>{
    const schema='bb-memory-usage-v1';
    const purposes=['自动提取','主动审核提取','手动提取','换楼提取','单楼重提','初始化','实时与日程','向量','整理','时间线组织','剧情总结','人物传记','记忆管家','健康检查','独立世界回报','其他'];
    const states=['暂缓','发送中','完成','请求失败','输出截断'];
    const results=['解析失败','写入失败','来源变化','待修复','已跳过','已保存','待审核','已保留','无新增','仅返回','已撤销'];
    const fields=['at','duration','input','estimateOut','actualIn','actualOut','reasoning','cached','added','updated','pending','kept','repaired','retry','alert','parallel','limit'];
    const valid=n=>Number.isSafeInteger(n)&&n>=0;
    const date=t=>{
        const d=new Date(t);
        return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
    };
    const failed=r=>r.status!=='暂缓'&&(['请求失败','输出截断'].includes(r.status)||['解析失败','写入失败','来源变化','待修复'].includes(r.outcome));
    const unusual=r=>!!r.alert||failed(r);
    const number=n=>valid(n)?n.toLocaleString('zh-CN'):'未知';
    const sum=(rows,k)=>rows.reduce((n,r)=>n+(valid(r[k])?r[k]:0),0);
    function summarize(rows){
        const sent=rows.filter(r=>r.status!=='暂缓');
        const metric=key=>{
            const known=sent.filter(r=>valid(r[key]));
            const unknown=sent.length-known.length;
            const total=known.length?sum(known,key):null;
            return {total,unknown,label:known.length?number(total)+(unknown?' + '+unknown+' 次未知':''):(unknown?unknown+' 次未知':'—')};
        };
        return {attempts:rows.length,sent:sent.length,held:rows.length-sent.length,estimated:sum(sent,'input'),
            input:metric('actualIn'),output:metric('actualOut'),peak:sent.reduce((m,r)=>valid(r.actualOut)?Math.max(m??0,r.actualOut):m,null),
            unusual:rows.filter(unusual).length,failed:sent.filter(failed).length,
            pending:sum(sent,'pending'),added:sum(sent,'added'),updated:sum(sent,'updated')};
    }
    function group(rows,key){
        const map=new Map();
        for(const row of rows){if(!map.has(row[key]))map.set(row[key],[]);map.get(row[key]).push(row);}
        return map;
    }
    function pack(rows){
        const batches=new Map();
        return {schema,rows:rows.map(r=>{
            if(!batches.has(r.batch))batches.set(r.batch,batches.size+1);
            const entry={batch:batches.get(r.batch),kind:purposes.includes(r.kind)?r.kind:'其他',
                status:states.includes(r.status)?r.status:'请求失败'};
            if(results.includes(r.outcome))entry.outcome=r.outcome;
            for(const k of fields)if(valid(r[k]))entry[k]=r[k];
            // Minute precision is enough to compare batches without exporting exact timestamps.
            entry.at=Math.floor(entry.at/60000)*60000;
            return entry;
        })};
    }
    function read(file){
        if(file?.schema!==schema)throw Error('不支持的报告版本。请从 BB-Memory 消耗页导出 v1 报告。');
        if(Object.keys(file).some(k=>!['schema','rows'].includes(k))||!Array.isArray(file.rows)||!file.rows.length)
            throw Error('报告为空或包含额外字段');
        for(const r of file.rows){
            if(!r||!valid(r.batch)||!r.batch||!valid(r.at)||!Number.isFinite(new Date(r.at).getTime())||!valid(r.input)
                ||!states.includes(r.status)||!purposes.includes(r.kind)||('outcome' in r&&!results.includes(r.outcome))
                ||Object.keys(r).some(k=>!['batch','status','kind','outcome'].includes(k)&&(!fields.includes(k)||!valid(r[k]))))
                throw Error('报告包含无效数据或未授权字段，已停止读取');
        }
        return file.rows;
    }
    return {schema,fields,date,number,summarize,group,pack,read,failed,unusual,purposes,results};
})();
