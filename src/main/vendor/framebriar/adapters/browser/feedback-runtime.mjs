// Optional private-host seam. Missing config fails closed; never a package token.
import {openDatabase,transact} from './storage.mjs';
// Saved unsubscribe functions need only the listener and its set. Creating
// them inside the publisher can keep its storage and read callbacks alive.
export const unsubscribeHandle=(listeners,fn)=>()=>listeners.delete(fn);

// Tolerated on upper bounds only: a device clock behind the issuer's sees its deadlines as further away.
export const CLOCK_SKEW=5*60000;
export const FEEDBACK_ENDPOINT='https://framebriar-masra91-poc.azurewebsites.net/api';
const MONTH_DAYS=[0,31,28,31,30,31,30,31,31,30,31,30,31];
const TOKEN_RE=/^[A-Za-z0-9_-]{43}$/;
// Date.parse coerces arrays and normalizes impossible calendar days (e.g. February 30).
export function validDeadline(value){
  if(typeof value!=='string'||value.length<11)return false;
  if(value.charCodeAt(4)!==45||value.charCodeAt(7)!==45||value.charCodeAt(10)!==84)return false;
  const y0=value.charCodeAt(0)-48,y1=value.charCodeAt(1)-48,y2=value.charCodeAt(2)-48,y3=value.charCodeAt(3)-48;
  const m0=value.charCodeAt(5)-48,m1=value.charCodeAt(6)-48,d0=value.charCodeAt(8)-48,d1=value.charCodeAt(9)-48;
  if((y0|y1|y2|y3|m0|m1|d0|d1)<0||y0>9||y1>9||y2>9||y3>9||m0>9||m1>9||d0>9||d1>9)return false;
  const month=m0*10+m1,day=d0*10+d1;
  if(month<1||month>12||day<1)return false;
  const year=y0*1000+y1*100+y2*10+y3;
  const maxDay=month===2&&((year&3)===0&&(year%100!==0||year%400===0))?29:MONTH_DAYS[month];
  if(day>maxDay)return false;
  const len=value.length;
  if((len===24&&value.charCodeAt(19)===46&&value.charCodeAt(23)===90)||(len===20&&value.charCodeAt(19)===90)){
    if(value.charCodeAt(13)===58&&value.charCodeAt(16)===58){
      const h0=value.charCodeAt(11)-48,h1=value.charCodeAt(12)-48,n0=value.charCodeAt(14)-48,n1=value.charCodeAt(15)-48,s0=value.charCodeAt(17)-48,s1=value.charCodeAt(18)-48;
      if((h0|h1|n0|n1|s0|s1)>=0&&h0<=9&&h1<=9&&n0<=9&&n1<=9&&s0<=9&&s1<=9&&h0*10+h1<=23&&n0*10+n1<=59&&s0*10+s1<=59){
        if(len===20)return true;
        const f0=value.charCodeAt(20)-48,f1=value.charCodeAt(21)-48,f2=value.charCodeAt(22)-48;
        if((f0|f1|f2)>=0&&f0<=9&&f1<=9&&f2<=9)return true;
      }
    }
  }
  return Number.isFinite(Date.parse(value));
}
const HOST_REF=/^[A-Za-z0-9._:-]{1,128}$/;
// The local ref when the host supplies none: durable across reloads, replaced by clearAccess().
function mintedRef({gameId,indexedDB}){
  const name=`framebriar-runtime-enrollment-v1-${encodeURIComponent(FEEDBACK_ENDPOINT)}-${gameId}`;
  async function run(fn){
    const db=await openDatabase({indexedDB,name,upgrade:db=>db.createObjectStore('enrollment')});
    try{return await transact(db,'enrollment','readwrite',(tx,done)=>{const object=tx.objectStore('enrollment'),r=object.get('current');r.onsuccess=()=>done(fn(r.result,object));});}finally{db.close();}
  }
  const saveNew=(_old,object)=>{const next=crypto.randomUUID();object.put(next,'current');return next;};
  return {current:()=>run((old,object)=>typeof old==='string'?old:saveNew(old,object)),replace:()=>run(saveNew)};
}
// enrollmentRef: optional opaque host value (or function returning it, or null when there is no
// enrollment), stable for one account/enrollment and changed by any switch, like replay's
// storageScope. Without it the SDK can't see an account switch that skips clearAccess().
export async function loadFeedbackRuntime({gameId,buildSha,fetchImpl=fetch,now=()=>Date.now(),enrollmentRef:hostRef,indexedDB=globalThis.indexedDB}) {
  const disabled=Object.freeze({enabled:false});
  const match=value=>value?.v===1 && value.enabled===true && value.gameId===gameId &&
    value.buildSha===buildSha && value.endpoint===FEEDBACK_ENDPOINT;
  const options={cache:'no-store',credentials:'omit',redirect:'error'};
  try {
    const response=await fetchImpl('/framebriar/runtime',{...options,signal:AbortSignal.timeout(10000)});
    if(!response.ok)return disabled;
    const config=await response.json();if(!match(config))return disabled;
    let access,generation=0,rotateTarget=0,rotatedTo=0,rotation=Promise.resolve();
    const minted=hostRef===undefined?mintedRef({gameId,indexedDB}):null;
    const settleRotation=()=>rotation=rotation.catch(()=>{}).then(async()=>{
      while(rotatedTo<rotateTarget){const target=rotateTarget;await minted.replace();rotatedTo=target;}
    });
    async function enrollmentState(){
      if(minted){await settleRotation();return Object.freeze({enrollmentRef:await minted.current(),active:true});}
      const value=typeof hostRef==='function'?await hostRef():hostRef;
      if(value===null)return Object.freeze({enrollmentRef:null,active:false});
      if(typeof value!=='string'||!HOST_REF.test(value)||value==='unbound')throw Error('Invalid host enrollmentRef');
      return Object.freeze({enrollmentRef:value,active:true});
    }
    async function getToken(){
      if(access && access.expiresAtMs>now())return access.token;
      access=undefined;
      const ticket=generation;
      try {
        const result=await fetchImpl('/framebriar/access',{...options,method:'POST',
          headers:{'content-type':'application/json'},body:JSON.stringify({v:1,gameId,buildSha}),signal:AbortSignal.timeout(10000)});
        if(!result.ok || ticket!==generation)return undefined;
        const value=await result.json();
        const expiresAtMs=validDeadline(value?.expiresAt)?Date.parse(value.expiresAt):NaN;
        if(ticket!==generation || !match(value) || !(expiresAtMs>now()) ||
          typeof value.token!=='string' || !TOKEN_RE.test(value.token))return undefined;
        access={token:value.token,expiresAt:value.expiresAt,expiresAtMs};return access.token;
      } catch {return undefined;}
    }
    return Object.freeze({enabled:true,endpoint:FEEDBACK_ENDPOINT,getToken,enrollmentState,
      // The ref is read again after the token, in case the account moved during the handoff.
      async getTokenFor(ref){
        try{
          if((await enrollmentState()).enrollmentRef!==ref)return undefined;
          const ticket=generation,token=await getToken();
          return ticket===generation&&(await enrollmentState()).enrollmentRef===ref?token:undefined;
        }catch{return undefined;}
      },
      clearAccess(){generation++;access=undefined;if(minted){rotateTarget++;void settleRotation().catch(()=>{});}}});
  } catch {return disabled;}
}
