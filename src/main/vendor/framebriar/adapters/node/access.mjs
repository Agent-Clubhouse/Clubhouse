// Enrollment controller for Node/Electron main processes: a port of
// adapters/browser/playtest-access.mjs onto the secure store (secure-store.mjs).
// v2 contract (docs/general-feedback-v2.md): explicit redemption with bounded same-attempt
// recovery, persisted 'connection-uncertain' marker, coalesced refresh, an issuer-chosen family
// deadline (30 days by default, at most 365) with one-hour upload tokens, and persistent notices until replacement or explicit clear.
// enrollmentRef: a random local identity minted on each successful redemption. Refresh keeps it,
// expiry/revocation keep it (capture stays allowed), Disconnect clears it. Never on the wire.
// Requests carry no Origin header; the service accepts originless clients.
import {randomBytes,randomUUID} from 'node:crypto';
import {RESPONSE_REJECTED,REJECTION_REASONS} from './secure-store.mjs';
export const FRAMEBRIAR_ENDPOINT='https://framebriar-masra91-poc.azurewebsites.net/api';
// Tolerated on upper bounds only: a device clock behind the issuer's sees its deadlines as further away.
const CLOCK_SKEW=5*60000;
const MAX_ACCESS=3600000+CLOCK_SKEW;
// The issuer's enrollmentMaxDays.
const MAX_ENROLLMENT=365*86400000+CLOCK_SKEW;
const token=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{43}$/.test(x);
const fault=kind=>Object.assign(new Error('Framebriar access unavailable'),{kind});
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

// Cold starts of a scaled-to-zero service can take well over 10 s, so allow 45 s per access call.
export const ACCESS_TIMEOUT_MS=45000;
export function createAccess({accessTimeoutMs=ACCESS_TIMEOUT_MS,retryDelay=ms=>new Promise(r=>setTimeout(r,ms)),endpoint=FRAMEBRIAR_ENDPOINT,appId,gameId=appId,buildSha=null,store,
  fetchImpl=(...a)=>fetch(...a),now=()=>Date.now(),setTimer=unrefTimer,clearTimer=clearTimeout,onChange=()=>{}}={}){
  let lastAttempt; // {invitation, attemptId, at}: in memory only, reused when the user retries the same invite
  if(!validEndpoint(endpoint)||!/^[a-z0-9-]{1,60}$/.test(gameId??'')||(buildSha!==null&&!/^[a-f0-9]{7,40}$/.test(buildSha)))throw Error('Invalid Framebriar access scope');
  if(typeof store?.read!=='function'||typeof store.replace!=='function')throw Error('Framebriar access requires a secure store');
  let running=false,disposed=false,generation=0,revision=null,session,timer,controller,inflight,operation,failures=0;
  let notice=null,optedIn=false,writes=0,enrollmentRef=null;
  let view=Object.freeze({state:'disconnected',connected:false,enrolled:false,canCapture:false,notice:null,noticeReason:null,expiresAt:null});
  const listeners=new Set([onChange]),changeHooks=new Set();
  // Awaited after an enrollment change is durable and before its token can be used, so a queue
  // can fence its held reports first. A failing hook can't stop the change; delivery stays gated.
  const enrollmentChanged=ref=>Promise.allSettled([...changeHooks].map(async fn=>fn(Object.freeze({enrollmentRef:ref})))).catch(()=>{});
  const emit=(state,expiresAt=session?.refreshExpiresAt??null)=>{
    view=Object.freeze({state,connected:state==='connected',enrolled:optedIn,canCapture:optedIn,notice:notice?.state??null,noticeReason:notice?.reason??null,expiresAt:expiresAt??notice?.expiresAt??null,
      feedbackCorrelationVersion:session?.token&&Date.parse(session.expiresAt)>now()&&session.feedbackCorrelationVersion===1?1:null});
    for(const fn of listeners)try{fn(view);}catch{/* UI cannot change enrollment */}
    return view;
  };
  const halt=()=>{generation++;clearTimer(timer);timer=undefined;controller?.abort();controller=undefined;inflight=undefined;operation=undefined;session=undefined;};
  const current=ticket=>running&&!disposed&&ticket===generation;
  // Why a parsed reply can't be used, or null. Only the reason leaves here, never the reply's values.
  const rejection=x=>x?.v!==1||x.scopeVersion!==2?'invalid-response':x.gameId!==gameId?'wrong-game':!token(x.token)||!token(x.refreshToken)?'invalid-token':
    Date.parse(x.expiresAt)>now()&&Date.parse(x.expiresAt)<=now()+MAX_ACCESS&&
    Date.parse(x.refreshExpiresAt)>=Date.parse(x.expiresAt)&&Date.parse(x.refreshExpiresAt)<=now()+MAX_ENROLLMENT?null:'invalid-deadline';
  // Storage seam: an undecryptable record (e.g. the OS key was reset) reads as empty for an
  // explicit connect/disconnect, so the user can always replace or clear it.
  async function load({recover=false}={}){
    const seen=writes;let saved;
    try{saved=await store.read();}
    catch(e){if(recover&&e?.code==='invalid-store'&&e.revision)saved={revision:e.revision,session:null,notice:null};else throw e;}
    const stale=writes!==seen; // our own write landed during this read: memory is newer
    saved=await withRef(saved);
    if(!stale)enrollmentRef=saved.enrollmentRef??null;
    return saved;
  }
  // A record written before enrollment refs existed gets one on first load. Compare-and-swap,
  // so concurrent processes settle on one ref; a loser reads the winner's.
  async function withRef(saved){
    if(saved.enrollmentRef||!(saved.session||(saved.notice&&saved.notice.enrolled!==false)))return saved;
    const ref=randomUUID(),result=await store.replace(saved.revision,{session:saved.session,notice:noticeOf(saved.notice),enrollmentRef:ref});
    if(!result?.ok)return await store.read();
    writes++;if(revision===saved.revision)revision=result.revision;
    return {...saved,revision:result.revision,enrollmentRef:ref};
  }
  async function put(expected,session,next,ref=enrollmentRef){
    const result=await store.replace(expected,{session,notice:noticeOf(next),...(ref?{enrollmentRef:ref}:{})});
    if(result?.ok){writes++;enrollmentRef=ref;}
    return result?.ok?result.revision:null;
  }
  async function request(action,body,ticket){
    const abort=new AbortController();controller=abort;
    try{
      const response=await fetchImpl(`${endpoint}/v1/access/${action}`,{method:'POST',redirect:'error',
        headers:{'content-type':'application/json'},body:JSON.stringify({v:1,...body}),
        signal:AbortSignal.any([abort.signal,AbortSignal.timeout(accessTimeoutMs)])});
      if(!current(ticket))throw fault('stale');
      if(!response.ok){await response.body?.cancel();throw fault([401,403].includes(response.status)?'denied':'transient');}
      if(response.redirected||response.headers.get('content-type')?.split(';')[0]!=='application/json')throw fault('invalid');
      const reader=response.body?.getReader();if(!reader)throw fault('invalid');
      const chunks=[];let length=0;
      try{while(true){const {value,done}=await reader.read();if(done)break;length+=value.length;
        if(length>2048){await reader.cancel();throw fault('invalid');}chunks.push(value);
      }}finally{reader.releaseLock();}
      if(!current(ticket))throw fault('stale');
      return JSON.parse(Buffer.concat(chunks.map(c=>Buffer.from(c))).toString('utf8'));
    }catch(e){throw e?.kind?e:fault('transient');}
    finally{if(controller===abort)controller=undefined;}
  }
  function schedule(ms){clearTimer(timer);if(running)timer=setTimer(()=>{void refresh();},Math.max(1000,ms));}
  async function adoptStored(ticket){
    const saved=await load();if(!current(ticket))return;
    revision=saved.revision;notice=noticeOf(saved.notice);optedIn=!!saved.session||!!notice&&notice.enrolled!==false;
    session=saved.session?{refreshToken:saved.session.refreshToken,refreshExpiresAt:saved.session.expiresAt,enrollmentRef:saved.enrollmentRef??null}:undefined;
    emit(session?'checking':notice?.state??'disconnected',session?.refreshExpiresAt??null);
    if(session)schedule(1000);
  }
  async function forget(ticket,state){
    const reason={state,expiresAt:session?.refreshExpiresAt??notice?.expiresAt??null,enrolled:optedIn};
    const next=await put(revision,null,reason);
    if(!current(ticket))return;
    session=undefined;
    if(next===null){await adoptStored(ticket);return;}
    revision=next;notice=noticeOf(reason);optedIn=reason.enrolled;emit(state,null);
  }
  // A redemption is a new enrollment, even under the same invitation. A refresh is not.
  async function accept(value,ticket,{redeemed=false}={}){
    const reason=rejection(value);
    // A reply that isn't a JSON object may never have come from the issuer, so it gets no reason.
    if(reason)throw Object.assign(fault('invalid'),value&&typeof value==='object'&&!Array.isArray(value)?{reason}:{});
    if(!current(ticket))return false;
    const ref=redeemed?randomUUID():session?.enrollmentRef??enrollmentRef;
    const next=await put(revision,{refreshToken:value.refreshToken,expiresAt:iso(value.refreshExpiresAt)},null,ref);
    if(!current(ticket))return false;
    if(next===null){session=undefined;await adoptStored(ticket);return false;}
    revision=next;
    if(redeemed){await enrollmentChanged(ref);if(!current(ticket))return false;}
    session={token:value.token,refreshToken:value.refreshToken,expiresAt:value.expiresAt,refreshExpiresAt:iso(value.refreshExpiresAt),feedbackCorrelationVersion:value.feedbackCorrelationVersion===1?1:null,enrollmentRef:ref};
    notice=null;optedIn=true;failures=0;emit('connected');
    if(!current(ticket))return false;
    const end=Date.parse(session.refreshExpiresAt),expiry=Date.parse(session.expiresAt);
    schedule((expiry>=end?end:expiry-4*60000)-now());
    return true;
  }
  async function restoreOrRefresh(ticket){
    try{
      if(!session){
        const saved=await load();if(!current(ticket))return;
        revision=saved.revision;
        if(!saved.session){notice=noticeOf(saved.notice);optedIn=!!notice&&notice.enrolled!==false;emit(notice?.state??'disconnected',null);return;}
        optedIn=true;notice=null;session={refreshToken:saved.session.refreshToken,refreshExpiresAt:saved.session.expiresAt,enrollmentRef:saved.enrollmentRef??null};
      }
      if(Date.parse(session.refreshExpiresAt)<=now()){await forget(ticket,'expired');return;}
      const value=await request('refresh',{refreshToken:session.refreshToken,scopeVersion:2},ticket);
      if(!current(ticket))return;
      // The issuer rotates only access, never the refresh credential or family deadline.
      if(value.refreshToken!==session.refreshToken||iso(value.refreshExpiresAt)!==session.refreshExpiresAt)throw fault('invalid');
      await accept(value,ticket);
    }catch(e){
      if(!current(ticket))return;
      if(e?.kind==='denied'){try{await forget(ticket,'access-required');}catch{session=undefined;emit('storage-unavailable',null);}return;}
      if(!e?.kind){session=undefined;emit('storage-unavailable',null);return;}
      // Offline/rate limit/server outage: retain enrollment, but never show Connected.
      if(session)delete session.token;
      emit('offline');schedule(Math.min(300000,5000*2**Math.min(failures++,6)));
    }
  }
  function refresh(){
    if(!running||disposed||operation)return Promise.resolve(view);
    if(inflight)return inflight;
    const ticket=generation,work=restoreOrRefresh(ticket).then(()=>view);
    const result=work.finally(()=>{if(inflight===result)inflight=undefined;});inflight=result;return result;
  }
  // With `expected`, only a token belonging to that enrollment is returned. The check precedes any
  // refresh, and the token and ref come from one session object, so they can't cross a change.
  async function tokenFor(expected){
      if(!running||disposed||operation)return undefined;
      // Another process (or a disconnect elsewhere) may have replaced the record.
      const ticket=generation,seen=writes;
      try{
        const saved=await load();if(!current(ticket)||operation)return undefined;
        // Our own write (e.g. a coalesced refresh) landed during this read: memory is newer.
        if(writes===seen&&(saved.revision!==revision||saved.session?.refreshToken!==session?.refreshToken)){session=undefined;revision=saved.revision;}
        if(writes===seen&&!saved.session){notice=noticeOf(saved.notice);optedIn=!!notice&&notice.enrolled!==false;emit(notice?.state??'disconnected',null);return undefined;}
      }catch{if(current(ticket)){session=undefined;emit('storage-unavailable',null);}return undefined;}
      const matches=()=>expected===undefined||session?.enrollmentRef===expected;
      if(expected!==undefined&&enrollmentRef!==expected)return undefined;
      if(session?.token&&matches()&&Date.parse(session.expiresAt)-now()>5*60000)return session.token;
      await refresh();return session?.token&&matches()&&Date.parse(session.expiresAt)>now()?session.token:undefined;
    }
  const getToken=()=>tokenFor();
  return Object.freeze({endpoint,gameId,
    status:()=>Object.freeze({...view,feedbackCorrelationVersion:session?.token&&Date.parse(session.expiresAt)>now()&&session.feedbackCorrelationVersion===1?1:null}),
    subscribe(fn){listeners.add(fn);try{fn(view);}catch{}return()=>listeners.delete(fn);},
    // Restores the encrypted enrollment and silently refreshes; never redeems an invitation.
    async start(){
      if(disposed)return view;
      if(running){if(inflight)await inflight;return view;}
      running=true;emit('checking',null);
      await refresh();return view;
    },
    // Suspends (e.g. before quit) without forgetting.
    stop(){running=false;halt();emit(notice?.state??(optedIn?'stopped':'disconnected'),null);},
    refresh,
    async connect(invitation){
      if(disposed||!token(invitation)||operation)return false;
      // Explicit redemption. Transient failures (timeouts, 5xx) are retried with the SAME attempt id,
      // which the service treats idempotently for 15 min, so a slow cold start cannot burn the invite.
      halt();running=true;const ticket=generation;operation='connect';emit('connecting',null);
      try{
        const old=await load({recover:true});if(!current(ticket))return false;
        optedIn=!!old.session||!!old.notice&&old.notice.enrolled!==false;
        const next=await put(old.revision,null,{state:'connection-uncertain',expiresAt:null,enrolled:optedIn},optedIn?old.enrollmentRef:null);if(!current(ticket))return false;
        if(next===null)throw fault('stale');revision=next;
        if(!lastAttempt||lastAttempt.invitation!==invitation||now()-lastAttempt.at>14*60000)lastAttempt={invitation,attemptId:randomBytes(16).toString('base64url'),at:now()};
        const attempt=lastAttempt;
        let value;
        for(let n=0;;n++){
          try{value=await request('redeem',{invitation,gameId,buildSha,scopeVersion:2,attemptId:attempt.attemptId},ticket);break;}
          catch(e){if(e?.kind!=='transient'||n>=2||!current(ticket))throw e;await retryDelay(n?5000:2000);if(!current(ticket))throw fault('stale');}
        }
        invitation=undefined;
        const accepted=await accept(value,ticket,{redeemed:true});
        // A successful response is still recoverable until validation and persistence
        // succeed. A stopped/superseded operation must not clear a newer attempt.
        if(accepted&&current(ticket)&&lastAttempt===attempt)lastAttempt=undefined;
        return accepted;
      }catch(e){
        if(current(ticket)){
          session=undefined;notice=e?.reason?{state:RESPONSE_REJECTED,reason:e.reason,expiresAt:null,enrolled:optedIn}:
            {state:e?.kind==='denied'?'access-required':'connection-uncertain',expiresAt:null,enrolled:optedIn};
          try{const next=await put(revision,null,notice);if(current(ticket)&&next!==null)revision=next;}catch{}
          if(current(ticket))emit(e?.kind?notice.state:'storage-unavailable',null);
        }
        return false;
      }finally{invitation=undefined;if(ticket===generation)operation=undefined;}
    },
    getToken,
    // Local enrollment identity for binding queued and prepared reports. active: a live session
    // exists now, so delivery and release are possible. A ref without active is an expired or
    // revoked enrollment. Reads storage; rejects when storage is unavailable.
    async enrollmentState(){
      for(let attempt=0;attempt<4;attempt++){
        const ticket=generation,op=operation,seen=writes,rev=revision;
        const saved=await load();
        if(generation===ticket&&operation===op&&writes===seen&&revision===rev){
          return Object.freeze({enrollmentRef:saved.enrollmentRef??null,
            active:!!saved.session&&!operation&&Date.parse(saved.session.expiresAt)>now()});
        }
      }
      throw Object.assign(new Error('Enrollment state unavailable'),{code:'storage-unavailable'});
    },
    getTokenFor:ref=>typeof ref==='string'?tokenFor(ref):Promise.resolve(undefined),
    onEnrollmentChange(fn){changeHooks.add(fn);return()=>changeHooks.delete(fn);},
    // One atomic in-memory snapshot after renewal: the capability belongs to this token.
    // Never restore it from encrypted enrollment or infer it from an earlier session.
    async getFeedbackAuthorization(ref){
      const token=await tokenFor(ref);
      if(!token||session?.token!==token||Date.parse(session.expiresAt)<=now())return undefined;
      return Object.freeze({token,feedbackCorrelationVersion:session.feedbackCorrelationVersion===1?1:null});
    },
    // Forgets locally (reports stay queued, held from the next enrollment) and attempts server revocation.
    async disconnect(){
      if(disposed)return {forgotten:false,revoked:false};
      lastAttempt=undefined;
      halt();running=true;const ticket=generation;operation='disconnect';emit('disconnecting',null);
      try{
        const old=await load({recover:true});if(!current(ticket))return {forgotten:false,revoked:false};
        const next=await put(old.revision,null,null,null);
        if(!current(ticket)||next===null){if(current(ticket))emit('storage-unavailable',null);return {forgotten:false,revoked:false};}
        revision=next;notice=null;optedIn=false;await enrollmentChanged(null);emit('disconnected',null);
        if(!old.session)return {forgotten:true,revoked:null};
        try{const result=await request('disconnect',{refreshToken:old.session.refreshToken},ticket);
          return {forgotten:true,revoked:result?.v===1&&result.disconnected===true};
        }catch{return {forgotten:true,revoked:false};}
      }catch{if(current(ticket))emit('storage-unavailable',null);return {forgotten:false,revoked:false};}
      finally{if(ticket===generation)operation=undefined;}
    },
    dispose(){lastAttempt=undefined;running=false;disposed=true;halt();listeners.clear();changeHooks.clear();},
  });
}
