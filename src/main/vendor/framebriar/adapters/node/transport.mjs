// One-shot report delivery (Node adapter over adapters/browser/submit-feedback.mjs):
// POST /v1/reports prepares; a pending reply carries a ticket for PUT /v1/reports/:id/media.
// Text-only reports (media:null) are ready after prepare. Errors carry a retry `code`.
import {validEndpoint} from './access.mjs';
import {createHash} from 'node:crypto';
import {LIMITS} from '../../src/protocol.mjs';
import {cloneReviewedReport,deliverPreparedReport} from '../browser/submit-feedback.mjs';

export class FeedbackDeliveryError extends Error{
  constructor(code,message,extra={}){super(message);this.name='FeedbackDeliveryError';this.code=code;Object.assign(this,extra);}
}
export const PNG_SIGNATURE=Buffer.from([137,80,78,71,13,10,26,10]);
export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export const isPng=bytes=>Buffer.isBuffer(bytes)&&bytes.length>PNG_SIGNATURE.length&&bytes.subarray(0,8).equals(PNG_SIGNATURE);

export async function sendReport(options){
  const {report,png=null,endpoint,getToken,getAuthorization,fetchImpl=(...a)=>fetch(...a),signal}=options??{};
  if(!validEndpoint(endpoint))throw new FeedbackDeliveryError('invalid-input','Invalid intake URL.');
  let frozen;
  try{frozen=cloneReviewedReport(report);}catch{throw new FeedbackDeliveryError('invalid-input','Invalid reviewed report.');}
  const textOnly=frozen.media===null;
  if(textOnly?png!==null:!(isPng(png)&&png.length<=LIMITS.media&&frozen.media.type==='image/png'&&frozen.media.bytes===png.length&&frozen.media.sha256===sha256(png)))
    throw new FeedbackDeliveryError('invalid-media','Reviewed PNG length or hash does not match the report.');
  return deliverPreparedReport({frozen,mediaBody:png,baseUrl:`${endpoint}/v1/reports`,fetchImpl,getToken,getAuthorization,signal,
    incidentAuth:true,dateRetryAfter:false,makeError:(code,message,extra)=>new FeedbackDeliveryError(code,message,extra)});
}
