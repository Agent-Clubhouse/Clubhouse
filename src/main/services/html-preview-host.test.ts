import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebContents, WebPreferences } from 'electron';

function mockSession() {
  const saved = new Map<string, string>();
  return {
    saved,
    protocol: { handle: vi.fn(), unhandle: vi.fn() },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(),
    setProxy: vi.fn<(config: Electron.ProxyConfig) => Promise<void>>(async () => {}),
    webRequest: { onBeforeRequest: vi.fn(), onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn() },
    closeAllConnections: vi.fn(async () => {}),
    clearStorageData: vi.fn(async () => {}),
    clearData: vi.fn(async () => { saved.clear(); }),
    clearCache: vi.fn(async () => {}),
    clearCodeCaches: vi.fn(async () => {}),
    clearHostResolverCache: vi.fn(async () => {}),
    clearAuthCache: vi.fn(async () => {}),
    setCertificateVerifyProc: vi.fn(),
    allowNTLMCredentialsForDomains: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    getPreloadScripts: vi.fn(() => []),
    unregisterPreloadScript: vi.fn(),
  };
}

const f = vi.hoisted(() => ({
  sessions: [] as Array<ReturnType<typeof mockSession>>,
  contents: [] as Array<{ id: number }>,
  metrics: [] as Array<{ pid: number; cpu: { cumulativeCPUUsage: number }; memory: { workingSetSize: number } }>,
  blink: '',
  remembered: undefined as string | undefined,
  localFile: undefined as string | undefined,
  projectMetadataDirectories: [] as string[],
  home: '',
  userData: '',
  revoked: undefined as ((id: string) => void) | undefined,
}));
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppMetrics: () => f.metrics,
    getPath: (name: string) => name === 'home' ? f.home : f.userData,
    commandLine: { getSwitchValue: () => f.blink },
  },
  net: { request: vi.fn() },
  session: {
    fromPartition: vi.fn(() => {
      const ses = mockSession();
      f.sessions.push(ses);
      return ses;
    }),
  },
  webContents: { getAllWebContents: () => f.contents, fromFrame: (frame: { webContentsId?: number }) => f.contents.find((contents) => contents.id === frame.webContentsId) },
}));
vi.mock('./html-preview-identity', () => ({
  resolveHtmlPreviewScope: vi.fn(async () => ({
    fileKey: 'file-key',
    projectKey: 'project-key',
    fileLabel: 'file.html',
    localFile: f.localFile,
    projectMetadataDirectories: f.projectMetadataDirectories,
  })),
}));
vi.mock('./project-store', () => ({ list: async () => [] }));
vi.mock('./annex-peers', () => ({ getPeer: () => undefined }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => new Map() } }));
vi.mock('./agent-runtime/registry', () => ({ getAgentRuntime: () => undefined }));
vi.mock('./html-preview-permissions', () => ({
  htmlScopeHash: (values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex'),
  htmlRememberedChoice: vi.fn(() => f.remembered),
  onHtmlPermissionRevoked: (fn: typeof f.revoked) => {
    f.revoked = fn;
  },
  rememberHtmlPreview: vi.fn(async () => 'remembered'),
}));
vi.mock('./html-preview-network', async (original) => ({
  ...(await original<typeof import('./html-preview-network')>()),
  HtmlPreviewProxy: class {
    constructor(readonly options: unknown, readonly token: string) {}
    start = vi.fn(async () => 12345);
    abort = vi.fn();
    close = vi.fn();
  },
}));
import {
  allowHtmlPreviewRemote,
  attachHtmlPreview,
  closeHtmlPreview,
  htmlPreviewState,
  htmlPreviewArguments,
  htmlPreviewTesting as t,
  openHtmlPreview,
  prepareHtmlPreviewAttachment,
} from './html-preview-host';
import { session } from 'electron';
import { resolveHtmlPreviewScope } from './html-preview-identity';
import { htmlRememberedChoice } from './html-preview-permissions';
function owner(pid = 1, id = 1): WebContents {
  return Object.assign(new EventEmitter(), { id, mainFrame: { framesInSubtree: [{ osProcessId: pid, webContentsId: id }] }, isDestroyed: () => false, getOSProcessId: () => pid }) as unknown as WebContents;
}
function guest(ses: unknown, pid = 2) {
  return Object.assign(owner(pid, 100 + pid), {
    session: ses,
    loadURL: vi.fn(async () => {}),
    stop: vi.fn(),
    close: vi.fn(function (this: EventEmitter) {
      this.emit('destroyed');
    }),
    forcefullyCrashRenderer: vi.fn(),
    executeJavaScript: vi.fn(async () => '<html><head></head><body>prepared</body></html>'),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
  });
}
beforeEach(() => {
  t.sessions.slots.length = 0;
  f.sessions.length = 0;
  f.contents.length = 0;
  f.metrics.length = 0;
  f.remembered = undefined;
  f.localFile = undefined;
  f.projectMetadataDirectories = [];
  f.blink = '';
  vi.useFakeTimers();
});
afterEach(() => {
  for (const view of [...t.views.values()]) t.dispose(view);
  vi.useRealTimers();
});
const input = { source: '<script>globalThis.page=true</script>', target: { path: 'file.html' } };
it('creates a non-persistent session with native permission, request, cookie, proxy and download guards', async () => {
  const own = owner();
  const state = await openHtmlPreview(own, input);
  const ses = f.sessions[0];
  expect(state.remote).toBe(false);
  expect(state.companionsAvailable).toBe(false);
  expect(state.partition).not.toMatch(/^persist:/);
  expect(session.fromPartition).toHaveBeenCalledWith(state.partition, { cache: false });
  expect(ses.setProxy).toHaveBeenCalledWith({
    mode: 'fixed_servers',
    proxyRules: 'http=127.0.0.1:12345;https=127.0.0.1:12345;socks=127.0.0.1:12345',
    proxyBypassRules: '<-loopback>',
  });
  const decision = vi.fn();
  ses.setPermissionRequestHandler.mock.calls[0][0](null, 'camera', decision);
  expect(decision).toHaveBeenCalledWith(false);
  expect(ses.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
  const event = { preventDefault: vi.fn() };
  ses.on.mock.calls.find((call) => call[0] === 'will-download')[1](event);
  expect(event.preventDefault).toHaveBeenCalled();
  const before = ses.webRequest.onBeforeSendHeaders.mock.calls[0][0];
  const result = vi.fn();
  before({ requestHeaders: { Cookie: 'secret', Authorization: 'secret', Referer: 'secret', Accept: '*/*' } }, result);
  expect(result).toHaveBeenCalledWith({ cancel: false, requestHeaders: { Accept: '*/*' } });
  before({ requestHeaders: { 'Sec-Purpose': 'prefetch' } }, result);
  expect(result.mock.lastCall[0].cancel).toBe(true);
});
it('admits only the exact owner and a one-use registered bootstrap, stripping all app access', async () => {
  const own = owner();
  const state = await openHtmlPreview(own, input);
  const prefs: WebPreferences & { preloadURL?: string } = { preload: '/bad', preloadURL: 'file:///bad', nodeIntegration: true, webviewTag: true };
  expect(() => prepareHtmlPreviewAttachment(owner(3), prefs, { partition: state.partition, src: state.url })).toThrow();
  expect(() => prepareHtmlPreviewAttachment(own, prefs, { partition: state.partition, src: 'file:///bad' })).toThrow();
  expect(prepareHtmlPreviewAttachment(own, prefs, { partition: state.partition, src: state.url })).toBe(true);
  expect(prefs).toMatchObject({
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    webSecurity: true,
    webviewTag: false,
  });
  expect(prefs.additionalArguments).toEqual(['--blink-settings=dnsPrefetchingEnabled=false']);
  expect(prefs.preload).toBeUndefined();
  expect(prefs.preloadURL).toBeUndefined();
  expect(() => prepareHtmlPreviewAttachment(own, prefs, { partition: state.partition, src: state.url })).toThrow();
  const otherPrefs = { additionalArguments: ['--other'] };
  expect(prepareHtmlPreviewAttachment(own, otherPrefs, { partition: 'unregistered', src: state.url })).toBe(false);
  expect(otherPrefs).toEqual({ additionalArguments: ['--other'] });
  expect(() => htmlPreviewState(owner(5), state.id)).toThrow();
});
it('enforces one issued navigation, default request denial, remote type limits and blocked local resources', async () => {
  const own = owner(),
    state = await openHtmlPreview(own, input),
    view = t.views.get(state.id)!;
  const request = (url: string, resourceType: string) => t.requestAllowed(view, { url, resourceType } as never);
  expect(request(state.url, 'mainFrame')).toBe(true);
  expect(request(state.url, 'mainFrame')).toBe(false);
  expect(request('https://example.com/a', 'script')).toBe(false);
  expect(request('data:image/png;base64,AA==', 'image')).toBe(true);
  await allowHtmlPreviewRemote(own, state.id);
  expect(request('https://example.com/a', 'script')).toBe(true);
  for (const type of ['mainFrame', 'subFrame', 'webSocket', 'ping', 'object', 'cspReport', 'other'])
    expect(request('https://example.com/a', type)).toBe(false);
  for (const url of [
    'file:///tmp/a',
    'http://127.0.0.1/a',
    'https://localhost/a',
    view.base + 'companion.js',
    'data:text/html,x',
    'blob:https://example.com/id',
  ])
    expect(request(url, 'script')).toBe(false);
});
it('serves verified saved companions on the native HTTP path with an opaque CSP and a private proxy login', async () => {
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-host-')));
  try {
    f.localFile = path.join(scratch, 'file.html');
    f.home = path.join(scratch, 'home');
    f.userData = path.join(scratch, 'private');
    await fs.mkdir(f.userData);
    await fs.writeFile(f.localFile, input.source);
    await fs.writeFile(path.join(scratch, 'app.js'), 'document.title = "Ready"');
    const own = owner(), state = await openHtmlPreview(own, input), view = t.views.get(state.id)!;
    const ses = f.sessions[0];
    expect(state.companionsAvailable).toBe(true);
    expect(state.url).toMatch(/^http:/);
    expect(ses.protocol.handle.mock.calls.map(([scheme]) => scheme)).toEqual(['https']);
    const req = (url: string, resourceType: string, method = 'GET') =>
      t.requestAllowed(view, { url, resourceType, method } as never);
    const url = view.base + 'app.js';
    for (const type of ['script', 'stylesheet', 'image', 'font', 'media', 'xhr']) {
      expect(req(url, type)).toBe(true);
      expect(req(url, type, 'HEAD')).toBe(true);
      expect(req(url, type, 'POST')).toBe(false);
    }
    for (const type of ['mainFrame', 'subFrame', 'webSocket', 'ping', 'object', 'cspReport'])
      expect(req(url, type)).toBe(false);
    expect(req(view.url, 'xhr')).toBe(false);
    expect(req('http://example.com/app.js', 'script')).toBe(false);
    const { local } = (view.proxy as unknown as { options: { local: {
      respond(url: string, method: string, range: string | null): Promise<Response>;
    } } }).options;
    view.prepared = '<p>Ready</p>';
    const document = await local.respond(view.url, 'GET', null);
    expect(document.headers.get('content-security-policy')).toContain(`connect-src ${view.base};`);
    const companion = await local.respond(url, 'GET', null);
    expect(await companion.text()).toBe('document.title = "Ready"');
    expect(companion.headers.get('Access-Control-Allow-Origin')).toBe('null');
    const child = guest(ses);
    expect(attachHtmlPreview(own, child)).toBe(true);
    const callback = vi.fn();
    const auth = { isProxy: true, host: '127.0.0.1', port: view.port, scheme: 'basic' };
    const event = { preventDefault: vi.fn() };
    child.emit('login', event, {}, { ...auth, port: 0 }, callback);
    expect(callback).toHaveBeenLastCalledWith();
    child.emit('login', event, {}, auth, callback);
    expect(callback).toHaveBeenLastCalledWith('preview', view.proxy.token);
    await allowHtmlPreviewRemote(own, state.id);
    expect(req('http://example.com/app.js', 'script')).toBe(true);
    expect(req('http://another.html-preview.invalid/app.js', 'script')).toBe(false);
    expect((await openHtmlPreview(own, { ...input, source: 'unsaved' })).companionsAvailable).toBe(false);
    expect((await openHtmlPreview(own, { ...input, target: { ...input.target, agentId: 'agent' } })).companionsAvailable).toBe(false);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

it.each(['home/.clubhouse', 'home/.clubhouse-dev', 'project/.clubhouse'])(
  'keeps %s HTML available through the snapshot-only protocol', async (relative) => {
    const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-host-metadata-')));
    try {
      f.home = path.join(scratch, 'home');
      f.userData = path.join(scratch, 'user-data');
      const metadata = path.join(scratch, relative);
      await fs.mkdir(metadata, { recursive: true });
      f.localFile = path.join(metadata, 'index.html');
      await fs.writeFile(f.localFile, input.source);
      const state = await openHtmlPreview(owner(), input);
      expect(state.companionsAvailable).toBe(false);
      expect(state.url).toMatch(/^https:/);
      const view = t.views.get(state.id)!;
      view.prepared = '<p>Snapshot remains available</p>';
      const [, handle] = f.sessions[0].protocol.handle.mock.calls.find(([scheme]) => scheme === 'https')!;
      const response = await handle(new Request(view.url));
      expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'");
      expect(await response.text()).toBe(view.prepared);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  },
);

it.each([
  '%2Eclubhouse/index.html#bad%zz',
  encodeURIComponent('file:///selected/%2Eclubhouse-dev/index.html'),
  encodeURIComponent('file:///C:/selected/%2Eclubhouse-dev/index.html'),
])(
  'uses snapshot-only HTTPS for encoded metadata selection %s', async (selectedPath) => {
    const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-selection-host-')));
    try {
      const file = path.join(scratch, 'index.html');
      await fs.writeFile(file, input.source);
      f.home = path.join(scratch, 'home');
      f.userData = path.join(scratch, 'user-data');
      const actual = await vi.importActual<typeof import('./html-preview-identity')>('./html-preview-identity');
      expect((await actual.resolveHtmlPreviewScope({ path: file })).localFile).toBe(file);
      vi.mocked(resolveHtmlPreviewScope).mockImplementationOnce(actual.resolveHtmlPreviewScope);
      const state = await openHtmlPreview(owner(), { ...input, target: { path: file, selectedPath } });
      expect(state.companionsAvailable).toBe(false);
      expect(state.url).toMatch(/^https:/);
      const view = t.views.get(state.id)!;
      view.prepared = '<p>Snapshot</p>';
      const [, handle] = f.sessions[0].protocol.handle.mock.calls.find(([scheme]) => scheme === 'https')!;
      const response = await handle(new Request(view.url));
      expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'");
      expect(await response.text()).toBe(view.prepared);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  },
);

it.each(['user-data', 'home/.clubhouse', 'home/.clubhouse-dev', 'home/.clubhouse/plugin-data', 'project/.clubhouse'])(
  'passes the canonical target of %s to companion exclusion', async (relative) => {
    const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-host-private-')));
    try {
      f.home = path.join(scratch, 'home');
      f.userData = path.join(scratch, 'user-data');
      const configured = path.join(scratch, relative);
      const ordinaryName = path.join(scratch, 'private-backend');
      await fs.mkdir(path.dirname(configured), { recursive: true });
      await fs.mkdir(ordinaryName);
      await fs.symlink(ordinaryName, configured, 'junction');
      if (relative.startsWith('project/')) f.projectMetadataDirectories = [configured];
      const file = path.join(ordinaryName, 'index.html');
      await fs.writeFile(file, input.source);
      f.localFile = await fs.realpath(file);
      expect((await openHtmlPreview(owner(), input)).companionsAvailable).toBe(false);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  },
);
it('keeps the guest while granting remote content, and revocation removes access and reloads that guest', async () => {
  const own = owner(),
    state = await openHtmlPreview(own, input),
    child = guest(f.sessions[0]);
  const nativeLoad = child.loadURL;
  f.contents.push(own, child);
  expect(attachHtmlPreview(own, child)).toBe(true);
  const view = t.views.get(state.id)!;
  view.prepared = '<p>ready</p>';
  const allowed = await allowHtmlPreviewRemote(own, state.id, 'file');
  expect(allowed.remote).toBe(true);
  expect(allowed.partition).toBe(state.partition);
  expect(nativeLoad).toHaveBeenCalledTimes(1);
  f.revoked!('remembered');
  await Promise.resolve();
  expect(htmlPreviewState(own, state.id).remote).toBe(false);
  expect(nativeLoad).toHaveBeenCalledTimes(2);
  expect(view.guest).toBe(child);
  expect(child.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
  expect(child.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' });
  const event = { preventDefault: vi.fn() };
  child.emit('will-navigate', event);
  child.emit('will-frame-navigate', event);
  child.emit('will-redirect', event);
  expect(event.preventDefault).toHaveBeenCalledTimes(3);
  await expect(child.loadURL('data:text/html,bad')).rejects.toThrow('navigation');
});
it('bounds simultaneous open admission even while identities and proxy setup await', async () => {
  const own = owner();
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => openHtmlPreview(own, input)));
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
});
it('kills only the exclusive busy guest after five seconds while owner remains live', async () => {
  const own = owner(),
    state = await openHtmlPreview(own, input),
    child = guest(f.sessions[0]);
  f.contents.push(own, child);
  f.metrics.push({ pid: 2, cpu: { cumulativeCPUUsage: 0 }, memory: { workingSetSize: 20_000 } });
  attachHtmlPreview(own, child);
  child.executeJavaScript.mockImplementation(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(6_000);
  expect(htmlPreviewState(own, state.id).reason).toContain('responding');
  expect(child.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
  expect(own.isDestroyed()).toBe(false);
});
it('refuses shared-process isolation without crashing the app or another guest', async () => {
  const own = owner(),
    state = await openHtmlPreview(own, input),
    child = guest(f.sessions[0], 1);
  f.contents.push(own, child);
  attachHtmlPreview(own, child);
  child.emit('did-finish-load');
  await Promise.resolve();
  expect(htmlPreviewState(own, state.id).reason).toContain('separate renderer');
  expect(child.forcefullyCrashRenderer).not.toHaveBeenCalled();
  expect(child.executeJavaScript).not.toHaveBeenCalled();
});
it('bounds RSS before executing source and cleans owner listeners and state on close', async () => {
  const own = owner(),
    state = await openHtmlPreview(own, input),
    child = guest(f.sessions[0]);
  f.contents.push(own, child);
  f.metrics.push({ pid: 2, cpu: { cumulativeCPUUsage: 0 }, memory: { workingSetSize: 300 * 1024 } });
  attachHtmlPreview(own, child);
  child.emit('did-finish-load');
  await Promise.resolve();
  expect(htmlPreviewState(own, state.id).reason).toContain('memory');
  expect(child.executeJavaScript).not.toHaveBeenCalled();
  closeHtmlPreview(own, state.id);
  expect(t.views.has(state.id)).toBe(false);
  expect(own.listenerCount('destroyed')).toBe(0);
});

it('fences a closed pending attachment from the next view and consumes its late guest', async () => {
  const own = owner(),
    first = await openHtmlPreview(own, input);
  const firstView = t.views.get(first.id)!;
  expect(prepareHtmlPreviewAttachment(own, {}, { partition: first.partition, src: first.url })).toBe(true);
  closeHtmlPreview(own, first.id);
  const second = await openHtmlPreview(own, { ...input, target: { path: 'second.html' } });
  await firstView.slot.clearing;
  expect(firstView.slot.state).toBe('retired');
  expect(second.partition).not.toBe(first.partition);
  const late = guest(firstView.session, 3);
  expect(attachHtmlPreview(own, late)).toBe(true);
  expect(late.close).toHaveBeenCalledWith({ waitForBeforeUnload: false });
  expect(late.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();
  expect(t.views.get(second.id)!.guest).toBeUndefined();
  const child = guest(t.views.get(second.id)!.session, 4);
  expect(attachHtmlPreview(own, child)).toBe(true);
  expect(t.views.get(second.id)!.guest).toBe(child);
  expect(child.close).not.toHaveBeenCalled();
});
it('never adopts a second guest for an already attached view or gives it Browser guards', async () => {
  const own = owner(),
    state = await openHtmlPreview(own, input),
    view = t.views.get(state.id)!;
  const child = guest(view.session, 2),
    duplicate = guest(view.session, 3);
  expect(attachHtmlPreview(own, child)).toBe(true);
  expect(attachHtmlPreview(own, duplicate)).toBe(true);
  expect(duplicate.close).toHaveBeenCalledWith({ waitForBeforeUnload: false });
  expect(duplicate.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();
  expect(view.guest).toBe(child);
  expect(child.close).not.toHaveBeenCalled();
  expect(attachHtmlPreview(own, guest({}, 4))).toBe(false);
});
it('releases each acquired slot when preparation throws before session setup', async () => {
  const own = owner();
  for (let index = 0; index < 4; index++) {
    vi.mocked(htmlRememberedChoice).mockImplementationOnce(() => {
      throw new Error('fixture early throw');
    });
    await expect(openHtmlPreview(own, input)).rejects.toThrow('fixture early throw');
    await Promise.all(t.sessions.slots.map((slot) => slot.clearing));
    expect(t.sessions.slots.every((slot) => slot.state === 'available')).toBe(true);
    expect(t.views.size).toBe(0);
  }
  const state = await openHtmlPreview(own, input);
  expect(state.state).toBe('starting');
  expect(t.sessions.slots).toHaveLength(1);
});

it('merges inherited and guest Blink settings into one final guest-only switch', async () => {
  const original = ['--other', '--blink-settings=foo=1,dnsPrefetchingEnabled=true', '--blink-settings', 'bar=2'];
  expect(htmlPreviewArguments('inherited=3,dnsPrefetchingEnabled=true', original)).toEqual([
    '--other', '--blink-settings=inherited=3,foo=1,bar=2,dnsPrefetchingEnabled=false',
  ]);
  expect(original).toHaveLength(4);
  f.blink = 'inherited=3';
  const own = owner(), state = await openHtmlPreview(own, input);
  const prefs = { additionalArguments: ['--keep', '--blink-settings=foo=1'] };
  prepareHtmlPreviewAttachment(own, prefs, { partition: state.partition, src: state.url });
  expect(prefs.additionalArguments).toEqual(['--keep', '--blink-settings=inherited=3,foo=1,dnsPrefetchingEnabled=false']);
});
it('awaits the fixed proxy before initializing any other session preferences', async () => {
  const original = session.fromPartition;
  let unblock!: () => void;
  vi.mocked(session.fromPartition).mockImplementationOnce((...args) => {
    const ses = original(...args);
    vi.mocked(ses.setProxy).mockImplementationOnce(() => new Promise<void>((resolve) => { unblock = resolve; }));
    return ses;
  });
  const opening = openHtmlPreview(owner(), input);
  await vi.waitFor(() => expect(unblock).toBeTypeOf('function'));
  const ses = f.sessions[0];
  expect(ses.setCertificateVerifyProc).not.toHaveBeenCalled();
  expect(ses.setPermissionRequestHandler).not.toHaveBeenCalled();
  expect(ses.getPreloadScripts).not.toHaveBeenCalled();
  unblock();
  await opening;
  expect(ses.setProxy.mock.invocationCallOrder[0]).toBeLessThan(ses.setCertificateVerifyProc.mock.invocationCallOrder[0]);
});
it('refuses a guest sharing an out-of-process subframe with another surface', async () => {
  const own = owner(), state = await openHtmlPreview(own, input), child = guest(f.sessions[0]);
  const other = owner(3, 3);
  other.mainFrame.framesInSubtree.push({ osProcessId: 2 } as Electron.WebFrameMain);
  f.contents.push(own, child, other);
  attachHtmlPreview(own, child);
  child.emit('did-finish-load');
  await Promise.resolve();
  expect(htmlPreviewState(own, state.id).reason).toContain('separate renderer');
  expect(child.forcefullyCrashRenderer).not.toHaveBeenCalled();
  expect(child.executeJavaScript).not.toHaveBeenCalled();
});

it('keeps a guest exclusive when the owner subtree includes that guest main frame', async () => {
  const own = owner(), state = await openHtmlPreview(own, input), child = guest(f.sessions[0]);
  own.mainFrame.framesInSubtree.push(child.mainFrame.framesInSubtree[0]);
  f.contents.push(own, child);
  f.metrics.push({ pid: 2, cpu: { cumulativeCPUUsage: 0 }, memory: { workingSetSize: 20_000 } });
  attachHtmlPreview(own, child);
  child.emit('did-finish-load');
  await vi.waitFor(() => expect(child.executeJavaScript).toHaveBeenCalled());
  expect(htmlPreviewState(own, state.id).reason).toBeUndefined();
  expect(child.forcefullyCrashRenderer).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(htmlPreviewState(own, state.id).reason).toBeUndefined();
});

it('scrubs a DOM-destroyed guest before reusing its partition with fresh deny guards', async () => {
  const own = owner(), state = await openHtmlPreview(own, input), view = t.views.get(state.id)!;
  const ses = f.sessions[0], child = guest(ses);
  prepareHtmlPreviewAttachment(own, {}, { partition: state.partition, src: state.url });
  attachHtmlPreview(own, child);
  ses.saved.set('first-file-storage', 'private');
  await allowHtmlPreviewRemote(own, state.id);
  child.isDestroyed = () => true;
  child.emit('destroyed');
  closeHtmlPreview(own, state.id);
  await view.slot.clearing;
  expect(view.slot.state).toBe('available');
  expect(ses.saved.size).toBe(0);
  for (const name of ['clearData', 'clearStorageData', 'clearCache', 'clearCodeCaches', 'clearHostResolverCache', 'clearAuthCache', 'closeAllConnections'] as const)
    expect(ses[name]).toHaveBeenCalledOnce();
  const next = await openHtmlPreview(own, { ...input, target: { path: 'second.html' } });
  expect(next.partition).toBe(state.partition);
  expect(next.remote).toBe(false);
  expect(ses.setProxy).toHaveBeenCalledTimes(2);
  expect(ses.clearAuthCache.mock.invocationCallOrder[0]).toBeLessThan(ses.setProxy.mock.invocationCallOrder[1]);
  expect(ses.setPermissionRequestHandler).toHaveBeenCalledTimes(2);
  expect(ses.setPermissionCheckHandler).toHaveBeenCalledTimes(2);
  expect(ses.setDevicePermissionHandler).toHaveBeenCalledTimes(2);
  expect(ses.setPermissionCheckHandler.mock.lastCall[0]()).toBe(false);
  const answer = vi.fn();
  ses.setPermissionRequestHandler.mock.lastCall[0](null, 'camera', answer);
  expect(answer).toHaveBeenCalledWith(false);
  expect(ses.setCertificateVerifyProc).toHaveBeenCalledTimes(3);
  expect(ses.setProxy.mock.lastCall[0]).toMatchObject({ mode: 'fixed_servers', proxyBypassRules: '<-loopback>' });
});
it('still retires a crashed guest whose destruction was never observed', async () => {
  const own = owner(), state = await openHtmlPreview(own, input), view = t.views.get(state.id)!;
  const child = guest(f.sessions[0]);
  prepareHtmlPreviewAttachment(own, {}, { partition: state.partition, src: state.url });
  attachHtmlPreview(own, child);
  child.close = vi.fn();
  child.emit('render-process-gone');
  closeHtmlPreview(own, state.id);
  await vi.advanceTimersByTimeAsync(6_000);
  await view.slot.clearing;
  expect(view.slot.state).toBe('retired');
  expect(f.sessions[0].clearData).not.toHaveBeenCalled();
});
