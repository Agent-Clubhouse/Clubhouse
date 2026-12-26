/** #5998 §1.3 Electron 45.6.1 proof profile, shared by the product host manager. */
import { AGENT_ARTIFACT_IPC } from '../../shared/ipc-channels';
import { app, BrowserWindow, WebContentsView, ipcMain, session, webContents, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from 'electron';
import { createHash, randomUUID } from 'crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HtmlPreviewProxy, htmlPreviewNetworkUrl } from './html-preview-network';
import { HtmlPreviewBudget } from './html-preview-budget';
import { artifactJson, artifactOperation, type ArtifactOperation } from './agent-artifact/validation';

export const AGENT_ARTIFACT_ELECTRON = '45.6.1';
export const AGENT_ARTIFACT_GUARD = `(()=>{
'use strict';
const deny=()=>{throw new DOMException('Unavailable in Agent Artifact','SecurityError');};
const lock=(object,key)=>{if(object)Object.defineProperty(object,key,{value:deny,writable:false,configurable:false});};
const getter=(object,key)=>{if(object)Object.defineProperty(object,key,{get:deny,set:deny,configurable:false});};
for(const key of ['WebSocket','WebTransport','EventSource','RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','Worker','SharedWorker','BroadcastChannel','ShadowRealm'])lock(globalThis,key);
for(const key of ['localStorage','sessionStorage','indexedDB','caches'])getter(globalThis,key);
for(const object of [Navigator.prototype,navigator]){
 for(const key of ['sendBeacon','getUserMedia','webkitGetUserMedia','mozGetUserMedia','registerProtocolHandler'])lock(object,key);
 for(const key of ['serviceWorker','storage','locks'])getter(object,key);
}
if(globalThis.StorageManager)for(const key of ['getDirectory','persist','persisted','estimate'])lock(StorageManager.prototype,key);
if(globalThis.MediaDevices)for(const key of ['getUserMedia','getDisplayMedia'])lock(MediaDevices.prototype,key);
for(const object of [Document.prototype,globalThis.HTMLDocument&&HTMLDocument.prototype,document])getter(object,'cookie');
})();`;
const guardHash = createHash('sha256').update(AGENT_ARTIFACT_GUARD).digest('base64');
interface InlineHashes { scripts: Set<string>; styles: Set<string> }
const jsType = /^(?:module|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i;
const rawTextTags = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'iframe', 'noembed', 'noframes', 'xmp']);

// This scanner belongs to the standalone sandbox proof's fixed module graph. Walk
// forward only, including over quoted '>' and raw text. Never serialize the HTML.
export function artifactInlineHashes(html: string): InlineHashes {
  const scripts = new Set<string>(), styles = new Set<string>();
  const tag = /<(\/?)([a-z][^ \t\n\f\r/>]*)/iy;
  const attribute = /([^ \t\n\f\r=/>]+)(?:[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"]*)"|'([^']*)'|([^ \t\n\f\r>]*)))?/y;
  const endComment = /--!?>/g;
  const rawToken = /<!--|-->|<\/?([a-z]+)(?=[ \t\n\f\r/>])/ig;
  let i = 0;
  while ((i = html.indexOf('<', i)) !== -1) {
    if (html.startsWith('<!--', i)) {
      endComment.lastIndex = i + 4;
      if (html.startsWith('>', i + 4)) i += 5;
      else if (html.startsWith('->', i + 4)) i += 6;
      else if (endComment.exec(html)) i = endComment.lastIndex;
      else break;
      continue;
    }
    if (html[i + 1] === '!' || html[i + 1] === '?') {
      i = html.indexOf('>', i + 2);
      if (i < 0) break;
      continue;
    }
    tag.lastIndex = i;
    const opening = tag.exec(html);
    if (!opening) { i++; continue; }
    i = tag.lastIndex;
    const name = opening[2].toLowerCase();
    let type: string | undefined, src = false;
    while (i < html.length && html[i] !== '>') {
      attribute.lastIndex = i;
      const attr = attribute.exec(html);
      if (!attr) { i++; continue; }
      i = attribute.lastIndex;
      if (name !== 'script') continue;
      const key = attr[1].toLowerCase();
      if (key === 'src') src = true;
      if (key === 'type') type ??= (attr[2] ?? attr[3] ?? attr[4] ?? '').trim();
    }
    i++;
    if (opening[1]) continue;
    if (name === 'plaintext') break;
    if (!rawTextTags.has(name)) continue;
    const start = i;
    rawToken.lastIndex = start;
    let escaped = false, doubleEscaped = false;
    for (;;) {
      const token = rawToken.exec(html);
      if (!token) return { scripts, styles };
      // HTML's legacy script escaped/double-escaped states. A literal closing
      // tag otherwise terminates even inside a JS string or CSS comment.
      if (name === 'script') {
        if (token[0] === '<!--') escaped = true;
        if (token[0] === '-->') escaped = doubleEscaped = false;
        if (escaped && /^<script$/i.test(token[0])) doubleEscaped = true;
      }
      if (token[0][1] !== '/' || token[1]?.toLowerCase() !== name) continue;
      if (doubleEscaped) { doubleEscaped = false; continue; }
      i = token.index;
      break;
    }
    const target = name === 'style' ? styles : name === 'script' && !src && (!type || jsType.test(type)) ? scripts : null;
    if (!target || i === start) continue;
    // Bound response header growth even for pathological 32 MiB documents.
    if (scripts.size + styles.size >= 1024) break;
    const text = html.slice(start, i).replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD');
    target.add(createHash('sha256').update(text).digest('base64'));
  }
  return { scripts, styles };
}

/** A disclosure hint only. The network gates enforce consent independently. */
export function artifactHasRemoteUrls(text: string): boolean {
  const urls = /https?:\/\/|(?:^|["'=(\x60\s])\/\//gi;
  let match: RegExpExecArray | null;
  while ((match = urls.exec(text))) {
    const host = urls.lastIndex;
    if (text[host] !== '[' && !/[a-z0-9]/i.test(text[host] ?? '')) continue;
    // A bare JS line comment like "//TODO" isn't a host reference.
    if (match[0].trim() === '//' && !/^(?:[\w-]+(?:[./]|:\d)|\[)/.test(text.slice(host, host + 256))) continue;
    if (/^www\.w3\.org\/(?:2000\/svg|1999\/xlink|1999\/xhtml|XML\/1998\/namespace)(?:["'\x60\s>#)]|$)/i.test(text.slice(host, host + 48))) continue;
    return true;
  }
  return false;
}

function sources(hashes?: Set<string>): string {
  return hashes ? [...hashes].map(hash => " 'sha256-" + hash + "'").join('') : '';
}
export function agentArtifactCsp(remote: boolean, hashes?: InlineHashes): string {
  const styles = sources(hashes?.styles);
  const web = remote ? ' https: http:' : '';
  return `default-src 'none'; script-src 'self' 'sha256-${guardHash}'${sources(hashes?.scripts)}${web}; script-src-attr 'none'; style-src 'self'${styles}${web}; style-src-elem 'self'${styles}${web}; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:${web}; font-src 'self'${web}; connect-src 'self'${web}; frame-src 'none'; child-src 'none'; worker-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts`;
}
export function agentArtifactHeaders(remote: boolean, mime: string, hashes?: InlineHashes): Record<string, string> {
  return {
    'Content-Type': mime,
    'Content-Security-Policy': agentArtifactCsp(remote, hashes),
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-DNS-Prefetch-Control': 'off', 'Cache-Control': 'no-store',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), payment=(), fullscreen=(), storage-access=()',
    // Only GET resources from this view's sealed manifest reach these headers. Null is not authority.
    'Access-Control-Allow-Origin': 'null', 'Access-Control-Allow-Methods': 'GET',
    'Vary': 'Origin',
  };
}
export const agentArtifactMimeTypes: Readonly<Record<string, string>> = Object.freeze({
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
});
export interface ArtifactBinding {
  hostId: string; pairingIncarnation: string; projectId: string; agentId: string;
  artifactId: string; immutableVersion: string; clearGeneration: number;
}
export interface ArtifactEntry { name: string; bytes: Uint8Array }
/** Admitted bytes only: never resolves, opens or falls back to a filesystem path. */
export class AgentArtifactManifest {
  private readonly files = new Map<string, { bytes: Buffer; mime: string }>();
  readonly origin = `http://${randomUUID()}.agent-artifact.invalid`;
  readonly binding: Readonly<ArtifactBinding>;
  readonly hasRemoteUrls: boolean;
  private readonly hashes: InlineHashes;
  constructor(binding: ArtifactBinding, entries: readonly ArtifactEntry[]) {
    this.binding = Object.freeze({ ...binding });
    if (entries.length < 1 || entries.length > 500) throw new Error('agent-artifact:manifest');
    let total = 0;
    const names = new Set<string>();
    for (const entry of entries) {
      const parts = entry.name.split('/');
      const extension = entry.name.split('.').pop() || '';
      if (entry.name.length > 240 || parts.length > 16 || parts.some((part) => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) || /[. ]$/.test(part)) || names.has(entry.name.toLowerCase()) || !Object.prototype.hasOwnProperty.call(agentArtifactMimeTypes, extension) || (extension === 'html' && entry.name !== 'index.html')) throw new Error('agent-artifact:manifest');
      names.add(entry.name.toLowerCase());
      total += entry.bytes.byteLength;
      if (total > 32 * 1024 * 1024) throw new Error('agent-artifact:manifest');
      this.files.set(entry.name, { bytes: Buffer.from(entry.bytes), mime: agentArtifactMimeTypes[extension] });
    }
    const entry = this.files.get('index.html');
    if (!entry) throw new Error('agent-artifact:manifest');
    this.hashes = artifactInlineHashes(entry.bytes.toString('utf8'));
    this.hasRemoteUrls = [...this.files.values()].some(file => file.mime.startsWith('text/') && artifactHasRemoteUrls(file.bytes.toString('utf8')));
  }
  has(url: string): boolean {
    return url.startsWith(this.origin + '/') && this.files.has(url.slice(this.origin.length + 1));
  }
  bytesFor(url: string): number {
    if (!this.has(url)) return 0;
    const name = url.slice(this.origin.length + 1);
    return this.files.get(name)!.bytes.length + (name === 'index.html' ? Buffer.byteLength('<!doctype html><script>' + AGENT_ARTIFACT_GUARD + '</script>') : 0);
  }
  response(request: Request, remote: boolean): Response {
    if (request.method !== 'GET' || !this.has(request.url) || request.headers.has('Cookie') || request.headers.has('Authorization')) return new Response('', { status: 403 });
    const name = request.url.slice(this.origin.length + 1), entry = this.files.get(name)!;
    const headers = agentArtifactHeaders(remote, entry.mime, name === 'index.html' ? this.hashes : undefined);
    if (name === 'index.html') {
      // The first parser token is fixed host script. Only its hash and sealed inline bodies are authorized.
      const document = '<!doctype html><script>' + AGENT_ARTIFACT_GUARD + '</script>' + entry.bytes.toString('utf8');
      if (Buffer.byteLength(document) > 32 * 1024 * 1024) return new Response('', { status: 413 });
      return new Response(document, { headers });
    }
    return new Response(new Uint8Array(entry.bytes), { headers });
  }
}
/** A per-view authenticated HTTP transport keeps companions inside Chromium's real CorsURLLoader. */
export class AgentArtifactManifestProxy {
  private readonly server: http.Server;
  private readonly sockets = new Set<Socket>();
  private closed = false;
  private closing?: Promise<void>;
  private pending = 0;
  constructor(private readonly options: { live(): boolean; respond(request: Request): Promise<Response> }, token: string) {
    const authorization = 'Basic ' + Buffer.from('clubhouse:' + token).toString('base64');
    this.server = http.createServer({ maxHeaderSize: 8192 }, (incoming, outgoing) => {
      void (async () => {
        if (incoming.headers['proxy-authorization'] !== authorization) {
          outgoing.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="Agent Artifact"', Connection: 'close' });
          outgoing.end(); return;
        }
        if (this.closed || !this.options.live() || incoming.method !== 'GET' || incoming.headers.cookie !== undefined || incoming.headers.authorization !== undefined || incoming.headers['transfer-encoding'] !== undefined || Number(incoming.headers['content-length'] || 0) !== 0 || this.pending >= 16) {
          outgoing.writeHead(403); outgoing.end(); return;
        }
        let url: URL;
        try { url = new URL(incoming.url || ''); }
        catch { // telemetry-exempt: malformed private proxy targets receive a bounded denial.
          outgoing.writeHead(403); outgoing.end(); return;
        }
        if (url.protocol !== 'http:' || url.username || url.password || url.hash || url.href !== incoming.url || incoming.headers.host !== url.host) {
          outgoing.writeHead(403); outgoing.end(); return;
        }
        this.pending++;
        try {
          const headers = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (value !== undefined && !['proxy-authorization', 'proxy-connection', 'connection', 'host'].includes(key)) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          }
          const response = await this.options.respond(new Request(url.href, { headers, credentials: 'omit' }));
          if (outgoing.destroyed || this.closed || !this.options.live()) { await response.body?.cancel(); outgoing.destroy(); return; }
          if (response.type === 'error') { outgoing.writeHead(403); outgoing.end(); return; }
          const responseHeaders: Record<string, string> = Object.create(null);
          response.headers.forEach((value, key) => { responseHeaders[key] = value; });
          outgoing.writeHead(response.status, responseHeaders);
          if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), outgoing, { signal: AbortSignal.timeout(15000) });
          else outgoing.end();
        } finally { this.pending--; }
      })().catch(() => { // telemetry-exempt: private proxy failures never export resource URLs, bodies or native errors.
        if (outgoing.destroyed) return;
        if (outgoing.headersSent) outgoing.destroy();
        else { outgoing.writeHead(403); outgoing.end(); }
      });
    });
    this.server.maxConnections = 16;
    this.server.requestTimeout = 15000;
    this.server.headersTimeout = 10000;
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
      socket.on('error', () => { /* telemetry-exempt: socket failures are private transport refusals. */ });
    });
    this.server.on('connect', (_request, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });
    this.server.on('upgrade', (_request, socket) => socket.destroy());
    this.server.on('clientError', (_error, socket) => socket.destroy());
  }
  async start(): Promise<number> {
    if (this.closed) throw new Error('agent-artifact:retired');
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve(); });
    });
    return (this.server.address() as AddressInfo).port;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    let finish!: () => void, fail!: (reason: unknown) => void;
    this.closing = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    void (async () => {
      const cancel = new AbortController();
      let failed = false;
      try {
        for (const socket of this.sockets) {
          try { socket.destroy(); }
          catch { // telemetry-exempt: continue closing other sockets; any native failure permanently refuses this shutdown fence.
            failed = true;
          }
        }
        if (this.server.listening) {
          // Handle both waits immediately; cancellation also removes their native event listeners.
          const stopped = once(this.server, 'close', { signal: cancel.signal }).then(() => true, () => false);
          const expired = once(AbortSignal.timeout(5000), 'abort', { signal: cancel.signal }).then(() => false, () => false);
          try { this.server.close(); }
          catch { // telemetry-exempt: abort the observed close wait and report only the bounded termination code.
            failed = true;
          }
          if (failed || !(await Promise.race([stopped, expired]))) throw new Error('agent-artifact:termination');
        } else if (failed) throw new Error('agent-artifact:termination');
      } catch { // telemetry-exempt: native transport shutdown errors never escape or permit session reuse.
        throw new Error('agent-artifact:termination');
      } finally { cancel.abort(); }
    })().then(finish, fail);
    return this.closing;
  }
}

/** Electron's HTTPS protocol interception bypasses native CORS; never synthesize upstream permission. */
export function agentArtifactRemoteCorsAllowed(request: Request, response: Response): boolean {
  const mode = request.headers.get('sec-fetch-mode'), destination = request.headers.get('sec-fetch-dest');
  if (mode === 'no-cors' && destination && destination !== 'empty') return true;
  const origin = response.headers.get('access-control-allow-origin');
  return request.credentials !== 'include' && (origin === '*' || origin === 'null');
}

export interface ArtifactAuthorization {
  guest: WebContents; frame: WebFrameMain; documentGeneration: string; url: string; live: boolean;
}
/** Sender/frame objects are native main-process identities; serialized Origin/IDs never authorize. */
export function authorizeAgentArtifact(binding: ArtifactAuthorization, event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>, generation: unknown): boolean {
  try {
    return binding.live && !binding.guest.isDestroyed() && event.sender === binding.guest &&
      event.senderFrame === binding.frame && binding.guest.mainFrame === binding.frame &&
      !binding.frame.parent && binding.frame.url === binding.url && generation === binding.documentGeneration;
  } catch { // telemetry-exempt: a detached native frame is an expected closed authorization boundary.
    return false;
  }
}
interface LiveGuest {
  authorization: ArtifactAuthorization;
  operate(operation: ArtifactOperation): Promise<unknown>;
  subscribed: boolean; pending: number; count: number; began: number; notification?: number;
}
const guests = new Map<number, LiveGuest>();
let installed = false;
function installBridge(): void {
  if (installed) return;
  installed = true;
  ipcMain.on(AGENT_ARTIFACT_IPC.DOCUMENT, (event) => {
    const guest = event.sender.isDestroyed() ? undefined : guests.get(event.sender.id);
    if (guest && event.senderFrame === event.sender.mainFrame && event.senderFrame?.url === guest.authorization.url) guest.authorization.frame = event.senderFrame;
    event.returnValue = guest && authorizeAgentArtifact(guest.authorization, event, guest.authorization.documentGeneration) ? guest.authorization.documentGeneration : null;
  });
  ipcMain.handle(AGENT_ARTIFACT_IPC.DATA, async (event, input: unknown) => {
    const guest = event.sender.isDestroyed() ? undefined : guests.get(event.sender.id);
    if (!guest || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('agent-artifact:denied');
    const envelope = input as Record<string, unknown>;
    if (Object.keys(envelope).length !== 2 || !Object.prototype.hasOwnProperty.call(envelope, 'operation') || !Object.prototype.hasOwnProperty.call(envelope, 'generation') || !authorizeAgentArtifact(guest.authorization, event, envelope.generation)) throw new Error('agent-artifact:denied');
    if (Date.now() - guest.began >= 1000) { guest.began = Date.now(); guest.count = 0; }
    if (++guest.count > 64 || guest.pending >= 8) throw new Error('agent-artifact:rate');
    artifactOperation(envelope.operation);
    guest.pending++;
    try {
      const generation = guest.authorization.documentGeneration;
      const operation = envelope.operation;
      if (operation.op === 'subscribe' || operation.op === 'unsubscribe') {
        guest.subscribed = operation.op === 'subscribe';
        return null;
      }
      let result: unknown;
      try { result = await guest.operate(operation); }
      catch { // telemetry-exempt: provider errors may contain host paths; only a closed code crosses the bridge.
        throw new Error('agent-artifact:unavailable');
      }
      if (!authorizeAgentArtifact(guest.authorization, event, generation)) throw new Error('agent-artifact:denied');
      artifactJson(result, 524288, 34);
      return result;
    } finally { guest.pending--; }
  });
}

/** Native destruction can finish asynchronously; an unobserved termination never permits scrub/reuse. */
export async function waitForAgentArtifactTermination(child: WebContents | undefined): Promise<void> {
  try {
    if (!child || child.isDestroyed()) return;
    await once(child, 'destroyed', { signal: AbortSignal.timeout(5000) });
    if (!child.isDestroyed()) throw new Error('agent-artifact:termination');
  } catch { // telemetry-exempt: termination deadlines/native failures use a closed code and permanently retire the slot.
    throw new Error('agent-artifact:termination');
  }
}

export interface AgentArtifactSandbox {
  readonly guest: { webContents: WebContents; isDestroyed(): boolean; setContentSize(width: number, height: number): void };
  readonly blockedRemoteRequests: number;
  setBounds(bounds: Electron.Rectangle | null): void;
  readonly manifest: AgentArtifactManifest;
  readonly documentGeneration: string;
  readonly manifestPort: number;
  /** Host UI only; changing consent always destroys the old document and fences callbacks. */
  load(remote?: boolean): Promise<void>;
  notify(revision: number): void;
  close(): Promise<void>;
}
let opening = 0;
const slots: Array<{ session: Electron.Session; state: 'leased' | 'available' | 'retired' }> = [];
/** Admitted immutable bytes only. Preserve the independently proven engine/profile exactly. */
export async function openAgentArtifactSandbox(options: {
  owner: WebContents; binding: ArtifactBinding; entries: readonly ArtifactEntry[];
  preload: string; operate(operation: ArtifactOperation): Promise<unknown>;
}): Promise<AgentArtifactSandbox> {
  if (!/(?:^|[\\/])agent-artifact-data\.js$/.test(options.preload)) throw new Error('agent-artifact:preload');
  if (process.versions.electron !== AGENT_ARTIFACT_ELECTRON) throw new Error('agent-artifact:unproven-engine');
  if (guests.size + opening >= 4 || options.owner.isDestroyed()) throw new Error('agent-artifact:budget');
  opening++;
  let manifest: AgentArtifactManifest;
  try { manifest = new AgentArtifactManifest(options.binding, options.entries); }
  catch (error) { opening--; throw error; }
  const ownerFrame = options.owner.mainFrame, ownerPid = options.owner.getOSProcessId();
  let slot = slots.find((candidate) => candidate.state === 'available');
  if (!slot) {
    if (slots.length >= 4) { opening--; throw new Error('agent-artifact:budget'); }
    slot = { session: session.fromPartition('agent-artifact-' + randomUUID(), { cache: false }), state: 'available' };
    slots.push(slot);
  }
  slot.state = 'leased';
  const acquiredSlot = slot, ses = slot.session;
  let closing: Promise<void> | undefined;
  let inertLoaded = false;
  let remote = false, closed = false, credit: string | null = null;
  let attached: BrowserWindow | undefined, nativeView: WebContentsView | undefined;
  let blockedRemoteRequests = 0;
  const detach = () => {
    if (attached && !attached.isDestroyed() && nativeView) attached.contentView.removeChildView(nativeView);
    attached = undefined;
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let registeredGuest: WebContents | undefined, registeredGuestId: number | undefined;
  let controller = new AbortController(), generation = randomUUID();
  let started = Date.now(), probeAt: number | undefined;
  let servedBytes = 0, resourceCount = 0;
  const budget = new HtmlPreviewBudget();
  const live = () => !closed && !options.owner.isDestroyed() && options.owner.mainFrame === ownerFrame && options.owner.getOSProcessId() === ownerPid;
  const retire = () => { void close().catch(() => { console.warn('Agent artifact session scrub failed; slot retired'); }); };
  const proxy = new HtmlPreviewProxy({ allowed: () => live() && remote, exceeded: retire }, randomUUID());
  const manifestToken = randomUUID();
  let manifestPort = 0;
  const serve = async (request: Request): Promise<Response> => {
    if (!live()) return new Response('', { status: 410 });
    if (request.url === manifest.origin + '/bootstrap' && request.method === 'GET') return new Response('<!doctype html><title>Preparing Agent Artifact</title>', { headers: { ...agentArtifactHeaders(false, 'text/html'), 'Content-Security-Policy': agentArtifactCsp(false).replace(/script-src [^;]+/, "script-src 'none'") } });
    if (request.url.startsWith(manifest.origin + '/')) {
      servedBytes += manifest.bytesFor(request.url);
      if (++resourceCount > 1024 || servedBytes > 32 * 1024 * 1024) { retire(); return new Response('', { status: 413 }); }
      return manifest.response(request, remote);
    }
    if (!remote || new URL(request.url).hostname.endsWith('.agent-artifact.invalid') || !htmlPreviewNetworkUrl(request.url)) return new Response('', { status: 403 });
    try {
      const response = await proxy.resource(request, controller.signal);
      if (new URL(request.url).protocol === 'https:' && !agentArtifactRemoteCorsAllowed(request, response)) {
        await response.body?.cancel();
        return Response.error();
      }
      return response;
    } catch { // telemetry-exempt: bounded denial; never report private URLs, bodies or native network errors.
      return Response.error();
    }
  };
  const manifestProxy = new AgentArtifactManifestProxy({ live, respond: serve }, manifestToken);
  const close = (): Promise<void> => {
    if (closed) return closing!;
    closed = true;
    credit = null;
    acquiredSlot.state = 'retired';
    const child = registeredGuest;
    if (registeredGuestId !== undefined) {
      const state = guests.get(registeredGuestId);
      if (state) state.authorization.live = false;
      guests.delete(registeredGuestId);
    }
    // Publish the shared fence before initiating guest destruction or fallible transport shutdown.
    let finish!: () => void, fail!: (reason: unknown) => void;
    closing = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    void (async () => {
      let failed = false;
      try {
        detach();
      } catch { // telemetry-exempt: native parent teardown must never skip closing the child.
        failed = true;
      }
      try {
        if (child && !child.isDestroyed()) child.close();
      } catch { // telemetry-exempt: continue transport cleanup while preserving retired state and the bounded termination failure.
        failed = true;
      }
      if (timer) clearInterval(timer);
      options.owner.off('destroyed', ownerGone);
      options.owner.off('render-process-gone', ownerGone);
      controller.abort();
      try { proxy.close(); }
      catch { // telemetry-exempt: keep closing the manifest transport; no raw broker shutdown error is exposed.
        failed = true;
      }
      let manifestClosed: Promise<boolean>;
      try { manifestClosed = manifestProxy.close().then(() => true, () => false); }
      catch { // telemetry-exempt: even a synchronous manifest shutdown failure cannot leave the bridge live or lose the close fence.
        manifestClosed = Promise.resolve(false);
      }
      await waitForAgentArtifactTermination(child);
      if (!(await manifestClosed) || failed) throw new Error('agent-artifact:termination');
      await ses.closeAllConnections();
      await ses.clearData();
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.clearCodeCaches({});
      await ses.clearHostResolverCache();
      await ses.clearAuthCache();
      ses.protocol.unhandle('https');
      acquiredSlot.state = 'available';
    })().then(finish, () => fail(new Error('agent-artifact:termination')));
    return closing;
  };
  const ownerGone = retire;
  try {
    const port = await proxy.start();
    manifestPort = await manifestProxy.start();
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: `http=127.0.0.1:${manifestPort};https=127.0.0.1:${port};socks=127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
    ses.setPermissionRequestHandler((_guest, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.allowNTLMCredentialsForDomains('');
    ses.setCertificateVerifyProc(null);
    for (const script of ses.getPreloadScripts()) ses.unregisterPreloadScript(script.id);
    ses.removeAllListeners('will-download');
    ses.on('will-download', (event) => event.preventDefault());
    ses.webRequest.onBeforeRequest((details, callback) => {
      let allowed = live();
      if (details.resourceType === 'mainFrame') { allowed &&= details.url === credit; credit = null; }
      else if (['subFrame', 'webSocket', 'ping', 'object', 'cspReport', 'other'].includes(details.resourceType)) allowed = false;
      else if (manifest.has(details.url)) allowed &&= ['script', 'stylesheet', 'image', 'font', 'xhr'].includes(details.resourceType);
      else if (details.url.startsWith('data:') || details.url.startsWith('blob:')) allowed &&= details.resourceType === 'image';
      else allowed &&= remote && !new URL(details.url).hostname.endsWith('.agent-artifact.invalid') && htmlPreviewNetworkUrl(details.url) && ['script', 'stylesheet', 'image', 'font', 'xhr'].includes(details.resourceType);
      if (!allowed && live() && /^https?:\/\//i.test(details.url) && !details.url.startsWith(manifest.origin + '/')) blockedRemoteRequests++;
      callback({ cancel: !allowed });
    });
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders };
      const speculative = Object.entries(headers).some(([key, value]) => /^(sec-)?purpose$/i.test(key) && /prefetch|prerender/i.test(String(value)));
      for (const key of Object.keys(headers)) if (/^(cookie|authorization|referer)$/i.test(key) || (/^proxy-authorization$/i.test(key) && new URL(details.url).protocol !== 'http:')) delete headers[key];
      callback({ cancel: !live() || speculative, requestHeaders: headers });
    });
    ses.webRequest.onHeadersReceived((details, callback) => {
      const headers = { ...details.responseHeaders };
      for (const key of Object.keys(headers)) if (/^set-cookie2?$/i.test(key)) delete headers[key];
      callback({ responseHeaders: headers });
    });
    // HTTP companions must traverse NetworkService/CorsURLLoader, never protocol.handle.
    ses.protocol.handle('https', serve);
    if (!live()) throw new Error('agent-artifact:owner');
    const view = new WebContentsView({ webPreferences: {
      session: ses, preload: options.preload, sandbox: true, contextIsolation: true, webSecurity: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webviewTag: false, plugins: false, disableDialogs: true, spellcheck: false,
      allowRunningInsecureContent: false, navigateOnDragDrop: false,
      additionalArguments: ['--blink-settings=dnsPrefetchingEnabled=false'],
    } });
    nativeView = view;
    const child = view.webContents;
    registeredGuest = child; registeredGuestId = child.id;
    child.on('login', (event, _details, authInfo, callback) => {
      event.preventDefault();
      if (live() && authInfo.isProxy && authInfo.host === '127.0.0.1' && authInfo.port === manifestPort && authInfo.scheme.toLowerCase() === 'basic') callback('clubhouse', manifestToken);
      else callback();
    });
    child.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    child.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.on('will-navigate', (event) => event.preventDefault());
    child.on('will-frame-navigate', (event) => event.preventDefault());
    child.on('will-redirect', (event) => event.preventDefault());
    child.on('will-attach-webview', (event) => event.preventDefault());
    child.on('certificate-error', (event, _url, _error, _certificate, callback) => { event.preventDefault(); callback(false); });
    child.on('select-client-certificate', (event, _url, _certificates, callback) => { event.preventDefault(); callback(undefined as never); });
    child.on('did-start-navigation', (_event, url, _inPlace, mainFrame) => {
      if (!mainFrame || ![manifest.origin + '/index.html', manifest.origin + '/bootstrap'].includes(url)) { retire(); return; }
      const old = guests.get(child.id);
      if (old) old.authorization.live = false;
      guests.delete(child.id);
      if (url.endsWith('/bootstrap')) return;
      const state: LiveGuest = {
        authorization: { guest: child, frame: child.mainFrame, documentGeneration: generation, url, live: true },
        operate: options.operate, subscribed: false, pending: 0, count: 0, began: Date.now(),
      };
      guests.set(child.id, state);
    });
    // A fresh native main-frame object may be committed after did-start-navigation.
    child.on('dom-ready', () => { const state = guests.get(child.id); if (state) state.authorization.frame = child.mainFrame; });
    child.on('frame-created', (_event, { frame }) => { if (frame.parent) retire(); });
    child.on('unresponsive', () => { retire(); });
    child.on('render-process-gone', () => { retire(); });
    child.once('destroyed', () => { retire(); });
    options.owner.once('destroyed', ownerGone);
    options.owner.once('render-process-gone', ownerGone);
    installBridge();
    const exclusive = () => {
      const pid = child.getOSProcessId();
      return pid > 0 && !webContents.getAllWebContents().some((other) => other !== child && !other.isDestroyed() && (other.getOSProcessId() === pid || other.mainFrame.framesInSubtree.some((frame) => webContents.fromFrame(frame)?.id !== child.id && frame.osProcessId === pid)));
    };
    timer = setInterval(() => {
      if (!live() || child.isDestroyed()) { retire(); return; }
      if (!inertLoaded && Date.now() - started < 30000) return;
      if (!inertLoaded) { retire(); return; }
      const metrics = app.getAppMetrics();
      const metric = metrics.find((metric) => metric.pid === child.getOSProcessId());
      const guestPids = new Set([...guests.values()].filter((guest) => !guest.authorization.guest.isDestroyed()).map((guest) => guest.authorization.guest.getOSProcessId()));
      if (metrics.filter((entry) => guestPids.has(entry.pid)).reduce((total, entry) => total + entry.memory.workingSetSize, 0) > 768 * 1024) { retire(); return; }
      if (!exclusive() || (metric && budget.sample({ pid: metric.pid, ownerPid, cpuSeconds: metric.cpu.cumulativeCPUUsage, memoryKiB: metric.memory.workingSetSize, now: Date.now() })) || (!metric && Date.now() - started > 5000) || (probeAt !== undefined && Date.now() - probeAt > 5000)) { retire(); return; }
      if (probeAt === undefined) {
        probeAt = Date.now();
        void child.executeJavaScript('void 0').then(() => { probeAt = undefined; }, () => { retire(); });
      }
    }, 1000);
    timer.unref();
    const result: AgentArtifactSandbox = {
      guest: {
        webContents: child, isDestroyed: () => child.isDestroyed(),
        setContentSize: (width, height) => {
          if (!attached) view.setBounds({ x: 0, y: 0, width, height });
        },
      },
      manifest, manifestPort,
      get blockedRemoteRequests() { return blockedRemoteRequests; },
      setBounds: bounds => {
        if (!bounds) { detach(); return; }
        const owner = BrowserWindow.fromWebContents(options.owner);
        if (!live() || !owner || owner.isDestroyed() || owner.webContents !== options.owner || child.isDestroyed()) {
          detach();
          throw new Error('agent-artifact:owner');
        }
        // Host layout is CSS pixels. The native view takes window-relative DIP.
        const zoom = options.owner.getZoomFactor();
        const { width, height } = owner.getContentBounds();
        const x = Math.round(bounds.x * zoom), y = Math.round(bounds.y * zoom);
        const right = Math.min(width, Math.round((bounds.x + bounds.width) * zoom));
        const bottom = Math.min(height, Math.round((bounds.y + bounds.height) * zoom));
        if (right <= x || bottom <= y) { detach(); return; }
        view.setBounds({ x, y, width: right - x, height: bottom - y });
        if (child.getZoomFactor() !== zoom) child.setZoomFactor(zoom);
        if (!attached) {
          owner.contentView.addChildView(view);
          attached = owner;
        }
      },
      get documentGeneration() { return generation; },
      load: async (consent = false) => {
        if (!live()) throw new Error('agent-artifact:retired');
        if (!inertLoaded) {
          credit = manifest.origin + '/bootstrap';
          await child.loadURL(credit);
          if (!exclusive() || !live()) { await close(); throw new Error('agent-artifact:isolation'); }
          inertLoaded = true;
        }
        detach();
        const old = guests.get(child.id);
        if (old) old.authorization.live = false;
        guests.delete(child.id);
        controller.abort(); proxy.abort(); controller = new AbortController();
        blockedRemoteRequests = 0; remote = consent; generation = randomUUID(); started = Date.now(); probeAt = undefined; servedBytes = 0; resourceCount = 0;
        credit = manifest.origin + '/index.html';
        await child.loadURL(credit);
        if (!exclusive() || !live()) { await close(); throw new Error('agent-artifact:isolation'); }
      },
      notify: (revision) => {
        if (!live() || child.isDestroyed()) return;
        const state = guests.get(child.id);
        if (!Number.isSafeInteger(revision) || revision < 0 || !state?.subscribed || !state.authorization.live || !live()) return;
        // Revision-only reset notification: no data/event object or full-store fanout.
        const scheduled = state.notification !== undefined;
        state.notification = Math.max(state.notification || 0, revision);
        if (!scheduled) setImmediate(() => {
          const latest = state.notification; state.notification = undefined;
          if (latest !== undefined && state.subscribed && live() && guests.get(child.id) === state && state.authorization.live) state.authorization.frame.send(AGENT_ARTIFACT_IPC.DELTA, { generation: state.authorization.documentGeneration, revision: latest });
        });
      },
      close,
    };
    return result;
  } catch (error) {
    await close();
    throw error;
  } finally { opening--; }
}
