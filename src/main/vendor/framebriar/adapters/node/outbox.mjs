// Durable local feedback queue for Node/Electron. Capacity matches the browser outbox: ten
// reports / 32 MiB of PNG bytes. Each report is committed by one directory rename and is
// immutable afterwards (report.json + media.png); only state.json (retry bookkeeping) changes.
// Nothing expires: a matching delivery receipt or an explicit clear() removes a report, and
// disconnecting access never purges the queue.
import {mkdir,readdir,readFile,stat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DAY,LIMITS,normalizeReport} from '../../src/protocol.mjs';
import {redactSaved} from '../browser/queue.mjs';
import {unsubscribeHandle} from '../browser/feedback-runtime.mjs';
import {UNBOUND,ENROLLMENT_STATES,heldToken,heldTokens,backoffFor,retryDelayFor,validAck,createStatusPublisher,runHeldAction} from '../browser/durable-feedback.mjs';
import {createFileLock,durableFiles,LOCK_LIMITS} from './files.mjs';
import {cloneReviewedReport} from '../browser/submit-feedback.mjs';
import {sendReport,sha256,isPng} from './transport.mjs';
import {unrefTimer,validEndpoint} from './access.mjs';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const terminal=new Set(['conflict','invalid-input','invalid-media','permanent']);
const retryable=new Set(['access-required','quota','network','invalid-ack','unavailable','correlation-unsupported']);
const REF=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const releaseTokenFor=(ref,held)=>heldToken('framebriar-release-v1',ref,held.map(x=>x.id));
const clearTokenFor=(ref,held)=>heldToken('framebriar-clear-v1',ref,held.map(x=>x.id));
const storageError=(code,message)=>Object.assign(Error(message),{code});
const UNREADABLE_FIRST_MS=5000,UNREADABLE_MAX_MS=60000;
// Saved unsubscribe handles retain the listener sets. Keep their defaults outside the outbox.
const ignore=()=>{};
function receiptSubscription(listeners){
  return {
    onReceipt(fn){listeners.add(fn);return unsubscribeHandle(listeners,fn);},
  }.onReceipt;
}

export function createOutbox(options={}){
  const {dir,access,appId=access?.gameId,gameId=appId,endpoint=access?.endpoint,fetchImpl=(...a)=>fetch(...a),send=sendReport,now=()=>Date.now(),setTimer=unrefTimer,clearTimer=clearTimeout,random=Math.random,
  isOnline=()=>true,onReceipt=ignore,onChange=ignore,lock:lockOptions,files=durableFiles}=options??{};
  if(typeof dir!=='string'||!dir||!validEndpoint(endpoint)||typeof gameId!=='string'||!/^[a-z0-9-]{1,60}$/.test(gameId)||typeof access?.enrollmentState!=='function'||typeof access.getTokenFor!=='function')throw Error('Invalid outbox configuration');
  const {writeFileDurable,renameDurable,removeTree,removeDir}=files;
  const reportsDir=join(dir,'reports'),lock=createFileLock(join(dir,'outbox.lock'),lockOptions);
  let running=false,timer,inflight,controller,clearing=false,generation=0,prepared;
  const listeners=new Set([onChange]),receiptListeners=new Set([onReceipt]);
  const unsaved=new Map(),withUnsaved=x=>{const patch=unsaved.get(x.id);return patch?{...x,...patch}:x;};
  const delivered=new Map();
  // Exact-byte caches for on-disk JSON validation: skip re-running JSON.parse / normalizeReport /
  // regex checks when raw bytes on disk are unchanged. Pruned on every all() and removeRow().
  const reportCache=new Map(),stateCache=new Map(),bindingCache=new Map();
  const heldIn=(rows,ref)=>rows.filter(x=>!delivered.has(x.id)&&isHeld(x,ref));
  let unreadableWait=UNREADABLE_FIRST_MS;
  const safeReceipt=ack=>{for(const fn of receiptListeners)try{fn(ack);}catch{/* host callbacks cannot alter delivery */}};
  const receipt=ack=>safeReceipt(Object.freeze({id:ack.id,gameId,status:ack.status}));

  function ready(){
    prepared??=(async()=>{
      await mkdir(reportsDir,{recursive:true,mode:0o700});
      const staleMs=lockOptions?.limits?.staleMs??LOCK_LIMITS.staleMs;
      const dead=path=>stat(path).then(x=>Date.now()-x.mtimeMs>staleMs,()=>false);
      for(const base of [dir,reportsDir])for(const name of await readdir(base)){
        if(name.startsWith('.trash-')||(name.startsWith('.staging-')&&await dead(join(base,name))))await removeDir(join(base,name)).catch(()=>{});
      }
    })().catch(e=>{prepared=undefined;throw e;});
    return prepared;
  }
  async function readItem(id){
    const base=join(reportsDir,id);
    const [rawReport,mediaStat,s,binding]=await Promise.all([
      readFile(join(base,'report.json'),'utf8').catch(()=>null),
      stat(join(base,'media.png')).catch(()=>null),
      readState(id),
      readBindingInfo(id),
    ]);
    let report,queuedAt=0,invalid=false,bytes=mediaStat?mediaStat.size:0;
    if(rawReport===null){invalid=true;reportCache.delete(id);}
    else{
      const cached=reportCache.get(id);
      if(cached&&cached.raw===rawReport){({report,queuedAt,invalid}=cached);}
      else{
        try{
          const saved=JSON.parse(rawReport);
          report=normalizeReport(saved.report);queuedAt=Number.isFinite(saved.queuedAt)?saved.queuedAt:0;
          // report.json stays as committed; delivery uses the re-redacted copy above.
          if(report.id!==id||(rawReport!==JSON.stringify({v:1,report,queuedAt})&&JSON.stringify(report)!==JSON.stringify(redactSaved(saved.report))))invalid=true;
        }catch{invalid=true;}
        reportCache.set(id,{raw:rawReport,report,queuedAt,invalid});
      }
    }
    if(report&&(report.media===null?bytes!==0:bytes!==report.media.bytes))invalid=true;
    let state={attempts:0,nextAttemptAt:0};
    if(s)state={attempts:Number.isInteger(s.attempts)?Math.max(0,Math.min(32,s.attempts)):0,nextAttemptAt:Number.isFinite(s.nextAttemptAt)&&s.nextAttemptAt<=8.64e15?s.nextAttemptAt:0,
      ...(terminal.has(s.code)||retryable.has(s.code)?{code:terminal.has(s.code)?'permanent':s.code}:{}),...(s.held===true?{held:true}:{})};
    if(invalid||report.gameId!==gameId)state={...state,code:'permanent'};
    else if(!s)state={...state,held:true,unreadable:true};
    else if(binding.unreadable)state={...state,unreadable:true};
    return {id,report,queuedAt,bytes,enrollmentRef:binding.ref,...state};
  }
  async function readState(id){
    let raw;
    try{raw=await readFile(join(reportsDir,id,'state.json'),'utf8');}catch(e){stateCache.delete(id);return e?.code==='ENOENT'?{}:null;}
    const cached=stateCache.get(id);
    if(cached&&cached.raw===raw)return cached.value;
    let value=null;
    try{const s=JSON.parse(raw);if(s!==null&&typeof s==='object'&&!Array.isArray(s)&&(s.held===undefined||typeof s.held==='boolean'))value=s;}catch{}
    if(Buffer.byteLength(raw,'utf8')<=4096)stateCache.set(id,{raw,value});
    return value;
  }
  async function readBindingInfo(id){
    let raw;
    try{raw=await readFile(join(reportsDir,id,'binding.json'),'utf8');}
    catch(e){bindingCache.delete(id);return e?.code==='ENOENT'?{ref:undefined,unreadable:false}:{ref:UNBOUND,unreadable:true};}
    const cached=bindingCache.get(id);
    if(cached&&cached.raw===raw)return cached.info;
    let info={ref:UNBOUND,unreadable:true};
    try{
      const ref=JSON.parse(raw)?.enrollmentRef;
      if(typeof ref==='string'&&(REF.test(ref)||ref===UNBOUND))info={ref,unreadable:false};
    }catch{}
    if(Buffer.byteLength(raw,'utf8')<=4096)bindingCache.set(id,{raw,info});
    return info;
  }
  const readBinding=async id=>(await readBindingInfo(id)).ref;
  const fenceAbsent=async id=>{const s=await readState(id);return !!s&&s.held!==true;};
  const writeBinding=(id,ref,base=join(reportsDir,id))=>writeFileDurable(join(base,'binding.json'),JSON.stringify({enrollmentRef:ref}));
  const enrollmentNow=async()=>{try{return await access.enrollmentState();}catch{return null;}};
  const isHeld=(x,ref)=>!!x.report&&(x.held===true||(x.code!=='permanent'&&x.enrollmentRef!==ref));
  async function settle(given,locked=false,reread=false,out=null){
    if(!given)return null;
    const needed=(x,state)=>x.report&&(x.enrollmentRef===undefined||(!x.unreadable&&x.held!==true&&isHeld(x,state.enrollmentRef)));
    if(!locked){
      const rows=await all();
      if(!rows.some(x=>needed(x,given))){if(out)out.enrollment=given;return rows;}
    }
    const work=async()=>{
      const state=reread?await enrollmentNow():given;
      if(out)out.enrollment=state;
      if(!state)return null;
      const legacyRef=state.active&&state.enrollmentRef?state.enrollmentRef:UNBOUND;
      const rows=await all();
      for(const x of rows){
        if(!needed(x,state))continue;
        try{
          if(x.enrollmentRef===undefined){await writeBinding(x.id,legacyRef);x.enrollmentRef=legacyRef;}
          if(!x.unreadable&&x.held!==true&&isHeld(x,state.enrollmentRef)){
            await writeFileDurable(join(reportsDir,x.id,'state.json'),JSON.stringify({attempts:x.attempts||0,nextAttemptAt:0,code:'permanent',held:true}));
            x.code='permanent';x.held=true;x.nextAttemptAt=0;
          }
        }catch{/* retried on the next pass; an unfenced held report still isn't sent by this code */}
      }
      return rows;
    };
    return await (locked?work():lock.run(work)).catch(()=>{if(out)out.enrollment=null;return null;});
  }
  async function all(){
    await ready();
    const ids=(await readdir(reportsDir)).filter(n=>UUID.test(n));
    if(reportCache.size||stateCache.size||bindingCache.size){
      const live=new Set(ids);
      for(const k of reportCache.keys())if(!live.has(k))reportCache.delete(k);
      for(const k of stateCache.keys())if(!live.has(k))stateCache.delete(k);
      for(const k of bindingCache.keys())if(!live.has(k))bindingCache.delete(k);
    }
    const rows=await Promise.all(ids.map(readItem));
    return rows.sort((a,b)=>a.queuedAt-b.queuedAt||a.id.localeCompare(b.id));
  }
  const pub=createStatusPublisher({
    initial:Object.freeze({state:'checking',items:0,bytes:0,maxItems:LIMITS.queueItems,maxBytes:LIMITS.queueBytes,blocked:0,correlationWaiting:0,heldForEnrollment:0,heldBytes:0,heldUnreadable:0,heldUnreadableBytes:0,releaseToken:null,clearToken:null,retention:'until-delivered-or-cleared'}),
    listeners,safeSubscribe:true,
    async readView(prev,snapshot){
      try{
        const initial=await enrollmentNow(),settledState={enrollment:initial};
        const settled=await settle(initial,false,true,settledState);
        const enrollment=settled?settledState.enrollment:(initial?settledState.enrollment:null);
        const rows=settled??await all(),ref=enrollment?.enrollmentRef??null;
        const corrOk=access?.status?.().feedbackCorrelationVersion===1;
        let bytes=0,blocked=0,correlationWaiting=0,heldBytes=0,heldUnreadable=0,heldUnreadableBytes=0;
        const heldIds=enrollment?[]:null;
        for(let i=0;i<rows.length;i++){
          const x=rows[i],isDelivered=delivered.has(x.id);
          bytes+=x.bytes;
          const patch=unsaved.get(x.id);
          const effCode=patch&&Object.hasOwn(patch,'code')?patch.code:x.code;
          const effHeld=patch&&Object.hasOwn(patch,'held')?patch.held:x.held;
          if(effCode==='permanent'&&effHeld!==true)blocked++;
          const rowHeld=heldIds!==null&&!isDelivered&&isHeld(x,ref);
          if(rowHeld){
            heldIds.push(x.id);heldBytes+=x.bytes;
            if(x.unreadable===true){heldUnreadable++;heldUnreadableBytes+=x.bytes;}
          }else if(heldIds!==null&&!corrOk&&x.report?.incident&&!isDelivered&&effCode!=='permanent'){
            correlationWaiting++;
          }
        }
        const [releaseToken,clearToken]=await heldTokens(ref,heldIds,enrollment?.active);
        if(snapshot)snapshot.result={rows,enrollment};
        return Object.freeze({state:'available',items:rows.length,bytes,
          maxItems:LIMITS.queueItems,maxBytes:LIMITS.queueBytes,blocked,
          correlationWaiting:heldIds!==null?correlationWaiting:prev.correlationWaiting,
          heldForEnrollment:heldIds!==null?heldIds.length:prev.heldForEnrollment,
          heldBytes:heldIds!==null?heldBytes:prev.heldBytes,
          heldUnreadable:heldIds!==null?heldUnreadable:prev.heldUnreadable,
          heldUnreadableBytes:heldIds!==null?heldUnreadableBytes:prev.heldUnreadableBytes,
          releaseToken,clearToken,retention:'until-delivered-or-cleared'});
      }catch{return Object.freeze({...prev,state:'storage-unavailable'});}
    },
  });
  const {status,subscribe,changed,statusSoon}=pub;
  const defer=(id,state)=>lock.run(async()=>{
    try{await stat(join(reportsDir,id));}catch{return;}
    await writeFileDurable(join(reportsDir,id,'state.json'),JSON.stringify(state));
  });
  const deferred=(id,state)=>defer(id,state).then(()=>{unsaved.delete(id);},()=>{unsaved.set(id,state);});
  const removeRow=async id=>{
    try{await removeTree(join(reportsDir,id),dir);}
    catch(e){if(await stat(join(reportsDir,id)).then(()=>true,x=>x?.code!=='ENOENT'))throw e;}
    const ack=delivered.get(id);
    unsaved.delete(id);delivered.delete(id);reportCache.delete(id);stateCache.delete(id);bindingCache.delete(id);
    if(ack)receipt(ack);
  };
  const remove=id=>lock.run(()=>removeRow(id));

  async function schedule(){
    clearTimer(timer);timer=undefined;if(!running)return;
    try{
      await enrollmentNow();
      const {enrollment,rows}=await pub.scheduleSnapshot(enrollmentNow,all);
      if(!running)return;
      let hasUnreadable=false,minAttempt=Infinity;
      for(let i=0;i<rows.length;i++){
        const x=rows[i],patch=unsaved.get(x.id);
        const effCode=patch&&Object.hasOwn(patch,'code')?patch.code:x.code;
        const effUnreadable=patch&&Object.hasOwn(patch,'unreadable')?patch.unreadable:x.unreadable;
        if(effUnreadable)hasUnreadable=true;
        const effItem=patch?{...x,...patch}:x;
        if(delivered.has(x.id)||(effCode!=='permanent'&&(!enrollment||!isHeld(effItem,enrollment.enrollmentRef)))){
          const nextAt=Math.min(effItem.nextAttemptAt||0,now()+DAY);
          if(nextAt<minAttempt)minAttempt=nextAt;
        }
      }
      let look=Infinity;
      if(hasUnreadable){look=unreadableWait;unreadableWait=Math.min(UNREADABLE_MAX_MS,unreadableWait*2);}
      else unreadableWait=UNREADABLE_FIRST_MS;
      if(minAttempt===Infinity&&look===Infinity)return;
      const due=minAttempt!==Infinity?Math.max(isOnline()?1000:60000,minAttempt-now()):Infinity;
      timer=setTimer(()=>{void wake();},Math.min(due,look));
    }catch{if(running)timer=setTimer(()=>{void wake();},60000);}
  }
  async function drain(ticket){
    if((!isOnline()&&!delivered.size)||typeof endpoint!=='string')return;
    const rows=((await settle(await enrollmentNow(),false,true))??await all()).map(withUnsaved);
    if(delivered.size){
      const rowIds=new Set(rows.map(x=>x.id));
      for(const [id,ack] of [...delivered])if(!rowIds.has(id)){unsaved.delete(id);delivered.delete(id);receipt(ack);}
    }
    for(const item of rows){
      if(!running||ticket!==generation)return;
      const confirmed=delivered.get(item.id);
      // A clock set back after a retry was scheduled must not stall it for more than a day.
      // Save the shortened wait, or it would move forward with the clock on every pass.
      if(!confirmed&&item.held!==true&&item.code!=='permanent'&&item.nextAttemptAt>now()+DAY){
        item.nextAttemptAt=now()+DAY;
        await deferred(item.id,{attempts:item.attempts||0,nextAttemptAt:item.nextAttemptAt,...(item.code?{code:item.code}:{})});
      }
      if((!confirmed&&(item.held===true||item.code==='permanent'))||((item.nextAttemptAt||0)>now()&&
        !(item.code==='correlation-unsupported'&&access?.status?.().feedbackCorrelationVersion===1)))continue;
      if(!confirmed){
        if(!isOnline())continue;
        const enrollment=await enrollmentNow();if(!running||ticket!==generation||!enrollment)return;
        if(!isOnline())continue;
        if(item.enrollmentRef!==enrollment.enrollmentRef)continue;
      }
      const abort=new AbortController();controller=abort;
      const getToken=()=>access.getTokenFor(item.enrollmentRef);
      try{
        let ack=confirmed;
        if(!ack){
          let authorization;
          if(item.report.incident){
            authorization=await access.getFeedbackAuthorization?.(item.enrollmentRef);
            if(!running||ticket!==generation)return;
            if(!isOnline())continue;
            if(authorization?.feedbackCorrelationVersion!==1||typeof authorization.token!=='string')
              throw Object.assign(Error('Incident service support required'),{code:'correlation-unsupported'});
          }
          const png=item.report.media===null?null:await readFile(join(reportsDir,item.id,'media.png'));
          if(!isOnline())continue;
          ack=await send({report:item.report,png,endpoint,getToken,getAuthorization:()=>authorization,fetchImpl,signal:abort.signal});
          if(!running||ticket!==generation)return;
          if(!validAck(ack,item.id,gameId))throw Object.assign(Error(),{code:'invalid-ack'});
          delivered.set(item.id,ack);
        }
        await remove(item.id);
      }catch(e){
        if(!running||ticket!==generation)return;
        if(delivered.has(item.id)){
          const attempts=Math.min(32,(item.attempts||0)+1);
          unsaved.set(item.id,{attempts,nextAttemptAt:now()+backoffFor(attempts,random)});
          continue;
        }
        if((await enrollmentNow())?.enrollmentRef!==item.enrollmentRef)continue;
        const code=typeof e?.code==='string'?e.code:'network';
        if(code==='correlation-unsupported'){
          await deferred(item.id,{attempts:item.attempts||0,code,nextAttemptAt:now()+300000});
          continue;
        }
        const attempts=Math.min(32,(item.attempts||0)+1);
        await deferred(item.id,{attempts,code:terminal.has(code)?'permanent':retryable.has(code)?code:'network',
          nextAttemptAt:terminal.has(code)?0:now()+retryDelayFor(code,attempts,random,e?.retryAfterMs)});
      }finally{if(controller===abort)controller=undefined;}
    }
  }
  function wake(){
    clearTimer(timer);timer=undefined;if(!running)return Promise.resolve();
    if(inflight)return inflight;
    const ticket=generation;
    const work=drain(ticket).catch(()=>{/* persistence failure retains work; never claim delivery */});
    const result=work.finally(async()=>{if(inflight===result)inflight=undefined;await schedule();});
    inflight=result;return result;
  }
  const unhook=access.onEnrollmentChange?.(({enrollmentRef})=>settle({enrollmentRef,active:false}));
  const unsubscribe=access?.subscribe?.(v=>{if(v?.state==='connected'&&running)void wake();if(ENROLLMENT_STATES.includes(v?.state))void changed();});
  function stop(){running=false;generation++;clearTimer(timer);timer=undefined;controller?.abort();controller=undefined;}

  return Object.freeze({dir,gameId,status,subscribe,
    onReceipt:receiptSubscription(receiptListeners),
    list:async()=>{
      const rows=await all(),out=new Array(rows.length);
      for(let i=0;i<rows.length;i++){
        const {id,report,queuedAt,bytes,attempts,nextAttemptAt,code}=withUnsaved(rows[i]);
        out[i]={id,gameId:report?.gameId??null,queuedAt,bytes,attempts,nextAttemptAt:Math.min(nextAttemptAt,now()+DAY),code:code??null};
      }
      return out;
    },
    async enqueue(input){
      const {report,png=null,enrollmentRef}=input??{};
      if(clearing)throw storageError('storage-unavailable','Local storage is being cleared');
      let frozen;
      try{frozen=cloneReviewedReport(report);}catch{throw storageError('invalid-input','Invalid reviewed feedback');}
      if(frozen.gameId!==gameId||(frozen.media===null?png!==null:!(isPng(png)&&png.length===frozen.media.bytes&&frozen.media.type==='image/png'&&png.length<=LIMITS.media)))
        throw storageError('invalid-input','Invalid reviewed feedback');
      if(frozen.media!==null&&frozen.media.sha256!==sha256(png))throw storageError('invalid-input','Reviewed feedback hash mismatch');
      await ready();
      try{
        await lock.run(async()=>{
          const enrollment=await access.enrollmentState();
          if(typeof enrollmentRef!=='string'||enrollmentRef!==enrollment.enrollmentRef)throw storageError('enrollment-changed','The enrollment changed after this report was prepared');
          const ids=(await readdir(reportsDir)).filter(n=>UUID.test(n));
          if(ids.includes(frozen.id)){
            const existing=await readItem(frozen.id);
            // A row reads back normalized once more than it was written, and redaction cut at a length
            // limit can match again on that pass.
            const saved=JSON.stringify(existing.report);
            if(saved!==JSON.stringify(frozen)&&saved!==JSON.stringify(normalizeReport(frozen)))throw storageError('conflict','Local feedback identity conflict');
            return;
          }
          if(ids.length>=LIMITS.queueItems)throw storageError('storage-full','Local feedback storage is full');
          let totalBytes=0;
          if(ids.length){
            const sizes=await Promise.all(ids.map(id=>stat(join(reportsDir,id,'media.png')).then(s=>s.size,()=>0)));
            for(let i=0;i<sizes.length;i++)totalBytes+=sizes[i];
          }
          if(totalBytes+(png?.length??0)>LIMITS.queueBytes)throw storageError('storage-full','Local feedback storage is full');
          const reportJson=JSON.stringify({v:1,report:frozen,queuedAt:now()}),bindingJson=JSON.stringify({enrollmentRef});
          const staging=join(reportsDir,`.staging-${randomUUID()}`);
          await mkdir(staging,{mode:0o700});
          try{
            if(png)await writeFileDurable(join(staging,'media.png'),png,{syncDir:false});
            await writeFileDurable(join(staging,'report.json'),reportJson,{syncDir:false});
            await writeFileDurable(join(staging,'binding.json'),bindingJson);
            await renameDurable(staging,join(reportsDir,frozen.id));
          }catch(e){await removeDir(staging).catch(()=>{});throw e;}
        });
      }catch(e){void changed();throw typeof e?.code==='string'&&['conflict','storage-full','invalid-input','enrollment-changed'].includes(e.code)?e:storageError('storage-unavailable','Local feedback storage is unavailable');}
      void changed();
      if(running)void wake();
      return Object.freeze({id:frozen.id,gameId,status:'saved-local',sent:false});
    },
    async start(){if(clearing)return status();if(!running){running=true;generation++;}const v=await statusSoon();void wake();return v;},
    resume:()=>wake(),
    async flush(){if(inflight)await inflight;},
    stop,
    releaseHeldReports({releaseToken}={}){
      return runHeldAction({
        statusSoon,
        unavailable:()=>({released:0,remaining:status().heldForEnrollment,failed:0,code:'storage-unavailable'}),
        onDone:r=>{if(running&&r.released)void wake();},
        work:()=>lock.run(async()=>{
          const enrollment=await access.enrollmentState();
          const rows=(await settle(enrollment,true))??await all(),ref=enrollment.enrollmentRef,held=heldIn(rows,ref);
          if(!enrollment.active||!ref)return {released:0,remaining:held.length,failed:0,code:'not-enrolled'};
          if(!held.length||releaseToken!==await releaseTokenFor(ref,held))return {released:0,remaining:held.length,failed:0,code:'stale-release'};
          let released=0,failed=0;
          for(const item of held){
            try{
              await writeBinding(item.id,ref);
              await writeFileDurable(join(reportsDir,item.id,'state.json'),JSON.stringify({attempts:item.attempts||0,nextAttemptAt:0}));
              unsaved.delete(item.id);
              released++;
            }catch{
              if(await fenceAbsent(item.id)&&await readBinding(item.id)===ref){unsaved.set(item.id,{attempts:item.attempts||0,code:undefined,nextAttemptAt:0});released++;}
              else failed++;
            }
          }
          return {released,remaining:held.length-released,failed};
        }),
      });
    },
    clearHeldReports({clearToken}={}){
      return runHeldAction({
        statusSoon,
        unavailable:()=>({cleared:0,remaining:status().heldForEnrollment,failed:0,code:'storage-unavailable'}),
        work:()=>lock.run(async()=>{
          const enrollment=await access.enrollmentState();
          const rows=(await settle(enrollment,true))??await all(),ref=enrollment.enrollmentRef,held=heldIn(rows,ref);
          if(!held.length||clearToken!==await clearTokenFor(ref,held))return {cleared:0,remaining:held.length,failed:0,code:'stale-release'};
          let cleared=0,failed=0;
          for(const item of held){try{await removeRow(item.id);cleared++;}catch{failed++;}}
          return {cleared,remaining:held.length-cleared,failed};
        }),
      });
    },
    async clear(){
      stop();clearing=true;
      try{
        await inflight;await ready();let failure;
        await lock.run(async()=>{for(const n of await readdir(reportsDir))if(UUID.test(n))try{await removeRow(n);}catch(e){failure??=e;}});
        const v=await statusSoon();if(failure)throw failure;return v;
      }finally{clearing=false;}
    },
    dispose(){stop();unhook?.();unsubscribe?.();listeners.clear();receiptListeners.clear();},
  });
}
