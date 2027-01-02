// Feedback and donated replays for the public v2 service: no invitation, no stored credential, no telemetry.
// Nothing is sent until the host calls submitFeedback or donateReplay.
import {PUBLIC_LIMITS,PUBLIC_MEDIA_MIME,normalizeDonatedReplay,normalizePublicFeedback,digestHex} from '../../src/protocol.mjs';

// The image upload gets longer, for slow upstream links.
const TIMEOUT_MS=30_000,UPLOAD_TIMEOUT_MS=60_000,MAX_RETRY_AFTER_MS=86_400_000,RECEIPT_LIMIT=4096;

// status is the HTTP status, or null when the service did not answer or was never asked.
export class PublicFeedbackError extends Error{
  constructor(code,message,{status=null,retryAfterMs=null}={}){
    super(message);
    this.name='PublicFeedbackError';
    this.code=code;this.status=status;this.retryAfterMs=retryAfterMs;this.costPaused=code==='COST_PAUSED';
  }
}
const fail=(code,message,extra)=>{throw new PublicFeedbackError(code,message,extra);};
const need=(ok,code,message,extra)=>{if(!ok)fail(code,message,extra);};

// Options left out mean none. Anything else that is not an object is refused.
function record(value,message='An options object is required.'){
  if(value===undefined)return {};
  need(value!==null&&typeof value==='object'&&!Array.isArray(value),'invalid-input',message);
  return value;
}
function timestamp(now){
  try{
    const time=now();
    if(typeof time==='number')return new Date(time).toISOString();
  }catch{/* A clock that throws, or a time no Date can hold. */}
  return fail('invalid-input','The clock did not return a valid time.');
}
function baseUrl(endpoint){
  let url;
  try{url=new URL(endpoint);}catch{}
  const local=url?.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname);
  need(typeof endpoint==='string'&&url&&(url.protocol==='https:'||local)&&!url.username&&!url.password&&!/[?#]/.test(endpoint),
    'invalid-endpoint','A credential-free HTTPS service URL is required.');
  return url.href.replace(/\/+$/,'');
}
// Runs the service's own checks first, so a request it would refuse never uses any of the player's allowance.
function normalize(fn,input,tooLarge){
  try{return fn(input);}
  catch(e){return fail(e.status===413?tooLarge:'invalid-input',typeof e.status==='number'?e.message:'Invalid input');}
}
// Copies the image, so later changes by the host cannot alter what was hashed.
async function readMedia(media){
  const invalid='A PNG or JPEG image is required.';
  need(typeof media==='object','invalid-media',invalid);
  const blob=media instanceof Blob,{type}=media,source=blob?media:media.bytes;
  need(PUBLIC_MEDIA_MIME.includes(type),'invalid-media',invalid);
  // By tag, so that arrays from another realm, such as an Electron preload script, are accepted.
  const tag=Object.prototype.toString.call(source);
  need(blob||tag==='[object Uint8Array]'||tag==='[object ArrayBuffer]','invalid-media',invalid);
  const size=blob?media.size:source.byteLength;
  need(size>0,'invalid-media',invalid);
  need(size<=PUBLIC_LIMITS.mediaBytes,'media-too-large','The image is over 2 MiB.');
  let bytes;
  try{
    bytes=new Uint8Array(blob?await media.arrayBuffer():source);
    // The constructor copies typed arrays across realms but aliases a raw buffer.
    if(!blob&&!ArrayBuffer.isView(source))bytes=bytes.slice();
  }
  catch{fail('invalid-media','The image could not be read.');}
  const sha256=digestHex(await crypto.subtle.digest('SHA-256',bytes));
  return {bytes,reserve:{type,bytes:bytes.length,sha256}};
}
const correlate=correlation=>{
  const {matchId=null,sessionId=null,traceId=null}=record(correlation??undefined,'Correlation must be an object.');
  return {matchId,sessionId,traceId};
};
function retryAfter(response){
  const seconds=response.headers.get('retry-after')?.trim();
  return /^\d+$/.test(seconds??'')?Math.min(MAX_RETRY_AFTER_MS,Number(seconds)*1000):null;
}
// The reply as text, or null as soon as it is over the limit, without reading the rest.
async function readBoundedText(response,limit){
  const reader=response.body?.getReader?.();
  // A simple fetchImpl may offer only text().
  if(!reader){const text=await response.text();return text.length<=limit?text:null;}
  const decoder=new TextDecoder();
  let text='',size=0;
  for(;;){
    const {done,value}=await reader.read();
    if(done)return text+decoder.decode();
    if((size+=value.byteLength)>limit){reader.cancel().catch(()=>{});return null;}
    text+=decoder.decode(value,{stream:true});
  }
}
function refuse(response,body){
  const {status}=response;
  const [code,message]=status===503&&body?.code==='COST_PAUSED'?['COST_PAUSED','Feedback is paused to stay within its budget.']:
    status===429?['rate-limited','Too much feedback was sent recently.']:
    status===403?['forbidden','The service does not accept feedback from this app or website.']:
    status===401?['upload-expired','The upload was not accepted in time. Send the same feedback again.']:
    status===409?['conflict','Different content was already sent under this ID.']:
    status===408||status>=500?['unavailable','Feedback is temporarily unavailable.']:
    ['rejected','The service rejected this request.'];
  fail(code,message,{status,retryAfterMs:status===429||status===503?retryAfter(response):null});
}

export function createPublicFeedbackClient(options){
  const {endpoint,gameId,buildSha=null,fetchImpl=globalThis.fetch,now=()=>Date.now()}=record(options);
  const base=baseUrl(endpoint);
  need(typeof fetchImpl==='function','invalid-input','fetch is unavailable.');
  const checkAbort=signal=>{
    // By tag, like the image below, so that a signal from another realm is accepted.
    need(signal==null||Object.prototype.toString.call(signal)==='[object AbortSignal]','invalid-input','signal must be an AbortSignal.');
    need(!signal?.aborted,'cancelled','Sending was cancelled. It may already have arrived.');
  };
  async function request(path,{method,type,body,headers,signal}){
    checkAbort(signal);
    const timeout=AbortSignal.timeout(method==='PUT'?UPLOAD_TIMEOUT_MS:TIMEOUT_MS);
    let response,text;
    try{
      response=await fetchImpl(base+path,{method,body,headers:{'content-type':type,...headers},credentials:'omit',redirect:'error',
        cache:'no-store',signal:signal?AbortSignal.any([signal,timeout]):timeout});
      text=await readBoundedText(response,RECEIPT_LIMIT);
    }catch{
      checkAbort(signal);
      fail('network','Delivery could not be confirmed. Send the same content again with the same ID.');
    }
    let receipt=null;
    if(text!==null)try{receipt=JSON.parse(text);}catch{}
    if(!response.ok)refuse(response,receipt);
    return receipt;
  }
  const confirm=(ok,message='The service sent an unexpected reply.')=>need(ok,'invalid-ack',message);
  return Object.freeze({
    // Sending the same content again with the same id and capturedAt never creates a second report.
    async submitFeedback(input){
      const {category,notes='',media=null,correlation={},id=crypto.randomUUID(),capturedAt=timestamp(now),signal,onProgress}=record(input);
      checkAbort(signal);
      const image=media===null?null:await readMedia(media);
      const report=normalize(normalizePublicFeedback,{v:2,id,gameId,buildSha,category,notes,capturedAt,...correlate(correlation),
        media:image?.reserve??null},'invalid-input');
      const progress=phase=>{try{onProgress?.(Object.freeze({phase,reportId:report.id}));}catch{/* The host's UI cannot stop delivery. */}};
      progress('preparing');
      let receipt=await request('/v2/feedback',{method:'POST',type:'application/json',body:JSON.stringify(report),signal});
      if(receipt?.status==='pending'){
        confirm(image&&receipt.id===report.id&&typeof receipt.ticket==='string'&&/^[A-Za-z0-9_-]{43}$/.test(receipt.ticket));
        progress('uploading');
        receipt=await request(`/v2/feedback/${report.id}/media`,{method:'PUT',type:image.reserve.type,body:image.bytes,
          headers:{'x-upload-ticket':receipt.ticket},signal});
      }
      confirm(receipt?.id===report.id&&receipt.gameId===report.gameId&&['ready','processed'].includes(receipt.status));
      progress('received');
      return receipt;
    },
    // Call only from the player's own action, such as a Donate button. Never automatically.
    async donateReplay(input){
      const {events,startedAt,endedAt,outcome=null,correlation={},feedbackId=null,userConfirmed=false,id=crypto.randomUUID(),signal}=record(input);
      need(userConfirmed===true,'confirmation-required','The player must confirm before a replay is donated.');
      const donation=normalize(normalizeDonatedReplay,{v:2,id,gameId,buildSha,userConfirmed,startedAt,endedAt,outcome,
        ...correlate(correlation),feedbackId,events},'replay-too-large');
      const receipt=await request('/v2/replays/donate',{method:'POST',type:'application/json',body:JSON.stringify(donation),signal});
      confirm(receipt?.id===donation.id&&receipt.gameId===donation.gameId&&receipt.accepted===true);
      return receipt;
    },
  });
}
// One call each, for hosts that keep no client: the client's options and the submission's together.
export async function submitPublicFeedback(options){
  const {endpoint,gameId,buildSha,fetchImpl,now,...feedback}=record(options);
  return createPublicFeedbackClient({endpoint,gameId,buildSha,fetchImpl,now}).submitFeedback(feedback);
}
export async function donateReplay(options){
  const {endpoint,gameId,buildSha,fetchImpl,now,...donation}=record(options);
  return createPublicFeedbackClient({endpoint,gameId,buildSha,fetchImpl,now}).donateReplay(donation);
}
