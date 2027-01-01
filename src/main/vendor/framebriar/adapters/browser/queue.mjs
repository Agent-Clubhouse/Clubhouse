import {LIMITS,normalizeReport} from '../../src/protocol.mjs';
import {openDatabase,transact} from './storage.mjs';
const transactionError=(code,message)=>Object.assign(Error(message),{code,stage:'transaction'});
const unavailable=()=>transactionError('storage-unavailable','Local feedback storage is unavailable');
const full=()=>transactionError('storage-full','Local feedback storage is full');
const conflict=()=>transactionError('conflict','Local feedback identity conflict');
const UUID_V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIGRATION_CODES=new Set(['access-required','quota','network','invalid-ack','unavailable','permanent']);
// Missing means never imported. Treating an unreadable marker as empty could
// bring back reports that were already delivered or explicitly cleared.
function importHistory(marker){
  if(marker===undefined)return [];
  if(!Array.isArray(marker?.ids)||marker.ids.length>1024)return null;
  for(let i=0;i<marker.ids.length;i++){const id=marker.ids[i];if(typeof id!=='string'||!UUID_V4.test(id))return null;}
  return marker.ids;
}
// A damaged row cannot contribute a reliable byte count. Refuse the transaction
// without changing the existing queue. An explicit clear still works.
const readableRow=x=>typeof x?.report?.id==='string'&&(x.blob===null||x.blob instanceof Blob);
function readable(rows,fail){
  if(!Array.isArray(rows)){fail(unavailable());return false;}
  for(let i=0;i<rows.length;i++)if(!readableRow(rows[i])){fail(unavailable());return false;}
  return true;
}
// No age-based removal. Only a matching receipt or explicit clear removes reports.
// enrollmentRef sits beside the immutable report, never inside it, and is never sent.
export class OfflineQueue {
  constructor(scope,{now=()=>Date.now(),indexedDB=globalThis.indexedDB,timeoutMs=3000}={}){this.name=`framebriar-v1-${scope}`;this.now=now;this.indexedDB=indexedDB;this.timeoutMs=timeoutMs;}
  db(options={}){return openDatabase({indexedDB:this.indexedDB,name:this.name,version:2,timeoutMs:this.timeoutMs,...options,upgrade:db=>{
    if(!db.objectStoreNames?.contains('reports'))db.createObjectStore('reports',{keyPath:'report.id'});
    if(!db.objectStoreNames?.contains('migrations'))db.createObjectStore('migrations');
  }});}
  async transaction(mode,fn,options={}){
    const db=await this.db(options);try{return await transact(db,'reports',mode,(tx,done,fail)=>fn(tx.objectStore('reports'),done,fail),{timeoutMs:this.timeoutMs,...options});}finally{db.close();}
  }
  all(){return this.transaction('readonly',(s,done,fail)=>{const r=s.getAll();r.onsuccess=()=>{if(readable(r.result,fail))done(r.result);};});}
  remove(id){return this.transaction('readwrite',s=>s.delete(id));}
  clear(){return this.transaction('readwrite',s=>s.clear());}
  async prune(){} // Backward-compatible method; never expires unsent data.
  // One transaction: read the row, write change(row). Resolves false if the row is gone.
  patch(id,change){return this.transaction('readwrite',(s,done)=>{const r=s.get(id);r.onsuccess=()=>{if(!r.result){done(false);return;}s.put(change(r.result));done(true);};});}
  // One transaction: removes ids only if select still picks exactly them. Resolves whether it did.
  removeIfSame(ids,select){return this.transaction('readwrite',(s,done,fail)=>{const r=s.getAll();r.onsuccess=()=>{
    if(!readable(r.result,fail))return;
    const rows=r.result,picked=new Set();let count=0;
    for(let i=0;i<rows.length;i++)if(select(rows[i],i,rows)){picked.add(rows[i].report.id);count++;}
    if(count!==ids.length){done(false);return;}
    for(let i=0;i<ids.length;i++)if(!picked.has(ids[i])){done(false);return;}
    for(let i=0;i<ids.length;i++)s.delete(ids[i]);done(true);
  };});}
  defer(id,{attempts,nextAttemptAt,code}){return this.transaction('readwrite',s=>{const r=s.get(id);r.onsuccess=()=>{if(r.result)s.put({...r.result,attempts,nextAttemptAt,code});};});}
  async capacity(){const rows=await this.all();let bytes=0;for(let i=0;i<rows.length;i++)bytes+=rows[i].blob?.size??0;return {items:rows.length,bytes,maxItems:LIMITS.queueItems,maxBytes:LIMITS.queueBytes,retention:'until-delivered-or-cleared'};}
  canonical(item,migration=false){
    let report;
    try{
      const copy=structuredClone(item.report);
      if(copy?.notes!==undefined&&typeof copy.notes!=='string')throw Error('Invalid feedback notes');
      report=normalizeReport(copy);
    }catch{throw Object.assign(Error('Invalid local feedback report'),{code:'invalid-input',stage:'pre-commit'});}
    const blob=item.blob;
    if(report.media===null?blob!==null:!(blob instanceof Blob)||blob.size!==report.media.bytes||blob.type!==report.media.type)throw Object.assign(Error('Invalid local feedback media'),{code:'invalid-input',stage:'pre-commit'});
    return {report,blob,...(typeof item.enrollmentRef==='string'?{enrollmentRef:item.enrollmentRef}:{}),queuedAt:migration&&Number.isFinite(item.queuedAt)?item.queuedAt:this.now(),
      attempts:migration&&Number.isInteger(item.attempts)?Math.max(0,Math.min(32,item.attempts)):0,
      nextAttemptAt:migration&&Number.isFinite(item.nextAttemptAt)?item.nextAttemptAt:0,
      ...(migration&&MIGRATION_CODES.has(item.code)?{code:item.code}:{})};
  }
  add(item,options={}){
    const canonical=this.canonical(item),{report,blob}=canonical;
    return this.transaction('readwrite',(s,_done,fail)=>{
      const r=s.getAll();r.onsuccess=()=>{
        const rows=r.result;
        if(!Array.isArray(rows)){fail(unavailable());return;}
        let existing=null,bytes=0;
        for(let i=0;i<rows.length;i++){
          const x=rows[i];
          if(!readableRow(x)){fail(unavailable());return;}
          if(existing===null&&x.report.id===report.id)existing=x;
          bytes+=x.blob?.size??0;
        }
        if(existing){if(JSON.stringify(existing.report)!==JSON.stringify(report))fail(conflict());return;}
        if(rows.length>=LIMITS.queueItems||bytes+(blob?.size??0)>LIMITS.queueBytes){fail(full());return;}
        s.put(canonical);
      };
    },options);
  }
  async importedIds(source,options={}){
    const db=await this.db(options);try{return await transact(db,'migrations','readonly',(tx,done,fail)=>{
      const r=tx.objectStore('migrations').get(source);
      r.onsuccess=()=>{const ids=importHistory(r.result);if(ids)done(ids);else fail(unavailable());};
    },{timeoutMs:this.timeoutMs,...options});}finally{db.close();}
  }
  // Atomic import + marker prevents reimport after delivery/clear. Never deletes donor DB.
  async importLegacy(source,items,options={}){
    const values=items.map(x=>this.canonical(x,true));
    const db=await this.db(options);try{return await transact(db,['reports','migrations'],'readwrite',(tx,done,fail)=>{
      const reports=tx.objectStore('reports'),marks=tx.objectStore('migrations'),read=marks.get(source);
      read.onsuccess=()=>{
        const imported=importHistory(read.result);if(!imported){fail(unavailable());return;}
        const importedSet=new Set(imported),fresh=[];
        for(let i=0;i<values.length;i++)if(!importedSet.has(values[i].report.id))fresh.push(values[i]);
        if(!fresh.length){done({imported:0,alreadyImported:true});return;}
        if(imported.length+fresh.length>1024){fail(Object.assign(Error('Legacy recovery history full'),{code:'migration-full'}));return;}
        const request=reports.getAll();request.onsuccess=()=>{
          const rows=request.result;
          if(!Array.isArray(rows)){fail(unavailable());return;}
          const byId=new Map();let bytes=0;
          for(let i=0;i<rows.length;i++){
            const x=rows[i];
            if(!readableRow(x)){fail(unavailable());return;}
            if(!byId.has(x.report.id))byId.set(x.report.id,x);
            bytes+=x.blob?.size??0;
          }
          const newRows=[];
          for(let i=0;i<fresh.length;i++){
            const item=fresh[i],prior=byId.get(item.report.id);
            if(prior){if(JSON.stringify(prior.report)!==JSON.stringify(item.report)){fail(conflict());return;}continue;}
            byId.set(item.report.id,item);newRows.push(item);bytes+=item.blob?.size??0;
          }
          if(rows.length+newRows.length>LIMITS.queueItems||bytes>LIMITS.queueBytes){fail(full());return;}
          for(let i=0;i<newRows.length;i++)reports.put(newRows[i]);
          for(let i=0;i<fresh.length;i++)importedSet.add(fresh[i].report.id);
          marks.put({ids:[...importedSet]},source);done({imported:newRows.length,alreadyImported:false});
        };
      };
    },{timeoutMs:this.timeoutMs,...options});}finally{db.close();}
  }
}
