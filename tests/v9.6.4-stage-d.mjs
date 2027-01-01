import assert from 'node:assert/strict';

const bank = new Map();
const lf = {
    async getItem(key) { return structuredClone(bank.get(key) ?? null); },
    async setItem(key, value) { bank.set(key, structuredClone(value)); return value; },
    async removeItem(key) { bank.delete(key); },
    async keys() { return [...bank.keys()]; },
    async iterate(fn) { for (const [key, value] of bank) { const result = fn(structuredClone(value), key); if (result !== undefined) return result; } },
};
const ctx = { chatId: 'extract', characterId: 0, characters: [{ name: 'player', avatar: 'player.png' }],
    chat: [], chatMetadata: {}, extensionSettings: {}, libs: { localforage: lf },
    saveSettingsDebounced() {}, saveMetadataDebounced() {}, saveChatDebounced() {} };
globalThis.SillyTavern = { getContext: () => ctx };
globalThis.window = globalThis;
globalThis.toastr = { info() {}, warning() {}, success() {}, error() {} };
globalThis.bbMemoryShowToast = () => {};
globalThis.fetch = async url => {
    assert.equal(url, '/api/users/me');
    return { ok: true, json: async () => ({ handle: 'extraction-test', created: 1 }) };
};
const storage = await import('../user-storage.js');
await storage.initializeUserStorage();
const store = await import('../memory-store.js');
globalThis.BroadcastChannel=undefined;
import {sample} from './stage-d-fixture.mjs';
import {previewStructured,makeStructuredChanges,openProject} from '../studio-format.js';
import {inspectVector,vectorReference,buildEmbeddingText} from '../vector-rules.js';
import {previewVectors} from '../studio-import.js';
import * as vs from '../vector-store.js';
import {readLibrary,commitLibrary,undoLibrary,librarySource} from '../library-ops.js';
const chat=ctx.chatId;
store.updateSettings({autoBackupEnabled:false,embeddingModel:'fixture',embeddingEnabled:false});
const file=sample(),origin=file.origin=librarySource(chat);
const p=openProject(file);
const a=p.work.data;
a.timeline.push({id:'studio_story',source:'manual',createdAt:1,name:'远舟',entries:[{event:'改名',refId:'e'}],parentThreadId:'t'});
a.timeline[0].entries[0].event='登记完毕';
a.milestones[0].timelineId='studio_story';
a.memories[4].manualLock={fields:[],children:[],all:true};
const patch=makeStructuredChanges(p),live=structuredClone(file.data);
live.memories[4].hitCount=15;
live.timeline[0].summary='RP 期间补记';
const preview=(d,f=patch)=>previewStructured(d,origin,JSON.parse(JSON.stringify(f)));
const ok=preview(live);
assert.equal(ok.conflicts.length,0);
assert.equal(ok.applied.length,4);
assert.equal(ok.locks.length,1);
assert.equal(ok.next.memories[4].hitCount,15);
assert.equal(ok.next.memories[4].embeddingRef.id,'missing');
assert.equal(ok.next.timeline[0].summary,'RP 期间补记');
assert.equal(preview(ok.next).skipped,4);
const other=structuredClone(live);
other.timeline[0].entries.push({event:'新情节'});
assert.match(preview(other).conflicts.join(),/现值/);
assert.throws(()=>previewStructured(live,sample('B').origin,patch),/来源/);
const bad=structuredClone(patch);
bad.ops.find(o=>o.action==='add').value.entries[0].refId='absent';
assert.match(preview(live,bad).conflicts.join(),/缺失/);
bad.ops.find(o=>o.action==='add').value.parentThreadId='studio_story';
assert.throws(()=>preview(live,bad),/循环/);
const locked=openProject({...file,data:ok.next});
locked.work.data.memories[4].manualLock.all=false;
const unlock=makeStructuredChanges(locked);
assert.equal(preview(ok.next,unlock).locks.length,1);
locked.work.data.memories[4].content='不允许连带更改';
assert.throws(()=>makeStructuredChanges(locked),/锁定/);
const forged=structuredClone(unlock);
forged.ops[0].value.hitCount=0;
assert.match(preview(ok.next,forged).conflicts.join(),/内部/);
const invisible=structuredClone(unlock);
invisible.ops[0].afterLock.fields=['content'];
assert.match(preview(ok.next,invisible).conflicts.join(),/保留/);
console.log('PASS structured changes, remap, locking, concurrent edits, malformed patches and branch isolation');
await commitLibrary(chat,await readLibrary(chat),live,{undo:false});
await commitLibrary(chat,live,ok.next,{restore:true});
assert.equal((await readLibrary(chat)).timeline.length,2);
await undoLibrary(chat);
assert.deepEqual((await readLibrary(chat)).memories,live.memories);
assert.deepEqual((await readLibrary(chat)).timeline,live.timeline);
await assert.rejects(commitLibrary(chat,other,ok.next,{restore:true}),/已变化/);
console.log('PASS guarded journal, readback and undo with approved locks');
const data=structuredClone(live);
await Promise.all(['npc','timeline','milestones','memories','items'].map(async k=>{
    const row=data[k][0];
    const ref=await vs.storeVectorForEntry(chat,row,[0,1,0]);
    assert.deepEqual(ref,vectorReference(buildEmbeddingText(row),'fixture',3));
    row.embeddingRef=ref;
}));
const pack=await vs.buildVectorPack(chat,data);
assert.equal(pack.recordCount,5);
assert.equal(pack.missingCount,1);
assert.equal(pack.usableCount,5);
const row=data.memories[0],record=pack.records.find(r=>r.id===row.embeddingRef.id);
assert.ok(inspectVector(row,record).vector);
assert.equal(inspectVector(row,record,'other').vector,undefined);
assert.equal(inspectVector(row,record,'fixture',9).vector,undefined);
assert.equal(inspectVector({...row,title:'改过'},record).vector,undefined);
assert.equal(inspectVector(row,{...record,vector:'!!!!'}).vector,undefined);
await vs.hydrateEntryEmbedding(chat,row);
assert.deepEqual(row.embedding,[0,1,0]);
await vs.convertEntryEmbeddingToRef(chat,row);
assert.equal(row.embedding,undefined);
const standalone={...pack,origin,bindings:[{group:'memories',id:row.id,ref:row.embeddingRef,before:null}]};
const attachment=previewVectors(live,origin,standalone,{records:{}});
assert.equal(attachment.changes.length,1);
assert.equal(attachment.records.length,1);
assert.throws(()=>previewVectors(live,sample('B').origin,standalone,{records:{}}),/来源/);
const stale=structuredClone(live);
stale.memories[0].content='后续修改';
assert.throws(()=>previewVectors(stale,origin,standalone,{records:{}}),/正文/);
console.log('PASS concurrent vector writes, coverage, corruption, stale text, portable pack bindings');
