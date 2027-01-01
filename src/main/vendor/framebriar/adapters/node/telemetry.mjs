// Enrolled-user telemetry for Node/Electron main processes, sent as OTLP/HTTP JSON through
// the Framebriar gateway (docs/telemetry.md). The export engine is the browser SDK's; this adapter
// adds unref'd timers, uncaught-exception capture, shutdown() and the wait for a feedback marker.
//
// mode 'continuous' (default): batches flush every 60 s / 200 items / 64 KiB.
// mode 'excerpt-only': nothing is sent continuously. Spans and logs only enter the local
// ring; feedbackSubmitted({includeDiagnostics:true}) sends that report's excerpt.
// Memory only: nothing is written to disk and nothing survives a restart.
import {TELEMETRY_LIMITS,scrubTelemetryText,telemetryAttributes,createTelemetryEngine} from '../browser/telemetry.mjs';
import {randomFillSync,randomUUID} from 'node:crypto';
import {unrefTimer} from './access.mjs';

export {TELEMETRY_LIMITS,scrubTelemetryText,telemetryAttributes};
export const NODE_TELEMETRY_SDK_VERSION='0.1.0';
export const EXCERPT_LIMITS=Object.freeze({windowMs:TELEMETRY_LIMITS.ringMs,logs:TELEMETRY_LIMITS.ringLogs,spans:TELEMETRY_LIMITS.ringSpans});
const HEX_POOL_SIZE=4096,hexPool=Buffer.allocUnsafe(HEX_POOL_SIZE);
let hexPoolOff=HEX_POOL_SIZE;
export const randomHex=n=>{
  if(typeof n!=='number')throw new TypeError('The "size" argument must be of type number');
  if(!Number.isInteger(n)||n<=0||n>0x7fffffff)throw new RangeError('The value of "size" is out of range');
  if(n>HEX_POOL_SIZE){const b=Buffer.allocUnsafe(n);for(;;){randomFillSync(b);for(let i=0;i<n;i++)if(b[i]!==0)return b.toString('hex');}}
  for(;;){
    if(hexPoolOff+n>HEX_POOL_SIZE){randomFillSync(hexPool);hexPoolOff=0;}
    const start=hexPoolOff;hexPoolOff+=n;
    for(let i=start;i<start+n;i++)if(hexPool[i]!==0)return hexPool.toString('hex',start,start+n);
  }
};
const REPORT_UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// A saved dispose function needs the engine only until the first call.
function nodeDisposer(stop){
  return function dispose(){const run=stop;stop=null;run?.();};
}

const wallTime=()=>Date.now();
export function createTelemetry(options={}){
  let {access,endpoint=access?.endpoint,appId=access?.gameId,gameId=appId,buildSha=null,sessionId,
  mode='continuous',now=wallTime,fetchImpl=(...a)=>fetch(...a),setTimer=unrefTimer,clearTimer=clearTimeout,
  random=()=>Math.random(),sampleSpan=null,captureErrors=false,processEvents=process,onDiagnostic=()=>{}}=options??{};
  if(!access||typeof access.status!=='function'||typeof access.getToken!=='function')throw Error('Framebriar access controller required');
  if(typeof gameId!=='string'||!/^[a-z0-9-]{1,60}$/.test(gameId))throw Error('Invalid telemetry app');
  const engine=createTelemetryEngine({access,endpoint,gameId,buildSha,sessionId:sessionId??randomUUID(),mode,now,fetchImpl,setTimer,clearTimer,
    random,hex:randomHex,onDiagnostic,sampleSpan,language:'nodejs',scopeName:'framebriar.node',version:NODE_TELEMETRY_SDK_VERSION});
  const {enabled,flush,api}=engine,continuous=mode==='continuous';
  let excerpts=0,disposed=false;

  // Marks the moment and, with consent, sends the last five minutes of this SDK's own already-sanitized
  // spans/logs tagged with the report id (docs/correlation.md), then flushes immediately.
  // Items that already went out continuously are not re-sent; queued ones gain the tags.
  function feedbackSubmitted(input){
    const {reportId,traceId,spanId,includeDiagnostics=true}=input??{};
    // Excerpt-only apps send nothing at all without this report's diagnostics consent.
    if(typeof reportId!=='string'||!REPORT_UUID.test(reportId)||!enabled()||(!continuous&&!includeDiagnostics))return Promise.resolve({marked:false,excerpt:0});
    const {marker,excerpt}=engine.submit({reportId,traceId,spanId,includeDiagnostics});
    if(includeDiagnostics)excerpts++;
    // A server-requested backoff (429/503) still holds; the excerpt then waits in memory.
    return drain(marker).then(sent=>({marked:true,excerpt,sent}));
  }
  // Flush until this marker's own batch has settled. A flush already in flight may have chosen its batch
  // before the marker existed, so wait for it and follow on, still one request at a time. Another caller's
  // follow-on may carry this marker: wait for that too. Stops at any backoff (the timer resumes it) and
  // when disconnect, opt-out or dispose ends the epoch. Resolves to whether the marker was delivered.
  async function drain(item){
    const ticket=engine.epoch();
    do await flush();while(ticket===engine.epoch()&&(item.state==='inflight'?engine.inflight():item.state==='queued'&&!engine.blocked()));
    return item.state==='sent';
  }

  // uncaughtExceptionMonitor observes without changing Node's crash behaviour.
  const onUncaught=(error,origin)=>api.exception(error,{'exception.escaped':true,'error.origin':String(origin??'uncaughtException')});
  if(captureErrors)processEvents?.on?.('uncaughtExceptionMonitor',onUncaught);

  const dispose=nodeDisposer(()=>{
    disposed=true;
    processEvents?.off?.('uncaughtExceptionMonitor',onUncaught);
    processEvents=null;
    engine.dispose();engine.dispose=null;
  });
  return Object.freeze({...api,feedbackSubmitted,dispose,
    get enabled(){return enabled();},
    flush:()=>flush(),
    stats:()=>({...engine.stats(),excerpts}),
    // Call before quit. Within timeoutMs, awaits one flush in continuous mode, and in either mode the
    // drain of a feedback marker that is still queued or in flight.
    async shutdown({timeoutMs=2000}={}){
      if(disposed)return;
      const marker=engine.marker(),pending=['queued','inflight'].includes(marker?.state);
      if(continuous||pending){let t;await Promise.race([pending?drain(marker):flush(),new Promise(r=>{t=unrefTimer(r,timeoutMs);})]).finally(()=>clearTimeout(t));}
      dispose();
    },
  });
}
