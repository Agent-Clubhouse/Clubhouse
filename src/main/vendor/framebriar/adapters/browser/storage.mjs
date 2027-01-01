// Bounded IDB operations. A timed-out commit may be uncertain: retry the same UUID.
const failure=(code,stage)=>Object.assign(new Error('Local storage unavailable'),{code,stage});
const cancelled=stage=>Object.assign(new DOMException('Local save cancelled','AbortError'),{stage});
export function openDatabase({indexedDB=globalThis.indexedDB,name,version=1,upgrade,signal,timeoutMs=3000}){
  return new Promise((resolve,reject)=>{
    if(!indexedDB||signal?.aborted){reject(signal?.aborted?cancelled('open'):failure('storage-unavailable','open'));return;}
    let done=false,request,timer;
    const end=(error,db)=>{if(done){db?.close();return;}done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(db);};
    const abort=()=>end(cancelled('open'));signal?.addEventListener('abort',abort,{once:true});
    timer=setTimeout(()=>end(failure('storage-timeout','open')),timeoutMs);
    try{request=version===null?indexedDB.open(name):indexedDB.open(name,version);
      request.onupgradeneeded=()=>{if(done){request.transaction?.abort();return;}try{upgrade?.(request.result,request.transaction);}catch{request.transaction?.abort();end(failure('storage-unavailable','open'));}};
      request.onerror=request.onblocked=()=>end(failure('storage-unavailable','open'));
      // Close on another page's upgrade, or this connection blocks it and every open queued behind it.
      request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>db.close();end(null,db);};
    }catch{end(failure('storage-unavailable','open'));}
  });
}
export function transact(db,stores,mode,body,{signal,timeoutMs=3000}={}){
  return new Promise((resolve,reject)=>{
    if(signal?.aborted){reject(cancelled('transaction'));return;}
    let tx,done=false,result,error,timer,fallback;
    const end=e=>{if(done)return;done=true;clearTimeout(timer);clearTimeout(fallback);signal?.removeEventListener('abort',abort);e?reject(e):resolve(result);};
    const stop=e=>{error=e;try{tx.abort();}catch{/* Completion can already be queued. */}
      fallback??=setTimeout(()=>end(failure('storage-uncertain','uncertain')),50);};
    const abort=()=>stop(cancelled('transaction'));
    try{tx=db.transaction(stores,mode);
      tx.oncomplete=()=>end();
      tx.onabort=()=>end(error||failure('storage-unavailable','transaction'));
      // An error event can be canceled while the transaction continues. Confirm abort (or
      // completion) before describing its outcome; a missing terminal event stays uncertain.
      tx.onerror=()=>stop(error||failure('storage-unavailable','transaction'));
      signal?.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>stop(failure('storage-timeout','transaction')),timeoutMs);
      if(signal?.aborted){abort();return;}
      body(tx,v=>{result=v;},stop);
    }catch{
      const unavailable=failure('storage-unavailable','transaction');
      if(tx)stop(unavailable);else end(unavailable);
    }
  });
}
