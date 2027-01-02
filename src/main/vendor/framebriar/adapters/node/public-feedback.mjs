// Public v2 feedback and donated replays for Node and Electron main processes: the browser client
// (adapters/browser/public-feedback.mjs) over a transport the service accepts from native apps.
import http from 'node:http';
import https from 'node:https';
import {createPublicFeedbackClient,submitPublicFeedback as submit,donateReplay as donate} from '../browser/public-feedback.mjs';

export {PublicFeedbackError} from '../browser/public-feedback.mjs';

const MAX_REPLY_BYTES=64*1024;
// Not fetch: Node's always sends Sec-Fetch-Mode: cors, and the service refuses that without an Origin
// because it looks like a browser hiding one. Redirects are returned as they are, never followed.
function nativeFetch(url,{method,headers,body,signal}){
  return new Promise((resolve,reject)=>{
    const request=(url.startsWith('https:')?https:http).request(url,{method,headers,signal},async response=>{
      try{
        const chunks=[];let size=0;
        for await(const chunk of response){
          if((size+=chunk.length)>MAX_REPLY_BYTES)throw Error('Reply too large');
          chunks.push(chunk);
        }
        resolve({ok:response.statusCode>=200&&response.statusCode<300,status:response.statusCode,
          headers:new Headers(Object.entries(response.headers).map(([name,value])=>[name,String(value)])),
          text:async()=>Buffer.concat(chunks).toString()});
      }catch(e){reject(e);}
    });
    request.on('error',reject);
    request.end(body);
  });
}
// Supplies the transport. Anything but an options object goes through unchanged, for the client to refuse.
const native=(options={})=>options!==null&&typeof options==='object'&&!Array.isArray(options)
  ?{...options,fetchImpl:options.fetchImpl===undefined?nativeFetch:options.fetchImpl}:options;
export const createPublicFeedback=options=>createPublicFeedbackClient(native(options));
export const submitPublicFeedback=async options=>submit(native(options));
export const donateReplay=async options=>donate(native(options));
