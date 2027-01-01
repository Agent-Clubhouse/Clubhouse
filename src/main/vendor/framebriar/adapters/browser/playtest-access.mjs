import {CLOCK_SKEW,FEEDBACK_ENDPOINT,validDeadline,unsubscribeHandle} from './feedback-runtime.mjs';
import {migrateLegacyEnrollment} from './migration.mjs';
import {createEnrollmentStore,MAX_ENROLLMENT,RESPONSE_REJECTED} from './enrollment-store.mjs';
const MAX_ACCESS=3600000+CLOCK_SKEW;
const textDecoder=new TextDecoder();
const token=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{43}$/.test(x);
const attemptId=()=>{const b=new Uint8Array(16);crypto.getRandomValues(b);return btoa(String.fromCharCode(...b)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');};
export function supportedPlaytestOrigin(origin){
  try{const u=new URL(origin);return u.origin===origin&&(u.protocol==='https:'||
    (u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)));}catch{return false;}
}
// Application-lifetime controller. stop/unmount is not Disconnect.
// Cold starts of a scaled-to-zero service can take well over 10 s, so allow 45 s per access call.
export const ACCESS_TIMEOUT_MS=45000;
// A stuck outbox database costs 3 s per queued operation. Connect waits this long for the fence, which
// then lands on its own. Delivery is gated by the ref either way.
export const FENCE_WAIT_MS=1000;

// A plain reader only needs the latest published snapshot. Correlation
// status still checks the live session deadline inside the engine.
const statusReader=published=>()=>published.view;
function statusSubscription(published,listeners,safeSubscribe){
  return {subscribe(fn){
    listeners.add(fn);
    if(safeSubscribe)try{fn(published.view);}catch{}else fn(published.view);
    return unsubscribeHandle(listeners,fn);
  }}.subscribe;
}

// A saved registration method can outlive the engine and its storage.
function enrollmentSubscription(hooks){
  return {onEnrollmentChange(fn){hooks.add(fn);return unsubscribeHandle(hooks,fn);}}.onEnrollmentChange;
}

// Shared v2 enrollment state machine used by both browser (playtest-access) and Node (access).
export function createAccessEngine({endpoint,gameId,buildSha=null,accessTimeoutMs=ACCESS_TIMEOUT_MS,
  retryDelay=ms=>new Promise(r=>setTimeout(r,ms)),fetchImpl=fetch,now=()=>Date.now(),setTimer=setTimeout,clearTimer=clearTimeout,
  onChange,supported=true,faultMessage='Playtest access unavailable',requestInit={},events=null,
  fenceTimeoutMs=0,safeSubscribe=false,trackCorrelation=false,exposeRefresh=false,exposeGameId=false,
  quietReadEmit=false,disconnectConflict='adopt',isBlocked=()=>false,onStartBeforeRefresh,onBeforeEnrollmentState,
  onResetBlocked=()=>{},storage}){
  let lastAttempt; // {invitation, attemptId, at}: in memory only, reused when the user retries the same invite
  let running=false,disposed=false,generation=0,revision=null,session,timer,controller,inflight,operation,failures=0;
  let notice=null,optedIn=false;
  const fault=kind=>Object.assign(new Error(faultMessage),{kind});
  const normNotice=storage?.normalizeNotice??(n=>n??null),normIso=storage?.normalizeIso??(v=>v);
  const writesOf=()=>storage?.writes?.()??0;
  const load=opts=>storage.load(opts,()=>revision,r=>{revision=r;});
  const baseView=(state,expiresAt)=>Object.freeze({state,connected:state==='connected',enrolled:optedIn,canCapture:optedIn,
    notice:notice?.state??null,noticeReason:notice?.reason??null,expiresAt:expiresAt??notice?.expiresAt??null,
    ...(trackCorrelation?{feedbackCorrelationVersion:session?.token&&session.expiresAtMs>now()&&session.feedbackCorrelationVersion===1?1:null}:{})});
  const published={view:baseView(supported?'disconnected':'unsupported-origin',null)};
  const listeners=new Set(),changeHooks=new Set();
  if(onChange!==undefined)listeners.add(onChange);
  // Awaited after an enrollment change is durable and before its token can be used, so a queue
  // can fence its held reports first. A failing or slow hook can't stop the change; delivery stays gated.
  const enrollmentChanged=ref=>{
    const settled=Promise.allSettled([...changeHooks].map(async fn=>fn(Object.freeze({enrollmentRef:ref}))));
    if(!fenceTimeoutMs)return settled.catch(()=>{});
    return new Promise(resolve=>{const wait=setTimer(resolve,fenceTimeoutMs);settled.finally(()=>{clearTimer(wait);resolve();});});
  };
  const emit=(state,expiresAt=session?.refreshExpiresAt??null)=>{
    published.view=baseView(state,expiresAt);
    for(const fn of listeners)try{fn(published.view);}catch{/* UI cannot change enrollment */}
    return published.view;
  };
  const emitRead=state=>{
    if(!quietReadEmit||published.view.state!==state||published.view.enrolled!==optedIn||published.view.notice!==(notice?.state??null)||
      published.view.noticeReason!==(notice?.reason??null)||published.view.expiresAt!==(notice?.expiresAt??null))emit(state,null);
  };
  const halt=()=>{generation++;clearTimer(timer);timer=undefined;controller?.abort();controller=undefined;inflight=undefined;operation=undefined;session=undefined;};
  const current=ticket=>running&&!disposed&&ticket===generation;
  // Why a parsed reply can't be used, or null. Only the reason leaves here, never the reply's values.
  const rejection=x=>{
    if(x?.v!==1||x.scopeVersion!==2)return 'invalid-response';
    if(x.gameId!==gameId)return 'wrong-game';
    if(!token(x.token)||!token(x.refreshToken))return 'invalid-token';
    if(!validDeadline(x.expiresAt)||!validDeadline(x.refreshExpiresAt))return 'invalid-deadline';
    const t=now(),exp=Date.parse(x.expiresAt),refExp=Date.parse(x.refreshExpiresAt);
    return exp>t&&exp<=t+MAX_ACCESS&&refExp>=exp&&refExp<=t+MAX_ENROLLMENT?null:'invalid-deadline';
  };
  async function request(action,body,ticket){
    const abort=new AbortController();controller=abort;
    try{
      const response=await fetchImpl(`${endpoint}/v1/access/${action}`,{method:'POST',redirect:'error',...requestInit,
        headers:{'content-type':'application/json'},body:JSON.stringify({v:1,...body}),
        signal:AbortSignal.any([abort.signal,AbortSignal.timeout(accessTimeoutMs)])});
      if(!current(ticket))throw fault('stale');
      if(!response.ok){await response.body?.cancel();throw fault([401,403].includes(response.status)?'denied':'transient');}
      if(response.redirected||response.headers.get('content-type')?.split(';')[0]!=='application/json'){await response.body?.cancel?.().catch?.(()=>{});throw fault('invalid');}
      const reader=response.body?.getReader();if(!reader)throw fault('invalid');
      const chunks=[];let length=0;
      try{while(true){const {value,done}=await reader.read();if(done)break;length+=value.length;
        if(length>2048){await reader.cancel();throw fault('invalid');}chunks.push(value);
      }}finally{reader.releaseLock();}
      if(!current(ticket))throw fault('stale');
      let bytes;
      if(chunks.length===1)bytes=chunks[0];
      else{bytes=new Uint8Array(length);let offset=0;for(const x of chunks){bytes.set(x,offset);offset+=x.length;}}
      return JSON.parse(textDecoder.decode(bytes));
    }catch(e){throw e?.kind?e:fault('transient');}
    finally{if(controller===abort)controller=undefined;}
  }
  function schedule(ms){clearTimer(timer);if(running)timer=setTimer(()=>{void refresh();},Math.max(1000,ms));}
  async function adoptStored(ticket,{clearOp=false}={}){
    const saved=await load();if(!current(ticket))return;
    if(clearOp)operation=undefined;
    revision=saved.revision;notice=normNotice(saved.notice);optedIn=!!saved.session||!!notice&&notice.enrolled!==false;
    session=saved.session?{refreshToken:saved.session.refreshToken,refreshExpiresAt:saved.session.expiresAt,refreshExpiresAtMs:Date.parse(saved.session.expiresAt),enrollmentRef:saved.enrollmentRef??null}:undefined;
    emit(session?'checking':notice?.state??'disconnected',session?.refreshExpiresAt??null);
    if(current(ticket)&&session)schedule(1000);
  }
  async function forget(ticket,state){
    const reason={state,expiresAt:session?.refreshExpiresAt??notice?.expiresAt??null,enrolled:optedIn};
    const next=await storage.reset(revision,reason);
    if(!current(ticket))return;
    session=undefined;
    if(next===null){await adoptStored(ticket);return;}
    revision=next;notice=normNotice(reason);optedIn=reason.enrolled;emit(state,null);
  }
  // A redemption is a new enrollment, even under the same invitation. A refresh is not.
  async function accept(value,ticket,{redeemed=false}={}){
    const reason=rejection(value);
    // A reply that isn't a JSON object may never have come from the issuer, so it gets no reason.
    if(reason)throw Object.assign(fault('invalid'),value&&typeof value==='object'&&!Array.isArray(value)?{reason}:{});
    if(!current(ticket))return false;
    const ref=redeemed?crypto.randomUUID():session?.enrollmentRef??storage.currentRef?.()??null;
    const res=await storage.write({refreshToken:value.refreshToken,expiresAt:normIso(value.refreshExpiresAt)},revision,ref,redeemed);
    if(!current(ticket))return false;
    if(!res?.ok){session=undefined;await adoptStored(ticket);return false;}
    if(res.revision!==undefined)revision=res.revision;
    if(redeemed){await enrollmentChanged(ref);if(!current(ticket))return false;}
    const expiresAtMs=Date.parse(value.expiresAt),refreshIso=normIso(value.refreshExpiresAt),refreshExpiresAtMs=Date.parse(refreshIso);
    session={token:value.token,refreshToken:value.refreshToken,expiresAt:value.expiresAt,expiresAtMs,refreshExpiresAt:refreshIso,refreshExpiresAtMs,
      ...(trackCorrelation?{feedbackCorrelationVersion:value.feedbackCorrelationVersion===1?1:null}:{}),enrollmentRef:ref};
    notice=null;optedIn=true;failures=0;emit('connected');
    if(!current(ticket))return false;
    schedule((expiresAtMs>=refreshExpiresAtMs?refreshExpiresAtMs:expiresAtMs-4*60000)-now());
    return true;
  }
  async function restoreOrRefresh(ticket){
    try{
      if(!session){
        const saved=await load();if(!current(ticket))return;
        revision=saved.revision;
        if(!saved.session){notice=normNotice(saved.notice);optedIn=!!notice&&notice.enrolled!==false;emit(notice?.state??'disconnected',null);return;}
        optedIn=true;notice=null;session={refreshToken:saved.session.refreshToken,refreshExpiresAt:saved.session.expiresAt,refreshExpiresAtMs:Date.parse(saved.session.expiresAt),enrollmentRef:saved.enrollmentRef??null};
      }
      if(session.refreshExpiresAtMs<=now()){await forget(ticket,'expired');return;}
      const value=await request('refresh',{refreshToken:session.refreshToken,scopeVersion:2},ticket);
      if(!current(ticket))return;
      // The issuer rotates only access, never the refresh credential or family deadline.
      if(value?.refreshToken!==session.refreshToken||normIso(value.refreshExpiresAt)!==session.refreshExpiresAt)throw fault('invalid');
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
    if(!running||disposed||!supported||operation)return Promise.resolve(published.view);
    if(inflight)return inflight;
    const ticket=generation,work=restoreOrRefresh(ticket).then(()=>published.view);
    const result=work.finally(()=>{if(inflight===result)inflight=undefined;});inflight=result;return result;
  }
  const online=()=>{void refresh();};
  // With `expected`, only a token belonging to that enrollment is returned. The check precedes any
  // refresh, and the token and ref come from one session object, so they can't cross a change.
  async function tokenFor(expected){
    if(!running||disposed||operation||isBlocked())return undefined;
    const ticket=generation,seen=writesOf();let stored;
    try{
      const saved=stored=await load();if(!current(ticket)||operation)return undefined;
      if(writesOf()===seen&&(saved.revision!==revision||saved.session?.refreshToken!==session?.refreshToken)){session=undefined;revision=saved.revision;}
      if(writesOf()===seen&&!saved.session){notice=normNotice(saved.notice);optedIn=!!notice&&notice.enrolled!==false;emitRead(notice?.state??'disconnected');return undefined;}
    }catch{if(current(ticket)){session=undefined;emitRead('storage-unavailable');}return undefined;}
    const actualRef=storage.currentRef?storage.currentRef(stored):stored.enrollmentRef;
    if(expected!==undefined&&actualRef!==expected)return undefined;
    const matches=()=>expected===undefined||session?.enrollmentRef===expected;
    if(session?.token&&matches()&&session.expiresAtMs-now()>5*60000)return session.token;
    await refresh();return session?.token&&matches()&&session.expiresAtMs>now()?session.token:undefined;
  }
  const unsubscribe=storage?.subscribe?.(changed=>{
    // A write keeps its revision, so this revision can still bring a session to a tab without one.
    if((changed===revision&&session)||!running)return;
    const wasBusy=!!operation;
    halt();
    if(wasBusy||published.view.connected)emit('checking',null);
    void refresh();
  });
  return Object.freeze({endpoint,...(exposeGameId?{gameId}:{}),
    status:trackCorrelation?()=>published.view.feedbackCorrelationVersion!==1||(session?.token&&session.expiresAtMs>now())
      ?published.view:Object.freeze({...published.view,feedbackCorrelationVersion:null}):statusReader(published),
    subscribe:statusSubscription(published,listeners,safeSubscribe),
    async start(){
      if(disposed||!supported)return published.view;
      if(running){if(inflight)await inflight;return published.view;}
      running=true;events?.addEventListener('online',online);emit('checking',null);
      const ticket=generation;
      if(onStartBeforeRefresh){
        const stopStart=await onStartBeforeRefresh({current:()=>current(ticket),setNotice:n=>{notice=n;},emit});
        if(stopStart||!current(ticket))return published.view;
      }
      await refresh();return published.view;
    },
    stop(){running=false;events?.removeEventListener('online',online);halt();emit(supported?(notice?.state??(optedIn?'stopped':'disconnected')):'unsupported-origin',null);},
    ...(exposeRefresh?{refresh}:{}),
    async connect(invitation){
      if(disposed||!supported||!token(invitation)||operation)return false;
      // Explicit redemption. Transient failures (timeouts, 5xx) are retried with the SAME attempt id,
      // which the service treats idempotently for 15 min, so a slow cold start cannot burn the invite.
      halt();onResetBlocked();running=true;events?.addEventListener('online',online);const ticket=generation;operation='connect';emit('connecting',null);
      try{
        const old=await storage.readForConnect();if(!current(ticket))return false;
        optedIn=!!old.session||!!old.notice&&old.notice.enrolled!==false;
        const next=await storage.reset(old.revision,{state:'connection-uncertain',expiresAt:null,enrolled:optedIn},optedIn?old.enrollmentRef:null);
        if(!current(ticket))return false;
        if(next===null)throw fault('stale');revision=next;
        if(!lastAttempt||lastAttempt.invitation!==invitation||now()-lastAttempt.at>14*60000)lastAttempt={invitation,attemptId:attemptId(),at:now()};
        const attempt=lastAttempt;
        let value;
        for(let n=0;;n++){
          try{value=await request('redeem',{invitation,gameId,buildSha,scopeVersion:2,attemptId:attempt.attemptId},ticket);break;}
          catch(e){if(e?.kind!=='transient'||n>=2||!current(ticket))throw e;await retryDelay(n?5000:2000);if(!current(ticket))throw fault('stale');}
        }
        invitation=undefined;
        const accepted=await accept(value,ticket,{redeemed:true});
        // A successful response may already have spent the invite. Keep its identity
        // until validation and persistence succeed, without clearing a newer attempt.
        if(accepted&&current(ticket)&&lastAttempt===attempt)lastAttempt=undefined;
        return accepted;
      }catch(e){
        if(current(ticket)){
          session=undefined;notice=e?.reason?{state:RESPONSE_REJECTED,reason:e.reason,expiresAt:null,enrolled:optedIn}:
            {state:e?.kind==='denied'?'access-required':'connection-uncertain',expiresAt:null,enrolled:optedIn};
          try{const next=await storage.reset(revision,notice);if(current(ticket)&&next!==null)revision=next;}catch{}
          if(current(ticket))emit(e?.kind?notice.state:'storage-unavailable',null);
        }
        return false;
      }finally{invitation=undefined;if(ticket===generation)operation=undefined;}
    },
    getToken:()=>tokenFor(),
    getTokenFor:ref=>typeof ref==='string'?tokenFor(ref):Promise.resolve(undefined),
    onEnrollmentChange:enrollmentSubscription(changeHooks),
    ...(trackCorrelation?{async getFeedbackAuthorization(ref){
      const tok=await tokenFor(ref);
      if(!tok||session?.token!==tok||session.expiresAtMs<=now())return undefined;
      return Object.freeze({token:tok,feedbackCorrelationVersion:session.feedbackCorrelationVersion===1?1:null});
    }}:{}),
    // Local enrollment identity for binding queued and prepared reports. active: a live session
    // exists now, so delivery and release are possible. A ref without active is an expired or
    // revoked enrollment. Reads storage; rejects when storage is unavailable.
    async enrollmentState(){
      if(!supported)return Object.freeze({enrollmentRef:null,active:false});
      if(onBeforeEnrollmentState)await onBeforeEnrollmentState();
      for(let attempt=0;attempt<4;attempt++){
        const ticket=generation,op=operation,seen=writesOf(),rev=revision;
        const saved=await load();
        if(generation===ticket&&operation===op&&writesOf()===seen&&revision===rev){
          return Object.freeze({enrollmentRef:saved.enrollmentRef??null,
            active:!!saved.session&&!operation&&!isBlocked()&&Date.parse(saved.session.expiresAt)>now()});
        }
      }
      throw Object.assign(new Error('Enrollment state unavailable'),{code:'storage-unavailable'});
    },
    async disconnect(){
      if(disposed||!supported)return {forgotten:false,revoked:false};
      lastAttempt=undefined;halt();onResetBlocked();running=true;const ticket=generation;operation='disconnect';emit('disconnecting',null);
      try{
        const old=await storage.readForDisconnect();if(!current(ticket))return {forgotten:false,revoked:false};
        const next=await storage.reset(old.revision,null,null);
        if(!current(ticket))return {forgotten:false,revoked:false};
        if(next===null){
          if(disconnectConflict==='adopt')await adoptStored(ticket,{clearOp:true});
          else emit('storage-unavailable',null);
          return {forgotten:false,revoked:false};
        }
        revision=next;notice=null;optedIn=false;await enrollmentChanged(null);emit('disconnected',null);
        if(!old.session)return {forgotten:true,revoked:null};
        try{const result=await request('disconnect',{refreshToken:old.session.refreshToken},ticket);
          return {forgotten:true,revoked:result?.v===1&&result.disconnected===true};
        }catch{return {forgotten:true,revoked:false};}
      }catch{if(current(ticket))emit('storage-unavailable',null);return {forgotten:false,revoked:false};}
      finally{if(ticket===generation)operation=undefined;}
    },
    dispose(){running=false;disposed=true;lastAttempt=undefined;events?.removeEventListener('online',online);halt();unsubscribe?.();storage?.close?.();listeners.clear();changeHooks.clear();},
  });
}

export function createPlaytestAccess(options){
  const {accessTimeoutMs=ACCESS_TIMEOUT_MS,retryDelay,gameId,buildSha=null,endpoint=FEEDBACK_ENDPOINT,
  origin=globalThis.location?.origin,store,legacyBuildSha,indexedDB=globalThis.indexedDB,fetchImpl=fetch,now=()=>Date.now(),
  setTimer=setTimeout,clearTimer=clearTimeout,events=globalThis.window,onChange}=options??{};
  if(endpoint!==FEEDBACK_ENDPOINT||typeof gameId!=='string'||!/^[a-z0-9-]{1,60}$/.test(gameId)||
    (buildSha!==null&&(typeof buildSha!=='string'||!/^[a-f0-9]{7,40}$/.test(buildSha))))throw Error('Invalid playtest scope');
  const supported=supportedPlaytestOrigin(origin);
  const backing=supported?(store??createEnrollmentStore({endpoint,gameId,now,indexedDB})):null;
  let legacySelection=false,importing,imported=false;
  // A fresh store only, so it can't undo a connect or Disconnect. Shared by whichever asks first.
  const importLegacy=()=>importing??=migrateLegacyEnrollment({endpoint,gameId,store:backing,indexedDB,buildSha:legacyBuildSha}).finally(()=>{importing=undefined;});
  const storage=backing?{
    async load(){
      const saved=await backing.read();
      if(saved?.revision==null)throw Object.assign(Error('Enrollment state unavailable'),{code:'storage-unavailable'});
      if(saved.enrollmentRef||!(saved.session||(saved.notice&&saved.notice.enrolled!==false))||!backing.ensureEnrollmentRef)return saved;
      const ref=await backing.ensureEnrollmentRef(saved.revision,crypto.randomUUID());
      return ref?{...saved,enrollmentRef:ref}:saved;
    },
    readForConnect:()=>backing.read(),
    readForDisconnect:()=>backing.read(),
    async write(session,rev,ref,redeemed){return {ok:await backing.write(session,rev,redeemed&&ref?{enrollmentRef:ref}:{})};},
    reset:(expectedRevision,notice)=>backing.reset(notice?{expectedRevision,notice}:{expectedRevision}),
    subscribe:fn=>backing.subscribe(fn),
    close:()=>backing.close(),
  }:null;
  return createAccessEngine({endpoint,gameId,buildSha,accessTimeoutMs,retryDelay,fetchImpl,now,setTimer,clearTimer,onChange,
    supported,requestInit:{credentials:'omit',cache:'no-store'},events,fenceTimeoutMs:FENCE_WAIT_MS,quietReadEmit:true,
    isBlocked:()=>legacySelection,onResetBlocked:()=>{legacySelection=false;},
    onStartBeforeRefresh:!store?async({current,setNotice,emit})=>{
      try{
        const migration=await importLegacy();imported=true;
        if(!current())return true;
        if(migration.state==='selection-required'){legacySelection=true;setNotice({state:'migration-required',expiresAt:null});emit('migration-required');return true;}
      }catch{if(current())emit('storage-unavailable');return true;}
      return false;
    }:null,
    onBeforeEnrollmentState:!store?async()=>{if(!imported){await importLegacy();imported=true;}}:null,
    storage});
}
