// Enrollment controller for Node/Electron main processes: wraps
// adapters/browser/playtest-access.mjs's createAccessEngine onto the secure store.
// Requests carry no Origin header; the service accepts originless clients.
import {randomUUID} from 'node:crypto';
import {ACCESS_TIMEOUT_MS,createAccessEngine} from '../browser/playtest-access.mjs';
import {FEEDBACK_ENDPOINT} from '../browser/feedback-runtime.mjs';
import {RESPONSE_REJECTED,REJECTION_REASONS} from './secure-store.mjs';
export const FRAMEBRIAR_ENDPOINT=FEEDBACK_ENDPOINT;
export {ACCESS_TIMEOUT_MS};
export const unrefTimer=(fn,ms)=>{const t=setTimeout(fn,ms);t.unref?.();return t;};

export function validEndpoint(endpoint){
  try{
    const u=new URL(endpoint);
    if(u.username||u.password||u.search||u.hash||endpoint.endsWith('/'))return false;
    return u.protocol==='https:'||(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname));
  }catch{return false;}
}
const iso=v=>{const t=Date.parse(v);return Number.isFinite(t)?new Date(t).toISOString():null;};
const noticeOf=n=>n?{state:n.state,expiresAt:n.expiresAt?iso(n.expiresAt):null,enrolled:n.enrolled!==false,
  ...(n.state===RESPONSE_REJECTED?{reason:REJECTION_REASONS.includes(n.reason)?n.reason:'invalid-response'}:{})}:null;

export function createAccess(options={}){
  const {accessTimeoutMs=ACCESS_TIMEOUT_MS,retryDelay,endpoint=FRAMEBRIAR_ENDPOINT,appId,gameId=appId,buildSha=null,store,
  fetchImpl=(...a)=>fetch(...a),now=()=>Date.now(),setTimer=unrefTimer,clearTimer=clearTimeout,onChange}=options??{};
  if(!validEndpoint(endpoint)||typeof gameId!=='string'||!/^[a-z0-9-]{1,60}$/.test(gameId)||
    (buildSha!==null&&(typeof buildSha!=='string'||!/^[a-f0-9]{7,40}$/.test(buildSha))))throw Error('Invalid Framebriar access scope');
  if(typeof store?.read!=='function'||typeof store.replace!=='function')throw Error('Framebriar access requires a secure store');
  let writes=0,enrollmentRef=null;
  // A record written before enrollment refs existed gets one on first load. Compare-and-swap,
  // so concurrent processes settle on one ref; a loser reads the winner's.
  async function withRef(saved,getRev,setRev){
    if(saved.enrollmentRef||!(saved.session||(saved.notice&&saved.notice.enrolled!==false)))return saved;
    const ref=randomUUID(),result=await store.replace(saved.revision,{session:saved.session,notice:noticeOf(saved.notice),enrollmentRef:ref});
    if(!result?.ok)return await store.read();
    writes++;if(getRev()===saved.revision)setRev(result.revision);
    return {...saved,revision:result.revision,enrollmentRef:ref};
  }
  // Storage seam: an undecryptable record (e.g. the OS key was reset) reads as empty for an
  // explicit connect/disconnect, so the user can always replace or clear it.
  async function load({recover=false}={},getRev=()=>null,setRev=()=>{}){
    const seen=writes;let saved;
    try{saved=await store.read();}
    catch(e){if(recover&&e?.code==='invalid-store'&&e.revision)saved={revision:e.revision,session:null,notice:null};else throw e;}
    if(saved?.revision==null)throw Object.assign(Error('Enrollment state unavailable'),{code:'storage-unavailable'});
    const stale=writes!==seen; // our own write landed during this read: memory is newer
    saved=await withRef(saved,getRev,setRev);
    if(!stale)enrollmentRef=saved.enrollmentRef??null;
    return saved;
  }
  async function put(expected,session,next,ref=enrollmentRef){
    const result=await store.replace(expected,{session,notice:noticeOf(next),...(ref?{enrollmentRef:ref}:{})});
    if(result?.ok){writes++;enrollmentRef=ref;}
    return result?.ok?result.revision:null;
  }
  const storage={
    load,
    readForConnect:()=>load({recover:true}),
    readForDisconnect:()=>load({recover:true}),
    async write(session,rev,ref){const next=await put(rev,session,null,ref);return {ok:next!==null,revision:next};},
    reset:(expected,next,ref)=>put(expected,null,next,ref),
    writes:()=>writes,
    currentRef:()=>enrollmentRef,
    normalizeNotice:noticeOf,
    normalizeIso:iso,
  };
  return createAccessEngine({endpoint,gameId,buildSha,accessTimeoutMs,retryDelay,fetchImpl,now,setTimer,clearTimer,onChange,
    faultMessage:'Framebriar access unavailable',safeSubscribe:true,trackCorrelation:true,exposeRefresh:true,exposeGameId:true,
    disconnectConflict:'unavailable',storage});
}
