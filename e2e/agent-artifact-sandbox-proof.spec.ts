/** #5998 P1-A. Runs in hosted Validate with the shipped engine; never skip on a mismatch. */
import { test, expect } from '@playwright/test';
import * as path from 'path';
import * as os from 'os';
import { promises as fs } from 'fs';
import ts from 'typescript';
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
const result=await fetch('./companion.json',{credentials:'omit'}).then(r=>r.json());
await document.fonts.load('20px ArtifactProof');
proof.module=value;proof.json=result.ok;proof.font=document.fonts.check('20px ArtifactProof');
proof.origin=self.origin;
proof.resourcesReady=true;`;
async function guest(app: ElectronApp, code: string): Promise<any> {
  return app.evaluate(async (_electron, code) => (globalThis as any).__agentArtifactProof.view.guest.webContents.executeJavaScript(code), code);
}

// Compile precisely the production modules into a test-owned directory, preserving their import graph.
// This is neither a replacement bridge nor an alternate renderer policy.
async function prepare(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-artifact-proof-'));
  const sources = [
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
    await fs.writeFile(target, result.outputText);
  }
  await fs.writeFile(path.join(dir, 'attacker.js'), `const {ipcRenderer}=require('electron');ipcRenderer.invoke('agent-artifact-data',{generation:'spoofed',operation:{op:'get',key:'x'}}).then(()=>ipcRenderer.send('agent-artifact-proof-result',{main:process.isMainFrame,denied:false}),()=>ipcRenderer.send('agent-artifact-proof-result',{main:process.isMainFrame,denied:true}));`);
  return dir;
}

let app: Awaited<ReturnType<typeof launchApp>>;
let compiled: string;
test.beforeAll(async () => { compiled = await prepare(); app = await launchApp({ label: 'agent-artifact-proof' }); });
test.afterAll(async () => {
  try {
    if (app) {
      await app.electronApp.evaluate(async () => { const state = (globalThis as any).__agentArtifactProof; if (state) await state.view.close(); });
      await app.electronApp.close();
      app.profile.dispose();
    }
  } finally { if (compiled) await fs.rm(compiled, { recursive: true, force: true }); }
});

test('combined opaque-origin companion/CORS/bridge/guard proof on Electron 45.5.0', async () => {
  test.slow();
  const version = await app.electronApp.evaluate(() => process.versions.electron);
  expect(version, 'P1-A fails closed on any unreviewed engine').toBe('45.5.0');
  const fontPath = process.platform === 'win32' ? path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'arial.ttf') : process.platform === 'darwin' ? '/System/Library/Fonts/Supplemental/Arial.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const font = (await fs.readFile(fontPath)).toString('base64');
  await app.electronApp.evaluate(async ({ BrowserWindow, ipcMain }, input) => {
    const require = process.getBuiltinModule('module').createRequire(input.module);
    const implementation = require(input.module);
    const network = require(input.network), OriginalProxy = network.HtmlPreviewProxy;
    const http = process.getBuiltinModule('http');
    let received = 0;
    const server = http.createServer((request, response) => {
      received++;
      if (request.url === '/public') { response.setHeader('Access-Control-Allow-Origin', 'null'); response.end('{"public":true}'); return; }
      response.writeHead(302, { Location: request.url === '/rebinding' ? 'https://test-public.agent-artifact-proof.invalid/rebound' : 'http://127.0.0.1/private' }); response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No proof listener');
    const owner = BrowserWindow.getAllWindows().find((window) => !window.webContents.getURL().startsWith('devtools:'))!.webContents;
    const store = new Map<string, unknown>();
    const state: any = { received: () => received, server, calls: 0, intercepted: undefined, event: undefined, envelope: undefined, port: address.port, implementation, dials: [], lookups: [], rebind: false };
    (globalThis as any).__agentArtifactProof = state;
    // Record actual native IPC evidence, without changing the guest preload or renderer profile.
    const originalHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = ((channel, listener) => {
      if (channel !== 'agent-artifact-data') return originalHandle(channel, listener);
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
      constructor(options: any, token: string) {
        super({ ...options,
          resolve: async (host: string) => {
            if (host !== 'test-public.agent-artifact-proof.invalid') throw new Error('Unexpected proof DNS');
            state.lookups.push(host);
            return [{ address: state.rebind ? '127.0.0.1' : '8.8.8.8', family: 4 }];
          },
          send: (options: any, callback: any) => {
            state.dials.push({ host: options.host, path: options.path, cookie: options.headers.cookie, authorization: options.headers.authorization });
            if (options.path === '/rebinding') state.rebind = true;
            return http.request({ ...options, host: '127.0.0.1', port: address.port, agent: new http.Agent({ keepAlive: false, proxyEnv: {} }) }, callback);
          },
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
        operate: async (operation: any) => {
          if (operation.op === 'set') { store.set(operation.key, operation.value); return null; }
          if (operation.op === 'get') return store.get(operation.key) ?? null;
          if (operation.op === 'delete') { store.delete(operation.key); return null; }
          if (operation.op === 'list') return [...store.keys()].filter((key) => key.startsWith(operation.prefix)).slice(0, 32);
          throw new Error('Unexpected proof data operation');
        },
      });
    } finally { ipcMain.handle = originalHandle; network.HtmlPreviewProxy = OriginalProxy; }
    state.ownerPid = owner.getOSProcessId();
    state.netlog = input.netlog;
    await state.view.guest.webContents.session.netLog.startLogging(state.netlog);
    await state.view.guest.webContents.session.resolveHost('127.0.0.1', { source: 'localOnly' });
    await state.view.load();
  }, { module: path.join(compiled, 'src/main/services/agent-artifact-sandbox.js'), preload: path.join(compiled, 'src/preload/agent-artifact-data.js'), binding, fixture, classic, moduleScript, font, network: path.join(compiled, 'src/main/services/html-preview-network.js'), netlog: path.join(compiled, 'session-netlog.json') });

  const notes: unknown[] = [];
  try {
    for (const remote of [false, true]) {
      if (remote) await app.electronApp.evaluate(async () => { const state = (globalThis as any).__agentArtifactProof; state.dials = []; state.lookups = []; state.rebind = false; await state.view.load(true); });
      await expect.poll(() => guest(app.electronApp, 'Boolean(window.proof?.resourcesReady)'), { message: 'P1-A combined profile must pass; no opaque-origin workaround permitted' }).toBe(true);
      const evidence = await guest(app.electronApp, `({...proof,image:document.querySelector('#image').complete&&document.querySelector('#image').naturalWidth===1,css:getComputedStyle(document.body).color,bridge:typeof window.clubhouse.data.set})`);
      notes.push({ remote, evidence });
      expect(evidence.origin).toBe('null');
      expect(evidence.node).toBe(true);
      expect(evidence.api).toEqual(['data']);
      expect(evidence.methods).toEqual(['delete', 'get', 'list', 'set', 'subscribe']);
      expect(Object.values(evidence.guards).every((value) => value === true)).toBe(true);
      expect(Object.keys(evidence.guards)).toHaveLength(15);
      expect(evidence.module).toBe(42); expect(evidence.json).toBe(true); expect(evidence.font).toBe(true);
      expect(evidence.image).toBe(true); expect(evidence.css).toBe('rgb(12, 34, 56)');
      const prefs = await app.electronApp.evaluate(() => {
        const state = (globalThis as any).__agentArtifactProof, child = state.view.guest.webContents;
        const prefs = child.getLastWebPreferences();
        return { sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, webSecurity: prefs.webSecurity, nodeIntegration: prefs.nodeIntegration, isolated: child.getOSProcessId() !== state.ownerPid };
      });
      expect(prefs).toEqual({ sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false, isolated: true });
      expect(await guest(app.electronApp, `(async()=>{await clubhouse.data.set('x',{ok:true});const value=await clubhouse.data.get('x');const keys=await clubhouse.data.list();await clubhouse.data.delete('x');return {value,keys,deleted:await clubhouse.data.get('x')}})()`)).toEqual({ value: { ok: true }, keys: ['x'], deleted: null });
      const forged = await app.electronApp.evaluate(async () => {
        const state = (globalThis as any).__agentArtifactProof;
        const results = [];
        for (const envelope of [{ ...state.envelope, generation: 'forged' }, { ...state.envelope, operation: { op: 'get', key: 'x', artifactId: 'other' } }]) {
          try { await state.intercepted(state.event, envelope); results.push(false); }
          catch { /* telemetry-exempt: closed sender/envelope refusals are expected proof results. */ results.push(true); }
        }
        return results;
      });
      expect(forged).toEqual([true, true]);
      const before = await app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.calls);
      expect(await guest(app.electronApp, `(async()=>{let denied=0;let deep=null;for(let i=0;i<34;i++)deep=[deep];for(const attempt of [()=>clubhouse.data.get('é'.repeat(129)),()=>clubhouse.data.set('x',deep),()=>clubhouse.data.set('x','x'.repeat(262145)),()=>clubhouse.data.set('constructor',1),()=>clubhouse.data.set('x',JSON.parse('{"__proto__":1}'))])try{await attempt()}catch{denied++}return denied})()`)).toBe(5);
      expect(await app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.calls)).toBe(before);
      await guest(app.electronApp, `window.delta=null;window.unsub=clubhouse.data.subscribe(function(value){window.delta={value,args:arguments.length}});void 0`);
      await expect.poll(() => app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.calls)).toBe(before + 1);
      await app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.view.notify(7));
      await expect.poll(() => guest(app.electronApp, 'window.delta')).toEqual({ value: { revision: 7, reset: true }, args: 1 });
      await guest(app.electronApp, 'window.unsub();void 0');
      const receivedBefore = await app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.received());
      const port = await app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.port);
      const network = await guest(app.electronApp, `(async()=>{const urls=${JSON.stringify([`http://127.0.0.1:${port}/redirect`, `http://localhost:${port}/`, 'http://192.168.1.1/', 'http://169.254.169.254/', 'https://known-other.agent-artifact.invalid/companion.json', 'https://old-version.agent-artifact.invalid/companion.json'])};return Promise.all(urls.map(async url=>{try{await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(3000)});return false}catch{return true}}))})()`);
      expect(network).toEqual(Array(6).fill(true));
      expect(await app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.received())).toBe(receivedBefore);
      // Protocol rejection is tested independently of page CSP and guessed/serialized Origin headers.
      const cross = await app.electronApp.evaluate(async () => {
        const state = (globalThis as any).__agentArtifactProof;
        const other = new state.implementation.AgentArtifactManifest({ ...state.view.manifest.binding, immutableVersion: '2' }, [{ name: 'index.html', bytes: Buffer.from('other') }]);
        return Promise.all([other.origin + '/index.html', state.view.manifest.origin + '/companion.json?version=old'].map(async (url) => {
          try { const response = await state.view.guest.webContents.session.fetch(url, { headers: { Origin: 'null' }, signal: AbortSignal.timeout(3000) }); return response.status >= 400; }
          catch { /* telemetry-exempt: an expected native network refusal is bounded proof output. */ return true; }
        }));
      });
      expect(cross).toEqual([true, true]);
      const publicBroker = await guest(app.electronApp, `(async()=>{const result=[];for(const path of ['public','redirect','rebinding']){try{const response=await fetch('https://test-public.agent-artifact-proof.invalid/'+path,{credentials:'omit',signal:AbortSignal.timeout(3000)});result.push(response.ok)}catch{result.push(false)}}return result})()`);
      expect(publicBroker).toEqual(remote ? [true, false, false] : [false, false, false]);
      const pinned = await app.electronApp.evaluate(() => (globalThis as any).__agentArtifactProof.dials);
      expect(pinned).toHaveLength(remote ? 3 : 0);
      for (const dial of pinned) { expect(dial.host).toBe('8.8.8.8'); expect(dial.cookie).toBeUndefined(); expect(dial.authorization).toBeUndefined(); }
      expect(await guest(app.electronApp, `fetch('./companion.json',{credentials:'include'}).then(()=>false,()=>true)`)).toBe(true);
      const spoofed = await app.electronApp.evaluate(async ({ BrowserWindow, ipcMain }, preload) => {
        const attacker = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true } });
        const observations: Array<{ main: boolean; denied: boolean }> = [];
        const seen = new Promise<void>((resolve) => {
          const listener = (event: Electron.IpcMainEvent, result: { main: boolean; denied: boolean }) => {
            if (event.sender !== attacker.webContents) return;
            observations.push(result);
            if (observations.some((value) => value.main) && observations.some((value) => !value.main)) { ipcMain.off('agent-artifact-proof-result', listener); resolve(); }
          };
          ipcMain.on('agent-artifact-proof-result', listener);
        });
        try {
          await attacker.loadURL('data:text/html,<iframe srcdoc="attacker subframe"></iframe>');
          await seen;
          return observations;
        } finally { attacker.destroy(); }
      }, path.join(compiled, 'attacker.js'));
      expect(spoofed.some((value) => value.main && value.denied)).toBe(true);
      expect(spoofed.some((value) => !value.main && value.denied)).toBe(true);
      // Retain the native event from a real authorized IPC, then reload and replay its old envelope.
      await guest(app.electronApp, `clubhouse.data.get('x')`);
      const stale = await app.electronApp.evaluate(async () => {
        const state = (globalThis as any).__agentArtifactProof, event = state.event, envelope = state.envelope;
        await state.view.load();
        try { await state.intercepted(event, envelope); return false; }
        catch { /* telemetry-exempt: expected stale-generation denial; no private error text. */ return true; }
      });
      expect(stale).toBe(true);
    }
    const log = await app.electronApp.evaluate(async () => {
      const state = (globalThis as any).__agentArtifactProof;
      await state.view.guest.webContents.session.netLog.stopLogging();
      return JSON.parse(await process.getBuiltinModule('fs').promises.readFile(state.netlog, 'utf8'));
    });
    const dns = classifyHtmlPreviewNetlog(log);
    notes.push({ netlog: dns });
    expect(dns.resolverEvents, 'positive session recording control').toBeGreaterThan(0);
    expect(dns.fixtureDnsTransactions).toBe(0); expect(dns.hostileDnsTasks).toBe(0);
    await expect.poll(() => guest(app.electronApp, 'Boolean(window.clubhouse?.data)')).toBe(true);
    const flood = guest(app.electronApp, `Promise.all(Array.from({length:1000},()=>clubhouse.data.get('flood').then(()=>true,()=>false))).then(results=>({accepted:results.filter(Boolean).length,rejected:results.filter(value=>!value).length}))`);
    expect(await app.electronApp.evaluate(() => 6 * 7)).toBe(42);
    const flooded = await flood;
    expect(flooded.accepted).toBeLessThanOrEqual(64); expect(flooded.rejected).toBeGreaterThan(900);
  } finally {
    await test.info().attach('agent-artifact-P1-A-expected-actual.json', { body: JSON.stringify({ electron: version, expected: 'All assertions pass together; no profile relaxation permitted', notes }, null, 2), contentType: 'application/json' });
    await app.electronApp.evaluate(async () => { const state = (globalThis as any).__agentArtifactProof; await state.view.guest.webContents.session.netLog.stopLogging(); await state.view.close(); await new Promise<void>((resolve, reject) => state.server.close((error: unknown) => error ? reject(error) : resolve())); });
  }
});
