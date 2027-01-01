// OS-backed enrollment store for Electron main processes. One compare-and-swap record
// {revision, session, notice, enrollmentRef?} per file, encrypted with Electron's injected `safeStorage`
// (macOS Keychain, Windows DPAPI, Linux libsecret/kwallet). Same semantics as
// adapters/godot/normal/secure_store.gd. No plaintext fallback: when safeStorage cannot
// encrypt (or Linux selected the 'basic_text' backend) every operation is refused.
// Prefers the async safeStorage API (isAsyncEncryptionAvailable/encryptStringAsync/
// decryptStringAsync, Electron 42+, the only one in 46+). Falls back to the sync API
// (deprecated in Electron 45, removed in 46). Both read and write the same on-disk format.
import {readFile,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {createFileLock,writeFileDurable} from './files.mjs';

export const SECURE_STORE_PAYLOAD_MAX=2048;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TOKEN_RE=/^[A-Za-z0-9_-]{43}$/;
const parseTwo=(s,i)=>{const a=s.charCodeAt(i)-48,b=s.charCodeAt(i+1)-48;return a>=0&&a<=9&&b>=0&&b<=9?a*10+b:-1;};
const parseFour=(s,i)=>{
  const a=s.charCodeAt(i)-48,b=s.charCodeAt(i+1)-48,c=s.charCodeAt(i+2)-48,d=s.charCodeAt(i+3)-48;
  return a>=0&&a<=9&&b>=0&&b<=9&&c>=0&&c<=9&&d>=0&&d<=9?a*1000+b*100+c*10+d:-1;
};
const daysInMonth=(y,m)=>m===2?(y%4===0&&(y%100!==0||y%400===0)?29:28):(m===4||m===6||m===9||m===11?30:31);
function validDate(value){
  if(typeof value!=='string')return false;
  const len=value.length;
  if((len!==20&&len!==24)||value.charCodeAt(4)!==45||value.charCodeAt(7)!==45||value.charCodeAt(10)!==84||value.charCodeAt(13)!==58||value.charCodeAt(16)!==58)return false;
  if(len===20){if(value.charCodeAt(19)!==90)return false;}
  else{
    if(value.charCodeAt(19)!==46||value.charCodeAt(23)!==90)return false;
    const m0=value.charCodeAt(20)-48,m1=value.charCodeAt(21)-48,m2=value.charCodeAt(22)-48;
    if(m0<0||m0>9||m1<0||m1>9||m2<0||m2>9)return false;
  }
  const y=parseFour(value,0),mo=parseTwo(value,5),d=parseTwo(value,8),h=parseTwo(value,11),mi=parseTwo(value,14),s=parseTwo(value,17);
  return y>=0&&mo>=1&&mo<=12&&d>=1&&d<=daysInMonth(y,mo)&&h>=0&&h<=23&&mi>=0&&mi<=59&&s>=0&&s<=59;
}
const NOTICES=new Set(['expired','access-required','connection-uncertain']);
// A 2xx redeem reply that failed local validation. Its reason is a closed set, never response text.
export const RESPONSE_REJECTED='enrollment-response-rejected';
export const REJECTION_REASONS=Object.freeze(['invalid-deadline','invalid-token','wrong-game','invalid-response']);
const REJECTION_SET=new Set(REJECTION_REASONS);
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
function ownKeyCount(x){let n=0;for(const k in x)if(Object.hasOwn(x,k))n++;return n;}
export const validStoredSession=s=>s===null||(plain(s)&&ownKeyCount(s)===2&&
  typeof s.refreshToken==='string'&&TOKEN_RE.test(s.refreshToken)&&validDate(s.expiresAt));
export const validStoredNotice=n=>n===null||(plain(n)&&(n.state===RESPONSE_REJECTED?ownKeyCount(n)===4&&REJECTION_SET.has(n.reason):ownKeyCount(n)===3&&NOTICES.has(n.state))&&
  typeof n.enrolled==='boolean'&&(n.expiresAt===null||validDate(n.expiresAt)));

// Random local identity of an enrollment (docs/general-feedback-v2.md). Stored beside session,
// because older readers require exactly two session keys but tolerate an extra top-level one.
export const validStoredEnrollmentRef=r=>r===undefined||r===null||(typeof r==='string'&&UUID.test(r));

export class SecureStoreError extends Error{
  constructor(code,extra={}){super(`Secure store ${code}`);this.name='SecureStoreError';this.code=code;Object.assign(this,extra);}
}

const ASYNC_API=['isAsyncEncryptionAvailable','encryptStringAsync','decryptStringAsync'];
const SYNC_API=['isEncryptionAvailable','encryptString','decryptString'];
// 'async' | 'sync' | null. Never mixes the two: a partial async API uses the sync one.
export const safeStorageApi=safeStorage=>
  ASYNC_API.every(k=>typeof safeStorage?.[k]==='function')?'async':SYNC_API.every(k=>typeof safeStorage?.[k]==='function')?'sync':null;
// Linux only: 'basic_text' is a hardcoded key (effectively plaintext); 'unknown' means not ready
// yet. Electron's isAsyncEncryptionAvailable() resolves true on basic_text, so this check stays.
function linuxBackend(safeStorage,platform){
  if(platform!=='linux')return {available:true};
  let backend;try{backend=safeStorage.getSelectedStorageBackend?.();}catch{backend=undefined;}
  if(typeof backend!=='string'||backend==='basic_text'||backend==='unknown')return {available:false,reason:'plaintext-backend',backend:backend??null};
  return {available:true,backend};
}

// {available, reason?, backend?}, sync API only. Call after Electron's app 'ready' (Linux
// backends load late). Deprecated: on Electron 46+ (no sync API) it reports
// 'safe-storage-missing'. Use secureStorageAvailabilityAsync.
export function secureStorageAvailability(safeStorage,platform=process.platform){
  if(!SYNC_API.every(k=>typeof safeStorage?.[k]==='function'))return {available:false,reason:'safe-storage-missing'};
  try{if(safeStorage.isEncryptionAvailable()!==true)return {available:false,reason:'encryption-unavailable'};}
  catch{return {available:false,reason:'encryption-unavailable'};}
  return linuxBackend(safeStorage,platform);
}

// {available, api, reason?, backend?}. api is the safeStorage API the store uses: 'async' or 'sync'.
export async function secureStorageAvailabilityAsync(safeStorage,platform=process.platform){
  const api=safeStorageApi(safeStorage);
  if(api===null)return {available:false,reason:'safe-storage-missing'};
  if(api==='sync')return {...secureStorageAvailability(safeStorage,platform),api};
  let ok;try{ok=await safeStorage.isAsyncEncryptionAvailable();}catch{ok=false;}
  if(ok!==true)return {available:false,reason:'encryption-unavailable',api};
  return {...linuxBackend(safeStorage,platform),api};
}

// Electron rejects decryptStringAsync with these when the key store is only momentarily
// unreachable. That is "unavailable, try later", not a corrupt record.
const TRANSIENT=/temporarily unavailable|before app is ready/i;

export function createSecureStore({safeStorage,file,scope='',platform=process.platform,lock:lockOptions}={}){
  if(typeof file!=='string'||!file)throw new TypeError('createSecureStore requires a file path');
  const lock=createFileLock(`${file}.lock`,lockOptions);
  // Re-checked on every operation: encryption can disappear at runtime. Returns the API to use.
  const usable=async()=>{const a=await secureStorageAvailabilityAsync(safeStorage,platform);if(!a.available)throw new SecureStoreError('secure-store-unavailable',{reason:a.reason});return a.api;};
  const encrypt=async(api,text)=>Buffer.from(api==='async'?await safeStorage.encryptStringAsync(text):safeStorage.encryptString(text)).toString('base64');
  const pack=(revision,session,notice,enrollmentRef)=>JSON.stringify({v:1,revision,scope,session,notice,...(enrollmentRef?{enrollmentRef}:{})});
  async function outer(){
    let raw;
    try{raw=await readFile(file,'utf8');}catch(e){if(e?.code==='ENOENT')return null;throw new SecureStoreError('secure-store-unavailable');}
    let x;try{x=JSON.parse(raw);}catch{throw new SecureStoreError('invalid-store');}
    if(!plain(x)||x.v!==1||typeof x.revision!=='string'||!UUID.test(x.revision)||typeof x.data!=='string'||x.data.length>4*SECURE_STORE_PAYLOAD_MAX)
      throw new SecureStoreError('invalid-store');
    return x;
  }
  // {record, reencrypt}. reencrypt is the async API's shouldReEncrypt (the OS key rotated).
  async function decode(api,x){
    let text,reencrypt=false;
    try{
      if(api==='async'){const r=await safeStorage.decryptStringAsync(Buffer.from(x.data,'base64'));text=r?.result;reencrypt=r?.shouldReEncrypt===true;}
      else text=safeStorage.decryptString(Buffer.from(x.data,'base64'));
    }catch(e){
      if(api==='async'&&TRANSIENT.test(String(e?.message)))throw new SecureStoreError('secure-store-unavailable');
      throw new SecureStoreError('invalid-store',{revision:x.revision});
    }
    let value;
    try{value=JSON.parse(text);}
    catch{throw new SecureStoreError('invalid-store',{revision:x.revision});}
    // The revision and scope are bound inside the ciphertext: a swapped or copied file fails.
    if(!plain(value)||value.v!==1||value.revision!==x.revision||value.scope!==scope||!validStoredSession(value.session??null)||!validStoredNotice(value.notice??null)||!validStoredEnrollmentRef(value.enrollmentRef))
      throw new SecureStoreError('invalid-store',{revision:x.revision});
    return {record:{revision:x.revision,session:value.session??null,notice:value.notice??null,...(value.enrollmentRef?{enrollmentRef:value.enrollmentRef}:{})},reencrypt};
  }
  const locked=fn=>lock.run(fn).catch(e=>{throw e instanceof SecureStoreError?e:new SecureStoreError(e?.code==='busy'?'busy':'secure-store-unavailable');});
  return Object.freeze({file,
    // Deprecated: sync API only. Use probeAsync().
    probe:()=>secureStorageAvailability(safeStorage,platform),
    probeAsync:()=>secureStorageAvailabilityAsync(safeStorage,platform),
    // {revision:'missing'|uuid, session, notice, enrollmentRef?}. An undecryptable record throws
    // invalid-store carrying its outer `revision`, so an explicit replace can still clear it.
    async read(){
      const api=await usable();
      return locked(async()=>{
        const x=await outer();if(!x)return {revision:'missing',session:null,notice:null};
        const {record,reencrypt}=await decode(api,x);
        // Rewrap under the rotated key with the same revision and contents, so CAS is unaffected.
        // Best effort: the old ciphertext still decrypts if this fails.
        if(reencrypt)try{
          const data=await encrypt(api,pack(x.revision,record.session,record.notice,record.enrollmentRef));
          await writeFileDurable(file,JSON.stringify({v:1,revision:x.revision,data}));
        }catch{/* keep the readable record */}
        return record;
      });
    },
    // Compare-and-swap. {ok:true,revision} or {ok:false,code:'conflict'}; throws when unavailable.
    async replace(expectedRevision,{session=null,notice=null,enrollmentRef=null}={}){
      if(!(expectedRevision==='missing'||(typeof expectedRevision==='string'&&UUID.test(expectedRevision)))||!validStoredSession(session)||!validStoredNotice(notice)||!validStoredEnrollmentRef(enrollmentRef))
        throw new SecureStoreError('invalid-input');
      const api=await usable();
      const revision=randomUUID(),body=pack(revision,session,notice,enrollmentRef);
      if(Buffer.byteLength(body)>SECURE_STORE_PAYLOAD_MAX)throw new SecureStoreError('invalid-input');
      let data;try{data=await encrypt(api,body);}catch{throw new SecureStoreError('secure-store-unavailable');}
      return locked(async()=>{
        let current;
        try{current=(await outer())?.revision??'missing';}catch(e){if(e.code!=='invalid-store')throw e;current=null;}
        if(current!==expectedRevision)return {ok:false,code:'conflict'};
        try{
          await mkdir(dirname(file),{recursive:true,mode:0o700});
          await writeFileDurable(file,JSON.stringify({v:1,revision,data}));
        }catch{throw new SecureStoreError('secure-store-unavailable');}
        return {ok:true,revision};
      });
    },
  });
}
