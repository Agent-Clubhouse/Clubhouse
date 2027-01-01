// Enrolled-player telemetry (traces, logs, metrics) sent as OTLP/HTTP JSON through the
// Framebriar gateway. Contract: docs/telemetry.md. Zero dependencies, memory only: nothing
// is written to storage and nothing survives a reload. Not enrolled => every call is a no-op.
// Feedback correlation (docs/correlation.md): the shared page session ID, an in-memory ring of
// recent spans and logs, and on submit a `feedback.submitted` marker plus a consented excerpt.
export const TELEMETRY_SDK_VERSION='0.1.0';
// Let standalone helpers use the same defaults without importing the full limits table.
const KEY_CHARS=128,VALUE_CHARS=1024,ARRAY_ITEMS=32,MAX_ATTRIBUTES=32;
const HISTOGRAM_SCALE=8,HISTOGRAM_BUCKETS=160,MAX_RETRY_AFTER_MS=3600000;
// Session and retry helpers are also used on their own. Mark independent
// setup as pure so bundlers can omit the unused parts of this vendored file.
export const TELEMETRY_LIMITS=/* @__PURE__ */(()=>Object.freeze({
  flushMs:60000,flushItems:200,flushBytes:64*1024,bufferBytes:1024*1024,bodyBytes:256*1024,
  keepaliveBytes:60*1024,itemBytes:32*1024,attributes:MAX_ATTRIBUTES,keyChars:KEY_CHARS,valueChars:VALUE_CHARS,arrayItems:ARRAY_ITEMS,
  bodyChars:4096,nameChars:128,events:32,eventAttributes:16,series:100,totalSeries:1000,
  instruments:200,histogramScale:HISTOGRAM_SCALE,histogramBuckets:HISTOGRAM_BUCKETS,maxBackoffMs:600000,minRetryAfterMs:1000,maxRetryAfterMs:MAX_RETRY_AFTER_MS,
  ringMs:5*60000,ringLogs:200,ringSpans:200,consoleRepeatMs:10000,consolePerMinute:60,
}))();
const L=TELEMETRY_LIMITS;
const SEVERITY={trace:1,debug:5,info:9,warn:13,error:17,fatal:21};
const SEVERITY_TEXT={1:'TRACE',5:'DEBUG',9:'INFO',13:'WARN',17:'ERROR',21:'FATAL'};
const BLOCKED_STATES=new Set(['disconnected','unsupported-origin','disconnecting','connecting','telemetry-disabled']);
const KIND={internal:1,server:2,client:3,producer:4,consumer:5};
const SECRET_KEY=/pass(word|phrase)?|secret|token|auth|cookie|session[_-]?key|api[_-]?key|credential|invitation|e-?mail/i;
const EVIDENCE_KEY=/^(?:error\.|exception\.|feedback\.|framebriar\.(?:incident\.id$|report\.id$|match\.id$|correlation\.)|game\.match\.id$)/;
const METRIC_NAME=/^[A-Za-z][A-Za-z0-9_.\-/]{0,127}$/;
const encoder=new TextEncoder();
let utf8Scratch;
// Keep the global lookup separate so session-only bundles can drop the fallback.
const nativeByteLength=globalThis.Buffer?.byteLength;
const utf8Length=nativeByteLength??(text=>{
  if(typeof text!=='string')return encoder.encode(text).length;
  if(!/[^\x00-\x7f]/.test(text))return text.length;
  // Count record-sized strings in scratch. encodeInto stops before a
  // character that won't fit, so read is a safe UTF-16 resume point.
  if(text.length<=L.itemBytes&&typeof encoder.encodeInto==='function'){
    const buf=utf8Scratch??=new Uint8Array(24576);
    let bytes=0;
    for(;;){
      const {read,written}=encoder.encodeInto(text,buf);
      buf.fill(0,0,written);
      if(!read)return bytes+encoder.encode(text).length;
      bytes+=written;
      if(read===text.length)return bytes;
      text=text.slice(read);
    }
  }
  return encoder.encode(text).length;
});
// OTLP timestamps are unsigned 64-bit nanoseconds. Ignore invalid overrides before conversion.
const validTime=ms=>Number.isFinite(ms)&&ms>=0&&ms<2**64/1e6;
const nanos=ms=>{const u=Math.round(ms*1000);return u===0?'0':Math.abs(u)<=9e15?`${u}000`:(BigInt(u)*1000n).toString();};
const HEX=/* @__PURE__ */Array.from({length:256},(_,i)=>i.toString(16).padStart(2,'0'));
const bytesToHex=b=>{let s='';for(let i=0;i<b.length;i++)s+=HEX[b[i]];return s;};
const SCRUB_PATTERNS=/* @__PURE__ */compileScrubPatterns();
function compileScrubPatterns(){
  // Run the original unquoted headers before the broader assignment rule. Otherwise
  // a new outer key can swallow the label in e.g. passwd=password: Basic value.
  // CHAIN handles nested values in the same pass. A scheme must leave the next
  // header or path intact while masking any credential prefix before it.
  const HEADER=String.raw`\b(?:token|password|secret|api[_-]?key|authorization|cookie|passwd|invitation)\s*[:=]`;
  // Keys match anywhere in a word, as in refresh_token or clientSecret. Only the final rule takes the bounded
  // prefix too: trying it inside a lookahead exceeds the match limit of some regex engines on long text.
  const PREFIX=String.raw`(?:\b[A-Za-z0-9_-]{0,32})?`;
  const KEYS='token|password|secret|api[_-]?key|authorization|cookie|passwd|invitation';
  const ASSIGNMENT=String.raw`(?:${KEYS}|session[_-]?key)["']?\s*[:=]`;
  const LOCAL=String.raw`(?:\bfile://|[A-Z]:\\|/(?:Users|home|private|var/folders|var/mobile)/)`;
  const NEXT_SECRET=String.raw`(?:\bBearer\s|${ASSIGNMENT}|${LOCAL})`;
  const HEADER_GUARD=String.raw`(?![^\s,;&]*?(?:\bBearer\s|${HEADER})|\S*?(?:[A-Z]:\\|/(?:Users|home|private|var/folders)/))`;
  const SCHEME=String.raw`["']?(?:Bearer|Basic)\s+`;
  // An empty scheme must leave the following header alone. A prefixed key ends the credential instead.
  const CREDENTIAL=String.raw`(?![^\s,;&]*?(?:\bBearer\s|\b(?:${KEYS})["']?\s*[:=]|${LOCAL}))(?!${ASSIGNMENT})[^\s,;&]+?(?=${ASSIGNMENT}|[\s,;&]|$)`;
  // A quoted Bearer ends before a sibling field. Bare tokens can otherwise contain punctuation.
  const QUOTED_BEARER=String.raw`(["'])Bearer\s+[^\s,;&"']+\1(?=,\s*\1[^"',\r\n]*\1\s*:)`;
  const CHAIN=String.raw`(?:\bBearer\s+|${ASSIGNMENT}\s+(?:["']?Basic\s+)?)${CREDENTIAL}`;
  const PLAIN=String.raw`(?:[^\s,;&]*?${CHAIN}|[^\s,;&]+)`;
  const BARE_BEARER=String.raw`\bBearer\s+(?:\S*?${CHAIN}|\S+)`;
  const HEADER_VALUE=new RegExp(String.raw`${QUOTED_BEARER}|${BARE_BEARER}|${HEADER}\s*(?:${SCHEME}${HEADER_GUARD}(?!${NEXT_SECRET})[^\s,;&]+?(?=${NEXT_SECRET}|[\s,;&]|$)|${PLAIN})`,'gi');
  const SECRET_VALUE=new RegExp(String.raw`${PREFIX}${ASSIGNMENT}\s*(?:${SCHEME}${CREDENTIAL}|${PLAIN})`,'gi');
  return {HEADER_VALUE,SECRET_VALUE};
}
const SCRUB_TRIGGER=/[@:=\\\/]|sk-|eyJ|\b(?:bearer\s|gh[pousr]_)/i;
const FILE_URL_RE=/\bfile:\/\/\S+/gi;
const WEB_URL_RE=/\b((?:https?|wss?):\/\/[^\s?#"'<>]+)([?#][^\s"'<>)]*)?/gi;
const PORT_SUFFIX_RE=/[?#].*?(?=(?::\d+){1,2}$|$)/;
const PREFIXED_CRED_RE=/\b(?:gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]{20,})/g;
// Keep numeric stack locations such as :42:1. Other colons can be part of a path.
const PATH_RE=/(?:\b[A-Za-z]:\\|\/(?:Users|home|private|var\/folders|var\/mobile)\/)(?:[^\s:)]|:(?!\d+(?:[\s:)]|$)))+/gi;
const HAS_SECRET_RE=/[:=]|\bbearer\s/i;
const HAS_PREFIXED_RE=/sk-|eyJ|gh[pousr]_/;
const HAS_PATH_RE=/:\\|\/(?:Users|home|private|var\/folders|var\/mobile)\//i;
const HAS_FILE_RE=/file:\/\//i;
const TOKEN_CHAR=/* @__PURE__ */(()=>{
  const table=new Uint8Array(128);
  for(let c=48;c<=57;c++)table[c]=1;
  for(let c=65;c<=90;c++)table[c]=1;
  for(let c=97;c<=122;c++)table[c]=1;
  table[45]=table[95]=1;
  return table;
})();
const isTokenChar=c=>c<128&&TOKEN_CHAR[c]===1;
function scrubAccessTokens(s){
  const n=s.length;
  if(n<43)return s;
  let out='',last=0,i=0;
  while(i<=n-43){
    if(!isTokenChar(s.charCodeAt(i+42))){i+=43;continue;}
    let start=i+42;
    while(start>last&&isTokenChar(s.charCodeAt(start-1)))start--;
    let end=i+43;
    while(end<n&&isTokenChar(s.charCodeAt(end)))end++;
    if(end-start===43){out+=s.slice(last,start)+'[credential]';last=end;}
    i=end+1;
  }
  return last===0?s:out+s.slice(last);
}
// In V8, a Map key can pin a large source string behind a short span label.
// Property keys avoid that retention. A null prototype keeps every name usable.
let safeKeyCache=/* @__PURE__ */Object.create(null),safeKeyCount=0;
const isSafeKey=key=>{
  if(typeof key!=='string'||!key||key.length>KEY_CHARS)return false;
  let ok=safeKeyCache[key];
  if(ok===undefined){
    ok=!SECRET_KEY.test(key);
    if(safeKeyCount>=512){safeKeyCache=Object.create(null);safeKeyCount=0;}
    safeKeyCache[key]=ok;safeKeyCount++;
  }
  return ok;
};

const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const IMF_DATE=/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE=/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE=/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function parseHttpDateUtc(trimmed,nowMs){
  let year,month,day,hour,minute,second;
  let m=IMF_DATE.exec(trimmed)??RFC850_DATE.exec(trimmed);
  if(m)[,day,month,year,hour,minute,second]=m;
  else if((m=ASCTIME_DATE.exec(trimmed)))[,month,day,hour,minute,second,year]=m;
  else return null;
  const rfc850=year.length===2;
  month=MONTHS.indexOf(month);
  day=+day;year=+year;hour=+hour;minute=+minute;second=+second;
  if(month<0||hour>23||minute>59||second>59||day<1||day>31)return null;
  if(rfc850){
    // RFC 9110 §5.6.7: a 2-digit year more than 50 years in the future maps to the past century.
    const nd=new Date(nowMs),nowYear=nd.getUTCFullYear();
    year=Math.floor(nowYear/100)*100+year;
    const tSec=hour*3600+minute*60+second,nowSec=nd.getUTCHours()*3600+nd.getUTCMinutes()*60+nd.getUTCSeconds();
    const afterNow=month>nd.getUTCMonth()||(month===nd.getUTCMonth()&&(day>nd.getUTCDate()||(day===nd.getUTCDate()&&tSec>nowSec)));
    if(nowYear-year>50)year+=100;
    else if(year-nowYear>50||(year-nowYear===50&&afterNow))year-=100;
  }
  const d=new Date(Date.UTC(year,month,day,hour,minute,second));
  return d.getUTCFullYear()===year&&d.getUTCMonth()===month&&d.getUTCDate()===day&&
    d.getUTCHours()===hour&&d.getUTCMinutes()===minute&&d.getUTCSeconds()===second?d.getTime():null;
}

// Parses RFC 9110 Retry-After (delta-seconds or strict UTC HTTP-date) into bounded ms, or null if absent/invalid.
export function parseRetryAfterMs(raw,nowMs=Date.now(),maxMs=MAX_RETRY_AFTER_MS){
  if(typeof raw!=='string')return null;
  const trimmed=raw.trim();
  if(!trimmed)return null;
  if(/^\d+(?:\.\d+)?$/.test(trimmed)){
    const seconds=Number(trimmed);
    if(!Number.isFinite(seconds)||seconds>=maxMs/1000)return maxMs;
    return Math.round(seconds*1000);
  }
  const at=parseHttpDateUtc(trimmed,nowMs);
  if(at===null)return null;
  return Math.min(maxMs,Math.max(0,at-nowMs));
}

// In V8, keep a short string without retaining the larger string it came from.
const detached=text=>text?(' '+text).slice(1):text;
// Parent IDs can be slices of a large host string. Copy the value at its
// existing read point because a parent getter may change after validation.
const parentId=(value,width)=>typeof value==='string'&&value.length===width?detached(value):value;
// Slice by UTF-16 code units without splitting a surrogate pair; non-positive max returns ''.
// Detach short prefixes sliced from >=64 KiB strings so the ring cannot pin giant source buffers.
function clipUtf16(text,max){
  if(max<=0)return '';
  if(text.length<=max)return text;
  const c=text.charCodeAt(max-1);
  const out=text.slice(0,c>=0xd800&&c<=0xdbff&&(text.charCodeAt(max)&0xfc00)===0xdc00?max-1:max);
  return text.length>=65536&&out.length<=4096?detached(out):out;
}
// As in src/protocol.mjs: matches whole runs, so long text without an address takes linear time.
const EMAIL_RUN_RE=/\b[A-Z0-9._%+-]+(@[A-Z0-9.-]+\.[A-Z]{2,}\b)?/gi;
function scrubEmails(text){
  const at=text.indexOf('@');
  if(at<0||text.indexOf('.',at+1)<0)return text;
  EMAIL_RUN_RE.lastIndex=0;
  let out='',last=0,m;
  while((m=EMAIL_RUN_RE.exec(text))){
    if(m[1]){out+=text.slice(last,m.index)+'[email]';last=EMAIL_RUN_RE.lastIndex;}
  }
  return last===0?text:out+text.slice(last);
}
// Light client-side pass; the gateway redacts again but the SDK must not rely on it. The URL pattern also
// matches URLs with no query, which it leaves alone, so that long ones are scanned once.
export function scrubTelemetryText(value,max=VALUE_CHARS){
  const text=String(value??'');
  if(!SCRUB_TRIGGER.test(text))return clipUtf16(text.length<43?text:scrubAccessTokens(text),max);
  let out=text;
  if(out.includes('://')){
    if(HAS_FILE_RE.test(out))out=out.replace(FILE_URL_RE,'[path]');
    if(out.includes('?')||out.includes('#')){
      out=out.replace(WEB_URL_RE,(m,_base,query)=>query?m.replace(PORT_SUFFIX_RE,''):m);
    }
  }
  if(out.includes('@'))out=scrubEmails(out);
  const auth=HAS_SECRET_RE.test(out);
  if(auth)out=out.replace(SCRUB_PATTERNS.HEADER_VALUE,'[redacted]');
  if(HAS_PREFIXED_RE.test(out))out=out.replace(PREFIXED_CRED_RE,'[credential]');
  if(HAS_PATH_RE.test(out))out=out.replace(PATH_RE,'[path]');
  if(auth)out=out.replace(SCRUB_PATTERNS.SECRET_VALUE,'[redacted]');
  // Last, because a 43-character key would otherwise lose its name and expose its value.
  if(out.length>=43)out=scrubAccessTokens(out);
  return clipUtf16(out,max);
}
function anyValue(v,depth=0){
  if(typeof v==='string')return {stringValue:scrubTelemetryText(v)};
  if(typeof v==='boolean')return {boolValue:v};
  if(typeof v==='bigint')return {intValue:v.toString()};
  if(typeof v==='number'){if(!Number.isFinite(v))return undefined;return Number.isSafeInteger(v)?{intValue:String(v)}:{doubleValue:v};}
  if(Array.isArray(v)&&depth===0){
    const values=v.slice(0,ARRAY_ITEMS).map(x=>anyValue(x,1)).filter(Boolean);
    return {arrayValue:{values}};
  }
  return undefined;
}
// Returns OTLP KeyValue[]: ≤32 attributes, keys ≤128 chars, strings ≤1 KiB, secrets dropped.
export function telemetryAttributes(attrs,max=MAX_ATTRIBUTES){
  const out=[];
  if(!attrs||typeof attrs!=='object')return out;
  for(const key in attrs){
    if(!Object.hasOwn(attrs,key))continue;
    if(out.length>=max)break;
    if(!isSafeKey(key))continue;
    const value=anyValue(attrs[key]);
    if(value)out.push({key,value});
  }
  return out;
}
const setAttribute=(list,key,raw)=>{
  if(!isSafeKey(key))return;
  const value=anyValue(raw);if(!value)return;
  for(let i=0,n=list.length;i<n;i++)if(list[i].key===key){list[i].value=value;return;}
  if(list.length<MAX_ATTRIBUTES)list.push({key,value});
};
const scalarTag=v=>v.stringValue!==undefined?'s:'+v.stringValue:v.intValue!==undefined?'i:'+v.intValue:v.doubleValue!==undefined?'d:'+v.doubleValue:v.boolValue!==undefined?'b:'+v.boolValue:null;
// A single series often receives the same labels repeatedly. Compare normalized
// scalar values directly. Arrays and reordered keys still use the canonical key.
function sameScalarAttributes(a,b){
  if(a.length!==b.length)return false;
  for(let i=0;i<a.length;i++){
    const x=a[i].value,y=b[i].value;
    if(a[i].key!==b[i].key||x.arrayValue||y.arrayValue||x.stringValue!==y.stringValue||
       x.intValue!==y.intValue||x.doubleValue!==y.doubleValue||x.boolValue!==y.boolValue)return false;
  }
  return true;
}
const pairKey=(x,tx,y,ty)=>`2\0${x.key.length}:${x.key}\0${tx.length}:${tx}\0${y.key.length}:${y.key}\0${ty}`;
const attrKey=list=>{
  const n=list.length;
  if(n===1){const t=scalarTag(list[0].value);if(t!==null)return `1\0${list[0].key.length}:${list[0].key}\0${t}`;}
  if(n===2){
    const a=list[0],b=list[1],ta=scalarTag(a.value),tb=scalarTag(b.value);
    if(ta!==null&&tb!==null)return a.key<b.key?pairKey(a,ta,b,tb):pairKey(b,tb,a,ta);
  }
  const pairs=list.map(x=>[x.key,x.value]);
  for(let i=1;i<n;i++)if(pairs[i-1][0]>pairs[i][0]){
    pairs.sort((a,b)=>a[0]<b[0]?-1:1);
    break;
  }
  return JSON.stringify(pairs);
};
function hasSpanEvidence(item){
  if(item.name==='exception'||item.name==='feedback.submitted')return true;
  const list=item.attributes;
  for(let i=0;i<list.length;i++){
    const k=list[i].key;
    if(k==='http.response.status_code'||k==='http.status_code'){
      const v=list[i].value;
      if(Number(v.intValue??v.doubleValue??v.stringValue)>=400)return true;
    }
  }
  return false;
}
const OVERFLOW_ATTRS=/* @__PURE__ */(()=>Object.freeze([Object.freeze({key:'otel.metric.overflow',value:Object.freeze({boolValue:true})})]))();
const OVERFLOW_KEY=/* @__PURE__ */attrKey(OVERFLOW_ATTRS);
// The ring may outlive the host payload backing a short slice.
function ringText(value,max){
  const text=scrubTelemetryText(value,max);
  return text.length>=13?detached(text):text;
}
const name=(x,fallback)=>{const s=ringText(typeof x==='string'&&x?x:fallback,L.nameChars);return s||fallback;};

// Exponential histogram bucket index for |value| > 0 at `scale` (OTel definition: bucket i
// covers (base^i, base^(i+1)], base = 2^(2^-scale)). Exact powers of two use the exponent.
export function exponentialBucketIndex(value,scale){
  const v=Math.abs(value);
  const exp=Math.log2(v);
  if(Number.isInteger(exp))return scale>=0?exp*2**scale-1:((exp-1)>>-scale);
  return scale>=0?Math.ceil(exp*2**scale)-1:(Math.floor(exp)>>-scale);
}
function denseBuckets(side){
  if(!side?.b.size)return;
  const {b,lo,hi}=side,length=hi-lo+1;
  // Extreme custom scales can produce imprecise indices. Preserve the
  // original offset-based lookup in that case.
  if(!Number.isSafeInteger(lo)||!Number.isSafeInteger(hi)||hi<lo)
    return {offset:lo,bucketCounts:Array.from({length},(_,i)=>String(b.get(lo+i)??0))};
  const bucketCounts=new Array(length).fill('0');
  // Fractional scales can also yield a non-integer key between integer bounds.
  b.forEach((count,index)=>{
    if(Number.isSafeInteger(index)&&index>=lo&&index<=hi)bucketCounts[index-lo]=String(count);
  });
  return {offset:lo,bucketCounts};
}
export function createExponentialHistogram({maxScale=HISTOGRAM_SCALE,maxSize=HISTOGRAM_BUCKETS}={}){
  const fresh=()=>({b:new Map(),lo:Infinity,hi:-Infinity});
  let scale,count,sum,zero,min,max,pos,neg;
  const reset=()=>{scale=maxScale;count=0;sum=0;zero=0;min=Infinity;max=-Infinity;pos=neg=undefined;};
  reset();
  const shiftSide=(side,shift)=>{
    if(!side?.b.size)return;
    const next=new Map();
    for(const [k,c] of side.b){const j=k>>shift;next.set(j,(next.get(j)??0)+c);}
    side.b=next;side.lo>>=shift;side.hi>>=shift;
  };
  return {
    record(value){
      if(!Number.isFinite(value))return;
      count++;sum+=value;if(value<min)min=value;if(value>max)max=value;
      if(value===0){zero++;return;}
      const side=value>0?(pos??=fresh()):(neg??=fresh());
      let index=exponentialBucketIndex(value,scale);
      let lo=index<side.lo?index:side.lo,hi=index>side.hi?index:side.hi,shift=0;
      while(hi-lo+1>maxSize){shift++;lo>>=1;hi>>=1;}
      if(shift){shiftSide(pos,shift);shiftSide(neg,shift);scale-=shift;index=exponentialBucketIndex(value,scale);}
      side.b.set(index,(side.b.get(index)??0)+1);
      if(index<side.lo)side.lo=index;if(index>side.hi)side.hi=index;
    },
    get scale(){return scale;},get count(){return count;},
    snapshot(){
      const out={count:String(count),sum,scale,zeroCount:String(zero)},p=denseBuckets(pos),n=denseBuckets(neg);
      if(p)out.positive=p;if(n)out.negative=n;
      if(count){out.min=min;out.max=max;}
      return out;
    },
    reset,
  };
}

// One session ID per page run, shared with feedback reports and replay manifests. It lives in a
// global symbol slot so local-export.mjs (protocol-only imports) and duplicate bundles agree on one
// value. Since 0.5.0 the default is a UUID v4 (replay requires one); older `s-<24 hex>` IDs and
// host-adopted IDs stay valid everywhere they were accepted before.
const SESSION=/^[A-Za-z0-9_-]{1,64}$/,SESSION_SLOT=Symbol.for('framebriar.page-session');
export function uuidV4(getRandomValues=a=>crypto.getRandomValues(a)){
  const b=new Uint8Array(16);getRandomValues(b);b[6]=b[6]&0x0f|0x40;b[8]=b[8]&0x3f|0x80;
  const h=bytesToHex(b);
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
export function pageSessionId(){
  if(SESSION.test(globalThis[SESSION_SLOT]??''))return globalThis[SESSION_SLOT];
  return globalThis[SESSION_SLOT]=uuidV4();
}
// Hosts that already have a run ID may adopt it; call before creating telemetry or reports.
export function setPageSessionId(id){
  if(typeof id!=='string'||!SESSION.test(id))throw Error('Invalid session id');
  return globalThis[SESSION_SLOT]=detached(id);
}

const NOOP_SPAN=/* @__PURE__ */(()=>Object.freeze({traceId:'',spanId:'',recording:false,context:Object.freeze({traceId:'',spanId:''}),
  setAttribute(){return this;},setAttributes(){return this;},addEvent(){return this;},recordException(){return this;},setStatus(){return this;},end(){}}))();
const NOOP_INSTRUMENT=/* @__PURE__ */Object.freeze({add(){},record(){}});
// Retained instruments share one link to the engine, cleared on disposal.
function metricHandle(inst,owner){
  if(inst.kind==='counter')return Object.freeze({add(n,attrs){const s=owner.seriesFor?.(inst,n,attrs);if(s)s.value+=n;}});
  if(inst.kind==='gauge')return Object.freeze({record(v,attrs){const s=owner.seriesFor?.(inst,v,attrs);if(s)s.value=v;}});
  return Object.freeze({record(v,attrs){owner.seriesFor?.(inst,v,attrs)?.histogram.record(v);}});
}

function carriesEvidence(attrs){
  if(!attrs||typeof attrs!=='object')return false;
  for(const key in attrs)if(Object.hasOwn(attrs,key)&&EVIDENCE_KEY.test(key))return true;
  return false;
}

// Pending host promises can outlive an ended span and its telemetry client.
function observeDecision(decision){Promise.resolve(decision).catch(()=>{});}
function failSpan(s,e){
  try{s.setStatus('error');s.setStatus('error',e?.message);}catch{/* Reading a host error message can throw. */}
  try{s.recordException(e);}catch{/* Preserve the work error if recording fails. */}
  try{s.end();}catch{/* Ending the span can also call host code. */}
  throw e;
}
function finishAsyncSpan(s,result,then){
  let calling=true,fulfilled=false;
  // A custom thenable may call resolve synchronously and still throw from then().
  const resolve=v=>{if(calling)fulfilled=true;else s.end();return v;};
  const fail=e=>failSpan(s,e);
  const continuation=Reflect.apply(then,result,[resolve,fail]);
  calling=false;
  if(fulfilled)s.end();
  return continuation;
}

// A recording span can outlive disposal. Its clock and exception helpers
// still run for late events but need no access to the export engine.
function spanTools(clock){
  const now=()=>{const ms=clock();return validTime(ms)?ms:Date.now();};
  const timeOf=ms=>validTime(ms)?ms:now();
  function exceptionAttributes(error){
    const e=error instanceof Error?error:{name:typeof error,message:String(error)};
    return {'exception.type':clipUtf16(String(e.name||'Error'),L.nameChars),'exception.message':e.message??'',
      ...(typeof e.stack==='string'?{'exception.stacktrace':e.stack}:{})};
  }
  return {now,timeOf,exceptionAttributes};
}
function leaveStack(stack,handle){
  if(!stack.length)return;
  if(stack[stack.length-1]===handle){stack.pop();return;}
  const i=stack.lastIndexOf(handle);if(i>=0)stack.splice(i,1);
}

// Keep the engine reachable only while recording, even if a host saves
// a handle or an individual method to use after the client is disposed.
function recordingSpan(owner,record,born,startFloor,protectedSpan){
  const {traceId,spanId}=record;
  let events=null,status={code:0};
  const handle={traceId,spanId,recording:true,context:Object.freeze({traceId,spanId}),
    setAttribute(key,value){
      if(owner){
        const attributes=record.attributes;
        if(owner.sampling&&typeof key==='string'&&EVIDENCE_KEY.test(key))protectedSpan=true;
        setAttribute(attributes,key,value);
      }
      return handle;
    },
    setAttributes(values){if(values&&typeof values==='object')for(const k in values)if(Object.hasOwn(values,k))handle.setAttribute(k,values[k]);return handle;},
    addEvent(eventName,eventAttrs,time){
      if(owner?.sampling&&(eventName==='exception'||eventName==='feedback.submitted'||carriesEvidence(eventAttrs)))protectedSpan=true;
      const active=owner;
      if(active&&(events?events.length:0)<L.events)(events??=[]).push({timeUnixNano:nanos(active.timeOf(time)),name:name(eventName,'event'),attributes:telemetryAttributes(eventAttrs,L.eventAttributes)});
      return handle;
    },
    recordException(error,extra){
      const active=owner;
      if(active)handle.addEvent('exception',{...active.exceptionAttributes(error),...extra});
      return handle;
    },
    setStatus(code,message){
      if(!owner)return handle;
      const c=code==='error'||code===2?2:code==='ok'||code===1?1:0;
      if(c===2)protectedSpan=true;
      // Converting a host message to text can itself end this span.
      const next=c===2&&message?{code:c,message:ringText(message)}:{code:c};
      if(owner)status=next;
      return handle;
    },
    end(time){
      if(!owner)return;
      const active=owner;owner=null;
      try{
        handle.recording=false;
        leaveStack(active.stack,handle);
        active.finish?.(born,record,time,startFloor,events,status,protectedSpan);
      }finally{
        // The ring and export queue keep their own references to emitted records.
        record=events=status=null;
      }
    },
  };
  return handle;
}

// A host that throws during unsubscribe may keep its listener installed.
function accessListener(onView){
  return {update:view=>onView?.(view),detach(){onView=null;}};
}

// Drop both callbacks even if the host keeps a disposed client or throws during cleanup.
function engineDisposer(unsubscribe,stop){
  return ()=>{
    const run=stop,remove=unsubscribe;stop=unsubscribe=null;
    try{run?.();}finally{remove?.();}
  };
}

// The export engine shared by the browser and Node adapters: spans, logs, metrics, batching, retries and
// the feedback excerpt. Internal: hosts use an adapter's createTelemetry(). It lives in this file because
// hosts vendor the adapters by file name.
// page: browser requests. Send no cookies, and keep the last token in memory for the keepalive flush on
// page hide. Disconnecting aborts the open request on either platform; dispose() aborts it only in a page.
export function createTelemetryEngine({access,endpoint,gameId,buildSha,sessionId,mode,now:clock,fetchImpl,setTimer,clearTimer,
  random,hex,onDiagnostic,sampleSpan=null,language,scopeName,version,page=false,maxQueueAgeMs=Infinity}){
  if(typeof endpoint!=='string'||!/^https?:\/\//.test(endpoint))throw Error('Telemetry endpoint required');
  if(buildSha!==null&&(typeof buildSha!=='string'||!/^[a-f0-9]{7,40}$/.test(buildSha)))throw Error('Invalid telemetry build');
  if(!['continuous','excerpt-only'].includes(mode))throw Error('Invalid telemetry mode');
  if(typeof sessionId!=='string'||!SESSION.test(sessionId))throw Error('Invalid telemetry session');
  // A host can supply a short slice of a much larger string for the public session ID.
  sessionId=detached(sessionId);
  const {now,timeOf,exceptionAttributes}=spanTools(clock);
  const continuous=mode==='continuous';
  const url=`${endpoint.replace(/\/$/,'')}/v1/telemetry`;
  const resource={attributes:telemetryAttributes({'service.name':gameId,...(buildSha?{'service.version':buildSha}:{}),
    'telemetry.sdk.name':'framebriar','telemetry.sdk.language':language,'telemetry.sdk.version':version})};
  const scope={name:scopeName,version};
  const headJson=JSON.stringify({v:1,gameId,...(buildSha?{buildSha}:{}),sessionId}).slice(0,-1);
  const resJson=JSON.stringify(resource),scopeJson=JSON.stringify(scope);
  const wrapSection=(key,kind,field,items)=>`,"${key}":{"resource${kind}":[{"resource":${resJson},"scope${kind}":[{"scope":${scopeJson},"${field}":[${items}]}]}]}`;

  let queue=[],queueHead=0,queuedBytes=0,lastToken,epoch=0,revoked=false,forbidden=false,disposed=false,timer,timerAt=Infinity,soon=false,inflight,requestAbort;
  let blockedUntil=0,failures=0,quotaFloor=L.minRetryAfterMs,splitting=false,batchLimit=L.bodyBytes-8*1024,seriesTotal=0,windowStart=now(),marker;
  // Diagnostics ring: already-sanitized spans/logs, last 5 min, never persisted. An item's state is 'local'
  // (not handed to the gateway), 'queued', 'inflight', 'sent' or 'rejected'.
  const ring={log:[],span:[]},instruments=new Map(),stack=[];
  const stats={sent:0,dropped:0,requests:0};
  const diag=(kind,detail)=>{try{onDiagnostic({kind,...detail});}catch{/* diagnostics never break the app */}};
  const statusOk=v=>v?.enrolled===true&&v.notice==null&&!BLOCKED_STATES.has(v.state);
  const enabled=()=>{
    if(disposed||forbidden)return false;
    const ticket=epoch;
    let allowed=false;
    try{allowed=statusOk(access.status());}catch{/* A missing status cannot grant consent. */}
    if(disposed||forbidden||ticket!==epoch)return false;
    if(allowed){revoked=false;return true;}
    try{revoke();}catch{/* Consent stays disabled if host cleanup throws. */}
    return false;
  };
  // A status callback can end the epoch before returning its snapshot.
  const enabledIn=ticket=>ticket===epoch&&enabled()&&ticket===epoch;
  const queueLen=()=>queue.length-queueHead;
  const compactQueue=()=>{if(queueHead>=queue.length){queue=[];queueHead=0;}else if(queueHead>=256&&queueHead*2>=queue.length){queue=queue.slice(queueHead);queueHead=0;}};
  function clearAll(abort=true){
    const request=requestAbort,previousTimer=timer;
    requestAbort=timer=undefined;timerAt=Infinity;
    epoch++;queue=[];queueHead=0;queuedBytes=0;stack.length=0;ring.log.length=0;ring.span.length=0;marker=undefined;
    for(const inst of instruments.values())inst.series.clear();
    if(disposed)instruments.clear();
    seriesTotal=0;blockedUntil=0;failures=0;quotaFloor=L.minRetryAfterMs;lastToken=undefined;splitting=false;batchLimit=L.bodyBytes-8*1024;
    try{if(abort)request?.abort();}finally{clearTimer(previousTimer);}
    if(!disposed)windowStart=now();
  }
  function revoke(){
    // Cleanup can call back into enabled() while access is still revoked.
    if(revoked)return;
    revoked=true;clearAll();
  }
  const enrollment=accessListener(view=>{
    // Re-entering an invitation (or disconnecting) lifts a 403 stop; disconnect forgets everything.
    if(view?.state==='connecting'||!view?.enrolled)forbidden=false;
    if(statusOk(view))revoked=false;
    else revoke();
  });
  const unsubscribe=access.subscribe?.(enrollment.update);

  function arm(at,observedAt){
    if(disposed||at>=timerAt)return;
    const ticket=epoch,delay=Math.max(0,at-(observedAt??now()));
    if(disposed||ticket!==epoch||at>=timerAt)return;
    const previousTimer=timer;timer=undefined;timerAt=at;
    clearTimer(previousTimer);
    if(disposed||ticket!==epoch||timerAt!==at)return;
    const nextTimer=setTimer(()=>{timer=undefined;timerAt=Infinity;void flush();},delay);
    if(disposed||ticket!==epoch||timerAt!==at)clearTimer(nextTimer);
    else timer=nextTimer;
  }
  const idle=()=>queueHead===queue.length&&!seriesTotal;
  const markItem=(item,state)=>{
    item.state=state;
    if((state==='sent'||state==='rejected')&&item.own==='single'){item.json='';item.record=null;}
  };
  const mark=(items,state)=>{for(let i=0;i<items.length;i++)markItem(items[i],state);};
  const reject=batch=>{stats.dropped+=batch.length;mark(batch,'rejected');};
  const evict=()=>{
    if(queuedBytes<=L.bufferBytes)return;
    while(queueHead<queue.length&&queuedBytes>L.bufferBytes){
      const old=queue[queueHead];queue[queueHead++]=undefined;queuedBytes-=old.size;stats.dropped++;old.state='local';
      if(old.own==='single')old.json='';
    }
    compactQueue();
  };
  const fits=item=>{if(item.size<=L.itemBytes)return true;stats.dropped++;diag('oversize',{signal:item.signal});return false;};
  // Metrics keep the instrument, ring entries track ownership, and markers need neither.
  const itemOf=(signal,record,extra)=>{
    const json=JSON.stringify(record),size=utf8Length(json),at=now(),state='local';
    if(signal==='metric')return {signal,json,size,at,state,metric:extra};
    return extra!==undefined?{signal,record,json,size,at,state,own:extra}:{signal,record,json,size,at,state};
  };
  function enqueue(item,ticket=epoch){
    if(disposed||ticket!==epoch||item.state!=='local')return;
    if(!fits(item))return;
    const start=item.signal!=='metric'&&idle()?now():undefined;
    const queuedAt=now();
    if(!enabledIn(ticket)||item.state!=='local')return;
    if(start!==undefined&&idle())windowStart=start;
    if(item.own==='idle')item.own='single';
    else if(item.own!==undefined)item.own='shared';
    item.queuedAt=queuedAt;item.state='queued';
    queue.push(item);queuedBytes+=item.size;
    evict();
    pressure(queuedAt);
  }
  const trimList=(list,max,cutoff)=>{
    let n=0;
    while(n<list.length&&(list.length-n>max||list[n].at<cutoff))n++;
    if(n)list.splice(0,n);
  };
  function trim(){
    const cutoff=now()-L.ringMs;
    trimList(ring.log,L.ringLogs,cutoff);
    trimList(ring.span,L.ringSpans,cutoff);
  }
  // Only continuous export is sampled. Local diagnostics stay available to a
  // later consented report. Never expose a mutable record to the hook.
  const sampling=continuous&&typeof sampleSpan==='function';
  function exportSpan(record){
    if(hasSpanEvidence(record))return true;
    const evs=record.events;
    if(evs)for(let i=0;i<evs.length;i++)if(hasSpanEvidence(evs[i]))return true;
    try{
      const {name,traceId,spanId,parentSpanId,kind}=record;
      const decision=sampleSpan(Object.freeze({name,traceId,spanId,parentSpanId,kind,statusCode:record.status.code}));
      // Synchronous opt-out only. A mistaken async hook must not leak a rejection.
      if(decision?.then)observeDecision(decision);
      return decision!==false;
    }catch{return true;}
  }
  function emit(signal,record,ticket,protectedSpan=false){
    const item=itemOf(signal,record,'building');
    if(!fits(item)||!enabledIn(ticket))return;
    ring[signal].push(item);trim();
    // Trimming and sampling can hand this ring item off as part of a report.
    if(!enabledIn(ticket)||item.state!=='local')return;
    const sampled=signal==='span'&&sampling&&!protectedSpan;
    const keep=continuous&&(!sampled||exportSpan(record));
    if(sampled&&(!enabledIn(ticket)||item.state!=='local'))return;
    if(item.own==='building'){
      item.own='idle';
      if(!keep)item.json='';
    }
    if(keep)enqueue(item,ticket);
  }
  function pressure(at){
    const ticket=epoch;
    arm(Math.max(blockedUntil,windowStart+L.flushMs),at);
    if(disposed||ticket!==epoch||at<blockedUntil||soon)return;
    if(queueLen()+seriesTotal>=L.flushItems||queuedBytes>=L.flushBytes){
      soon=true;queueMicrotask(()=>{soon=false;void flush();});
    }
  }

  // ---- traces ----
  const parentOf=parent=>{
    if(parent===null)return undefined;
    const p=parent?.context??parent??stack.at(-1)?.context;
    return typeof p?.traceId==='string'&&typeof p.spanId==='string'&&/^[a-f0-9]{32}$/.test(p.traceId)&&/^[a-f0-9]{16}$/.test(p.spanId)&&!/^0+$/.test(p.traceId)&&!/^0+$/.test(p.spanId)?p:undefined;
  };
  const spanOwner={stack,sampling,timeOf,exceptionAttributes,
    finish(born,record,time,startFloor,events,status,protectedSpan){
      if(!enabledIn(born))return;
      record.endTimeUnixNano=nanos(Math.max(timeOf(time),startFloor));
      if(events)record.events=events;
      record.status=status;
      emit('span',record,born,protectedSpan);
    },
  };
  function span(spanName,attrs,options={}){
    if(!enabled())return NOOP_SPAN;
    const parent=parentOf(options?.parent),born=epoch;
    const traceId=parentId(parent?.traceId,32)??hex(16),spanId=hex(8),startTime=timeOf(options?.startTime);
    const startFloor=Math.trunc(Math.round(startTime*1000)/1000);
    const record={traceId,spanId,...(parent?{parentSpanId:parentId(parent.spanId,16)}:{}),name:name(spanName,'span'),
      kind:KIND[options?.kind]??KIND.internal,startTimeUnixNano:nanos(startTime),endTimeUnixNano:'',
      attributes:telemetryAttributes(attrs)};
    // Remember evidence even if an SDK attribute/event cap hides it from the hook.
    return recordingSpan(spanOwner,record,born,startFloor,sampling&&carriesEvidence(attrs));
  }
  function withSpan(spanName,attrsOrFn,maybeFn,options){
    const fn=typeof attrsOrFn==='function'?attrsOrFn:maybeFn;
    const attrs=typeof attrsOrFn==='function'?undefined:attrsOrFn;
    const s=span(spanName,attrs,options);
    if(s===NOOP_SPAN)return fn(s);
    // Active-span stack is synchronous; concurrent async work should pass {parent} explicitly.
    stack.push(s);
    let result;
    try{
      result=fn(s);
      const then=result!=null&&(typeof result==='object'||typeof result==='function')?result.then:undefined;
      if(typeof then==='function'){
        leaveStack(stack,s);
        return finishAsyncSpan(s,result,then);
      }
    }catch(e){if(s.recording)failSpan(s,e);throw e;}
    s.end();return result;
  }

  // ---- logs ----
  function log(severity,body,attrs,options={}){
    const ticket=epoch;
    if(!enabledIn(ticket))return;
    emit('log',logRecord(severity,body,attrs,options),ticket);
  }
  function logRecord(severity,body,attrs,options){
    const level=typeof severity==='string'?severity.toLowerCase():'info';
    const number=SEVERITY[level]??(Number.isInteger(severity)&&severity>=1&&severity<=24?severity:SEVERITY.info);
    const text=SEVERITY_TEXT[number]??String(number);
    const ctx=parentOf(options?.parent),t=nanos(timeOf(options?.time));
    return {timeUnixNano:t,observedTimeUnixNano:t,severityNumber:number,severityText:text,
      body:{stringValue:ringText(body,L.bodyChars)},attributes:telemetryAttributes(attrs),
      ...(ctx?{traceId:parentId(ctx.traceId,32),spanId:parentId(ctx.spanId,16)}:{})};
  }
  function exception(error,attrs,options){
    if(!enabled())return;
    const details=exceptionAttributes(error);
    log('error',details['exception.message']||details['exception.type'],{...details,...attrs},options);
  }

  // ---- feedback correlation ----
  const tag=(list,reportId)=>{
    let w=0;
    for(let i=0,n=list.length;i<n&&w<MAX_ATTRIBUTES-2;i++){
      const x=list[i];
      if(x.key!=='feedback.report.id'&&x.key!=='feedback.excerpt')list[w++]=x;
    }
    list.length=w;
    list.push({key:'feedback.report.id',value:{stringValue:reportId}},{key:'feedback.excerpt',value:{boolValue:true}});
  };
  // Queues the marker and, with consent, tags the ring's unsent items for this report. An item waiting to go
  // out for an earlier report stays with that report. The adapter decides how to flush and what to return.
  function submit({reportId,traceId,spanId,includeDiagnostics}){
    const ticket=epoch;
    let excerpt=0;
    if(includeDiagnostics){
      trim();
      const tagRing=list=>{
        for(let i=0;ticket===epoch&&i<list.length;i++){
          const item=list[i],queued=item.state==='queued';
          if(queued?item.excerpt:item.state!=='local')continue;
          tag(item.record.attributes,reportId);item.excerpt=true;
          const json=JSON.stringify(item.record),size=utf8Length(json);
          // Tagged in place, a queued item keeps its position; its age limit restarts with the report.
          if(queued){queuedBytes+=size-item.size;item.queuedAt=now();}
          item.json=json;item.size=size;
          if(!queued)enqueue(item,ticket);
          if(item.state==='queued')excerpt++;
        }
      };
      tagRing(ring.span);tagRing(ring.log);
    }
    const parent=/^[a-f0-9]{32}$/.test(traceId??'')&&/^[a-f0-9]{16}$/.test(spanId??'')&&!/^0+$/.test(traceId)&&!/^0+$/.test(spanId)?{traceId,spanId}:null;
    const reportMarker=itemOf('log',logRecord('info','feedback.submitted',{'feedback.report.id':reportId},{parent}));
    if(ticket===epoch){marker=reportMarker;enqueue(reportMarker,ticket);}
    return {marker:reportMarker,excerpt};
  }

  // ---- metrics (delta temporality) ----
  const metricOwner={seriesFor};
  function instrument(kind,metricName,options){
    const {unit='',description=''}=options??{};
    // Metrics are continuous by nature and not part of the diagnostics excerpt.
    if(disposed||!continuous||typeof metricName!=='string'||!METRIC_NAME.test(metricName))return NOOP_INSTRUMENT;
    let inst=instruments.get(metricName);
    if(!inst&&instruments.size>=L.instruments){diag('instrument-limit',{name:metricName});return NOOP_INSTRUMENT;}
    if(!inst){
      // Registration can outlive every flush, including through saved handles.
      const name=detached(metricName);
      inst={kind,name,unit:detached(clipUtf16(String(unit),63)),description:detached(scrubTelemetryText(description)),series:new Map()};
      if(disposed)return NOOP_INSTRUMENT;
      instruments.set(name,inst);
    }
    if(inst.kind!==kind){diag('instrument-conflict',{name:metricName});return NOOP_INSTRUMENT;}
    return metricHandle(inst,metricOwner);
  }
  function seriesFor(inst,value,attrs){
    const ticket=epoch;
    if(instruments.get(inst.name)!==inst||!enabledIn(ticket)||!Number.isFinite(value)||inst.kind==='counter'&&value<0)return;
    let list,key;
    if(attrs==null){
      key='[]';const entry=inst.series.get(key);if(entry)return entry;
      list=[];
    }else{
      list=telemetryAttributes(attrs);
      if(!enabledIn(ticket)||instruments.get(inst.name)!==inst)return;
      if(inst.series.size===1){
        const only=inst.series.values().next().value;
        if(sameScalarAttributes(list,only.attributes))return only;
      }
      key=list.length?attrKey(list):'[]';
      const entry=inst.series.get(key);if(entry)return entry;
    }
    const at=now();
    if(!enabledIn(ticket)||instruments.get(inst.name)!==inst)return;
    const existing=inst.series.get(key);if(existing)return existing;
    if(inst.series.size>=L.series-1||seriesTotal>=L.totalSeries){
      const entry=inst.series.get(OVERFLOW_KEY);
      if(entry)return entry;
      if(seriesTotal>=L.totalSeries){stats.dropped++;return null;}
      list=[...OVERFLOW_ATTRS];key=OVERFLOW_KEY;
    }
    if(idle())windowStart=at;
    const entry={attributes:list,value:0,histogram:inst.kind==='histogram'?createExponentialHistogram():undefined};
    inst.series.set(key,entry);seriesTotal++;pressure(at);
    if(ticket===epoch)return entry;
  }
  function collectMetrics(){
    const start=nanos(windowStart),end=now(),time=nanos(end);
    windowStart=end;
    for(const inst of instruments.values()){
      for(const s of inst.series.values()){
        const point={attributes:s.attributes,startTimeUnixNano:start,timeUnixNano:time};
        if(inst.kind==='histogram'){if(!s.histogram.count)continue;Object.assign(point,s.histogram.snapshot());}
        else point.asDouble=s.value;
        enqueue(itemOf('metric',point,inst));
      }
      inst.series.clear();
    }
    seriesTotal=0;
  }

  // ---- export ----
  function encode(items){
    let spans,logs,metrics,positions;
    for(const item of items){
      if(item.signal==='span')(spans??=[]).push(item.json);
      else if(item.signal==='log')(logs??=[]).push(item.json);
      else{
        // A retry can interleave windows. Append each point to the first
        // slot for its instrument and close all dataPoints arrays at join.
        if(!metrics){metrics=[];positions=new Map();}
        const m=item.metric,index=positions.get(m.name),point=item.json??'';
        if(index===undefined){
          positions.set(m.name,metrics.length);
          metrics.push(JSON.stringify({name:m.name,...(m.unit?{unit:m.unit}:{}),...(m.description?{description:m.description}:{})}).slice(0,-1)+
            `,"${m.kind==='counter'?'sum':m.kind==='gauge'?'gauge':'exponentialHistogram'}":{`+
            `${m.kind==='counter'?'"aggregationTemporality":1,"isMonotonic":true,':m.kind==='histogram'?'"aggregationTemporality":1,':''}"dataPoints":[`+point);
        }else metrics[index]+=','+point;
      }
    }
    let out=headJson;
    if(spans)out+=wrapSection('traces','Spans','spans',spans.join(','));
    if(logs)out+=wrapSection('logs','Logs','logRecords',logs.join(','));
    if(metrics)out+=wrapSection('metrics','Metrics','metrics',metrics.join(']}},')+']}}');
    return out+'}';
  }
  function requeueFront(items){
    if(!items.length)return;
    // With no newer records, the detached batch can be the queue again.
    if(!queue.length){queue=items;return;}
    if(queueHead>=items.length){
      queueHead-=items.length;
      for(let i=0;i<items.length;i++)queue[queueHead+i]=items[i];
    }else{
      queue=queueHead?items.concat(queue.slice(queueHead)):items.concat(queue);
      queueHead=0;
    }
  }
  function fitsBody(batch,json,maxBody){
    if(json.length>maxBody)return false;
    // Each record appears verbatim once. Replace its worst-case UTF-8 bound
    // with its measured size, leaving the envelope and metric metadata bounded.
    let upper=json.length*3;
    if(upper<=maxBody)return true;
    for(const item of batch){
      upper-=item.json.length*3-item.size;
      if(upper<=maxBody)return true;
    }
    return utf8Length(json)<=maxBody;
  }
  function take(limit,maxBody){
    let n=0,size=0;
    const len=queue.length-queueHead;
    while(n<len&&(n===0||size+queue[queueHead+n].size<=limit)){const item=queue[queueHead+n++];queuedBytes-=item.size;size+=item.size;}
    // Detach a whole queue before encoding. New records must stay separate
    // from this batch even during a split, retry, or synchronous callback.
    let batch;
    if(n===queue.length){batch=queue;queue=[];}
    else{
      batch=queue.slice(queueHead,queueHead+n);
      for(let i=0;i<n;i++)queue[queueHead+i]=undefined;
      queueHead+=n;compactQueue();
    }
    let json=encode(batch);
    while(batch.length>1&&!fitsBody(batch,json,maxBody)){
      const back=batch.splice(Math.ceil(batch.length/2));
      for(const item of back)queuedBytes+=item.size;
      requeueFront(back);json=encode(batch);
    }
    mark(batch,'inflight');
    return {batch,json};
  }
  function requeue(batch){
    requeueFront(batch);mark(batch,'queued');
    for(const item of batch)queuedBytes+=item.size;
    evict();
  }
  const backoff=ms=>{blockedUntil=now()+ms;arm(blockedUntil);};
  function jitter(ms,cap){
    let draw=0;
    try{const n=random();if(Number.isFinite(n))draw=Math.min(1,Math.max(0,n));}catch{/* use the floor */}
    return Math.min(cap,Math.round(ms*(1+0.2*draw)));
  }
  function retryDelay(floor=0){
    const exp=Math.min(L.maxBackoffMs,5000*2**failures);
    failures=Math.min(failures+1,7);
    return jitter(Math.max(exp,floor),floor>L.maxBackoffMs?MAX_RETRY_AFTER_MS:L.maxBackoffMs);
  }
  async function post(json,token,keepalive){
    stats.requests++;
    const init={method:'POST',redirect:'error',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:json,signal:AbortSignal.timeout(30000)};
    const controller=new AbortController();requestAbort=controller;
    init.signal=AbortSignal.any([controller.signal,init.signal]);
    try{return await fetchImpl(url,page?{...init,credentials:'omit',cache:'no-store',keepalive}:init);}
    finally{if(requestAbort===controller)requestAbort=undefined;}
  }
  function flush({keepalive=false}={}){
    if(inflight)return inflight;
    // Keep the original receiver for a flush already in progress, including
    // a 401 refresh if the host disposes during response cancellation.
    const currentAccess=access,ticket=epoch;
    if(!enabledIn(ticket))return Promise.resolve(false);
    // The regular timer can fire during a longer backoff; rearm it so queued items still go out afterwards.
    if(now()<blockedUntil){if(!idle())arm(blockedUntil);return Promise.resolve(false);}
    if(ticket!==epoch)return Promise.resolve(false);
    // Offline retries are memory-only and expire, even when the page stays open for days.
    if(Number.isFinite(maxQueueAgeMs)&&queueHead<queue.length){
      const cutoff=now()-Math.max(1000,Number(maxQueueAgeMs)||300000);
      if(ticket!==epoch)return Promise.resolve(false);
      // The write index never passes the read index, even after a partial send.
      let kept=0;
      for(let i=queueHead;i<queue.length;i++){
        const item=queue[i];
        if(item.queuedAt>=cutoff){
          if(i!==kept)queue[kept]=item;
          kept++;
        }else{queuedBytes-=item.size;stats.dropped++;markItem(item,'rejected');}
      }
      queue.length=kept;queueHead=0;
    }
    collectMetrics();
    if(ticket!==epoch)return Promise.resolve(false);
    const previousTimer=timer;timer=undefined;timerAt=Infinity;
    clearTimer(previousTimer);
    if(ticket!==epoch)return Promise.resolve(false);
    if(queueHead===queue.length)return Promise.resolve(true);
    const work=(async()=>{
      const {batch,json}=keepalive?take(Math.min(L.keepaliveBytes-6*1024,batchLimit),L.keepaliveBytes):take(batchLimit,L.bodyBytes);
      // The queue is FIFO, so once the newest marker is out, so are its excerpt and any earlier marker.
      const settle=()=>{if(!idle())arm(Math.max(blockedUntil,marker?.state==='queued'?now():windowStart+L.flushMs));};
      // Page hide: the game may stop access first, and awaiting storage risks unload. Reuse the
      // in-memory access token so the keepalive request starts synchronously.
      let token=keepalive?lastToken:undefined;
      if(!token){try{token=await currentAccess.getToken();}catch{token=undefined;}}
      if(!enabledIn(ticket))return false;
      if(typeof token!=='string')token=undefined;
      if(!token){requeue(batch);backoff(retryDelay());return false;}
      if(page)lastToken=token;
      let response;
      try{
        response=await post(json,token,keepalive);
        if(response.status===401&&ticket===epoch){
          await response.body?.cancel?.();
          let fresh;try{fresh=await currentAccess.getToken();}catch{fresh=undefined;}
          if(!enabledIn(ticket))return false;
          if(typeof fresh==='string'&&fresh){if(page)lastToken=fresh;response=await post(json,fresh,keepalive);}
        }
      }catch{response=undefined;}
      if(ticket!==epoch)return false;
      const status=response?.status??0;
      await response?.body?.cancel?.().catch?.(()=>{});
      if(ticket!==epoch)return false; // the session can change while the body is cancelled
      if(status!==429)quotaFloor=L.minRetryAfterMs;
      if(status>=200&&status<300){
        stats.sent+=batch.length;failures=0;mark(batch,'sent');
        // After a 413 split keep the smaller batches until the backlog drains, then restore.
        if(splitting&&queueHead<queue.length){arm(now());return true;}
        splitting=false;batchLimit=L.bodyBytes-8*1024;
        if(queueLen()>=L.flushItems||queuedBytes>=L.flushBytes)arm(now());else settle();
        return true;
      }
      if(status===401){reject(batch);diag('unauthorized',{});backoff(retryDelay());return false;}
      if(status===403){forbidden=true;reject(batch);clearAll();diag('forbidden',{});return false;}
      if(status===413){
        if(batch.length>1){splitting=true;batchLimit=Math.max(1,Math.floor(batch.reduce((n,x)=>n+x.size,0)/2));requeue(batch);arm(now());}
        else{reject(batch);settle();}
        return false;
      }
      if(status===429){
        const retryAfter=parseRetryAfterMs(response.headers?.get?.('retry-after'),now());
        requeue(batch);
        // Repeated zero/short hints must not keep a busy client at one retry/s.
        const delay=Math.max(quotaFloor,retryAfter??L.flushMs);
        quotaFloor=Math.min(2*quotaFloor,L.maxBackoffMs);
        backoff(jitter(delay,delay>L.maxBackoffMs?MAX_RETRY_AFTER_MS:L.maxBackoffMs));
        return false;
      }
      if(status===0||status===408||status>=500){
        requeue(batch);
        const retryAfter=parseRetryAfterMs(response?.headers?.get?.('retry-after'),now());
        backoff(retryDelay(retryAfter??0));
        return false;
      }
      reject(batch);settle();return false; // 400 and other 4xx: never retry
    })();
    const done=work.catch(()=>false).finally(()=>{if(inflight===done)inflight=undefined;});
    inflight=done;return done;
  }

  return {enabled,exceptionAttributes,submit,flush,diag,
    marker:()=>marker,epoch:()=>epoch,blocked:()=>now()<blockedUntil,inflight:()=>inflight,
    stats:()=>({...stats,buffered:queueLen(),bufferedBytes:queuedBytes,ring:{logs:ring.log.length,spans:ring.span.length},series:seriesTotal,forbidden,blockedUntil}),
    dispose:engineDisposer(unsubscribe,()=>{
      disposed=true;enrollment.detach();metricOwner.seriesFor=null;spanOwner.finish=null;access=null;
      clearAll(page);
    }),
    // The part of the public API that is the same on every platform.
    api:{sessionId,mode,span,withSpan,log,exception,
      activeContext(){return stack.at(-1)?.context;},
      counter:(n,o)=>instrument('counter',n,o),
      gauge:(n,o)=>instrument('gauge',n,o),
      histogram:(n,o)=>instrument('histogram',n,o)},
  };
}

const REPORT_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Console arguments become text without dumping objects (they may hold private app state).
const consoleText=a=>typeof a==='string'?a:a instanceof Error?`${a.name||'Error'}: ${a.message}`:
  a===null||['number','boolean','bigint','undefined'].includes(typeof a)?String(a):`[${Array.isArray(a)?'array':typeof a}]`;

// A later client may still wrap this one when it disposes. Only splice links we
// installed, and detach capture even if the host kept a copy of the wrapper.
let consoleHooks;
// A saved method needs the forwarding link, not the console being restored.
function consoleWrapper(method,link){
  return function wrapped(...args){
    link.capture?.(method,args);
    return link.previous.apply(this,args);
  };
}
function hookConsole(target,method,previous,capture){
  const link={previous,capture},wrapped=consoleWrapper(method,link);
  (consoleHooks??=new WeakMap()).set(wrapped,link);
  target[method]=wrapped;
  return ()=>{
    link.capture=null;
    // A temporary host replacement can hide the chain during an earlier disposal.
    while(consoleHooks.get(link.previous)?.capture===null)link.previous=consoleHooks.get(link.previous).previous;
    const current=target[method];
    if(current===wrapped)target[method]=link.previous;
    else{
      let newer=consoleHooks.get(current);
      while(newer&&newer.previous!==wrapped)newer=consoleHooks.get(newer.previous);
      if(newer)newer.previous=link.previous;
    }
  };
}

// A saved visibility handler must keep observing its original document.
function flushWhenHidden(document,flush){
  const hidden=()=>{if(document?.visibilityState==='hidden')void flush({keepalive:true});};
  return hidden;
}

// Hosts may save dispose as a cleanup callback. Drop the engine before
// calling any host hooks, which can throw or call dispose again.
function browserDisposer(stop){
  return {dispose(){const run=stop;stop=null;run?.();}}.dispose;
}

const wallTime=()=>Date.now();
export function createTelemetry(options={}){
  let {access,endpoint=access?.endpoint,gameId,buildSha=null,sessionId,
  now=wallTime,fetchImpl=(...a)=>fetch(...a),setTimer=setTimeout,clearTimer=clearTimeout,
  random=()=>Math.random(),getRandomValues=a=>crypto.getRandomValues(a),
  document=globalThis.document,window=globalThis.window,requestFrame,cancelFrame,
  captureErrors=false,captureConsole=false,console:consoleImpl=globalThis.console,frameTime=false,
  maxQueueAgeMs=Infinity,sampleSpan=null,
  telemetry:mode='continuous',onDiagnostic=()=>{}}=options??{};
  const customFrame=requestFrame!==undefined;
  requestFrame=customFrame?requestFrame:globalThis.requestAnimationFrame?.bind(globalThis);
  cancelFrame=cancelFrame??(customFrame?undefined:globalThis.cancelAnimationFrame?.bind(globalThis));
  if(!access||typeof access.status!=='function'||typeof access.getToken!=='function')throw Error('Playtest access controller required');
  if(typeof gameId!=='string'||!/^[a-z0-9-]{1,60}$/.test(gameId))throw Error('Invalid telemetry game');
  const customRng=options?.getRandomValues!==undefined;
  let hexPool,hexPos=4096;
  const hex=customRng
    ?n=>{const b=new Uint8Array(n);for(;;){getRandomValues(b);for(let i=0;i<n;i++)if(b[i])return bytesToHex(b);}}
    :n=>{
      if(!hexPool)hexPool=new Uint8Array(4096);
      for(;;){
        if(hexPos+n>hexPool.length){crypto.getRandomValues(hexPool);hexPos=0;}
        let nz=0;for(let i=0;i<n;i++)nz|=hexPool[hexPos+i];
        if(nz){let s='';for(let i=0;i<n;i++)s+=HEX[hexPool[hexPos++]];return s;}
        hexPos+=n;
      }
    };
  const engine=createTelemetryEngine({access,endpoint,gameId,buildSha,sessionId:sessionId??pageSessionId(),mode,now,fetchImpl,setTimer,clearTimer,
    random,hex,onDiagnostic,sampleSpan,language:'webjs',scopeName:'framebriar.browser',version:TELEMETRY_SDK_VERSION,page:true,maxQueueAgeMs});
  const {enabled,flush,diag,exceptionAttributes,api}=engine,{log,exception}=api;

  // Call after the report commits locally. Marks the moment, sends the excerpt only when the
  // user left diagnostics included, and flushes now instead of on the 60 s timer.
  function feedbackSubmitted(input){
    const {reportId,traceId,spanId,includeDiagnostics=true}=input??{};
    if(!enabled()||typeof reportId!=='string'||!REPORT_ID.test(reportId))return Promise.resolve(false);
    const {excerpt}=engine.submit({reportId:reportId.toLowerCase(),traceId,spanId,includeDiagnostics:includeDiagnostics!==false});
    const result={marker:true,excerpt};
    return flush().then(()=>result,()=>result);
  }

  // ---- lifecycle and optional auto-instrumentation ----
  let hidden=flushWhenHidden(document,flush);
  const pagehide=()=>{void flush({keepalive:true});};
  document?.addEventListener?.('visibilitychange',hidden);
  window?.addEventListener?.('pagehide',pagehide);
  const onError=event=>exception(event?.error??event?.message??'Uncaught error',{'exception.escaped':true,'framebriar.source':'window.error'});
  const onRejection=event=>exception(event?.reason??'Unhandled rejection',{'exception.escaped':true,'framebriar.source':'unhandledrejection'});
  if(captureErrors){window?.addEventListener?.('error',onError);window?.addEventListener?.('unhandledrejection',onRejection);}
  // Opt-in console.error/console.warn capture: redacted like every log, one record per identical
  // message per 10 s (the next one reports how many were suppressed), at most 60 per minute.
  const consoleRestore=[];
  if(captureConsole&&consoleImpl){
    const seen=new Map();let minuteStart=now(),inMinute=0,inside=false;
    const capture=(level,args)=>{
      if(!enabled())return;
      const t=now(),body=args.map(consoleText).join(' ');
      const key=`${level}\0${scrubTelemetryText(body,256)}`,prior=seen.get(key);
      if(prior&&t-prior.at<L.consoleRepeatMs){prior.suppressed++;return;}
      if(t-minuteStart>=60000){minuteStart=t;inMinute=0;}
      if(inMinute>=L.consolePerMinute){diag('console-rate-limit',{});return;}
      inMinute++;
      seen.delete(key);seen.set(key,{at:t,suppressed:0});
      if(seen.size>256)seen.delete(seen.keys().next().value);
      const error=args.find(a=>a instanceof Error);
      log(level,body,{...(error?exceptionAttributes(error):{}),'console.method':level==='error'?'error':'warn',
        ...(prior?.suppressed?{'log.suppressed_count':prior.suppressed}:{})});
    };
    const guarded=(level,args)=>{
      if(!inside){inside=true;try{capture(level,args);}catch{/* capture never breaks the app */}finally{inside=false;}}
    };
    for(const method of ['error','warn']){
      const original=consoleImpl[method];
      if(typeof original==='function')consoleRestore.push(hookConsole(consoleImpl,method,original,guarded));
    }
  }
  let frameHandle=0,frameStop=false;
  if(frameTime&&requestFrame){
    const schedule=requestFrame;
    const frames=api.histogram('framebriar.frame_time',{unit:'ms',description:'Mean frame time, sampled at most once per second'});
    let last,sampleStart,sum=0,n=0;
    const tick=t=>{
      frameHandle=0;
      if(frameStop)return;
      if(last!==undefined&&t>last){sum+=t-last;n++;}
      last=t;sampleStart??=t;
      if(t-sampleStart>=1000&&n){frames.record(sum/n);sum=0;n=0;sampleStart=t;}
      frameHandle=schedule(tick);
    };
    frameHandle=requestFrame(tick);
  }

  // Freeze this private source before spreading it. Otherwise Chromium can
  // retain the first enabled getter through the engine API's cached shape.
  return Object.freeze({...Object.freeze(api),feedbackSubmitted,stats:engine.stats,
    get enabled(){return enabled();},
    flush:options=>flush(options??{}),
    dispose:browserDisposer(()=>{
      frameStop=true;
      if(frameHandle){cancelFrame?.(frameHandle);frameHandle=0;}
      document?.removeEventListener?.('visibilitychange',hidden);
      window?.removeEventListener?.('pagehide',pagehide);
      window?.removeEventListener?.('error',onError);window?.removeEventListener?.('unhandledrejection',onRejection);
      document=window=hidden=cancelFrame=null;
      for(const restore of consoleRestore)restore();
      consoleRestore.length=0;
      engine.dispose();engine.dispose=null;
    }),
  });
}
