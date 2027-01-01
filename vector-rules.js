// Pure shared vector format. A fingerprint always covers the exact text sent.
const VECTOR_ENCODING='f16-base64';
export const vectorTextVersion=1;
export function stableHash(text) {
    let h = 2166136261;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

export function buildEmbeddingText(entry = {}) {
    const tags = (entry.tags || []).map(t => typeof t === 'string' ? t : t?.name).filter(Boolean).join(' ');
    const threadEntries = Array.isArray(entry.entries)
        ? entry.entries.map(e => [e.period || e.storyTime || e.time, e.event || e.title || e.summary || e.note, e.status].filter(Boolean).join(' ')).join('\n')
        : '';
    const relations = Array.isArray(entry.relationships)
        ? entry.relationships.map(r => [r.name || r.n, r.type || r.r, r.attitude || r.a].filter(Boolean).join(' ')).join('\n')
        : '';
    const edges = Array.isArray(entry.edges)
        ? entry.edges.map(e => [e.toName || e.toId || e.to, e.distance, e.pathType || e.type, e.difficulty].filter(Boolean).join(' ')).join('\n')
        : '';
    return [
        entry.title, entry.name, entry.summary, entry.content, entry.description,
        entry.event, entry.significance, entry.role, entry.personality,
        entry.location, entry.region, entry.subject, entry.target,
        threadEntries, relations, edges, tags,
    ].filter(Boolean).join('\n').slice(0, 1200);
}

function floatToHalf(value) {
    if (Number.isNaN(value)) return 0x7e00;
    if (value === Infinity) return 0x7c00;
    if (value === -Infinity) return 0xfc00;
    const sign = value < 0 ? 1 : 0;
    let val = Math.abs(Number(value) || 0);
    if (val === 0) return sign << 15;
    if (val >= 65504) return (sign << 15) | 0x7bff;
    if (val < 6.103515625e-5) return (sign << 15) | Math.round(val / 5.960464477539063e-8);
    const exp = Math.floor(Math.log2(val));
    const mant = val / Math.pow(2, exp) - 1;
    let halfExp = exp + 15;
    let halfMant = Math.round(mant * 1024);
    if (halfMant === 1024) {
        halfMant = 0;
        halfExp += 1;
    }
    if (halfExp >= 31) return (sign << 15) | 0x7bff;
    return (sign << 15) | (halfExp << 10) | (halfMant & 0x03ff);
}

function halfToFloat(half) {
    const sign = (half & 0x8000) ? -1 : 1;
    const exp = (half >> 10) & 0x1f;
    const mant = half & 0x03ff;
    if (exp === 0) return sign * mant * Math.pow(2, -24);
    if (exp === 31) return mant ? NaN : sign * Infinity;
    return sign * (1 + mant / 1024) * Math.pow(2, exp - 15);
}

function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function base64ToBytes(base64) {
    const binary = atob(String(base64 || ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

export function encodeVectorF16(vector) {
    const bytes = new Uint8Array(vector.length * 2);
    const view = new DataView(bytes.buffer);
    vector.forEach((value, index) => view.setUint16(index * 2, floatToHalf(value), true));
    return bytesToBase64(bytes);
}

export function decodeVectorRecord(record) {
    if (!record) return null;
    if (Array.isArray(record.embedding)) return record.embedding;
    if (record.encoding !== VECTOR_ENCODING || !record.vector) return null;
    const bytes = base64ToBytes(record.vector);
    if(bytes.length%2)return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = [];
    for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
        out.push(halfToFloat(view.getUint16(offset, true)));
    }
    return out;
}


export function vectorReference(text,model,dims){
    const textHash=stableHash(text);
    return {id:'vec_'+stableHash(model+'|'+dims+'|'+textHash),model,dims,textHash,textVersion:vectorTextVersion};
}
export function validVector(v){
    return Array.isArray(v)&&v.length>0&&v.every(Number.isFinite)&&v.some(n=>n!==0);
}
export function inspectVector(entry,record,model='',dims=0){
    const ref=entry.embeddingRef;
    if(!record)return {status:ref?.id?'缺少数据':'无向量'};
    if(!ref?.id||record.id!==ref.id||!record.model||record.model!==ref.model||
        model&&record.model!==model)return {status:'模型或引用不符'};
    if(record.textHash&&ref.textHash&&record.textHash!==ref.textHash)return {status:'指纹不符'};
    if(ref.textVersion&&ref.textVersion!==vectorTextVersion)return {status:'未知版本'};
    if(ref.textVersion&&ref.textHash!==stableHash(buildEmbeddingText(entry)))return {status:'内容已变'};
    let vector;
    try{vector=decodeVectorRecord(record);}catch{return {status:'编码损坏'};}
    if(!validVector(vector))return {status:'向量无效'};
    if(record.dims!=null&&vector.length!==record.dims||vector.length!==ref.dims||dims&&vector.length!==dims)return {status:'维度不符'};
    return {vector,status:ref.textVersion?'可用':'旧版可用'};
}
