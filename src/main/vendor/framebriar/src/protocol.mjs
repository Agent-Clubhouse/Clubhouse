// Dependency-free v1 wire contract, shared by browsers and the service.
// Mark whole initializers as pure so browser bundlers can omit unused contracts,
// including the nested freezes, computed limits and compiled patterns.
export const LIMITS = /* @__PURE__ */(()=>Object.freeze({media:8*1024*1024, json:16*1024, notes:2000,
  breadcrumbs:40, dailyReports:20, testerDailyReports:6, dailyBytes:64*1024*1024,
  retainedReports:200, mediaDays:7, contextDays:7, ticketMs:5*60*1000,
  dailyRequests:2000, testerDailyRequests:500, ownerReservedRequests:500, dailyDownloadBytes:64*1024*1024,
  queueItems:10, queueBytes:32*1024*1024, queueDays:null,
  // Authenticated POST /v1/reports body: room to trim an oversize diagnostics field instead of rejecting.
  reportRequest:256*1024}))();
export const MIME = ['image/png','image/jpeg','video/webm','video/mp4'];
export const DAY = 86400000;
// Web Crypto returns an ArrayBuffer. Format its bytes as lowercase wire hex.
export function digestHex(buffer){
  const hex='0123456789abcdef';
  let out='';
  for(const b of new Uint8Array(buffer))out+=hex[b>>4]+hex[b&15];
  return out;
}
const REDACT_PATTERNS=/* @__PURE__ */(()=>{
  // Run the original unquoted headers before the broader assignment rule. Otherwise
  // a new outer key can swallow the label in e.g. passwd=password: Basic value.
  // CHAIN handles nested values in the same pass. A scheme must leave the next
  // header or path intact while masking any credential prefix before it.
  const HEADER=String.raw`\b(?:token|password|secret|api[_-]?key|authorization|cookie)\s*[:=]`;
  // Keys match anywhere in a word, as in refresh_token or clientSecret. Only the final rule takes the bounded
  // prefix too: trying it inside a lookahead exceeds the match limit of some regex engines on long text.
  const PREFIX=String.raw`(?:\b[A-Za-z0-9_-]{0,32})?`;
  const KEYS='token|password|secret|api[_-]?key|authorization|cookie|passwd|invitation';
  const ASSIGNMENT=String.raw`(?:${KEYS}|session[_-]?key)["']?\s*[:=]`;
  const LOCAL=String.raw`(?:\bfile://|[A-Z]:\\|/(?:Users|home|private|var/folders|var/mobile)/)`;
  const NEXT_SECRET=String.raw`(?:\bBearer\s|${ASSIGNMENT}|${LOCAL})`;
  const HEADER_GUARD=String.raw`(?![^\s,;]*?(?:\bBearer\s|${HEADER}|[A-Z]:\\|/(?:Users|home)/))`;
  const SCHEME=String.raw`["']?(?:Bearer|Basic)\s+`;
  // An empty scheme must leave the following header alone. A prefixed key ends the credential instead.
  const CREDENTIAL=String.raw`(?![^\s,;]*?(?:\bBearer\s|\b(?:${KEYS})["']?\s*[:=]|${LOCAL}))(?!${ASSIGNMENT})[^\s,;]+?(?=${ASSIGNMENT}|[\s,;]|$)`;
  // A quoted Bearer ends before a sibling field. Bare tokens can otherwise contain punctuation.
  const QUOTED_BEARER=String.raw`(["'])Bearer\s+[^\s,;"']+\1(?=,\s*\1[^"',\r\n]*\1\s*:)`;
  const CHAIN=String.raw`(?:\bBearer\s+|${ASSIGNMENT}\s+(?:["']?Basic\s+)?)${CREDENTIAL}`;
  const PLAIN=String.raw`(?:[^\s,;]*?${CHAIN}|[^\s,;]+)`;
  const BARE_BEARER=String.raw`\bBearer\s+(?:\S*?${CHAIN}|\S+)`;
  const HEADER_VALUE=new RegExp(String.raw`${QUOTED_BEARER}|${BARE_BEARER}|${HEADER}\s*(?:${SCHEME}${HEADER_GUARD}(?!${NEXT_SECRET})[^\s,;]+?(?=${NEXT_SECRET}|[\s,;]|$)|${PLAIN})`,'gi');
  const SECRET_VALUE=new RegExp(String.raw`${PREFIX}${ASSIGNMENT}\s*(?:${SCHEME}${CREDENTIAL}|${PLAIN})`,'gi');
  return {HEADER_VALUE,SECRET_VALUE};
})();
// A single slash covers file links and every local path prefix.
const REDACT_TRIGGER=/[@:=\\\/]|www\.|Bearer\s|gh[pousr]_|sk-|eyJ/i;
// Callers pass text of any length, so every pattern here must take linear time. This one matches whole runs
// and keeps those without a domain: matching only addresses would rescan a run from each of its dots.
const redactEmails=text=>text.includes('@')?text.replace(/\b[A-Z0-9._%+-]+(@[A-Z0-9.-]+\.[A-Z]{2,}\b)?/gi,(run,domain)=>domain?'[email]':run):text;
// Slice by UTF-16 code units without splitting a surrogate pair; non-positive max returns ''.
function clip(text,max){
  if(max<=0)return '';
  if(text.length<=max)return text;
  const c=text.charCodeAt(max-1);
  const out=text.slice(0,c>=0xd800&&c<=0xdbff&&(text.charCodeAt(max)&0xfc00)===0xdc00?max-1:max);
  // As in the standalone telemetry adapter, slice a small copy so a stored
  // breadcrumb or note doesn't keep a large source string alive in V8.
  return text.length>=65536&&out.length<=4096?(' '+out).slice(1):out;
}
export function redact(value, max=300) {
  const text=String(value??'');
  if(!REDACT_TRIGGER.test(text))return clip(text,max);
  const {HEADER_VALUE,SECRET_VALUE}=REDACT_PATTERNS;
  // Most game labels with punctuation only need the assignment and bearer check.
  if(!/@|:\/\/|www\.|gh[pousr]_|sk-|eyJ|:\\|\/(?:Users|home|private|var\/folders|var\/mobile)\//i.test(text))
    return clip(text.replace(HEADER_VALUE,'[redacted]').replace(SECRET_VALUE,'[redacted]'),max);
  return clip(redactEmails(text.replace(/\b(?:https?:\/\/|www\.)\S+/gi,'[url]'))
    .replace(HEADER_VALUE,'[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]{20,})\b/g,'[credential]')
    .replace(/(?:\bfile:\/\/|\/(?:private|var\/folders|var\/mobile)\/)\S+/gi,'[path]')
    .replace(/(?:[A-Z]:\\|\/(?:Users|home)\/)\S+/g,'[path]')
    .replace(SECRET_VALUE,'[redacted]'),max);
}
export class Fault extends Error { constructor(status,message){super(message);this.status=status;} }
export function check(test,message,status=400){if(!test)throw new Fault(status,message);}
function str(v,max,pattern){check(typeof v==='string'&&v.length>0&&v.length<=max&&(!pattern||pattern.test(v)),'Invalid report field');return v;}
const ZERO_SPAN='0000000000000000',ZERO_TRACE='00000000000000000000000000000000';
// V1 match and incident IDs require lowercase. Report IDs preserve case until v2 canonicalization.
const lowerUuidV4=v=>str(v,36,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const uuidV4=v=>str(v,36,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const traceId=v=>str(v,32,/^[0-9a-f]{32}$/);
const spanId=v=>str(v,16,/^[0-9a-f]{16}$/);
const gameId=v=>str(v,60,/^[a-z0-9-]+$/);
const buildSha=v=>str(v,40,/^[a-f0-9]{7,40}$/);
const correlationKey=v=>str(v,64,/^[a-zA-Z0-9_-]+$/);
const mediaHash=v=>str(v,64,/^[a-f0-9]{64}$/);
// References into an independently configured telemetry backend, never telemetry payloads.
// Rebuild in fixed order so wire key order cannot change an immutable report fingerprint.
function incidentTime(value){
  str(value,24,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);
  const ms=Date.parse(value),canonical=value.slice(0,19)+'.'+(value.slice(19,-1).replace(/^\./,'')||'0').padEnd(3,'0')+'Z';
  check(Number.isFinite(ms)&&new Date(ms).toISOString()===canonical,'Invalid incident timestamp');
  return value;
}
export function normalizeIncident(x){
  check(x&&typeof x==='object'&&!Array.isArray(x)&&x.version===1,'Unsupported incident version');
  const out={version:1,id:lowerUuidV4(x.id),capturedAt:incidentTime(x.capturedAt),
    windowStart:incidentTime(x.windowStart),windowEnd:incidentTime(x.windowEnd),
    availability:str(x.availability,14,/^(recorded|unavailable|collection_off)$/),phoneInstanceId:lowerUuidV4(x.phoneInstanceId)};
  const start=Date.parse(out.windowStart),end=Date.parse(out.windowEnd),at=Date.parse(out.capturedAt);
  check(start<=end&&end===at&&end-start<=300000,'Invalid incident window');
  for(const key of ['hostInstanceIds','connectionIds']){
    check(Array.isArray(x[key])&&x[key].length<=4,'Invalid incident identifiers');
    out[key]=x[key].map(lowerUuidV4);
  }
  check(Array.isArray(x.traces)&&x.traces.length<=8,'Invalid incident traces');
  out.traces=x.traces.map(t=>{
    check(t&&typeof t==='object'&&!Array.isArray(t),'Invalid incident trace');
    const ref={traceId:traceId(t.traceId),spanId:spanId(t.spanId)};
    check(ref.traceId!==ZERO_TRACE&&ref.spanId!==ZERO_SPAN,'Invalid incident trace');
    return ref;
  });
  check(out.availability==='recorded'?out.traces.length>0:out.traces.length===0,'Invalid incident availability');
  if(x.backendRef!=null)out.backendRef=lowerUuidV4(x.backendRef);
  checkJsonSize(out,4096,'Incident too large');
  return out;
}
// Report diagnostics v1 (docs/feedback-diagnostics-v1.md): the single source of the schema, limits and
// closed attribute allowlist for the server, browser and Node. Swift mirrors DIAGNOSTICS_CONTRACT;
// tests/fixtures/report-diagnostics-v1.json keeps them from drifting.
export const DIAGNOSTICS_LIMITS=/* @__PURE__ */(()=>Object.freeze({totalBytes:64*1024,entries:500,stringBytes:4*1024,attrsPerEntry:32}))();
const DIAG_FAILURES=['timeout','tls','dns','refused','closed','oversize','overflow','busy','storage','auth','protocol','cancelled','server','offline','unknown'];
export const DIAGNOSTICS_CONTRACT=/* @__PURE__ */(()=>Object.freeze({v:1,limits:DIAGNOSTICS_LIMITS,tokenPattern:'^[A-Za-z0-9_.:+-]{1,64}$',
  states:Object.freeze(['attached','none','left_out','unavailable']),levels:Object.freeze(['debug','info','warn','error']),
  deliveryResults:Object.freeze(['ok','none',...DIAG_FAILURES]),
  reasons:Object.freeze({none:Object.freeze(['empty','no-provider']),unavailable:Object.freeze(['provider-failed','invalid'])}),
  serverReasons:Object.freeze({unavailable:Object.freeze(['storage-failed'])}),
  attrs:Object.freeze({
    numbers:Object.freeze(['attempt','backoffMs','snapshotBytes','webSocketMessageLimitBytes','transportFrameLimitBytes','durationMs','count','bytes','responseBytes','requestBytes','connectMs','tlsMs','firstByteMs']),
    integerRanges:Object.freeze({statusCode:Object.freeze([100,599]),closeCode:Object.freeze([1000,4999]),exitCode:Object.freeze([0,255])}),
    enums:Object.freeze({failure:Object.freeze(DIAG_FAILURES),link:Object.freeze(['mtls','bearer','unknown'])}),
    tokens:Object.freeze(['operation']),
    // From a closed enum in the client's code, never user or path data; the server enforces only the shape.
    shortTokens:Object.freeze(['fromState','toState','reason','provider','driver']),shortTokenPattern:'^[a-z0-9][a-z0-9_.-]{0,31}$',
    ids:Object.freeze({connectionId:'uuid',attemptId:'uuid',traceId:'trace',spanId:'span'}),
    // Pseudonyms keyed per run: lowercase only, so unlike ids they are never case-normalized.
    refs:Object.freeze(['peerRef','agentRef']),refPattern:'^[0-9a-f]{16}$',
  })}))();
const DIAG_PATTERNS=/* @__PURE__ */(()=>({
  token:new RegExp(DIAGNOSTICS_CONTRACT.tokenPattern),
  shortToken:new RegExp(DIAGNOSTICS_CONTRACT.attrs.shortTokenPattern),
  ref:new RegExp(DIAGNOSTICS_CONTRACT.attrs.refPattern),
}))();
const REPORT_TIME=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const DIAG_TIME=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const DIAG_UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIAG_IDS={uuid:v=>DIAG_UUID.test(v),trace:v=>/^[0-9a-f]{32}$/i.test(v)||DIAG_UUID.test(v),span:v=>/^[0-9a-f]{16}$/i.test(v)};
const encoder=new TextEncoder();
// A check-only import (such as replay) need not retain the UTF-8 fallback.
const hasNativeByteLength=!!globalThis.Buffer?.byteLength;
const utf8=hasNativeByteLength?text=>Buffer.byteLength(text):text=>/[^\x00-\x7f]/.test(text)?encoder.encode(text).length:text.length;
function checkJsonSize(value,limit,message){
  const text=JSON.stringify(value);
  // Even the worst case needs only three UTF-8 bytes per UTF-16 code unit.
  if(text?.length*3<=limit)return;
  check(utf8(text)<=limit,message,413);
}
const digits=n=>n<10?1:n<100?2:n<1000?3:n<10000?4:String(n).length;
const diagObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const diagCount=v=>Number.isSafeInteger(v)&&v>=0?v:0;
const MONTH_DAYS=[0,31,28,31,30,31,30,31,31,30,31,30,31];
// Both timestamp patterns guarantee ASCII digits at these positions.
const twoDigits=(v,i)=>(v.charCodeAt(i)-48)*10+(v.charCodeAt(i+1)-48);
// Check the written calendar fields before Date.parse can roll them over or apply the offset.
function timestampMs(v,format){
  if(typeof v!=='string'||!format.test(v))return NaN;
  const y=twoDigits(v,0)*100+twoDigits(v,2),m=twoDigits(v,5),d=twoDigits(v,8);
  const h=twoDigits(v,11),n=twoDigits(v,14),s=twoDigits(v,17);
  if(m<1||m>12||d<1||h>23||n>59||s>59)return NaN;
  const max=m===2&&((y&3)===0&&(y%100!==0||y%400===0))?29:MONTH_DAYS[m];
  return d<=max?Date.parse(v):NaN;
}
const diagTimeMs=v=>timestampMs(v,DIAG_TIME);
function reportTime(v){
  check(typeof v==='string'&&v.length<=30&&Number.isFinite(timestampMs(v,REPORT_TIME)),'Invalid timestamp');
  return v;
}
// A malformed token is undefined; a well-formed one that redact() would rewrite becomes `redacted`.
const diagToken=v=>typeof v==='string'&&DIAG_PATTERNS.token.test(v)?(redact(v,64)===v?v:'redacted'):undefined;
// Index the frozen field groups once, on the first report with attributes.
let diagFields;
// undefined drops the attribute (counted in droppedAttrs).
function diagAttr(key,value){
  const {numbers,integerRanges,ids,enums,tokens,shortTokens,refs}=DIAGNOSTICS_CONTRACT.attrs;
  if(!diagFields){
    const fields=new Map();
    for(const group of [numbers,integerRanges,enums,tokens,shortTokens,refs,ids]){
      for(const name of Array.isArray(group)?group:Object.keys(group))fields.set(name,group);
    }
    diagFields=fields;
  }
  const group=diagFields.get(key);
  if(group===numbers)return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined;
  if(group===integerRanges)return Number.isInteger(value)&&value>=integerRanges[key][0]&&value<=integerRanges[key][1]?value:undefined;
  if(group===enums)return enums[key].includes(value)?value:'unknown';
  if(group===tokens)return diagToken(value);
  if(group===shortTokens)return typeof value==='string'&&DIAG_PATTERNS.shortToken.test(value)?diagToken(value):undefined;
  if(group===refs)return typeof value==='string'&&DIAG_PATTERNS.ref.test(value)?value:undefined;
  if(group===ids)return typeof value==='string'&&DIAG_IDS[ids[key]](value)?value.toLowerCase():undefined;
}
function diagEntry(raw,count){
  if(!diagObject(raw)||!DIAGNOSTICS_CONTRACT.levels.includes(raw.level))return;
  const ms=diagTimeMs(raw.at);
  if(!Number.isFinite(ms))return;
  const ns=diagToken(raw.ns),event=diagToken(raw.event);
  if(!ns||!event)return;
  const entry={at:raw.at,level:raw.level,ns,event};
  if(raw.attrs===undefined)return {entry,ms};
  if(!diagObject(raw.attrs)){count(1);return {entry,ms};}
  const attrs={};let kept=0;
  for(const [key,value] of Object.entries(raw.attrs)){
    const clean=kept<DIAGNOSTICS_LIMITS.attrsPerEntry?diagAttr(key,value):undefined;
    if(clean===undefined)count(1);else{attrs[key]=clean;kept++;}
  }
  if(kept)entry.attrs=attrs;
  return {entry,ms};
}
function diagResult(state,{reason,window={},entries=[],bytes=entries.length?utf8(JSON.stringify(entries)):0,lines=entries.length,dropped=0,droppedAttrs=0,delivery}){
  return {v:1,state,...(reason?{reason}:{}),...window,lines,bytes,dropped,droppedAttrs,entries,...(delivery?{delivery}:{})};
}
function shapeDiagnostics(raw,maxBytes,maxEntries){
  const invalid=(extra={})=>diagResult('unavailable',{reason:'invalid',...extra});
  if(!diagObject(raw)||raw.v!==1||!DIAGNOSTICS_CONTRACT.states.includes(raw.state))return invalid();
  const start=raw.windowStart,end=raw.windowEnd,startMs=diagTimeMs(start),endMs=diagTimeMs(end);
  const window=Number.isFinite(startMs)&&Number.isFinite(endMs)&&startMs<=endMs?{windowStart:start,windowEnd:end}:{};
  const delivery=diagObject(raw.delivery)&&Number.isSafeInteger(raw.delivery.queued)&&raw.delivery.queued>=0?
    {queued:raw.delivery.queued,lastResult:DIAGNOSTICS_CONTRACT.deliveryResults.includes(raw.delivery.lastResult)?raw.delivery.lastResult:'unknown'}:undefined;
  let dropped=diagCount(raw.dropped),droppedAttrs=diagCount(raw.droppedAttrs);
  const closed=DIAGNOSTICS_CONTRACT.reasons[raw.state];
  // Never keep entries outside `attached`; left_out is the user's explicit choice, so no delivery either.
  if(raw.state==='left_out')return diagResult('left_out',{window});
  if(raw.state==='none')return diagResult('none',{reason:closed.includes(raw.reason)?raw.reason:'empty',window,dropped,droppedAttrs,delivery});
  if(raw.state==='unavailable')return diagResult('unavailable',{reason:closed.includes(raw.reason)?raw.reason:'provider-failed',window,dropped,droppedAttrs,delivery});
  if(!Array.isArray(raw.entries)||!window.windowStart)return invalid({dropped,droppedAttrs});
  const valid=[],countDropped=n=>{droppedAttrs+=n;};
  let ordered=true;
  for(const item of raw.entries){
    const parsed=diagEntry(item,countDropped);
    if(!parsed){dropped++;continue;}
    if(valid.length&&parsed.ms<valid[valid.length-1].ms)ordered=false;
    valid.push(parsed);
  }
  if(!valid.length)return invalid({window,dropped,droppedAttrs});
  // Oldest first, so trimming to fit always removes the oldest. Stable, so a second pass changes nothing.
  if(!ordered)valid.sort((a,b)=>a.ms-b.ms);
  const keptStart=Math.max(0,valid.length-maxEntries);
  dropped+=keptStart;
  const entries=(keptStart?valid.slice(keptStart):valid).map(x=>x.entry);
  // Envelope byte length minus the three placeholder '0' digits (lines, bytes, dropped) and empty '[]'.
  const base=utf8(JSON.stringify(diagResult('attached',{window,lines:0,bytes:0,dropped:0,droppedAttrs,delivery})))-5;
  // Grow the newest suffix until it no longer fits. Each entry costs more than
  // the one digit we could save on the dropped count. The first byte is '[',
  // then each entry contributes its JSON and either a comma or the closing ']'.
  let first=entries.length,bytes=1;
  for(let i=entries.length-1;i>=0;i--){
    const next=bytes+utf8(JSON.stringify(entries[i]))+1,lines=entries.length-i;
    const total=base+digits(lines)+digits(next)+digits(dropped+i)+next;
    if(!(total<=maxBytes))break;
    bytes=next;first=i;
  }
  dropped+=first;
  if(first===entries.length)return invalid({window,dropped,droppedAttrs});
  return diagResult('attached',{window,entries:first?entries.slice(first):entries,bytes,dropped,droppedAttrs,delivery});
}
// Graceful by contract: bad input degrades to `unavailable`/`invalid`, never a thrown rejection.
// Idempotent: normalizing a normalized value is byte-identical, so a durable outbox can re-check it.
export function normalizeDiagnostics(raw,{maxBytes=DIAGNOSTICS_LIMITS.totalBytes,maxEntries=DIAGNOSTICS_LIMITS.entries}={}){
  try{return shapeDiagnostics(raw,Math.min(maxBytes,DIAGNOSTICS_LIMITS.totalBytes),Math.min(maxEntries,DIAGNOSTICS_LIMITS.entries));}
  catch{return diagResult('unavailable',{reason:'invalid'});}
}
// Call once when the composer opens; the result is frozen across offline retries. The provider is
// synchronous with no I/O and returns entries, or {entries,dropped,droppedAttrs,windowStart,windowEnd,delivery}.
export function captureDiagnostics({provider,include=true,now=()=>Date.now(),windowMs=30*60000,maxBytes,maxEntries}={}){
  const at=now(),window={windowStart:new Date(at-windowMs).toISOString(),windowEnd:new Date(at).toISOString()};
  const shape=value=>normalizeDiagnostics({v:1,...window,...value},{maxBytes,maxEntries});
  if(!include)return shape({state:'left_out'});
  if(typeof provider!=='function')return shape({state:'none',reason:'no-provider'});
  let value;
  try{value=provider();}catch{return shape({state:'unavailable',reason:'provider-failed'});}
  if(value==null)return shape({state:'none',reason:'empty'});
  if(typeof value.then==='function'||typeof value!=='object')return shape({state:'unavailable',reason:'provider-failed'});
  const fields=Array.isArray(value)?{entries:value}:value;
  if(!Array.isArray(fields.entries)||fields.entries.length)return shape({state:'attached',...fields});
  return shape({state:'none',reason:'empty',...fields,entries:[]});
}
// The user's opt-out wins over an earlier capture: keep only the window, never the entries.
export function leaveOutDiagnostics(diagnostics){
  return normalizeDiagnostics({v:1,state:'left_out',windowStart:diagnostics?.windowStart,windowEnd:diagnostics?.windowEnd});
}
export function normalizeReport(x) {
  check(x&&x.v===1,'Unsupported report version');
  const media=x.media;
  check(media===null||(media&&MIME.includes(media.type)&&Number.isSafeInteger(media.bytes)&&media.bytes>0&&media.bytes<=LIMITS.media),'Invalid media');
  if(media!==null)mediaHash(media.sha256);
  check(Array.isArray(x.breadcrumbs)&&x.breadcrumbs.length<=LIMITS.breadcrumbs,'Invalid breadcrumbs');
  const out={v:1,id:uuidV4(x.id),
    gameId:gameId(x.gameId),buildSha:x.buildSha==null?null:buildSha(x.buildSha),
    scene:redact(str(x.scene,120),120),sessionId:correlationKey(x.sessionId),
    seed:x.seed==null?null:redact(str(String(x.seed),80),80),platform:redact(str(x.platform,80),80),
    input:str(x.input,20,/^(mouse|keyboard|touch|gamepad|mixed|unknown)$/),
    capturedAt:reportTime(x.capturedAt),notes:redact(x.notes,LIMITS.notes),
    breadcrumbs:x.breadcrumbs.map(b=>{
      check(b&&typeof b==='object'&&['error','performance','event'].includes(b.kind)&&
        Number.isFinite(b.atMs)&&b.atMs>=0,'Invalid breadcrumb');
      const crumb={kind:b.kind,atMs:Math.round(b.atMs),code:redact(b.code,100)};
      // Integers need no rounding, and scaling very large ones can overflow.
      if(Number.isFinite(b.value))crumb.value=Number.isInteger(b.value)?b.value:Math.round(b.value*100)/100;
      return crumb;
    }),media:media===null?null:{type:media.type,bytes:media.bytes,sha256:media.sha256}};
  check(media!==null||out.notes.trim().length>0,'Text-only feedback requires notes');
  if(x.callCorrelationId)out.callCorrelationId=correlationKey(x.callCorrelationId);
  // Correlation with telemetry (docs/correlation.md): active trace/span at feedback open.
  if(x.traceId!=null||x.spanId!=null){out.traceId=traceId(x.traceId);out.spanId=spanId(x.spanId);}
  if(x.appVersion!=null)out.appVersion=str(x.appVersion,40,/^[A-Za-z0-9._+-]+$/);
  // Multiplayer match (SDK 0.5.0): the UUID shared by every seat's telemetry, feedback and replay.
  if(x.matchId!=null)out.matchId=lowerUuidV4(x.matchId);
  if(x.incident!=null){
    out.incident=normalizeIncident(x.incident);
    check(out.incident.id!==out.id.toLowerCase(),'Incident and report identifiers must differ');
    const first=out.incident.traces[0];
    check(first?out.traceId===first.traceId&&out.spanId===first.spanId:out.traceId==null&&out.spanId==null,'Incident trace references must match report');
  }
  checkJsonSize(out,LIMITS.json,'Report too large');
  // After the size check: diagnostics have their own limit, and a bad field never rejects the report.
  if(x.diagnostics!=null)out.diagnostics=normalizeDiagnostics(x.diagnostics);
  return out;
}
// Public v2 contract: feedback without an invitation, and replays the player explicitly donates.
// Unlike v1, an unexpected field rejects the request instead of being dropped.
export const PUBLIC_LIMITS=/* @__PURE__ */(()=>Object.freeze({requestBytes:16*1024,mediaBytes:2*1024*1024,notes:2000,
  dailyReports:100,ipDailyReports:15,dailyMediaBytes:32*1024*1024,ticketMs:5*60*1000,
  // Counted apart from invited reports. retainedReports leaves LIMITS.retainedReports-120 places only they can use.
  retainedReports:120,weeklyReports:120,burstReports:15,burstWindowMs:5*60*1000,
  replayRequestBytes:256*1024,replayMaxEvents:512,replayEventBytes:16*1024,
  replayDailyDonations:50,replayIpDailyDonations:10,replayDailyBytes:16*1024*1024,
  rateFeedbackIpWindowMs:10*60*1000,rateFeedbackIpMax:5,rateFeedbackGlobalWindowMs:60*1000,rateFeedbackGlobalMax:30,
  rateMediaIpWindowMs:10*60*1000,rateMediaIpMax:10,rateMediaGlobalWindowMs:60*1000,rateMediaGlobalMax:30,
  rateReplayIpWindowMs:10*60*1000,rateReplayIpMax:3,rateReplayGlobalWindowMs:60*1000,rateReplayGlobalMax:15}))();
export const PUBLIC_FEEDBACK_CATEGORIES=/* @__PURE__ */Object.freeze(['bug','balance','ux','performance','crash','other']);
export const PUBLIC_MEDIA_MIME=/* @__PURE__ */Object.freeze(['image/png','image/jpeg']);
export const PUBLIC_REPLAY_OUTCOMES=/* @__PURE__ */Object.freeze(['won','lost','abandoned','completed','other']);
const PUBLIC_FEEDBACK_KEYS=['v','id','gameId','buildSha','category','notes','capturedAt','sessionId','matchId','traceId','media'];
const PUBLIC_MEDIA_KEYS=['type','bytes','sha256'];
const PUBLIC_REPLAY_KEYS=['v','id','gameId','buildSha','userConfirmed','startedAt','endedAt','outcome','sessionId','matchId','traceId','feedbackId','events'];
// Same cap as replayJson() in adapters/browser/replay-protocol.mjs, with the event itself at depth 0.
const PUBLIC_REPLAY_DEPTH=24;
const POLLUTING_KEYS=['__proto__','constructor','prototype'];
// The second prototype step also accepts plain objects from another realm.
function plainObject(v){
  if(!diagObject(v))return false;
  const proto=Object.getPrototypeOf(v);
  return proto===null||Object.getPrototypeOf(proto)===null;
}
const onlyKeys=(x,allowed,message)=>check(Reflect.ownKeys(x).every(key=>allowed.includes(key)),message);
const optional=(v,normalize)=>v==null?null:normalize(v);
const publicUuid=v=>uuidV4(v).toLowerCase();
const publicTrace=v=>str(v,32,/^(?!0{32})[0-9a-f]{32}$/i).toLowerCase();
function publicMedia(media){
  check(plainObject(media),'Invalid media');
  onlyKeys(media,PUBLIC_MEDIA_KEYS,'Invalid media');
  check(PUBLIC_MEDIA_MIME.includes(media.type)&&Number.isSafeInteger(media.bytes)&&media.bytes>0&&
    media.bytes<=PUBLIC_LIMITS.mediaBytes,'Invalid media');
  return {type:media.type,bytes:media.bytes,sha256:mediaHash(media.sha256)};
}
export function normalizePublicFeedback(x){
  check(plainObject(x)&&x.v===2,'Unsupported feedback version');
  onlyKeys(x,PUBLIC_FEEDBACK_KEYS,'Unexpected feedback field');
  check(PUBLIC_FEEDBACK_CATEGORIES.includes(x.category),'Invalid feedback category');
  check(x.notes==null||typeof x.notes==='string','Invalid feedback notes');
  const out={v:2,id:publicUuid(x.id),gameId:gameId(x.gameId),buildSha:optional(x.buildSha,buildSha),
    category:x.category,capturedAt:reportTime(x.capturedAt),sessionId:optional(x.sessionId,correlationKey),
    matchId:optional(x.matchId,publicUuid),traceId:optional(x.traceId,publicTrace),
    notes:redact(x.notes??'',PUBLIC_LIMITS.notes),media:optional(x.media,publicMedia)};
  check(out.media!==null||out.notes.trim().length>0,'Text-only feedback requires notes');
  checkJsonSize(out,PUBLIC_LIMITS.requestBytes,'Feedback too large');
  return out;
}
const validReplayKeys=value=>!POLLUTING_KEYS.some(key=>Object.hasOwn(value,key));
// JSON.parse gives us dense arrays. Check depth before descending (at most 25 frames)
// and visit siblings in reverse to preserve the previous stack's first error.
function checkReplayTree(value,depth){
  const array=Array.isArray(value);
  if(!array)check(validReplayKeys(value),'Invalid replay event');
  const children=array?value:Object.values(value);
  check(depth<PUBLIC_REPLAY_DEPTH||children.length===0,'Replay nesting too deep');
  for(let i=children.length-1;i>=0;i--){
    const child=children[i];
    if(child!==null&&typeof child==='object')checkReplayTree(child,depth+1);
  }
}
// Copies each event through JSON, so what was measured and checked is exactly what is returned.
function publicReplayEvent(event){
  const invalid='Invalid replay event';
  check(plainObject(event),invalid);
  // Checked before copying: a polluting key can hold a value that JSON would omit.
  check(validReplayKeys(event),invalid);
  let text;
  try{text=JSON.stringify(event);}catch{}
  check(typeof text==='string',invalid);
  const bytes=utf8(text);
  check(bytes<=PUBLIC_LIMITS.replayEventBytes,'Replay event too large',413);
  const copy=JSON.parse(text);
  check(diagObject(copy),invalid);
  checkReplayTree(copy,0);
  return {copy,bytes};
}
export function normalizeDonatedReplay(x){
  check(plainObject(x)&&x.v===2,'Unsupported replay donation version');
  onlyKeys(x,PUBLIC_REPLAY_KEYS,'Unexpected replay donation field');
  check(x.userConfirmed===true,'Explicit user confirmation required');
  const out={v:2,id:publicUuid(x.id),gameId:gameId(x.gameId),buildSha:optional(x.buildSha,buildSha),userConfirmed:true,
    startedAt:reportTime(x.startedAt),endedAt:reportTime(x.endedAt),outcome:x.outcome??null,
    sessionId:optional(x.sessionId,correlationKey),matchId:optional(x.matchId,publicUuid),traceId:optional(x.traceId,publicTrace),
    feedbackId:optional(x.feedbackId,publicUuid),events:[]};
  check(Date.parse(out.startedAt)<=Date.parse(out.endedAt),'Invalid replay window');
  check(out.outcome===null||PUBLIC_REPLAY_OUTCOMES.includes(out.outcome),'Invalid replay outcome');
  check(Array.isArray(x.events)&&x.events.length>=1&&x.events.length<=PUBLIC_LIMITS.replayMaxEvents,'Invalid replay events');
  // Add up sizes as we go, so an oversize donation stops early. Each event after the first adds a comma.
  let total=utf8(JSON.stringify(out))-1;
  for(let i=0;i<x.events.length;i++){
    const {copy,bytes}=publicReplayEvent(x.events[i]);
    total+=bytes+1;
    check(total<=PUBLIC_LIMITS.replayRequestBytes,'Replay donation too large',413);
    out.events.push(copy);
  }
  return out;
}
