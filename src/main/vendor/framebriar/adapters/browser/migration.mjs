import {LIMITS,normalizeReport,digestHex} from '../../src/protocol.mjs';
import {validDeadline} from './feedback-runtime.mjs';
import {openDatabase,transact} from './storage.mjs';
import {sameReport} from './queue.mjs';
const sha=async blob=>digestHex(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()));
const BUILD_RE=/^[a-f0-9]{7,40}$/,REFRESH_TOKEN_RE=/^[A-Za-z0-9_-]{43}$/;
const textEncoder=new TextEncoder(),textDecoder=new TextDecoder();
const build=x=>typeof x==='string'&&BUILD_RE.test(x);
async function sources(indexedDB,prefix,selected,signal){
  if(typeof indexedDB?.databases!=='function')return {unsupported:true,names:[]};
  const list=await new Promise((resolve,reject)=>{
    let timer;const abort=()=>finish(new DOMException('Migration cancelled','AbortError'));
    const finish=(error,value)=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
    if(signal?.aborted){abort();return;}signal?.addEventListener('abort',abort,{once:true});
    timer=setTimeout(()=>finish(Error('Inventory unavailable')),3000);
    Promise.resolve().then(()=>indexedDB.databases()).then(v=>finish(null,v),finish);
  });
  const selectedSet=Array.isArray(selected)?new Set(selected):null;
  const names=[];
  for(let i=0;i<list.length;i++){
    const x=list[i].name;
    if(typeof x==='string'&&x.startsWith(prefix)){
      const shaPart=x.slice(prefix.length);
      if(build(shaPart)&&(!selected||(selectedSet?selectedSet.has(shaPart):selected.includes(shaPart))))names.push(x);
    }
  }
  names.sort();
  if(names.length>32)throw Error('Too many legacy stores; explicit recovery required');
  return {unsupported:false,names};
}
async function read(indexedDB,name,object,signal){
  // Name came from IDB inventory. Never create a missing legacy database.
  const db=await openDatabase({indexedDB,name,version:null,signal,upgrade:(_db,tx)=>{tx.abort();throw Error('Legacy store absent');}});
  try{return await transact(db,object,'readonly',(tx,done)=>{
    const req=object==='enrollment'?tx.objectStore(object).get('current'):tx.objectStore(object).getAll(undefined,LIMITS.queueItems+1);
    req.onsuccess=()=>done(req.result);
  },{signal});}finally{db.close();}
}
export async function migrateLegacyOutbox({endpoint,gameId,queue,indexedDB=globalThis.indexedDB,buildShas,signal}){
  const prefix=`framebriar-v1-outbox-${encodeURIComponent(endpoint.replace(/\/$/,''))}-${gameId}-`;
  const found=await sources(indexedDB,prefix,buildShas,signal),result={imported:0,alreadyImported:0,blocked:[],sourcePreserved:true,unsupported:found.unsupported};
  let hashedBytes=0;
  for(const name of found.names){
    if(signal?.aborted)throw new DOMException('Migration cancelled','AbortError');
    try{
      const ids=await queue.importedIds(name,{signal});
      const rows=await read(indexedDB,name,'reports',signal);if(!Array.isArray(rows)||rows.length>LIMITS.queueItems)throw Error('Legacy store exceeds bound');
      const idSet=new Set(ids),fresh=[];
      for(let i=0;i<rows.length;i++)if(!idSet.has(rows[i].report?.id))fresh.push(rows[i]);
      if(!fresh.length){result.alreadyImported++;continue;}
      let size=0;for(const row of fresh){
        const report=normalizeReport(row.report);
        if(report.gameId!==gameId||report.buildSha!==name.slice(prefix.length)||!sameReport(row.report,report))throw Error('Legacy scope mismatch');
        if(report.media===null?row.blob!==null:!(row.blob instanceof Blob)||row.blob.size!==report.media.bytes||row.blob.type!==report.media.type)throw Error('Legacy bytes mismatch');
        size+=row.blob?.size??0;if(size>LIMITS.queueBytes)throw Error('Legacy store exceeds bound');
        hashedBytes+=row.blob?.size??0;if(hashedBytes>LIMITS.queueBytes)throw Object.assign(Error('Recovery batch full'),{code:'migration-batch'});
        if(report.media!==null&&await sha(row.blob)!==report.media.sha256)throw Error('Legacy hash mismatch');
      }
      const saved=await queue.importLegacy(name,fresh,{signal});result.imported+=saved.imported;if(saved.alreadyImported)result.alreadyImported++;
    }catch(e){if(signal?.aborted)throw e;result.blocked.push({buildSha:name.slice(prefix.length),reason:e?.code==='storage-full'?'capacity':e?.code==='migration-batch'?'batch-limit':'unavailable-or-invalid'});}
  }
  return result;
}
export async function migrateLegacyEnrollment({endpoint,gameId,store,indexedDB=globalThis.indexedDB,buildSha,signal,crypto=globalThis.crypto}){
  const current=await store.read();if(current.revision!==0||current.session||current.notice)return {state:'already-initialized',sourcePreserved:true};
  const prefix=`framebriar-enrollment-v1-${encodeURIComponent(endpoint)}-${gameId}-`,found=await sources(indexedDB,prefix,buildSha?[buildSha]:undefined,signal);
  if(found.unsupported)return {state:'inventory-unavailable',sourcePreserved:true};
  // Several different families may represent different people. Never guess which to activate.
  let first=null,ambiguous=false;
  for(const name of found.names){
    const record=await read(indexedDB,name,'enrollment',signal);if(!record?.ciphertext)continue;
    if(record.ciphertext.byteLength>2048||record.iv?.byteLength!==12)throw Error('Legacy enrollment invalid');
    const oldBuild=name.slice(prefix.length),scope=`${endpoint}|${gameId}|${oldBuild}`;
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:record.iv,additionalData:textEncoder.encode(scope)},record.key,record.ciphertext);
    const value=JSON.parse(textDecoder.decode(plain));
    if(typeof value?.refreshToken!=='string'||!REFRESH_TOKEN_RE.test(value.refreshToken)||!validDeadline(value.expiresAt))throw Error('Legacy enrollment invalid');
    if(!first)first=value;
    else if(first.refreshToken!==value.refreshToken||first.expiresAt!==value.expiresAt)ambiguous=true;
  }
  if(ambiguous)return {state:'selection-required',sourcePreserved:true};
  if(!first)return {state:'none',sourcePreserved:true};
  if(signal?.aborted)throw new DOMException('Migration cancelled','AbortError');
  return {state:await store.importLegacySession(first)?'imported':'already-initialized',sourcePreserved:true};
}
