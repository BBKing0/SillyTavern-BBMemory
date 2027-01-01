import {stableHash,buildEmbeddingText,encodeVectorF16,decodeVectorRecord,inspectVector,validVector,vectorTextVersion} from './vector-rules.js';
export {stableHash,buildEmbeddingText,encodeVectorF16,decodeVectorRecord} from './vector-rules.js';
import { getUserLocalForage } from './user-storage.js';
/**
 * vector-store.js — compressed embedding storage for BB-Memory v9.3.3.
 *
 * Entries keep only embeddingRef. The actual vector is stored once per
 * character/group scope as Float16 + Base64 records.
 */

const VECTOR_BANK_PREFIX = 'bb_vec_bank_';
const VECTOR_SCHEMA = 'bb-memory-vector-ref-v1';
const VECTOR_ENCODING = 'f16-base64';
const DEFAULT_MODEL = 'unknown-embedding-model';

function getContextSafe() {
    try { return SillyTavern.getContext(); } catch { return null; }
}

function getLocalForage() {
    return getUserLocalForage();
}

function getSettingsSafe() {
    const ctx = getContextSafe();
    return ctx?.extensionSettings?.bb_memory || {};
}

function normalizeScopeText(value) {
    return String(value ?? '').trim() || 'global';
}

export function getVectorScope(chatId = '') {
    const ctx = getContextSafe();
    if (ctx?.groupId !== undefined && ctx.groupId !== null && ctx.groupId !== '') return `group:${ctx.groupId}`;
    if (ctx?.characterId !== undefined && ctx.characterId !== null) return `char:${ctx.characterId}`;
    if (ctx?.this_chid !== undefined && ctx.this_chid !== null && ctx.this_chid !== '') return `char:${ctx.this_chid}`;
    return `chat:${chatId || ctx?.chatId || 'global'}`;
}

function bankKey(scope) {
    return VECTOR_BANK_PREFIX + stableHash(normalizeScopeText(scope));
}

function clonePlain(value) {
    if (!value || typeof value !== 'object') return value;
    try { return JSON.parse(JSON.stringify(value)); } catch { return Array.isArray(value) ? [...value] : { ...value }; }
}

function currentEmbeddingModel() {
    return String(getSettingsSafe().embeddingModel || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
}

function normalizeModel(model) {
    return String(model || currentEmbeddingModel()).trim() || DEFAULT_MODEL;
}

export function makeVectorId(model, dims, textHash) {
    return 'vec_' + stableHash(`${normalizeModel(model)}|${Number(dims) || 0}|${String(textHash || '')}`);
}

function makeEmptyBank(scope) {
    return {
        schema: VECTOR_SCHEMA,
        encoding: VECTOR_ENCODING,
        scope: normalizeScopeText(scope),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        records: {},
    };
}

export async function getVectorBank(chatId = '') {
    const lf = getLocalForage();
    const scope = getVectorScope(chatId);
    if (!lf) return makeEmptyBank(scope);
    const key = bankKey(scope);
    const bank = await lf.getItem(key);
    if (bank && typeof bank === 'object' && bank.records && typeof bank.records === 'object') {
        bank.schema = bank.schema || VECTOR_SCHEMA;
        bank.encoding = bank.encoding || VECTOR_ENCODING;
        bank.scope = bank.scope || scope;
        return bank;
    }
    return makeEmptyBank(scope);
}

async function saveVectorBank(chatId, bank) {
    const lf = getLocalForage();
    if (!lf) return false;
    bank.updatedAt = Date.now();
    await lf.setItem(bankKey(bank.scope || getVectorScope(chatId)), bank);
    return true;
}

// Serialize read/modify/write of the shared bank across all pillars in this tab.
let pendingWrite=Promise.resolve();
function writeBank(chatId,fn){
    const scope=getVectorScope(chatId);
    const job=pendingWrite.then(()=>{
        if(scope!==getVectorScope(chatId))throw Error('向量库已切换');
        return fn();
    });
    pendingWrite=job.catch(()=>{});
    return job;
}
export function storeVectorForEntry(chatId,entry,embedding,options={}){
    return writeBank(chatId,()=>storeOne(chatId,entry,embedding,options));
}
async function storeOne(chatId, entry, embedding, options) {
    if (!validVector(embedding)) return null;
    const embeddingText = buildEmbeddingText(entry);
    const textHash = options.textHash || stableHash(embeddingText || JSON.stringify(embedding.slice(0, 32)));
    const model = normalizeModel(options.model);
    const dims = embedding.length;
    const id = options.id || makeVectorId(model, dims, textHash);
    const now = Date.now();
    const bank = await getVectorBank(chatId);
    const previous = bank.records[id];
    const version=embeddingText&&textHash===stableHash(embeddingText)?{textVersion:vectorTextVersion}:{};
    const ref={id,dims,model,textHash,...version};
    bank.records[id] = {
        id,
        dims,
        model,
        textHash,
        encoding: VECTOR_ENCODING,
        ...version,
        vector: previous?.textVersion&&inspectVector({...entry,embeddingRef:ref},previous).vector ? previous.vector : encodeVectorF16(embedding),
        createdAt: previous?.createdAt || now,
        updatedAt: now,
    };
    await saveVectorBank(chatId, bank);
    return ref;
}

export async function convertEntryEmbeddingToRef(chatId, entry, options = {}) {
    if (!entry || typeof entry !== 'object') return entry;
    if (Array.isArray(entry.embedding) && entry.embedding.length) {
        // Hydration is read-only. Never relabel a cached legacy vector as freshly computed.
        if(hydrated.get(entry.embedding)===entry.embeddingRef?.id&&entry.embeddingRef?.id){
            delete entry.embedding;
            return entry;
        }
        const ref = await storeVectorForEntry(chatId, entry, entry.embedding, options);
        if (ref) entry.embeddingRef = ref;
    } else if (entry.embeddingRef && typeof entry.embeddingRef === 'object') {
        entry.embeddingRef = {
            ...entry.embeddingRef,
            dims: entry.embeddingRef.dims,
            model: entry.embeddingRef.model || normalizeModel(options.model),
            textHash: entry.embeddingRef.textHash || stableHash(buildEmbeddingText(entry)),
        };
    }
    delete entry.embedding;
    return entry;
}

export async function convertCollectionEmbeddingsToRefs(chatId, entries, options = {}) {
    if (!Array.isArray(entries)) return entries;
    for (const entry of entries) await convertEntryEmbeddingToRef(chatId, entry, options);
    return entries;
}

export async function convertMapEmbeddingsToRefs(chatId, mapData, options = {}) {
    if (!mapData || typeof mapData !== 'object') return mapData;
    for (const entry of Object.values(mapData.locations || {})) {
        await convertEntryEmbeddingToRef(chatId, entry, options);
    }
    return mapData;
}

export async function normalizeDataEmbeddingsToRefs(chatId, data, options = {}) {
    const normalized = data && typeof data === 'object' ? data : {};
    await Promise.all([
        convertCollectionEmbeddingsToRefs(chatId, normalized.npc, options),
        convertCollectionEmbeddingsToRefs(chatId, normalized.items, options),
        convertCollectionEmbeddingsToRefs(chatId, normalized.milestones, options),
        convertCollectionEmbeddingsToRefs(chatId, normalized.timeline, options),
        convertCollectionEmbeddingsToRefs(chatId, normalized.memories, options),
        convertMapEmbeddingsToRefs(chatId, normalized.map, options),
    ]);
    return normalized;
}

const hydrated=new WeakMap();
export async function hydrateEntryEmbedding(chatId, entry) {
    if (!entry || typeof entry !== 'object') return entry;
    if (Array.isArray(entry.embedding) && entry.embedding.length) return entry;
    const ref = entry.embeddingRef;
    if (!ref?.id) return entry;
    const bank = await getVectorBank(chatId);
    const {vector} = inspectVector(entry,bank.records?.[ref.id],getSettingsSafe().embeddingModel);
    if (vector){entry.embedding=vector;hydrated.set(vector,ref.id);}
    return entry;
}

export async function hydrateCollectionEmbeddings(chatId, entries) {
    if (!Array.isArray(entries) || !entries.length) return entries || [];
    const bank = await getVectorBank(chatId);
    for (const entry of entries) {
        if (!entry || Array.isArray(entry.embedding)) continue;
        const ref = entry.embeddingRef;
        if (!ref?.id) continue;
        const {vector} = inspectVector(entry,bank.records?.[ref.id],getSettingsSafe().embeddingModel);
        if (vector){entry.embedding=vector;hydrated.set(vector,ref.id);}
    }
    return entries;
}

export async function hydrateMapEmbeddings(chatId, mapData) {
    if (!mapData || typeof mapData !== 'object') return mapData;
    await hydrateCollectionEmbeddings(chatId, Object.values(mapData.locations || {}));
    return mapData;
}

function collectRefsFromEntries(entries, refs) {
    for (const entry of entries || []) {
        if (entry?.embeddingRef?.id) refs.set(entry.embeddingRef.id, entry.embeddingRef);
    }
}

export function collectEmbeddingRefs(data) {
    const refs = new Map();
    collectRefsFromEntries(data?.npc, refs);
    collectRefsFromEntries(data?.items, refs);
    collectRefsFromEntries(data?.milestones, refs);
    collectRefsFromEntries(data?.timeline, refs);
    collectRefsFromEntries(data?.memories, refs);
    collectRefsFromEntries(Object.values(data?.map?.locations || {}), refs);
    return refs;
}

export async function buildVectorPack(chatId, data, options = {}) {
    const bank = await getVectorBank(chatId);
    const refs=collectEmbeddingRefs(data),included=new Map(),model=getSettingsSafe().embeddingModel;
    let usableCount=0,entryCount=0,linkedCount=0;
    for(const group of ['npc','items','milestones','timeline','memories','map']){
        for(const row of group==='map'?Object.values(data.map?.locations||{}):data[group]||[]){
            entryCount++;
            const id=row.embeddingRef?.id;
            if(!id)continue;
            linkedCount++;
            const record=bank.records?.[id];
            if(!inspectVector(row,record).vector)continue;
            included.set(id,record);
            if(!model||record.model===model)usableCount++;
        }
    }
    const records=[...included.values()].map(clonePlain);
    return {
        schema: VECTOR_SCHEMA,
        encoding: VECTOR_ENCODING,
        sourceSlot: options.sourceSlot || '',
        model: records[0]?.model || currentEmbeddingModel(),
        dims: records[0]?.dims || 0,
        entryCount,linkedCount,usableCount,referenceCount:refs.size, missingCount:refs.size-records.length,
        recordCount: records.length,
        createdAt: Date.now(),
        records,
    };
}

export function importVectorPack(chatId,vectorPack){
    return writeBank(chatId,()=>importRecords(chatId,vectorPack));
}
async function importRecords(chatId, vectorPack) {
    if (!vectorPack || typeof vectorPack !== 'object') return { imported: 0, skipped: 0 };
    const records = Array.isArray(vectorPack.records) ? vectorPack.records : [];
    const bank = await getVectorBank(chatId);
    let imported = 0;
    let skipped = 0;
    for (const raw of records) {
        if (!raw?.id) { skipped++; continue; }
        let record = null;
        if (raw.encoding === VECTOR_ENCODING && raw.vector) {
            record = { ...raw, encoding: VECTOR_ENCODING };
        } else if (Array.isArray(raw.embedding)) {
            const dims = raw.embedding.length;
            const model = normalizeModel(raw.model || vectorPack.model);
            const textHash = raw.textHash || stableHash(raw.id);
            record = {
                id: raw.id,
                dims,
                model,
                textHash,
                encoding: VECTOR_ENCODING,
                vector: encodeVectorF16(raw.embedding),
                createdAt: raw.createdAt || Date.now(),
                updatedAt: Date.now(),
            };
        }
        if (!record || typeof record.id!=='string'||['__proto__','constructor','prototype'].includes(record.id)) { skipped++; continue; }
        let decoded;
        try{decoded=decodeVectorRecord(record);}catch{skipped++;continue;}
        if(!validVector(decoded)||record.dims!=null&&record.dims!==decoded.length){skipped++;continue;}
        record.dims=decoded.length;
        record.model=normalizeModel(record.model||vectorPack.model);
        const old=bank.records[record.id];
        if(old){
            if(old.model!==record.model||old.dims!==record.dims||(old.textHash||'')!==(record.textHash||'')){skipped++;continue;}
            try{if(validVector(decodeVectorRecord(old))){skipped++;continue;}}catch{ /* repair damaged data */ }
        }
        bank.records[record.id] = {
            ...(record.textVersion?{textVersion:record.textVersion}:{}),
            id: record.id,
            dims: record.dims,
            model: normalizeModel(record.model || vectorPack.model),
            textHash: record.textHash || '',
            encoding: VECTOR_ENCODING,
            vector: record.vector,
            createdAt: record.createdAt || Date.now(),
            updatedAt: Date.now(),
        };
        imported++;
    }
    if (imported) await saveVectorBank(chatId, bank);
    return { imported, skipped };
}

export function stripRuntimeEmbeddings(value) {
    if (Array.isArray(value)) return value.map(stripRuntimeEmbeddings);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (key === 'embedding') continue;
            out[key] = stripRuntimeEmbeddings(val);
        }
        return out;
    }
    return value;
}

export function countEmbeddingRefs(data) {
    return collectEmbeddingRefs(data).size;
}

export const VECTOR_STORE_SCHEMA = VECTOR_SCHEMA;
export const VECTOR_STORE_ENCODING = VECTOR_ENCODING;
