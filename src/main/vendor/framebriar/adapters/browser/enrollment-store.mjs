import {openDatabase,transact} from './storage.mjs';
import {CLOCK_SKEW,validDeadline,unsubscribeHandle} from './feedback-runtime.mjs';
// Nonextractable AES key + ciphertext; same-origin code can still use that key.
// The issuer's enrollmentMaxDays.
export const MAX_ENROLLMENT=365*86400000+CLOCK_SKEW;
// A 2xx redeem reply that failed local validation. Its reason is a closed set, never response text.
export const RESPONSE_REJECTED='enrollment-response-rejected';
const REASONS=['invalid-deadline','invalid-token','wrong-game','invalid-response'],NOTICES=['expired','access-required','connection-uncertain',RESPONSE_REJECTED];
const reasonOf=n=>n.state===RESPONSE_REJECTED?{reason:REASONS.includes(n.reason)?n.reason:'invalid-response'}:{};
const encoder=new TextEncoder(),decoder=new TextDecoder();
const cleanNotice=n=>n&&NOTICES.includes(n.state)?{state:n.state,expiresAt:validDeadline(n.expiresAt)?n.expiresAt:null,enrolled:n.enrolled!==false,...reasonOf(n)}:null;
const unavailable=()=>new Error('Enrollment storage unavailable');
const REF=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// enrollmentRef sits beside the ciphertext: a random local identity, not a credential. Each change
// to it commits in one transaction, which a read-decrypt-write around the ciphertext can't do.
const validRef=ref=>typeof ref==='string'&&REF.test(ref);
const withRef=record=>validRef(record.enrollmentRef)?{enrollmentRef:record.enrollmentRef}:{};
// A saved registration method only needs the listener set.
function storeSubscription(listeners){
  return {subscribe(fn){listeners.add(fn);return unsubscribeHandle(listeners,fn);}}.subscribe;
}
export function createEnrollmentStore({endpoint,gameId,indexedDB=globalThis.indexedDB,
  crypto=globalThis.crypto,now=()=>Date.now(),BroadcastChannel=globalThis.BroadcastChannel,timeoutMs=3000}={}){
  const scope=`${endpoint}|${gameId}`,name=`framebriar-enrollment-v2-${encodeURIComponent(endpoint)}-${gameId}`;
  let channel;const listeners=new Set();
  if(BroadcastChannel)try{channel=new BroadcastChannel(name);channel.onmessage=e=>{if(Number.isSafeInteger(e.data?.revision))for(const fn of listeners)try{fn(e.data.revision);}catch{}};}catch{}
  async function transaction(mode,fn){
    if(!crypto?.subtle)throw unavailable();
    const db=await openDatabase({indexedDB,name,timeoutMs,upgrade:db=>db.createObjectStore('enrollment')});
    try{return await transact(db,'enrollment',mode,(tx,done,fail)=>{
      const object=tx.objectStore('enrollment'),r=object.get('current');r.onsuccess=()=>{try{done(fn(r.result===undefined?{revision:0}:r.result,object));}catch{fail(unavailable());}};
    },{timeoutMs});}finally{db.close();}
  }
  const valid=s=>typeof s?.refreshToken==='string'&&/^[A-Za-z0-9_-]{43}$/.test(s.refreshToken)&&validDeadline(s.expiresAt)&&Date.parse(s.expiresAt)<=now()+MAX_ENROLLMENT;
  const notify=revision=>{if(revision!==null)channel?.postMessage({revision});};
  async function encrypted(session){
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),iv=crypto.getRandomValues(new Uint8Array(12));
    const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(scope)},key,encoder.encode(JSON.stringify({refreshToken:session.refreshToken,expiresAt:session.expiresAt})));
    return {key,iv,ciphertext};
  }
  return Object.freeze({name,
    async read(){try{
      const record=await transaction('readonly',x=>x);if(!Number.isSafeInteger(record.revision)||record.revision<0)throw unavailable();
      const notice=cleanNotice(record.notice);
      if(!record.ciphertext)return {revision:record.revision,session:null,...(notice?{notice}:{}),...withRef(record)};
      if(record.ciphertext.byteLength>2048||record.iv?.byteLength!==12)throw unavailable();
      const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:record.iv,additionalData:encoder.encode(scope)},record.key,record.ciphertext);
      const s=JSON.parse(decoder.decode(plain));if(!valid(s))throw unavailable();
      return {revision:record.revision,session:{refreshToken:s.refreshToken,expiresAt:s.expiresAt},...withRef(record)};
    }catch{throw unavailable();}},
    async reset({expectedRevision,notice}={}){
      const safeNotice=cleanNotice(notice);
      const revision=await transaction('readwrite',(old,db)=>{
        if(!Number.isSafeInteger(old.revision)||old.revision<0)throw unavailable();
        if(expectedRevision!==undefined&&old.revision!==expectedRevision)return null;
        const revision=old.revision+1;if(!Number.isSafeInteger(revision))throw unavailable();
        // Expiry and revocation keep the ref, because capture stays allowed. Disconnect clears it.
        db.put({revision,...(safeNotice?{notice:safeNotice}:{}),...(safeNotice?.enrolled?withRef(old):{})},'current');return revision;
      });notify(revision);return revision;
    },
    // A redemption passes a new enrollmentRef. A refresh passes none, and the stored one stays.
    async write(session,revision,{enrollmentRef}={}){try{
      if(!valid(session)||Date.parse(session.expiresAt)<=now()||!Number.isSafeInteger(revision)||
        (enrollmentRef!==undefined&&!validRef(enrollmentRef)))throw unavailable();
      const box=await encrypted(session);let arrived=false;
      const saved=await transaction('readwrite',(old,db)=>{if(old.revision!==revision)return false;arrived=!old.ciphertext;db.put({revision,...box,...(enrollmentRef?{enrollmentRef}:withRef(old))},'current');return true;});
      // Only a session arriving is news, once per revision, after it commits. A refresh rewrites one
      // that's already there, so it stays quiet and tabs can't set each other refreshing.
      if(arrived)notify(revision);return saved;
    }catch{throw unavailable();}},
    // A record from before refs existed gets one on first load. Tabs settle on the first commit.
    async ensureEnrollmentRef(revision,candidate){
      if(!validRef(candidate))throw unavailable();
      return await transaction('readwrite',(old,db)=>{
        if(old.revision!==revision||!(old.ciphertext||(old.notice&&old.notice.enrolled!==false)))return null;
        const existing=withRef(old).enrollmentRef;if(existing)return existing;
        db.put({...old,enrollmentRef:candidate},'current');return candidate;
      });
    },
    // Fresh target only. Explicit clear/replacement/expiry can never be undone by migration.
    async importLegacySession(session){
      if(!valid(session))throw unavailable();
      const expired=Date.parse(session.expiresAt)<=now(),box=expired?null:await encrypted(session);
      const result=await transaction('readwrite',(old,db)=>{
        if(old.revision!==0||old.ciphertext||old.notice)return false;
        db.put({revision:1,...(expired?{notice:{state:'expired',expiresAt:session.expiresAt}}:box)},'current');return true;
      });if(result)notify(1);return result;
    },
    subscribe:storeSubscription(listeners),
    close(){listeners.clear();channel?.close();channel=undefined;},
  });
}
