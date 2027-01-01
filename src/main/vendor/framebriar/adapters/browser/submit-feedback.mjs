// Explicit one-shot transport. Host owns review, access and retained retry state.
import {LIMITS,normalizeReport,digestHex} from '../../src/protocol.mjs';
import {parseRetryAfterMs} from './telemetry.mjs';
export class FeedbackSubmitError extends Error{
  constructor(code,message){super(message);this.name='FeedbackSubmitError';this.code=code;}
}
// Reviewed notes must already be text. The wire normalizer stringifies other
// values, which could silently turn an array or object into the user's report.
export function cloneReviewedReport(input){
  const report=structuredClone(input);
  if(report?.notes!==undefined&&typeof report.notes!=='string')throw Error('Invalid feedback notes');
  return normalizeReport(report);
}
const hash=async bytes=>digestHex(await crypto.subtle.digest('SHA-256',bytes));
// Shared prepare → optional media upload → ack delivery engine (used by both browser and Node adapters).
export async function deliverPreparedReport({frozen,mediaBody,baseUrl,fetchImpl=fetch,getToken,getAuthorization,signal,
  onProgress=()=>{},incidentAuth=false,dateRetryAfter=true,
  makeError=(code,message,extra)=>Object.assign(new FeedbackSubmitError(code,message),extra)}){
  const fail=(code,message,extra)=>{throw makeError(code,message,extra);};
  const requireValue=(ok,code,message)=>{if(!ok)fail(code,message);};
  const textOnly=frozen.media===null;
  const progress=phase=>{try{onProgress(Object.freeze({phase,reportId:frozen.id}));}catch{/* UI cannot change delivery. */}};
  const checkAbort=()=>{if(signal?.aborted)fail('cancelled','Submission cancelled; retry this same report to resolve uncertain delivery.');};
  checkAbort();progress('authorizing');
  let token,authorization;
  try{
    if(incidentAuth&&frozen.incident){authorization=await getAuthorization?.();token=authorization?.token;}
    else token=await getToken();
  }catch{token=undefined;}
  checkAbort();
  if(incidentAuth&&frozen.incident&&authorization?.feedbackCorrelationVersion!==1)
    fail('correlation-unsupported','Incident feedback is retained until the current service supports it.');
  requireValue(typeof token==='string'&&/^[A-Za-z0-9_-]{16,256}$/.test(token),
    'access-required','Approved feedback access is unavailable.');
  const body=JSON.stringify(frozen);
  async function request(path,options){
    checkAbort();let response;
    const timeout=AbortSignal.timeout(30000);
    try{response=await fetchImpl(baseUrl+path,{...options,redirect:'error',
      signal:signal?AbortSignal.any([signal,timeout]):timeout,
      headers:{...options.headers,authorization:`Bearer ${token}`}});}
    catch{checkAbort();fail('network','Delivery could not be confirmed. Retry this same reviewed report.');}
    checkAbort();
    if(!response.ok){
      const status=response.status;await response.body?.cancel();
      if(status===401||status===403)fail('access-required','Feedback access is missing, expired or not permitted for this game.');
      if(status===409)fail('conflict','This report conflicts with an existing submission. Keep it for review.');
      if(status===429||status===503){
        const header=response.headers?.get?.('retry-after'),trimmed=typeof header==='string'?header.trim():'';
        let delay=0;
        if(/^\d+$/.test(trimmed)){const s=Number(trimmed);delay=!Number.isFinite(s)||s>=86400?86400000:s*1000;}
        else if(dateRetryAfter&&/^[A-Za-z]/.test(trimmed))delay=parseRetryAfterMs(trimmed,Date.now(),86400000)??0;
        fail(status===429?'quota':'unavailable','Feedback is temporarily unavailable.',
          {retryAfterMs:Math.min(86400000,Math.max(0,delay))});
      }
      if(status>=500||status===408)fail('unavailable','Feedback is temporarily unavailable.');
      if(status>=400&&status<500)fail('permanent','The service rejected this report.');
      fail('rejected','The service did not accept this request. Keep the reviewed report.');
    }
    try{return await response.json();}catch{fail('invalid-ack','Delivery acknowledgement is invalid. Keep this report for retry.');}
  }
  try{
    progress('preparing');
    let ack=await request('',{method:'POST',headers:{'content-type':'application/json'},body});
    requireValue(ack?.id===frozen.id,'invalid-ack','Delivery acknowledgement does not match this report.');
    if(ack.status==='pending'){
      requireValue(!textOnly,'invalid-ack','Text-only feedback cannot require media upload.');
      requireValue(typeof ack.ticket==='string'&&/^[A-Za-z0-9_-]{43}$/.test(ack.ticket),
        'invalid-ack','Upload authorization is invalid. Keep this report for retry.');
      progress('uploading');
      ack=await request(`/${frozen.id}/media`,{method:'PUT',headers:{'content-type':'image/png','x-upload-ticket':ack.ticket},body:mediaBody});
    }
    requireValue(ack?.id===frozen.id&&['ready','processed'].includes(ack.status),
      'invalid-ack','Delivery has not been confirmed for this report. Keep it for retry.');
    requireValue(ack.gameId===undefined||ack.gameId===frozen.gameId,'invalid-ack','Delivery game does not match this report.');
    progress('received');
    // Return only validated fields; never an arbitrary remote body or token.
    return Object.freeze({id:frozen.id,status:ack.status,gameId:frozen.gameId});
  }finally{token=undefined;}
}
export async function sendPreparedFeedback(options){
  const {report,media,endpoint,getToken,getAuthorization,onProgress=()=>{},signal}=options??{};
  const fail=(code,message)=>{throw new FeedbackSubmitError(code,message);};
  const requireValue=(ok,code,message)=>{if(!ok)fail(code,message);};
  requireValue(typeof endpoint==='string','invalid-input','Invalid reviewed report or intake URL.');
  let frozen,url;
  try{frozen=cloneReviewedReport(report);url=new URL(endpoint);}
  catch{fail('invalid-input','Invalid reviewed report or intake URL.');}
  requireValue(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash,
    'invalid-endpoint','A credential-free HTTPS intake URL is required.');
  if(!frozen.incident)requireValue(typeof getToken==='function','access-required','Approved feedback access is unavailable.');
  const textOnly=frozen.media===null;
  requireValue(textOnly?media===null:media instanceof Blob&&media.type==='image/png'&&media.size>0&&media.size<=LIMITS.media,
    'invalid-media','A reviewed PNG up to 8 MiB is required.');
  if(signal?.aborted)fail('cancelled','Submission cancelled; retry this same report to resolve uncertain delivery.');
  try{onProgress(Object.freeze({phase:'validating',reportId:frozen.id}));}catch{}
  // Read owned bytes once via Blob.prototype so neither overridden Blob methods nor a
  // mutated backing File can alter the PUT payload, and upload the zero-copy Uint8Array view.
  const mediaSize=textOnly?0:Object.getOwnPropertyDescriptor(Blob.prototype,'size').get.call(media);
  requireValue(textOnly||(frozen.media.type==='image/png'&&frozen.media.bytes===mediaSize),
    'invalid-media','Reviewed PNG length or hash does not match the report.');
  const bytes=textOnly?null:await Blob.prototype.arrayBuffer.call(media);
  if(signal?.aborted)fail('cancelled','Submission cancelled; retry this same report to resolve uncertain delivery.');
  requireValue(textOnly||(bytes.byteLength===frozen.media.bytes&&frozen.media.sha256===await hash(bytes)),
    'invalid-media','Reviewed PNG length or hash does not match the report.');
  return deliverPreparedReport({frozen,mediaBody:textOnly?null:new Uint8Array(bytes),
    baseUrl:url.href.replace(/\/$/,'')+'/v1/reports',getToken,getAuthorization,incidentAuth:true,signal,onProgress});
}
