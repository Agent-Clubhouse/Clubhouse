import { HTML_PREVIEW_LIMITS } from '../../shared/html-preview';

export function htmlPreviewCsp(remote: boolean, bootstrap = false, companionBase?: string): string {
  const web = remote && !bootstrap ? ' https: http:' : '';
  const sources = web + (!bootstrap && companionBase ? ' ' + companionBase : '');
  return `default-src 'none'; script-src ${bootstrap ? "'none'" : "'unsafe-inline'" + sources}; style-src ${bootstrap ? "'none'" : "'unsafe-inline'" + sources}; img-src data: blob:${sources}; font-src data: blob:${sources}; media-src data: blob:${sources}; connect-src ${sources.trim() || "'none'"}; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts`;
}
export function htmlPreviewHeaders(remote: boolean, bootstrap = false, companionBase?: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': htmlPreviewCsp(remote, bootstrap, companionBase),
    'X-DNS-Prefetch-Control': 'off',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Permissions-Policy':
      'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), payment=(), fullscreen=(), storage-access=()',
    'X-Content-Type-Options': 'nosniff',
  };
}
/** Fixed capability reduction, not an app preload/bridge. Native session guards remain authoritative. */
export const HTML_PREVIEW_GUARD = `(()=>{
  const deny=()=>{throw new DOMException('Unavailable in HTML Preview','SecurityError');};
  const lock=(object,key,value)=>{if(!object)return;try{Object.defineProperty(object,key,{value,writable:false,configurable:false});}catch{}};
  for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','WebSocket','WebTransport','Worker','SharedWorker','ShadowRealm'])lock(globalThis,name,deny);
  for(const object of [globalThis.Navigator&&Navigator.prototype,globalThis.navigator])for(const name of ['sendBeacon','getUserMedia','webkitGetUserMedia','mozGetUserMedia'])lock(object,name,deny);
  try{for(const object of [globalThis.MediaDevices&&MediaDevices.prototype,navigator.mediaDevices])for(const name of ['getUserMedia','getDisplayMedia'])lock(object,name,deny);}catch{}
})();`;

/** Runs only in the inert, isolated guest after PID and budget admission, never in app DOM/main. */
export function htmlPreviewPreparation(source: string): string {
  if (Buffer.byteLength(source, 'utf8') > HTML_PREVIEW_LIMITS.sourceBytes)
    throw new Error('HTML source exceeds the preview limit');
  return `(()=>{
    const parsed=new DOMParser().parseFromString(${JSON.stringify(source)},'text/html');
    for(const node of parsed.querySelectorAll('base,meta[http-equiv],iframe,frame,webview,object,embed'))node.remove();
    for(const node of parsed.querySelectorAll('link'))if(node.rel.split(/\\s+/).some(value=>['dns-prefetch','preconnect','prefetch','prerender'].includes(value.toLowerCase())))node.remove();
    for(const node of parsed.querySelectorAll('script'))if(node.type.toLowerCase()==='speculationrules')node.remove();
    const guard=parsed.createElement('script');guard.textContent=${JSON.stringify(HTML_PREVIEW_GUARD)};parsed.head.prepend(guard);
    return '<!doctype html>'+parsed.documentElement.outerHTML;
  })()`;
}
export const HTML_PREVIEW_BOOTSTRAP =
  '<!doctype html><html><head><meta charset="utf-8"></head><body>Preparing isolated HTML preview…</body></html>';
