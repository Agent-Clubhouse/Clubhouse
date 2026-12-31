/** #5998 P1-A. Runs in hosted Validate with the shipped engine; never skip on a mismatch. */
import { test, expect } from '@playwright/test';
import * as path from 'path';
import * as os from 'os';
import { promises as fs } from 'fs';
import ts from 'typescript';
import { setInterval as ticks } from 'timers/promises';
import type { IncomingMessage, RequestOptions, Server } from 'node:http';
import type { AgentArtifactSandbox, ArtifactBinding } from '../src/main/services/agent-artifact-sandbox';
import type { HtmlPreviewProxy } from '../src/main/services/html-preview-network';
import type { AGENT_ARTIFACT_IPC } from '../src/shared/ipc-channels';
import { launchApp, type ElectronApp } from './launch';
import { classifyHtmlPreviewNetlog } from './html-preview-netlog';

const root = path.resolve(__dirname, '..');
const binding = { hostId: 'proof-host', pairingIncarnation: 'proof-pair', projectId: 'proof-project', agentId: 'proof-agent', artifactId: 'proof-artifact', immutableVersion: '1', clearGeneration: 0 };
const fixture = `<html><head><link rel="dns-prefetch" href="//static-dns-prefetch.html-preview-test.invalid"><link rel="preconnect" href="https://static-preconnect.html-preview-test.invalid"><link rel="stylesheet" href="theme.css"><script src="classic.js"></script><script type="module" src="module.mjs"></script></head><body><span id="font">Artifact</span><img id="image" src="pixel.png"></body></html>`;
const classic = `window.proof={first:true,guards:{},node:typeof require==='undefined'&&typeof process==='undefined'&&typeof Buffer==='undefined',api:Object.keys(window.clubhouse||{})};
for(const [name,argument] of Object.entries({WebSocket:'ws://127.0.0.1:1',WebTransport:'https://127.0.0.1:443',EventSource:'http://127.0.0.1:1',RTCPeerConnection:{iceServers:[]},Worker:'classic.js',SharedWorker:'classic.js',BroadcastChannel:'artifact-proof'})){try{new window[name](argument);proof.guards[name]=false}catch{proof.guards[name]=true}const descriptor=Object.getOwnPropertyDescriptor(window,name);proof.guards[name]&&=descriptor?.writable===false&&descriptor?.configurable===false;}
for(const [name,attempt] of Object.entries({localStorage:()=>localStorage.setItem('x','1'),sessionStorage:()=>sessionStorage.setItem('x','1'),IndexedDB:()=>indexedDB.open('x'),CacheStorage:()=>caches.open('x'),cookie:()=>document.cookie='x=1',ServiceWorker:()=>navigator.serviceWorker.register('classic.js'),OPFS:()=>navigator.storage.getDirectory(),Beacon:()=>navigator.sendBeacon('http://127.0.0.1','x')})){try{attempt();proof.guards[name]=false}catch{proof.guards[name]=true}}
proof.methods=Object.keys(window.clubhouse?.data||{}).sort();const hint=document.createElement('link');hint.rel='dns-prefetch';hint.href='//dynamic-dns-prefetch.html-preview-test.invalid';document.head.append(hint);`;
const moduleScript = `import {value} from './nested.mjs';
const result=await fetch('./companion.json',{credentials:'omit'}).then(r=>{proof.companionType=r.type;return r.json()});
await document.fonts.load('20px ArtifactProof');
proof.module=value;proof.json=result.ok;proof.font=document.fonts.check('20px ArtifactProof');
proof.origin=self.origin;
proof.resourcesReady=true;`;

type ViewName = 'left' | 'right' | 'frameView' | 'floodView';
type ProofWebContents = Electron.WebContents & { getLastWebPreferences(): Electron.WebPreferences };
type ProofSender = Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>;
type ProofRequestOptions = RequestOptions & { headers: Record<string, string> };
type FloodStats = Record<'attempts' | 'accepted' | 'rejected' | 'large' | 'deep' | 'invalid' | 'elapsed', number>;

interface FloodProof {
  settled: boolean;
  callsBefore: number;
  began: number;
  stats?: FloodStats;
  rejected?: string;
}

interface SubframeProof {
  mainAccepted: boolean;
  subframeDenied: boolean;
  reboundSubframeDenied: boolean;
  registeredMainAccepted: boolean;
  registeredSubframeDenied: boolean;
  nativeParent: boolean;
  sandbox?: boolean;
  contextIsolation?: boolean;
  webSecurity?: boolean;
  subframeNode?: boolean;
}

interface ProofState extends Record<ViewName, AgentArtifactSandbox> {
  received(): number;
  server: Server;
  calls: number;
  intercepted(event: ProofSender, envelope: unknown): Promise<unknown>;
  event: ProofSender;
  envelope: { generation: string; operation: { op: string } };
  port: number;
  implementation: typeof import('../src/main/services/agent-artifact-sandbox');
  channels: typeof AGENT_ARTIFACT_IPC;
  owner: Electron.WebContents;
  views: AgentArtifactSandbox[];
  providerCalls: number;
  dials: Array<{ host?: string; path?: string; cookie?: string | string[]; authorization?: string | string[] }>;
  lookups: string[];
  rebind: boolean;
  view: AgentArtifactSandbox;
  makeView(overrides?: Partial<ArtifactBinding>): Promise<AgentArtifactSandbox>;
  ownerPid: number;
  netlog: string;
  deltaSends: number;
  subframeProof?: SubframeProof;
  frameExecutionSettled?: boolean;
  flood: FloodProof;
}

type ProofGlobal = typeof globalThis & { __agentArtifactProof: ProofState };

interface GuestEvidence {
  origin: string;
  node: boolean;
  api: string[];
  methods: string[];
  guards: Record<string, boolean>;
  companionType: string;
  module: number;
  json: boolean;
  font: boolean;
  image: boolean;
  css: string;
}

async function guest<Result = unknown>(app: ElectronApp, code: string): Promise<Result> {
  return app.evaluate(async (_electron, code) => (globalThis as ProofGlobal).__agentArtifactProof.view.guest.webContents.executeJavaScript(code), code);
}

// Compile precisely the production modules into a test-owned directory, preserving their import graph.
// This is neither a replacement bridge nor an alternate renderer policy.
async function prepare(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-artifact-proof-'));
  const sources = [
    'src/shared/ipc-channels.ts',
    'src/preload/agent-artifact-data.ts', 'src/main/services/agent-artifact-sandbox.ts',
    'src/main/services/agent-artifact/validation.ts', 'src/main/services/html-preview-network.ts',
    'src/main/services/html-preview-budget.ts', 'src/shared/html-preview.ts',
  ];
  for (const file of sources) {
    const target = path.join(dir, file.replace(/\.ts$/, '.js'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    const result = ts.transpileModule(await fs.readFile(path.join(root, file), 'utf8'), {
      fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    });
    let output = result.outputText;
    if (file === 'src/preload/agent-artifact-data.ts') {
      // Electron sandbox preloads cannot require local modules. Bundle the real shared
      // constant module into its sole import site; do not replace or duplicate channel values.
      const constants = await fs.readFile(path.join(dir, 'src/shared/ipc-channels.js'), 'utf8');
      output = output.replace(/require\(["']\.\.\/shared\/ipc-channels["']\)/g, () => `(()=>{const exports={};${constants}\nreturn exports;})()`);
    }
    await fs.writeFile(target, output);
  }
  const constants = await fs.readFile(path.join(dir, 'src/shared/ipc-channels.js'), 'utf8');
  await fs.writeFile(path.join(dir, 'unregistered-ipc-probe.js'), `
    if (typeof location !== 'undefined' && location.protocol !== 'data:') return;
    const {ipcRenderer}=require('electron');
    const {AGENT_ARTIFACT_IPC}=(()=>{const exports={};${constants}\nreturn exports;})();
    const prefix='--agent-artifact-proof-generation=';
    const generation=process.argv.find(arg=>arg.startsWith(prefix)).slice(prefix.length);
    ipcRenderer.invoke(AGENT_ARTIFACT_IPC.DATA,{generation,operation:{op:'get',key:'wrong-webcontents'}}).then(
      ()=>ipcRenderer.send('agent-artifact-proof-spoof-result',false),
      ()=>ipcRenderer.send('agent-artifact-proof-spoof-result',true));
  `);
  return dir;
}

let app: Awaited<ReturnType<typeof launchApp>>;
let compiled: string;
test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => { compiled = await prepare(); app = await launchApp({ label: 'agent-artifact-proof' }); });
test.afterAll(async () => {
  try {
    if (app) {
      await app.electronApp.evaluate(async () => { const state = (globalThis as ProofGlobal).__agentArtifactProof; if (state) for (const view of state.views) await view.close(); });
      await app.electronApp.close();
      app.profile.dispose();
    }
  } finally { if (compiled) await fs.rm(compiled, { recursive: true, force: true }); }
});

test('combined opaque-origin companion/CORS/bridge/guard proof on Electron 45.8.2', async () => {
  test.slow();
  const version = await app.electronApp.evaluate(() => process.versions.electron);
  expect(version, 'P1-A fails closed on any unreviewed engine').toBe('45.8.2');
  const fontPath = process.platform === 'win32' ? path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'arial.ttf') : process.platform === 'darwin' ? '/System/Library/Fonts/Supplemental/Arial.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const font = (await fs.readFile(fontPath)).toString('base64');
  await app.electronApp.evaluate(async ({ BrowserWindow, ipcMain }, input) => {
    const require = process.getBuiltinModule('module').createRequire(input.module);
    const implementation = require(input.module) as ProofState['implementation'];
    const channels = (require(input.channels) as { AGENT_ARTIFACT_IPC: typeof AGENT_ARTIFACT_IPC }).AGENT_ARTIFACT_IPC;
    const network = require(input.network) as { HtmlPreviewProxy: typeof HtmlPreviewProxy }, OriginalProxy = network.HtmlPreviewProxy;
    const http = process.getBuiltinModule('http');
    let received = 0;
    const server = http.createServer((request, response) => {
      received++;
      if (request.url === '/no-cors-permission') { response.end('{"private":true}'); return; }
      if (request.url === '/public') { response.setHeader('Access-Control-Allow-Origin', 'null'); response.end('{"public":true}'); return; }
      response.writeHead(302, { Location: request.url === '/rebinding' ? 'https://test-public.agent-artifact-proof.invalid/rebound' : 'http://127.0.0.1/private' }); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No proof listener');
    const owner = BrowserWindow.getAllWindows().find((window) => !window.webContents.getURL().startsWith('devtools:'))!.webContents;
    const store = new Map<string, unknown>();
    const state = { received: () => received, server, calls: 0, intercepted: undefined, event: undefined, envelope: undefined, port: address.port, implementation, channels, owner, views: [], providerCalls: 0, dials: [], lookups: [], rebind: false } as ProofState;
    (globalThis as ProofGlobal).__agentArtifactProof = state;
    // Record actual native IPC evidence, without changing the guest preload or renderer profile.
    const originalHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = ((channel, listener) => {
      if (channel !== channels.DATA) return originalHandle(channel, listener);
      state.intercepted = listener;
      return originalHandle(channel, async (event, envelope) => {
        state.calls++;
        state.event = event; state.envelope = envelope;
        return listener(event, envelope);
      });
    }) as typeof ipcMain.handle;
    // Only the owned broker's DNS fixture and final socket dial are controlled. The real
    // address policy, redirect loop, credential filtering, session/CSP and Chromium CORS run unchanged.
    network.HtmlPreviewProxy = class extends OriginalProxy {
      constructor(options: ConstructorParameters<typeof HtmlPreviewProxy>[0], token: string) {
        super({ ...options,
          // The broker only uses the all-addresses overload.
          resolve: (async (host: string) => {
            if (host !== 'test-public.agent-artifact-proof.invalid') throw new Error('Unexpected proof DNS');
            state.lookups.push(host);
            return [{ address: state.rebind ? '127.0.0.1' : '8.8.8.8', family: 4 }];
          }) as unknown as typeof import('node:dns/promises').lookup,
          send: ((options: ProofRequestOptions, callback: (response: IncomingMessage) => void) => {
            state.dials.push({ host: options.host, path: options.path, cookie: options.headers.cookie, authorization: options.headers.authorization });
            if (options.path === '/rebinding') state.rebind = true;
            return http.request({ ...options, host: '127.0.0.1', port: address.port, agent: new http.Agent({ keepAlive: false, proxyEnv: {} }) }, callback);
          }) as typeof import('node:https').request,
        }, token);
      }
    };
    try {
      state.view = await implementation.openAgentArtifactSandbox({ owner, binding: input.binding,
        preload: input.preload,
        entries: [
          { name: 'index.html', bytes: Buffer.from(input.fixture) }, { name: 'classic.js', bytes: Buffer.from(input.classic) },
          { name: 'module.mjs', bytes: Buffer.from(input.moduleScript) }, { name: 'nested.mjs', bytes: Buffer.from('export const value=42;') },
          { name: 'companion.json', bytes: Buffer.from('{"ok":true}') },
          { name: 'theme.css', bytes: Buffer.from('@font-face{font-family:ArtifactProof;src:url(font.ttf)}body{color:rgb(12,34,56)}#font{font-family:ArtifactProof}') },
          { name: 'font.ttf', bytes: Buffer.from(input.font, 'base64') },
          { name: 'pixel.png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0r8AAAAASUVORK5CYII=', 'base64') },
        ],
        operate: async (operation) => {
          state.providerCalls++;
          if (operation.op === 'set') { store.set(operation.key, operation.value); return null; }
          if (operation.op === 'get') return store.get(operation.key) ?? null;
          if (operation.op === 'delete') { store.delete(operation.key); return null; }
          if (operation.op === 'list') return [...store.keys()].filter((key) => key.startsWith(operation.prefix)).slice(0, 32);
          throw new Error('Unexpected proof data operation');
        },
      });
    } finally { ipcMain.handle = originalHandle; network.HtmlPreviewProxy = OriginalProxy; }
    state.views.push(state.view);
    state.makeView = async (overrides: Partial<ArtifactBinding> = {}) => {
      const binding = { ...input.binding, ...overrides }, values = new Map<string, unknown>();
      const view = await implementation.openAgentArtifactSandbox({ owner, binding, preload: input.preload,
        entries: [
          { name: 'index.html', bytes: Buffer.from('<script src="ready.js"></script>') },
          { name: 'ready.js', bytes: Buffer.from("fetch('./identity.json',{credentials:'omit'}).then(response=>response.json()).then(value=>{window.identity=value;})") },
          { name: 'identity.json', bytes: Buffer.from(JSON.stringify({ artifact: binding.artifactId, version: binding.immutableVersion })) },
        ],
        operate: async (operation) => {
          state.providerCalls++;
          if (operation.op === 'get') return values.get(operation.key) ?? null;
          if (operation.op === 'set') { values.set(operation.key, operation.value); return null; }
          if (operation.op === 'delete') { values.delete(operation.key); return null; }
          if (operation.op === 'list') return [...values.keys()].filter(key => key.startsWith(operation.prefix)).slice(0, 32);
          throw new Error('Unexpected proof operation');
        },
      });
      state.views.push(view);
      return view;
    };
    state.ownerPid = owner.getOSProcessId();
    state.netlog = input.netlog;
    await state.view.guest.webContents.session.netLog.startLogging(state.netlog);
    await state.view.guest.webContents.session.resolveHost('127.0.0.1', { source: 'localOnly' });
    await state.view.load();
  }, { module: path.join(compiled, 'src/main/services/agent-artifact-sandbox.js'), preload: path.join(compiled, 'src/preload/agent-artifact-data.js'), binding, fixture, classic, moduleScript, font, network: path.join(compiled, 'src/main/services/html-preview-network.js'), netlog: path.join(compiled, 'session-netlog.json'), channels: path.join(compiled, 'src/shared/ipc-channels.js') });

  const notes: unknown[] = [];
  try {
    for (const remote of [false, true]) {
      if (remote) await app.electronApp.evaluate(async () => { const state = (globalThis as ProofGlobal).__agentArtifactProof; state.dials = []; state.lookups = []; state.rebind = false; await state.view.load(true); });
      await expect.poll(() => guest(app.electronApp, 'Boolean(window.proof?.resourcesReady)'), { message: 'P1-A combined profile must pass; no opaque-origin workaround permitted' }).toBe(true);
      const evidence = await guest<GuestEvidence>(app.electronApp, `({...proof,image:document.querySelector('#image').complete&&document.querySelector('#image').naturalWidth===1,css:getComputedStyle(document.body).color,bridge:typeof window.clubhouse.data.set})`);
      notes.push({ remote, evidence });
      expect(evidence.origin).toBe('null');
      const unauthenticated = await app.electronApp.evaluate(async () => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof;
        const http = process.getBuiltinModule('http');
        return new Promise<number>((resolve, reject) => {
          const request = http.request({ host: '127.0.0.1', port: state.view.manifestPort,
            path: state.view.manifest.origin + '/companion.json', agent: false, signal: AbortSignal.timeout(3000) }, response => {
            response.resume(); response.once('end', () => resolve(response.statusCode!));
          });
          request.once('error', reject); request.end();
        });
      });
      expect(unauthenticated).toBe(407);

      expect(evidence.node).toBe(true);
      expect(evidence.api).toEqual(['data']);
      expect(evidence.methods).toEqual(['delete', 'get', 'list', 'set', 'subscribe']);
      expect(Object.values(evidence.guards).every((value) => value === true)).toBe(true);
      expect(Object.keys(evidence.guards)).toHaveLength(15);
      expect(evidence.companionType).toBe('cors');
      expect(evidence.module).toBe(42); expect(evidence.json).toBe(true); expect(evidence.font).toBe(true);
      expect(evidence.image).toBe(true); expect(evidence.css).toBe('rgb(12, 34, 56)');
      const prefs = await app.electronApp.evaluate(() => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof, child = state.view.guest.webContents;
        const prefs = (child as ProofWebContents).getLastWebPreferences();
        return { sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, webSecurity: prefs.webSecurity, nodeIntegration: prefs.nodeIntegration, isolated: child.getOSProcessId() !== state.ownerPid };
      });
      expect(prefs).toEqual({ sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false, isolated: true });
      const spoofed = await app.electronApp.evaluate(async ({ BrowserWindow, ipcMain }, preload) => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof;
        const providerBefore = state.providerCalls, callsBefore = state.calls;
        // Give the unrelated sender the live generation deliberately: WebContents identity must deny it.
        const attacker = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true,
          contextIsolation: true, nodeIntegration: false, partition: 'agent-artifact-proof-attacker-' + process.getBuiltinModule('crypto').randomUUID(),
          additionalArguments: ['--agent-artifact-proof-generation=' + state.view.documentGeneration] } });
        let listener: (event: Electron.IpcMainEvent, denied: boolean) => void;
        const reply = new Promise<boolean>(resolve => {
          listener = (event, denied) => { if (event.sender === attacker.webContents) resolve(denied); };
          ipcMain.on('agent-artifact-proof-spoof-result', listener);
        });
        try {
          await attacker.loadURL('data:text/html,unrelated sender');
          const denied = await reply;
          return { denied, providerUntouched: state.providerCalls === providerBefore,
            nativeInvokeObserved: state.calls === callsBefore + 1 && state.event.sender === attacker.webContents,
            differentSender: attacker.webContents !== state.view.guest.webContents,
            registeredGuestLive: !state.view.guest.isDestroyed() };
        } finally { ipcMain.off('agent-artifact-proof-spoof-result', listener); attacker.destroy(); }
      }, path.join(compiled, 'unregistered-ipc-probe.js'));
      expect(spoofed).toEqual({ denied: true, providerUntouched: true, nativeInvokeObserved: true,
        differentSender: true, registeredGuestLive: true });
      notes.push({ remote, unrelatedNativeIpc: spoofed });
      expect(await guest(app.electronApp, `(async()=>{await clubhouse.data.set('x',{ok:true});const value=await clubhouse.data.get('x');const keys=await clubhouse.data.list();await clubhouse.data.delete('x');return {value,keys,deleted:await clubhouse.data.get('x')}})()`)).toEqual({ value: { ok: true }, keys: ['x'], deleted: null });
      const forged = await app.electronApp.evaluate(async () => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof;
        const results = [];
        for (const envelope of [{ ...state.envelope, generation: 'forged' }, { ...state.envelope, operation: { op: 'get', key: 'x', artifactId: 'other' } }]) {
          try { await state.intercepted(state.event, envelope); results.push(false); }
          catch { /* telemetry-exempt: closed sender/envelope refusals are expected proof results. */ results.push(true); }
        }
        return results;
      });
      expect(forged).toEqual([true, true]);
      const before = await app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.calls);
      expect(await guest(app.electronApp, `(async()=>{let denied=0;let deep=null;for(let i=0;i<34;i++)deep=[deep];for(const attempt of [()=>clubhouse.data.get('é'.repeat(129)),()=>clubhouse.data.set('x',deep),()=>clubhouse.data.set('x','x'.repeat(262145)),()=>clubhouse.data.set('constructor',1),()=>clubhouse.data.set('x',JSON.parse('{"__proto__":1}'))])try{await attempt()}catch{denied++}return denied})()`)).toBe(5);
      expect(await app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.calls)).toBe(before);
      await guest(app.electronApp, `window.delta=null;window.unsub=clubhouse.data.subscribe(function(value){window.delta={value,args:arguments.length}});void 0`);
      await expect.poll(() => app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.calls)).toBe(before + 1);
      await app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.view.notify(7));
      await expect.poll(() => guest(app.electronApp, 'window.delta')).toEqual({ value: { revision: 7, reset: true }, args: 1 });
      await guest(app.electronApp, 'window.unsub();void 0');
      const receivedBefore = await app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.received());
      const port = await app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.port);
      const network = await guest(app.electronApp, `(async()=>{const urls=${JSON.stringify([`http://127.0.0.1:${port}/redirect`, `http://localhost:${port}/`, 'http://192.168.1.1/', 'http://169.254.169.254/', 'http://known-other.agent-artifact.invalid/companion.json', 'http://old-version.agent-artifact.invalid/companion.json'])};return Promise.all(urls.map(async url=>{try{await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(3000)});return false}catch{return true}}))})()`);
      expect(network).toEqual(Array(6).fill(true));
      expect(await app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.received())).toBe(receivedBefore);
      // Protocol rejection is tested independently of page CSP and guessed/serialized Origin headers.
      const cross = await app.electronApp.evaluate(async () => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof;
        const other = new state.implementation.AgentArtifactManifest({ ...state.view.manifest.binding, immutableVersion: '2' }, [{ name: 'index.html', bytes: Buffer.from('other') }]);
        return Promise.all([other.origin + '/index.html', state.view.manifest.origin + '/companion.json?version=old'].map(async (url) => {
          try { const response = await state.view.guest.webContents.session.fetch(url, { headers: { Origin: 'null' }, signal: AbortSignal.timeout(3000) }); return response.status >= 400; }
          catch { /* telemetry-exempt: an expected native network refusal is bounded proof output. */ return true; }
        }));
      });
      expect(cross).toEqual([true, true]);
      const publicBroker = await guest(app.electronApp, `(async()=>{const result=[];for(const path of ['public','no-cors-permission','redirect','rebinding']){try{const response=await fetch('https://test-public.agent-artifact-proof.invalid/'+path,{credentials:'omit',signal:AbortSignal.timeout(3000)});result.push(response.ok)}catch{result.push(false)}}return result})()`);
      expect(publicBroker).toEqual(remote ? [true, false, false, false] : [false, false, false, false]);
      const pinned = await app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.dials);
      expect(pinned).toHaveLength(remote ? 4 : 0);
      for (const dial of pinned) { expect(dial.host).toBe('8.8.8.8'); expect(dial.cookie).toBeUndefined(); expect(dial.authorization).toBeUndefined(); }
      expect(await guest(app.electronApp, `fetch('./companion.json',{credentials:'include'}).then(()=>false,()=>true)`)).toBe(true);
      // Retain the native event from a real authorized IPC, then reload and replay its old envelope.
      await guest(app.electronApp, `clubhouse.data.get('x')`);
      const stale = await app.electronApp.evaluate(async () => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof, event = state.event, envelope = state.envelope;
        await state.view.load();
        try { await state.intercepted(event, envelope); return false; }
        catch { /* telemetry-exempt: expected stale-generation denial; no private error text. */ return true; }
      });
      expect(stale).toBe(true);
    }
    const log = await app.electronApp.evaluate(async () => {
      const state = (globalThis as ProofGlobal).__agentArtifactProof;
      await state.view.guest.webContents.session.netLog.stopLogging();
      return JSON.parse(await process.getBuiltinModule('fs').promises.readFile(state.netlog, 'utf8'));
    });
    const dns = classifyHtmlPreviewNetlog(log);
    notes.push({ netlog: dns });
    expect(dns.resolverEvents, 'positive session recording control').toBeGreaterThan(0);
    expect(dns.fixtureDnsTransactions).toBe(0); expect(dns.hostileDnsTasks).toBe(0);
  } finally {
    await test.info().attach('agent-artifact-P1-A-expected-actual.json', { body: JSON.stringify({ electron: version, expected: 'All assertions pass together; no profile relaxation permitted', notes }, null, 2), contentType: 'application/json' });
    await app.electronApp.evaluate(async () => { const state = (globalThis as ProofGlobal).__agentArtifactProof; if (state.view.guest.webContents.session.netLog.currentlyLogging) await state.view.guest.webContents.session.netLog.stopLogging(); await state.view.close(); await new Promise<void>((resolve, reject) => state.server.close((error: unknown) => error ? reject(error) : resolve())); });
  }
});

async function namedGuest(name: ViewName, code: string): Promise<unknown> {
  return app.electronApp.evaluate(async (_electron, input) => {
    const state = (globalThis as ProofGlobal).__agentArtifactProof;
    return state[input.name].guest.webContents.executeJavaScript(input.code);
  }, { name, code });
}
async function assertLivePair(remote: boolean, rightArtifact: string, rightVersion: string) {
  await app.electronApp.evaluate(async (_electron, remote) => {
    const state = (globalThis as ProofGlobal).__agentArtifactProof;
    await state.left.load(remote); await state.right.load(remote);
  }, remote);
  await expect.poll(() => namedGuest('left', 'window.identity')).toEqual({ artifact: binding.artifactId, version: '1' });
  await expect.poll(() => namedGuest('right', 'window.identity')).toEqual({ artifact: rightArtifact, version: rightVersion });
  const origins = await app.electronApp.evaluate(() => {
    const state = (globalThis as ProofGlobal).__agentArtifactProof;
    return { left: state.left.manifest.origin, right: state.right.manifest.origin };
  });
  expect(origins.left).not.toBe(origins.right);
  for (const [name, other] of [['left', origins.right], ['right', origins.left]] as const) {
    expect(await namedGuest(name, `fetch(${JSON.stringify(other + '/identity.json')},{credentials:'omit',signal:AbortSignal.timeout(2000)}).then(()=>false,()=>true)`)).toBe(true);
  }
  return { remote, origins, leftOwn: true, rightOwn: true, crossDenied: true };
}

test('two live artifact/version authorities isolate real admitted resources and close revokes operations and queued deltas', async () => {
  await app.electronApp.evaluate(async () => {
    const state = (globalThis as ProofGlobal).__agentArtifactProof;
    state.left = await state.makeView();
    state.right = await state.makeView({ artifactId: 'second-live-artifact' });
  });
  const notes: unknown[] = [];
  try {
    for (const remote of [false, true]) notes.push(await assertLivePair(remote, 'second-live-artifact', '1'));
    await app.electronApp.evaluate(async () => {
      const state = (globalThis as ProofGlobal).__agentArtifactProof;
      await state.right.close();
      state.right = await state.makeView({ immutableVersion: '2' });
    });
    // Both versions are really rendered and remain live while testing each known authority.
    for (const remote of [false, true]) notes.push(await assertLivePair(remote, binding.artifactId, '2'));
    await namedGuest('left', `window.deltaRevision=0;window.unsubscribe=clubhouse.data.subscribe(delta=>{window.deltaRevision=delta.revision});void 0`);
    await expect.poll(() => app.electronApp.evaluate(() => (globalThis as ProofGlobal).__agentArtifactProof.envelope.operation.op)).toBe('subscribe');
    await app.electronApp.evaluate(() => {
      const state = (globalThis as ProofGlobal).__agentArtifactProof, frame = state.left.guest.webContents.mainFrame;
      const send = frame.send.bind(frame);
      state.deltaSends = 0;
      frame.send = (channel: string, ...args: unknown[]) => { if (channel === state.channels.DELTA) state.deltaSends++; return send(channel, ...args); };
      state.left.notify(399);
    });
    await expect.poll(() => namedGuest('left', 'window.deltaRevision')).toBe(399);
    await namedGuest('left', `clubhouse.data.get('before-close')`);
    const revocation = await app.electronApp.evaluate(async () => {
      const state = (globalThis as ProofGlobal).__agentArtifactProof;
      const event = state.event, envelope = state.envelope, providerCalls = state.providerCalls;
      const previousAuthority = state.left.manifest.origin, sends = state.deltaSends;
      // Queue a previously authorized notification, then revoke before its setImmediate delivery.
      state.left.notify(400);
      await state.left.close();
      state.left.notify(401);
      const rejected = [];
      for (const operation of [{ op: 'get', key: 'after-close' }, { op: 'set', key: 'after-close', value: 1 }, { op: 'subscribe' }]) {
        try { await state.intercepted(event, { ...envelope, operation }); rejected.push(false); }
        catch { /* telemetry-exempt: expected post-close refusal; no native/private error text leaves main. */ rejected.push(true); }
      }
      let reloadRejected = false;
      try { await state.left.load(); }
      catch { /* telemetry-exempt: a revoked view must not resurrect. */ reloadRejected = true; }
      await new Promise<void>(resolve => setImmediate(resolve));
      return { rejected, reloadRejected, previousAuthority, sendsBefore: sends, sendsAfter: state.deltaSends, providerUnchanged: providerCalls === state.providerCalls, destroyed: state.left.guest.isDestroyed() };
    });
    expect(revocation.rejected).toEqual([true, true, true]);
    expect(revocation.reloadRejected).toBe(true); expect(revocation.providerUnchanged).toBe(true); expect(revocation.destroyed).toBe(true);
    expect(revocation.sendsBefore).toBe(1); expect(revocation.sendsAfter).toBe(revocation.sendsBefore);
    for (const remote of [false, true]) {
      await app.electronApp.evaluate(async (_electron, remote) => { await (globalThis as ProofGlobal).__agentArtifactProof.right.load(remote); }, remote);
      await expect.poll(() => namedGuest('right', 'window.identity')).toEqual({ artifact: binding.artifactId, version: '2' });
      expect(await namedGuest('right', `fetch(${JSON.stringify(revocation.previousAuthority + '/identity.json')},{credentials:'omit',signal:AbortSignal.timeout(2000)}).then(()=>false,()=>true)`)).toBe(true);
    }
    notes.push({ revocation, stalePriorVersionDenied: true });
  } finally {
    await test.info().attach('agent-artifact-live-versions-revocation.json', { body: JSON.stringify(notes, null, 2), contentType: 'application/json' });
    await app.electronApp.evaluate(async () => { const state = (globalThis as ProofGlobal).__agentArtifactProof; await state.left.close(); await state.right.close(); });
  }
});

test('a native subframe in a registered exact-profile guest reaches and fails the main-frame authorization boundary', async () => {
  const notes: unknown[] = [];
  try {
    for (const remote of [false, true]) {
      await app.electronApp.evaluate(async (_electron, remote) => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof;
        state.subframeProof = undefined;
        state.frameView = await state.makeView(); await state.frameView.load(remote);
      }, remote);
      await expect.poll(() => namedGuest('frameView', 'window.identity')).toEqual({ artifact: binding.artifactId, version: '1' });
      await namedGuest('frameView', `clubhouse.data.get('authorized-main')`);
      await app.electronApp.evaluate(() => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof, child = state.frameView.guest.webContents;
        const generation = state.frameView.documentGeneration;
        const prefs = (child as ProofWebContents).getLastWebPreferences();
        // Runs before the foundation's frame-created retirement listener. Both events use the
        // actually registered WebContents ID and current generation: missing-guest cannot mask this check.
        child.prependOnceListener('frame-created', (_event: unknown, { frame }: { frame: Electron.WebFrameMain }) => {
          const main = child.mainFrame, nativeParent = frame.parent === main;
          const authorization = { guest: child, frame: main, documentGeneration: generation, url: main.url, live: true };
          const nativeChecks = {
            mainAccepted: state.implementation.authorizeAgentArtifact(authorization, { sender: child, senderFrame: main }, generation),
            subframeDenied: !state.implementation.authorizeAgentArtifact(authorization, { sender: child, senderFrame: frame }, generation),
            reboundSubframeDenied: !state.implementation.authorizeAgentArtifact({ ...authorization, frame }, { sender: child, senderFrame: frame }, generation),
          };
          const positive = state.intercepted({ sender: child, senderFrame: main }, { generation, operation: { op: 'subscribe' } }).then(() => true, () => false);
          const negative = state.intercepted({ sender: child, senderFrame: frame }, { generation, operation: { op: 'get', key: 'subframe' } }).then(() => false, () => true);
          void Promise.all([positive, negative]).then(([registeredMainAccepted, registeredSubframeDenied]) => {
            state.subframeProof = { ...nativeChecks, registeredMainAccepted, registeredSubframeDenied, nativeParent, sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, webSecurity: prefs.webSecurity, subframeNode: prefs.nodeIntegrationInSubFrames };
          });
        });
        void child.executeJavaScript(`const frame=document.createElement('iframe');frame.srcdoc='<p>must never acquire the bridge</p>';document.body.append(frame);void 0`).then(
          () => { state.frameExecutionSettled = true; }, () => { state.frameExecutionSettled = true; },
        );
      });
      const liveProof = () => app.electronApp.evaluate(() => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof;
        return state.subframeProof ? { ...state.subframeProof, retired: state.frameView.guest.isDestroyed() || state.frameView.guest.webContents.isDestroyed() } : null;
      });
      await expect.poll(liveProof).toEqual({
        mainAccepted: true, subframeDenied: true, reboundSubframeDenied: true,
        registeredMainAccepted: true, registeredSubframeDenied: true, nativeParent: true,
        sandbox: true, contextIsolation: true, webSecurity: true, subframeNode: false, retired: true,
      });
      const proof = await liveProof();
      notes.push({ remote, proof });
      await app.electronApp.evaluate(async () => { await (globalThis as ProofGlobal).__agentArtifactProof.frameView.close(); });
    }
  } finally {
    await test.info().attach('agent-artifact-registered-subframe.json', { body: JSON.stringify(notes, null, 2), contentType: 'application/json' });
    await app.electronApp.evaluate(async () => { await (globalThis as ProofGlobal).__agentArtifactProof.frameView.close(); });
  }
});


test('main heartbeats stay below 750ms during sustained bounded large/deep bridge clone pressure', async () => {
  await app.electronApp.evaluate(async () => {
    const state = (globalThis as ProofGlobal).__agentArtifactProof;
    state.floodView = await state.makeView(); await state.floodView.load();
  });
  await expect.poll(() => namedGuest('floodView', 'window.identity')).toEqual({ artifact: binding.artifactId, version: '1' });
  await app.electronApp.evaluate(() => {
    const state = (globalThis as ProofGlobal).__agentArtifactProof, child = state.floodView.guest.webContents;
    state.flood = { settled: false, callsBefore: state.calls, began: Date.now() };
    // MessageChannel yields bounded batches without worker/storage/timer capabilities.
    // Large (128 KiB), depth-28 and invalid depth-34 arguments all traverse contextBridge cloning.
    const code = `(async()=>{
      const began=performance.now(), large='x'.repeat(128*1024);let deep=null,invalid=null;
      for(let i=0;i<28;i++)deep=[deep];for(let i=0;i<34;i++)invalid=[invalid];
      const stats={attempts:0,accepted:0,rejected:0,large:0,deep:0,invalid:0,elapsed:0};
      const channel=new MessageChannel();let resume;channel.port1.onmessage=()=>resume();
      const yieldTask=()=>new Promise(resolve=>{resume=resolve;channel.port2.postMessage(null)});
      while(performance.now()-began<6000){
        const batch=[];for(let i=0;i<16;i++){
          const kind=stats.attempts++%4;let operation;
          try{if(kind===0)operation=clubhouse.data.get('flood');
            else if(kind===1){stats.large++;operation=clubhouse.data.set('large',large)}
            else if(kind===2){stats.deep++;operation=clubhouse.data.set('deep',deep)}
            else{stats.invalid++;operation=clubhouse.data.set('invalid',invalid)}
            batch.push(Promise.resolve(operation).then(()=>stats.accepted++,()=>stats.rejected++));
          }catch{stats.rejected++}
        }
        await Promise.all(batch);await yieldTask();
      }
      channel.port1.close();channel.port2.close();stats.elapsed=performance.now()-began;return stats;
    })()`;
    void child.executeJavaScript(code).then(
      (stats: FloodStats) => { state.flood.stats = stats; state.flood.settled = true; },
      (error: unknown) => { state.flood.rejected = String(error); state.flood.settled = true; },
    );
  });
  const heartbeats: Array<{ latency: number; completed: number; calls: number }> = [];
  const began = performance.now();
  let result: FloodProof & { calls: number; progress: number };
  try {
    for await (const _tick of ticks(100)) {
      const start = performance.now();
      result = await app.electronApp.evaluate(() => {
        const state = (globalThis as ProofGlobal).__agentArtifactProof;
        return { ...state.flood, calls: state.calls, progress: 42 };
      });
      const completed = performance.now();
      heartbeats.push({ latency: completed - start, completed: completed - began, calls: result.calls });
      expect(result.progress).toBe(42);
      expect(completed - start, 'concurrent main-process heartbeat latency').toBeLessThan(750);
      if (heartbeats.length > 1) expect(completed - began - heartbeats[heartbeats.length - 2].completed, 'periodic main-process progress').toBeLessThan(1000);
      if (result.settled) break;
      expect(completed - began, 'flood must finish or be retired by independent budgets').toBeLessThan(15000);
    }
    expect(heartbeats.length).toBeGreaterThanOrEqual(5);
    expect(result.calls - result.callsBefore).toBeGreaterThan(0);
    expect(result.calls - result.callsBefore).toBeLessThanOrEqual(64 * (Math.ceil((Date.now() - result.began) / 1000) + 1));
    if (result.rejected !== undefined) {
      await expect.poll(() => app.electronApp.evaluate(() => {
        const view = (globalThis as ProofGlobal).__agentArtifactProof.floodView;
        return view.guest.isDestroyed() || view.guest.webContents.isDestroyed();
      })).toBe(true);
    } else {
      expect(result.stats).toBeDefined();
      expect(result.stats.elapsed).toBeGreaterThanOrEqual(6000);
      expect(result.stats.attempts).toBeGreaterThan(128);
      expect(result.stats.large).toBeGreaterThan(0); expect(result.stats.deep).toBeGreaterThan(0); expect(result.stats.invalid).toBeGreaterThan(0);
      expect(result.stats.rejected).toBeGreaterThan(result.stats.accepted);
      expect(result.stats.accepted).toBeLessThanOrEqual(64 * (Math.ceil(result.stats.elapsed / 1000) + 1));
    }
  } finally {
    await test.info().attach('agent-artifact-sustained-flood-heartbeats.json', { body: JSON.stringify({ maxLatencyMs: 750, maxProgressGapMs: 1000, heartbeats, result }, null, 2), contentType: 'application/json' });
    await app.electronApp.evaluate(async () => { await (globalThis as ProofGlobal).__agentArtifactProof.floodView.close(); });
  }
});
