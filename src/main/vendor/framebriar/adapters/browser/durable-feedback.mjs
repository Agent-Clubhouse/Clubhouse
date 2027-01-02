import {DAY,LIMITS,leaveOutDiagnostics,digestHex} from '../../src/protocol.mjs';
import {unsubscribeHandle} from './feedback-runtime.mjs';
import {migrateLegacyOutbox} from './migration.mjs';
import {OfflineQueue} from './queue.mjs';
import {cloneReviewedReport,sendPreparedFeedback} from './submit-feedback.mjs';

// Report diagnostics: call captureDiagnostics() when the composer opens and put the result on the
// capture context as `diagnostics` (docs/feedback-diagnostics-v1.md).
export {captureDiagnostics,leaveOutDiagnostics,normalizeDiagnostics,DIAGNOSTICS_LIMITS,DIAGNOSTICS_CONTRACT} from '../../src/protocol.mjs';
const digest=async blob=>digestHex(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()));
const cancelled=()=>Object.assign(new DOMException('Local save cancelled','AbortError'),{stage:'pre-commit'});
const terminal=new Set(['conflict','invalid-input','invalid-endpoint','invalid-media','permanent']);
const retryableCodes=new Set(['access-required','quota','network','invalid-ack','unavailable']);
export const UNBOUND='unbound';
export const STATUS_WAIT_MS=1000;
export const ENROLLMENT_STATES=Object.freeze(['connected','disconnected','expired','access-required','connection-uncertain','enrollment-response-rejected']);
const ENROLLMENT_STATE_SET=new Set(ENROLLMENT_STATES);
const ACCESS_RETRY_MS=30000;
const textEncoder=new TextEncoder();
const ignoreResult=()=>{};
async function heldTokenSorted(label,ref,sortedIds){
  let payload=`${label??''}\n${ref??''}`;
  for(let i=0;i<sortedIds.length;i++)payload+=`\n${sortedIds[i]??''}`;
  return digestHex(await crypto.subtle.digest('SHA-256',textEncoder.encode(payload)));
}
// Changes with the current enrollment or the set of held reports; can't be reversed to the ref.
export const heldToken=(label,ref,ids)=>heldTokenSorted(label,ref,ids.length>1?ids.slice().sort():ids);
export async function heldTokens(ref,ids,active){
  if(!ids?.length)return [null,null];
  const sorted=ids.length>1?ids.slice().sort():ids;
  if(active)return Promise.all([
    heldTokenSorted('framebriar-release-v1',ref,sorted),
    heldTokenSorted('framebriar-clear-v1',ref,sorted),
  ]);
  return [null,await heldTokenSorted('framebriar-clear-v1',ref,sorted)];
}
export const backoffFor=(attempts,random)=>Math.min(300000,2000*2**Math.min(attempts,8))+Math.floor(random()*1000);
export const retryDelayFor=(code,attempts,random,retryAfterMs=0)=>Math.min(code==='access-required'?300000:Math.max(backoffFor(attempts,random),Number.isFinite(retryAfterMs)?retryAfterMs:0,code==='quota'?60000:0),DAY);
export const validAck=(ack,id,gameId)=>ack?.id===id&&ack.gameId===gameId&&(ack.status==='ready'||ack.status==='processed');
// A saved status reader needs only the current view. A saved subscribe
// method also needs the listener set, but neither needs the queue reader.
function statusReader(current){
  const status=()=>current.view;
  return status;
}
function statusMethods(current,listeners,safeSubscribe){
  return {
    status:statusReader(current),
    subscribe(fn){listeners.add(fn);if(safeSubscribe)try{fn(current.view);}catch{}else fn(current.view);return unsubscribeHandle(listeners,fn);},
  };
}
// Shared coalesced status publisher for browser and Node outboxes.
// Runs overlap, and one can read older state yet finish later. Only the latest started publishes.
// An earlier run waits for that one and resolves with its view. statusSoon bounds committed calls.
export function createStatusPublisher({initial,readView,listeners,safeSubscribe=false,waitMs=STATUS_WAIT_MS}){
  const current={view:initial};
  let runs=0,latest;
  function changed(snapshot){
    const run=++runs;
    if(snapshot)snapshot.run=run;
    return latest=(async()=>{
      const next=await readView(current.view,snapshot);
      if(run!==runs){if(snapshot)snapshot.result=undefined;return latest;}
      current.view=next;
      for(const fn of listeners)try{fn(current.view);}catch{}
      return current.view;
    })();
  }
  function statusSoon(snapshot){
    const run=changed(snapshot);let timeout;
    return Promise.race([run,new Promise(r=>{timeout=setTimeout(()=>r(current.view),waitMs);})]).finally(()=>clearTimeout(timeout));
  }
  return {
    ...statusMethods(current,listeners,safeSubscribe),
    // Share this pass's settled rows only with its scheduler, never with subscribers.
    // A stalled, failed or superseded status read (including during listeners) falls back to a fresh scan.
    async scheduleSnapshot(readEnrollment,readAll){
      const snapshot={};
      await statusSoon(snapshot);
      if(snapshot.result&&snapshot.run===runs)return snapshot.result;
      const readState=typeof readEnrollment==='function'?()=>{
        let timeout;
        return Promise.race([Promise.resolve().then(readEnrollment).catch(()=>null),
          new Promise(r=>{timeout=setTimeout(()=>r(null),waitMs);})]).finally(()=>clearTimeout(timeout));
      }:()=>Promise.resolve(readEnrollment);
      const [rows,enrollment]=await Promise.all([readAll(),readState()]);
      return {enrollment,rows};
    },
    changed,statusSoon,
  };
}
export async function runHeldAction({work,unavailable,statusSoon,onDone}){
  let result;
  try{result=await work();}catch{return Object.freeze(unavailable());}
  await statusSoon();
  onDone?.(result);
  return Object.freeze(result);
}
// A queue can outlive its delivery client. Give it a fresh clock without closing over that client.
function defaultClock(){
  const now=()=>Date.now();
  return now;
}
// The enrollment hook keeps fencing reports after stop. Keep its queue
// and serialized operations independent of delivery, telemetry and the UI.
function enrollmentQueue(gameId,storage,enrollment){
  const matches=r=>r?.gameId===gameId;
  // null when storage can't say; nothing is sent, bound or released on an unknown enrollment.
  const enrollmentNow=async()=>{try{return await enrollment.enrollmentState();}catch{return null;}};
  // A fenced report (held:true) stays held until released, whatever its binding says.
  const fenced=x=>x.held!==undefined&&x.held!==false;
  const isHeld=(x,ref)=>matches(x.report)&&(fenced(x)||(x.code!=='permanent'&&x.enrollmentRef!==ref));
  // Release, held-clear and settling run one at a time, so a second release sees the first's result.
  let tail=Promise.resolve();
  // Only callers need the result. The idle tail must not keep a whole queue read and its media.
  const serial=fn=>{const work=tail.then(fn);tail=work.then(ignoreResult,ignoreResult);return work;};
  const settle=(given,reread=false,out=null)=>given?serial(async()=>{
    const rows=await storage.all();
    const state=reread?await enrollmentNow():given;
    if(out)out.enrollment=state;
    if(!state)return null;
    const legacyRef=state.active&&state.enrollmentRef?state.enrollmentRef:UNBOUND;
    const needed=x=>matches(x.report)&&(x.enrollmentRef===undefined||(x.held===true?x.code!=='permanent':isHeld(x,state.enrollmentRef)));
    let todo=null;
    for(let i=0;i<rows.length;i++)if(needed(rows[i]))(todo??=[]).push(rows[i]);
    if(!todo)return rows;
    for(const row of todo){
      await storage.patch(row.report.id,old=>{
        if(row.held===true)return matches(old.report)&&old.held===true&&old.code!=='permanent'
          ?{...old,code:'permanent',nextAttemptAt:0}:old;
        if(!needed(old))return old;
        const next={...old,enrollmentRef:old.enrollmentRef??legacyRef};
        return next.held!==true&&isHeld(next,state.enrollmentRef)?{...next,code:'permanent',nextAttemptAt:0,held:true}:next;
      }).catch(()=>{/* retried on the next pass; an unfenced held report still isn't sent here */});
    }
    return storage.all();
  }).catch(()=>{if(out)out.enrollment=null;return null;}):Promise.resolve(null);
  const watch=()=>enrollment.onEnrollmentChange?.(({enrollmentRef})=>settle({enrollmentRef,active:false}));
  return {matches,enrollmentNow,fenced,isHeld,serial,settle,watch};
}

// The host must supply SILENT access lookup/refresh, never a credential prompt/redemption.
// start() on page mount resumes durable work. stop() aborts delivery but never purges it.
// enrollment: {enrollmentState(), getTokenFor(ref)}, from createPlaytestAccess or loadFeedbackRuntime.
// Each report is bound to the enrollment it was saved under, and only reports bound to the current
// one are sent. Others are held: never sent, never removed, no retries spent and no token taken,
// until the host calls releaseHeldReports() or a clear (docs/general-feedback-v2.md).
export function createDurableFeedback(options){
  const {gameId,buildSha=null,endpoint,enrollment,
  queue,indexedDB=globalThis.indexedDB,legacyBuildShas,now=defaultClock(),setTimer=setTimeout,clearTimer=clearTimeout,random=Math.random,
  onChange,events=globalThis.window,isOnline=()=>globalThis.navigator?.onLine!==false,
  send=sendPreparedFeedback,onReceipt=()=>{},telemetry}=options??{};
  if(typeof endpoint!=='string'||!URL.canParse(endpoint))throw Error('Invalid durable feedback configuration');
  const url=new URL(endpoint);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||
    typeof gameId!=='string'||!/^[a-z0-9-]{1,60}$/.test(gameId)||(buildSha!==null&&(typeof buildSha!=='string'||!/^[a-f0-9]{7,40}$/.test(buildSha)))||
    typeof enrollment?.enrollmentState!=='function'||typeof enrollment.getTokenFor!=='function')throw Error('Invalid durable feedback configuration');
  const base=url.href.replace(/\/$/,'');
  // Stable game/service scope. Each immutable report retains its original build provenance.
  const scope=`outbox-v2-${encodeURIComponent(base)}-${gameId}`;
  const storage=queue??new OfflineQueue(scope,{now,indexedDB});
  let running=false,timer,inflight,controller,migrating,migrationAbort,clearing=false,generation=0,migration={state:'not-checked'},accessRetry=false,lastAccessRetry=-Infinity;
  let subscription;
  const {matches,enrollmentNow,fenced,isHeld,serial,settle,watch}=enrollmentQueue(gameId,storage,enrollment);
  // No retry waits more than a day, even if the device clock was set back after it was scheduled.
  const retryAt=x=>Number.isFinite(x.nextAttemptAt)&&x.nextAttemptAt<=8.64e15?Math.min(x.nextAttemptAt,now()+DAY):0;
  const releaseTokenFor=(ref,held)=>heldToken('framebriar-release-v1',ref,held.map(x=>x.report.id));
  const safeReceipt=ack=>{try{onReceipt(ack);}catch{/* Host callbacks cannot alter delivery. */}};
  async function schedule(){
    clearTimer(timer);timer=undefined;if(!running)return;
    try{
      await enrollmentNow();
      const {enrollment:state,rows}=await pub.scheduleSnapshot(enrollmentNow,()=>storage.all());
      if(!running||!rows.length)return;
      let at=Infinity;
      for(let i=0;i<rows.length;i++){
        const x=rows[i];
        if(x.code==='permanent'||(state&&isHeld(x,state.enrollmentRef)))continue;
        const t=accessRetry&&x.code==='access-required'?lastAccessRetry+ACCESS_RETRY_MS:retryAt(x);
        if(t<at)at=t;
      }
      if(at===Infinity)return;
      timer=setTimer(()=>{void wake();},Math.max(isOnline()?1000:60000,at-now()));
    }catch{if(running)timer=setTimer(()=>{void wake();},60000);}
  }
  async function drain(ticket){
    if(!isOnline())return;
    const settled=await settle(await enrollmentNow(),true);
    if(!running||ticket!==generation||!isOnline())return;
    const rows=settled??await storage.all();
    const retryAccess=accessRetry&&now()-lastAccessRetry>=ACCESS_RETRY_MS;
    if(retryAccess){accessRetry=false;lastAccessRetry=now();}
    for(const item of rows){
      if(!running||ticket!==generation||!isOnline())return;
      if(!matches(item.report)){
        await storage.defer(item.report.id,{attempts:item.attempts||0,code:'permanent',nextAttemptAt:0});
        continue; // A scoped store must never authorize another game.
      }
      // Save the shortened wait, or it would move forward with the clock on every pass.
      const due=retryAt(item);
      if(due>0&&due<item.nextAttemptAt&&!fenced(item)&&item.code!=='permanent')
        await storage.defer(item.report.id,{attempts:item.attempts||0,code:item.code,nextAttemptAt:due}).catch(()=>{});
      if(fenced(item)||item.code==='permanent'||(retryAt(item)>now()&&!(retryAccess&&item.code==='access-required')))continue;
      const state=await enrollmentNow();if(!running||ticket!==generation||!isOnline()||!state)return;
      if(item.enrollmentRef!==state.enrollmentRef)continue;
      const abort=new AbortController();controller=abort;
      try{
        const ack=await send({report:item.report,media:item.blob,endpoint:base,getToken:()=>enrollment.getTokenFor(item.enrollmentRef),signal:abort.signal});
        if(!running||ticket!==generation)return;
        if(!validAck(ack,item.report.id,gameId))throw Object.assign(Error(),{code:'invalid-ack'});
        await storage.remove(item.report.id);safeReceipt(Object.freeze({id:ack.id,gameId,status:ack.status}));
      }catch(e){
        if(!running||ticket!==generation)return;
        if((await enrollmentNow())?.enrollmentRef!==item.enrollmentRef)continue;
        const attempts=Number.isInteger(item.attempts)?Math.max(1,Math.min(32,item.attempts+1)):1,code=typeof e?.code==='string'?e.code:'network';
        await storage.defer(item.report.id,{attempts,code:terminal.has(code)?'permanent':
          retryableCodes.has(code)?code:'network',
          nextAttemptAt:terminal.has(code)?0:now()+retryDelayFor(code,attempts,random,e?.retryAfterMs)});
      }finally{if(controller===abort)controller=undefined;}
    }
  }
  function wake(){
    clearTimer(timer);timer=undefined;if(!running)return Promise.resolve();
    if(inflight)return inflight;
    const ticket=generation;
    const work=drain(ticket).catch(()=>{/* Persistence failure retains work; never claim delivery. */});
    const result=work.finally(async()=>{if(inflight===result)inflight=undefined;await schedule();});
    inflight=result;return result;
  }
  const accessBack=()=>{accessRetry=true;void wake();};
  const online=accessBack;
  const listeners=new Set();
  if(onChange!==undefined)listeners.add(onChange);
  const pub=createStatusPublisher({
    initial:Object.freeze({items:0,bytes:0,maxItems:LIMITS.queueItems,maxBytes:LIMITS.queueBytes,retention:'until-delivered-or-cleared',state:'checking',heldForEnrollment:0,heldBytes:0,releaseToken:null,clearToken:null}),
    listeners,
    async readView(prev,snapshot){try{
      const initial=await enrollmentNow(),settledState={enrollment:initial};
      const settled=await settle(initial,true,settledState);
      const state=settled?settledState.enrollment:(initial?settledState.enrollment:null);
      const rows=settled??await storage.all(),ref=state?.enrollmentRef??null;
      let bytes=0,blocked=0,heldBytes=0;
      const heldIds=state?[]:null;
      for(let i=0;i<rows.length;i++){
        const x=rows[i],sz=x.blob?.size??0;
        bytes+=sz;
        if(x.code==='permanent'&&x.held!==true)blocked++;
        if(heldIds&&isHeld(x,ref)){heldIds.push(x.report.id);heldBytes+=sz;}
      }
      const [releaseToken,clearToken]=await heldTokens(ref,heldIds,state?.active);
      if(snapshot)snapshot.result={rows,enrollment:state};
      return Object.freeze({items:rows.length,bytes,maxItems:LIMITS.queueItems,maxBytes:LIMITS.queueBytes,retention:'until-delivered-or-cleared',blocked,state:'available',migration,
        heldForEnrollment:heldIds?heldIds.length:prev.heldForEnrollment,heldBytes:heldIds?heldBytes:prev.heldBytes,
        releaseToken,clearToken});}catch{return Object.freeze({...prev,state:'storage-unavailable'});}},
  });
  const {status,subscribe,changed,statusSoon}=pub;
  function stop(){running=false;generation++;subscription?.();subscription=undefined;clearTimer(timer);timer=undefined;events?.removeEventListener('online',online);controller?.abort();controller=undefined;migrationAbort?.abort();}
  watch();
  return Object.freeze({
    status,subscribe,
    // Discards everything, held or not.
    async clear(){stop();clearing=true;try{await migrating?.catch(()=>{});await inflight;await serial(()=>storage.clear());return await statusSoon();}finally{clearing=false;}},
    storage,
    releaseHeldReports({releaseToken}={}){
      return runHeldAction({
        statusSoon,
        unavailable:()=>({released:0,remaining:status().heldForEnrollment,failed:0,code:'storage-unavailable'}),
        onDone:r=>{if(running&&r.released)void wake();},
        work:()=>serial(async()=>{
          const state=await enrollment.enrollmentState(),ref=state.enrollmentRef;
          const held=(await storage.all()).filter(x=>isHeld(x,ref));
          if(!state.active||!ref)return {released:0,remaining:held.length,failed:0,code:'not-enrolled'};
          if(!held.length||releaseToken!==await releaseTokenFor(ref,held))return {released:0,remaining:held.length,failed:0,code:'stale-release'};
          let released=0,failed=0,gone=0;
          for(const item of held){
            try{
              const found=await storage.patch(item.report.id,({held:_fence,code:_code,...row})=>({...row,enrollmentRef:ref,nextAttemptAt:0}));
              if(found)released++;else gone++;
            }catch{failed++;}
          }
          return {released,remaining:held.length-released-gone,failed};
        }),
      });
    },
    clearHeldReports({clearToken}={}){
      return runHeldAction({
        statusSoon,
        unavailable:()=>({cleared:0,remaining:status().heldForEnrollment,failed:0,code:'storage-unavailable'}),
        work:()=>serial(async()=>{
          const {enrollmentRef:ref}=await enrollment.enrollmentState();
          const heldNow=async()=>(await storage.all()).filter(x=>isHeld(x,ref));
          const stale=remaining=>({cleared:0,remaining,failed:0,code:'stale-release'});
          const held=await heldNow(),ids=held.map(x=>x.report.id);
          if(!ids.length||clearToken!==await heldToken('framebriar-clear-v1',ref,ids))return stale(ids.length);
          return await storage.removeIfSame(ids,x=>isHeld(x,ref))?{cleared:ids.length,remaining:0,failed:0}:stale((await heldNow()).length);
        }),
      });
    },
    async enqueue(input){
      const {report,media,signal,includeDiagnostics=true,enrollmentRef}=input??{};
      if(clearing)throw Object.assign(Error('Local storage is being cleared'),{code:'storage-unavailable',stage:'pre-commit'});
      if(signal?.aborted)throw cancelled();
      let frozen;
      try{frozen=cloneReviewedReport(report);}catch{throw Object.assign(Error('Invalid reviewed feedback'),{code:'invalid-input',stage:'pre-commit'});}
      if(frozen.diagnostics&&!includeDiagnostics)frozen.diagnostics=leaveOutDiagnostics(frozen.diagnostics);
      if(!matches(frozen)||(frozen.media===null?media!==null:!(media instanceof Blob)||media.type!=='image/png'||media.size!==frozen.media.bytes||media.size>LIMITS.media))throw Object.assign(Error('Invalid reviewed feedback'),{code:'invalid-input',stage:'pre-commit'});
      if(frozen.media!==null){
        let hash;
        try{hash=await digest(media);}catch{throw Object.assign(Error('Reviewed feedback media is unavailable'),{code:'storage-unavailable',stage:'pre-commit'});}
        if(frozen.media.sha256!==hash)throw Object.assign(Error('Reviewed feedback hash mismatch'),{code:'invalid-input',stage:'pre-commit'});
      }
      if(signal?.aborted)throw cancelled();
      let state;
      try{state=await enrollment.enrollmentState();}catch{throw Object.assign(Error('Local storage is unavailable'),{code:'storage-unavailable',stage:'pre-commit'});}
      if(typeof enrollmentRef!=='string'||enrollmentRef!==state.enrollmentRef)throw Object.assign(Error('The enrollment changed after this report was prepared'),{code:'enrollment-changed',stage:'pre-commit'});
      if(signal?.aborted)throw cancelled();
      try{await storage.add({report:frozen,blob:media,enrollmentRef},{signal});}catch(error){void changed();throw error;}
      void changed();
      try{void telemetry?.feedbackSubmitted?.({reportId:frozen.id,traceId:frozen.traceId,spanId:frozen.spanId,includeDiagnostics})?.catch?.(()=>{});}catch{/* telemetry never affects feedback */}
      if(running)void wake();
      return Object.freeze({id:frozen.id,gameId,status:'saved-local',sent:false});
    },
    async start(){
      if(clearing)return;if(!running){running=true;generation++;events?.addEventListener('online',online);
        subscription=enrollment.subscribe?.(v=>{if(v?.state==='connected'&&running)accessBack();if(ENROLLMENT_STATE_SET.has(v?.state))void changed();});}
      const ticket=generation;
      if(!queue){
        if(!migrating){const abort=new AbortController();migrationAbort=abort;
          migrating=migrateLegacyOutbox({endpoint:base,gameId,queue:storage,indexedDB,buildShas:legacyBuildShas,signal:abort.signal})
            .then(value=>{migration=value;},()=>{migration={state:'unavailable',sourcePreserved:true};})
            .finally(()=>{migrating=undefined;if(migrationAbort===abort)migrationAbort=undefined;});}
        await migrating;
      }
      if(!running||ticket!==generation)return;return wake();
    },
    resume:wake,
    stop,
  });
}
