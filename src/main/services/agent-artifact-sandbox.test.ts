import { describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import * as net from 'node:net';
import * as http from 'node:http';
const native = vi.hoisted(() => ({ view: vi.fn(), fromOwner: vi.fn(), partition: vi.fn(), on: vi.fn(), handle: vi.fn(), all: vi.fn(), fromFrame: vi.fn() }));
vi.mock('electron', () => ({ app: { getAppMetrics: vi.fn(() => []) }, WebContentsView: native.view, BrowserWindow: { fromWebContents: native.fromOwner },
  ipcMain: { on: native.on, handle: native.handle }, session: { fromPartition: native.partition },
  webContents: { getAllWebContents: native.all, fromFrame: native.fromFrame } }));
import { AGENT_ARTIFACT_GUARD, openAgentArtifactSandbox, AgentArtifactManifest, AgentArtifactManifestProxy, agentArtifactRemoteCorsAllowed, agentArtifactCsp, authorizeAgentArtifact, waitForAgentArtifactTermination, type ArtifactAuthorization } from './agent-artifact-sandbox';
import { artifactJson, artifactOperation, artifactKey } from './agent-artifact/validation';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { AGENT_ARTIFACT_IPC } from '../../shared/ipc-channels';

const binding = { hostId: 'host', pairingIncarnation: 'pair', projectId: 'project', agentId: 'agent', artifactId: 'artifact', immutableVersion: '1', clearGeneration: 0 };
const entries = () => [{ name: 'index.html', bytes: Buffer.from('<script src="app.js"></script>') }, { name: 'app.js', bytes: Buffer.from('window.loaded=true') }, { name: 'data.json', bytes: Buffer.from('{"ok":true}') }];

describe('agent artifact sealed opaque profile', () => {
  it('serves only copied admitted bytes under a fresh authority for every binding/version', async () => {
    const input = entries(), manifest = new AgentArtifactManifest(binding, input);
    input[1].bytes.fill(0);
    expect(await manifest.response(new Request(manifest.origin + '/app.js'), false).text()).toBe('window.loaded=true');
    for (const immutableVersion of ['1', '2']) {
      const other = new AgentArtifactManifest({ ...binding, immutableVersion }, entries());
      expect(other.origin).not.toBe(manifest.origin);
      expect(manifest.response(new Request(other.origin + '/data.json'), true).status).toBe(403);
    }
    for (const path of ['/other.js', '/app.js?x=1', '/%61pp.js', '/App.js']) expect(manifest.response(new Request(manifest.origin + path), false).status).toBe(403);
    expect(manifest.response(new Request(manifest.origin + '/app.js', { method: 'POST' }), true).status).toBe(403);
    for (const name of ['Cookie', 'Authorization']) expect(manifest.response(new Request(manifest.origin + '/app.js', { headers: { [name]: 'secret' } }), true).status).toBe(403);
  });
  it('bounds and rejects path aliases, executable MIME fallbacks, collisions and oversized manifests', () => {
    for (const name of ['../app.js', 'folder//app.js', '%2fapp.js', 'app.js.', 'app.svg', 'other.html', 'a:b.js', 'a\\b.js']) expect(() => new AgentArtifactManifest(binding, [...entries(), { name, bytes: Buffer.from('x') }])).toThrow();
    expect(() => new AgentArtifactManifest(binding, [...entries(), { name: 'APP.js', bytes: Buffer.from('x') }])).toThrow();
    expect(() => new AgentArtifactManifest(binding, Array.from({ length: 501 }, (_, i) => ({ name: `${i}.js`, bytes: Buffer.from('x') })))).toThrow();
    expect(() => new AgentArtifactManifest(binding, [{ name: 'index.html', bytes: Buffer.alloc(32 * 1024 * 1024 + 1) }])).toThrow();
  });
  it.each([false, true])('uses exact credentialless headers and first-token hash guard (remote=%s)', async (remote) => {
    const manifest = new AgentArtifactManifest(binding, entries());
    const response = manifest.response(new Request(manifest.origin + '/index.html'), remote);
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toBe(agentArtifactCsp(remote));
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp.replace("style-src-attr 'unsafe-inline'", '')).not.toMatch(/allow-same-origin|unsafe-inline|unsafe-eval/);
    expect(csp).toContain("script-src-attr 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(response.headers.get('access-control-allow-origin')).toBe('null');
    expect(response.headers.has('access-control-allow-credentials')).toBe(false);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await response.text()).startsWith('<!doctype html><script>' + AGENT_ARTIFACT_GUARD + '</script>')).toBe(true);
  });
});

describe('agent artifact native document authorization', () => {
  const make = () => {
    const frame = { parent: null, url: 'http://view.agent-artifact.invalid/index.html' };
    const guest = { mainFrame: frame, isDestroyed: () => false };
    const authorization = { guest, frame, url: frame.url, documentGeneration: 'host-generation', live: true } as unknown as ArtifactAuthorization;
    const event = { sender: guest, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    return { authorization, event };
  };
  it('accepts exactly the mounted native main frame and current generation', () => {
    const { authorization, event } = make();
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(true);
    for (const generation of ['old', null, { documentGeneration: 'host-generation' }]) expect(authorizeAgentArtifact(authorization, event, generation)).toBe(false);
    expect(authorizeAgentArtifact({ ...authorization, live: false }, event, 'host-generation')).toBe(false);
  });
  it('rejects a registered subframe even if a stale binding accidentally points at that frame', () => {
    const { authorization, event } = make();
    const subframe = { parent: authorization.frame, url: authorization.url } as ArtifactAuthorization['frame'];
    // Sender and senderFrame match this binding: only the current native main-frame check can refuse it.
    expect(authorizeAgentArtifact({ ...authorization, frame: subframe }, { ...event, senderFrame: subframe }, 'host-generation')).toBe(false);
    // Exercise the parent check independently, even with a falsely rebound mainFrame property.
    Object.defineProperty(authorization.guest, 'mainFrame', { value: subframe });
    expect(authorizeAgentArtifact({ ...authorization, frame: subframe }, { ...event, senderFrame: subframe }, 'host-generation')).toBe(false);
  });
  it('rejects previously accepted events after revocation, guest destruction, URL replacement or native detachment', () => {
    const { authorization, event } = make();
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(true);
    authorization.live = false;
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
    authorization.live = true;
    Object.defineProperty(authorization.guest, 'isDestroyed', { value: () => true, configurable: true });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
    Object.defineProperty(authorization.guest, 'isDestroyed', { value: () => false });
    Object.defineProperty(authorization.frame, 'url', { value: 'http://replaced.agent-artifact.invalid/index.html', configurable: true });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
    Object.defineProperty(authorization.frame, 'url', { get: () => { throw new Error('Detached native frame'); } });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
  });
  it('rejects spoofed WebContents, same-URL subframes, replaced frames and detached guests', () => {
    const { authorization, event } = make();
    expect(authorizeAgentArtifact(authorization, { ...event, sender: {} as IpcMainInvokeEvent['sender'] }, 'host-generation')).toBe(false);
    expect(authorizeAgentArtifact(authorization, { ...event, senderFrame: { ...authorization.frame, parent: authorization.frame } as IpcMainInvokeEvent['senderFrame'] }, 'host-generation')).toBe(false);
    expect(authorizeAgentArtifact(authorization, { ...event, senderFrame: null }, 'host-generation')).toBe(false);
    Object.defineProperty(authorization.guest, 'mainFrame', { value: {} });
    expect(authorizeAgentArtifact(authorization, event, 'host-generation')).toBe(false);
  });
});

describe('closed bounded data operations', () => {
  it('accepts the five operations and rejects target IDs/generic actions', () => {
    for (const value of [{ op: 'get', key: 'x' }, { op: 'set', key: 'x', value: [1, null, true] }, { op: 'delete', key: 'x' }, { op: 'list', prefix: '' }, { op: 'subscribe' }, { op: 'unsubscribe' }]) expect(() => artifactOperation(value)).not.toThrow();
    for (const value of [{ op: 'get', key: 'x', artifactId: 'other' }, { op: 'send-chat' }, { op: 'consent' }, { op: 'set', key: 'x' }, { op: 'list' }]) expect(() => artifactOperation(value)).toThrow();
  });
  it('rejects multibyte key overflow, accessors, prototype keys, depth, cycles, nodes and non-JSON values', () => {
    for (const key of ['__proto__', 'constructor', 'prototype', 'é'.repeat(129), '']) expect(() => artifactKey(key)).toThrow();
    const cyclic: unknown[] = []; cyclic.push(cyclic);
    let deep: unknown = null; for (let i = 0; i < 34; i++) deep = [deep];
    const getter = vi.fn();
    for (const value of [Infinity, undefined, () => {}, new Date(), new Uint8Array(1), cyclic, deep, Array(16385).fill(1), Array(1000000), 'x'.repeat(262145), Object.defineProperty({}, 'value', { get: getter, enumerable: true }), JSON.parse('{"nested":{"__proto__":1}}')]) expect(() => artifactJson(value)).toThrow();
    expect(getter).not.toHaveBeenCalled();
  });
});


describe('agent artifact native termination fence', () => {
  it.each(['initial', 'final'])('normalizes a raw native exception from the %s destruction check', async (stage) => {
    const isDestroyed = vi.fn().mockImplementation(() => { throw new Error('Raw native destruction failure'); });
    if (stage === 'final') isDestroyed.mockReturnValueOnce(false);
    const child = Object.assign(new EventEmitter(), { isDestroyed });
    const refused = expect(waitForAgentArtifactTermination(child as unknown as WebContents)).rejects.toThrow('agent-artifact:termination');
    if (stage === 'final') child.emit('destroyed');
    await refused;
  });

  it('awaits asynchronous destroyed completion before allowing the caller to continue', async () => {
    let destroyed = false;
    const child = Object.assign(new EventEmitter(), { isDestroyed: () => destroyed });
    const completed = vi.fn();
    const waiting = waitForAgentArtifactTermination(child as unknown as WebContents).then(completed);
    expect(child.listenerCount('destroyed')).toBe(1);
    expect(completed).not.toHaveBeenCalled();
    queueMicrotask(() => { destroyed = true; child.emit('destroyed'); });
    await waiting;
    expect(completed).toHaveBeenCalledOnce();
    expect(child.listenerCount('destroyed')).toBe(0);
  });
  it('rejects a genuinely stuck guest on the bounded deadline and removes its listener', async () => {
    const child = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const expired = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(expired.signal);
    const continued = vi.fn();
    try {
      const waiting = waitForAgentArtifactTermination(child as unknown as WebContents).then(continued);
      const refused = expect(waiting).rejects.toThrow('agent-artifact:termination');
      expect(timeout).toHaveBeenCalledWith(5000);
      expired.abort();
      await refused;
      expect(child.isDestroyed()).toBe(false);
      expect(continued).not.toHaveBeenCalled();
      expect(child.listenerCount('destroyed')).toBe(0);
    } finally { timeout.mockRestore(); }
  });
  it('rejects a premature destroyed event when native destruction is still incomplete', async () => {
    const child = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const refused = expect(waitForAgentArtifactTermination(child as unknown as WebContents)).rejects.toThrow('agent-artifact:termination');
    child.emit('destroyed');
    await refused;
  });
});


function manifestRequest(port: number, url: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: url, method, agent: false,
      headers: { Host: new URL(url).host, ...headers }, signal: AbortSignal.timeout(5000) }, response => {
      let body = '';
      response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }));
    });
    request.once('error', reject); request.end();
  });
}
describe('agent artifact authenticated manifest HTTP transport', () => {
  it.each([false, true])('serves only sealed credentialless companions after exact proxy authentication (remote=%s)', async remote => {
    const manifest = new AgentArtifactManifest(binding, entries());
    const respond = vi.fn(async (request: Request) => manifest.response(request, remote));
    const proxy = new AgentArtifactManifestProxy({ live: () => true, respond }, 'proof-token');
    const port = await proxy.start();
    const authorization = { 'Proxy-Authorization': 'Basic ' + Buffer.from('clubhouse:proof-token').toString('base64') };
    try {
      expect(manifest.origin).toMatch(/^http:\/\/[a-z0-9-]+\.agent-artifact\.invalid$/);
      const challenge = await manifestRequest(port, manifest.origin + '/data.json');
      expect(challenge.status).toBe(407); expect(challenge.headers['proxy-authenticate']).toBe('Basic realm="Agent Artifact"');
      expect((await manifestRequest(port, manifest.origin + '/data.json', { 'Proxy-Authorization': 'Basic wrong' })).status).toBe(407);
      expect(respond).not.toHaveBeenCalled();
      const accepted = await manifestRequest(port, manifest.origin + '/data.json', { ...authorization, Origin: 'null' });
      expect(accepted.status).toBe(200); expect(accepted.body).toBe('{"ok":true}');
      expect(accepted.headers['access-control-allow-origin']).toBe('null');
      expect(accepted.headers['access-control-allow-credentials']).toBeUndefined();
      expect(respond.mock.calls[0][0].headers.has('proxy-authorization')).toBe(false);
      for (const headers of [{ Cookie: 'secret' }, { Cookie: '' }, { Authorization: 'secret' }, { Authorization: '' }]) {
        expect((await manifestRequest(port, manifest.origin + '/data.json', { ...authorization, ...headers })).status).toBe(403);
      }
      expect(respond).toHaveBeenCalledOnce();
      expect((await manifestRequest(port, manifest.origin + '/data.json', authorization, 'POST')).status).toBe(403);
      expect((await manifestRequest(port, manifest.origin + '/app.js?version=old', authorization)).status).toBe(403);
      expect((await manifestRequest(port, 'http://other.agent-artifact.invalid/data.json', authorization)).status).toBe(403);
      expect((await manifestRequest(port, manifest.origin + '/folder/../data.json', authorization)).status).toBe(403);
    } finally { await proxy.close(); }
  });
  it('destroys in-flight loopback sockets before its close fence resolves and never restarts', async () => {
    const manifest = new AgentArtifactManifest(binding, entries());
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const proxy = new AgentArtifactManifestProxy({ live: () => true, respond: async request => {
      entered(); await held; return manifest.response(request, false);
    } }, 'proof-token');
    const port = await proxy.start();
    const refused = expect(manifestRequest(port, manifest.origin + '/data.json', { 'Proxy-Authorization': 'Basic ' + Buffer.from('clubhouse:proof-token').toString('base64') })).rejects.toThrow();
    try {
      await started; await proxy.close(); release(); await refused;
      await expect(proxy.start()).rejects.toThrow('agent-artifact:retired');
    } finally { release(); await proxy.close(); }
  });
  it('fully closes rejected CONNECT sockets while the peer keeps its write half open and frees the slot', async () => {
    const manifest = new AgentArtifactManifest(binding, entries());
    const proxy = new AgentArtifactManifestProxy({ live: () => true, respond: async request => manifest.response(request, false) }, 'proof-token');
    const listening = vi.spyOn(http.Server.prototype, 'listen');
    const port = await proxy.start();
    const server = listening.mock.contexts[0] as http.Server;
    server.maxConnections = 1;
    const peer = new net.Socket({ allowHalfOpen: true });
    let response = '';
    peer.setEncoding('utf8'); peer.on('data', chunk => { response += chunk; });
    peer.on('error', () => {});
    const accepted = new Promise<net.Socket>(resolve => server.once('connection', resolve));
    try {
      peer.connect(port, '127.0.0.1'); await once(peer, 'connect');
      const socket = await accepted;
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
      const reply = once(peer, 'data', { signal: AbortSignal.timeout(3000) });
      peer.write('CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\n\r\n');
      // No peer.end()/destroy(): the server must close its socket and reclaim its sole slot.
      await Promise.all([closed, reply]);
      expect(response).toContain('403 Forbidden'); expect(socket.destroyed).toBe(true);
      expect(peer.writableEnded).toBe(false);
      expect((await manifestRequest(port, manifest.origin + '/data.json')).status).toBe(407);
    } finally { peer.destroy(); await proxy.close(); listening.mockRestore(); }
  });
  it('refuses live requests after owner revocation without consulting admitted resources', async () => {
    let live = true;
    const manifest = new AgentArtifactManifest(binding, entries());
    const respond = vi.fn(async (request: Request) => manifest.response(request, false));
    const proxy = new AgentArtifactManifestProxy({ live: () => live, respond }, 'proof-token');
    const port = await proxy.start(); live = false;
    try {
      const reply = await manifestRequest(port, manifest.origin + '/data.json', { 'Proxy-Authorization': 'Basic ' + Buffer.from('clubhouse:proof-token').toString('base64') });
      expect(reply.status).toBe(403); expect(respond).not.toHaveBeenCalled();
    } finally { await proxy.close(); }
  });
});
describe('agent artifact HTTPS interception explicit CORS boundary', () => {
  const request = (mode = 'cors', destination = 'empty', credentials: RequestCredentials = 'omit') => new Request('https://public.example/data', { credentials, headers: { 'sec-fetch-mode': mode, 'sec-fetch-dest': destination } });
  it.each(['*', 'null'])('honors only upstream credentialless ACAO %s', origin => {
    expect(agentArtifactRemoteCorsAllowed(request(), new Response('public', { headers: { 'Access-Control-Allow-Origin': origin } }))).toBe(true);
  });
  it('rejects omitted/mismatched/duplicate ACAO and credentialed requests', () => {
    expect(agentArtifactRemoteCorsAllowed(request(), new Response('private'))).toBe(false);
    expect(agentArtifactRemoteCorsAllowed(new Request('https://public.example/data'), new Response('private'))).toBe(false);
    for (const origin of ['https://other.example', 'null, *']) expect(agentArtifactRemoteCorsAllowed(request(), new Response('private', { headers: { 'Access-Control-Allow-Origin': origin } }))).toBe(false);
    expect(agentArtifactRemoteCorsAllowed(request('cors', 'empty', 'include'), new Response('private', { headers: { 'Access-Control-Allow-Origin': '*' } }))).toBe(false);
    expect(agentArtifactRemoteCorsAllowed(request('no-cors'), new Response('private'))).toBe(false);
    expect(agentArtifactRemoteCorsAllowed(request('cors', 'font'), new Response('font'))).toBe(false);
  });
  it('keeps classic no-CORS resource loads distinct from fetch/XHR permission', () => {
    expect(agentArtifactRemoteCorsAllowed(request('no-cors', 'script'), new Response('classic'))).toBe(true);
  });
});


function isolatedNativeGuest(id: number) {
  const frame = { url: '', parent: null, framesInSubtree: [], send: vi.fn() };
  let childDestroyed = false;
  const owner = Object.assign(new EventEmitter(), { id: id + 100, mainFrame: { framesInSubtree: [] }, isDestroyed: () => false, getZoomFactor: () => 1.25, getOSProcessId: () => 111 });
  const child = Object.assign(new EventEmitter(), { id, mainFrame: frame, isDestroyed: () => childDestroyed,
    getZoomFactor: () => 1, setZoomFactor: vi.fn(), getOSProcessId: () => 222, setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(async () => undefined) });
  Object.assign(child, { loadURL: vi.fn(async (url: string) => {
    frame.url = url; child.emit('did-start-navigation', {}, url, false, true); child.emit('dom-ready');
  }) });
  const nativeView = { webContents: child, setBounds: vi.fn() };
  const parent = { webContents: owner, isDestroyed: () => false, getContentBounds: () => ({ width: 900, height: 800 }),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
  native.fromOwner.mockReturnValue(parent);
  const close = vi.fn(() => {
    queueMicrotask(() => { childDestroyed = true; child.emit('destroyed'); });
  });
  Object.assign(child, { close });
  const session = Object.assign(new EventEmitter(), {
    setProxy: vi.fn(async () => {}), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(), allowNTLMCredentialsForDomains: vi.fn(), setCertificateVerifyProc: vi.fn(),
    getPreloadScripts: (): unknown[] => [], unregisterPreloadScript: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn(), onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn() },
    protocol: { handle: vi.fn(), unhandle: vi.fn() }, closeAllConnections: vi.fn(async () => {}),
    clearData: vi.fn(async () => {}), clearStorageData: vi.fn(async () => {}), clearCache: vi.fn(async () => {}),
    clearCodeCaches: vi.fn(async () => {}), clearHostResolverCache: vi.fn(async () => {}), clearAuthCache: vi.fn(async () => {}),
  });
  native.view.mockImplementation(function () { return nativeView; }); native.partition.mockReturnValue(session); native.all.mockReturnValue([owner, child]);
  return { owner, child, nativeView, session, parent, close };
}

describe('agent artifact sandbox shutdown fault containment', () => {
  it('revokes the live bridge and destroys the guest before socket/server close faults, keeping one rejected fence', async () => {
    const previous = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: '45.6.1' });
    const listening = vi.spyOn(http.Server.prototype, 'listen');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [index, failure] of ['socket', 'server'].entries()) {
        const fixture = isolatedNativeGuest(8000 + index), offset = listening.mock.contexts.length;
        const operate = vi.fn(async () => 'live');
        const view = await openAgentArtifactSandbox({ owner: fixture.owner as unknown as WebContents, binding, entries: entries(), preload: '/proof/agent-artifact-data.js', operate });
        const server = listening.mock.contexts[offset + 1] as http.Server;
        const nativeClose = server.close.bind(server);
        let peer: net.Socket | undefined, socket: net.Socket | undefined, fault: { mockRestore(): void } | undefined;
        try {
          await view.load();
          view.setBounds({ x: 100, y: 20, width: 800, height: 600 });
          expect(fixture.nativeView.setBounds).toHaveBeenCalledWith({ x: 125, y: 25, width: 775, height: 750 });
          expect(fixture.child.setZoomFactor).toHaveBeenCalledWith(1.25);
          view.setBounds({ x: 80, y: 20, width: 400, height: 600 });
          expect(fixture.parent.contentView.addChildView).toHaveBeenCalledExactlyOnceWith(fixture.nativeView);
          view.setBounds(null); view.setBounds(null);
          expect(fixture.parent.contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(fixture.nativeView);
          view.setBounds({ x: 80, y: 20, width: 400, height: 600 });
          const before = fixture.session.webRequest.onBeforeRequest.mock.calls[0][0];
          const callback = vi.fn();
          for (const url of [view.manifest.origin + '/missing', 'https://remote.example/image.png']) {
            before({ url, resourceType: 'image' }, callback);
            expect(callback).toHaveBeenLastCalledWith({ cancel: true });
          }
          expect(view.blockedRemoteRequests).toBe(1);
          const handler = native.handle.mock.calls.find(([channel]) => channel === AGENT_ARTIFACT_IPC.DATA)![1];
          const event = { sender: fixture.child, senderFrame: fixture.child.mainFrame };
          const envelope = { generation: view.documentGeneration, operation: { op: 'get', key: 'proof' } };
          await expect(handler(event, envelope)).resolves.toBe('live');
          const observations: Array<{ alive: boolean; destroyInitiated: boolean; refused: Promise<boolean> }> = [];
          const throwNative = () => {
            observations.push({ alive: !fixture.child.isDestroyed(), destroyInitiated: fixture.close.mock.calls.length === 1,
              refused: handler(event, envelope).then(() => false, () => true) });
            throw new Error('Raw native shutdown failure');
          };
          if (failure === 'socket') {
            const accepted = new Promise<net.Socket>(resolve => server.once('connection', resolve));
            peer = net.connect({ host: '127.0.0.1', port: view.manifestPort, signal: AbortSignal.timeout(5000) });
            peer.on('error', () => {});
            socket = await accepted;
            fault = vi.spyOn(socket, 'destroy').mockImplementation(throwNative);
          } else fault = vi.spyOn(server, 'close').mockImplementation(throwNative);
          const first = view.close();
          expect(view.close()).toBe(first);
          await expect(first).rejects.toThrow('agent-artifact:termination');
          expect(view.close()).toBe(first);
          await expect(view.close()).rejects.toThrow('agent-artifact:termination');
          expect(observations).toHaveLength(1);
          expect(observations[0].alive).toBe(true); expect(observations[0].destroyInitiated).toBe(true);
          expect(await observations[0].refused).toBe(true);
          expect(operate).toHaveBeenCalledOnce(); expect(fixture.close).toHaveBeenCalledOnce();
          expect(fixture.parent.contentView.removeChildView).toHaveBeenCalledTimes(2);
          expect(fixture.parent.contentView.removeChildView.mock.invocationCallOrder[1]).toBeLessThan(fixture.close.mock.invocationCallOrder[0]);
          expect(fixture.child.isDestroyed()).toBe(true);
          expect(fixture.session.closeAllConnections).not.toHaveBeenCalled();
          expect(fixture.session.clearData).not.toHaveBeenCalled();
          expect(server.listenerCount('close')).toBe(0); expect(server.listenerCount('error')).toBe(0);
          await expect(handler(event, envelope)).rejects.toThrow('agent-artifact:denied');
        } finally {
          fault?.mockRestore();
          await view.close().then(() => {}, () => {});
          const stopped = server.listening ? new Promise<void>(resolve => nativeClose(() => resolve()))
            : socket && !socket.destroyed ? once(server, 'close', { signal: AbortSignal.timeout(5000) }).then(() => {}) : Promise.resolve();
          socket?.destroy(); peer?.destroy(); await stopped;
        }
      }
    } finally {
      listening.mockRestore(); warning.mockRestore();
      if (previous) Object.defineProperty(process.versions, 'electron', previous);
      else Reflect.deleteProperty(process.versions, 'electron');
    }
  });
});
