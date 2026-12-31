import { app, webContents, type ProcessMetric, type WebContents, type WebFrameMain, type WebPreferences, type Session } from 'electron';
import { randomUUID } from 'crypto';
import { setMaxListeners } from 'events';
import * as path from 'path';
import { HtmlPreviewSessions, type HtmlPreviewSlot } from './html-preview-sessions';
import { HTML_PREVIEW_LIMITS as LIMIT, type HtmlPreviewOpen, type HtmlPreviewState } from '../../shared/html-preview';
import { HTML_PREVIEW_BOOTSTRAP, htmlPreviewHeaders, htmlPreviewPreparation } from './html-preview-document';
import { HtmlPreviewBudget } from './html-preview-budget';
import { openHtmlPreviewCompanions, type HtmlPreviewCompanions } from './html-preview-companion';
import { HtmlPreviewProxy, htmlPreviewNetworkUrl } from './html-preview-network';
import { resolveHtmlPreviewScope } from './html-preview-identity';
import { getBaseDirPath } from './base-dir';
import { getGlobalPluginDataDir } from './plugin-storage';
import {
  htmlRememberedChoice,
  onHtmlPermissionRevoked,
  rememberHtmlPreview,
  type HtmlPreviewScope,
} from './html-preview-permissions';

interface View {
  id: string;
  owner: WebContents;
  ownerFrame: WebFrameMain;
  ownerPid: number;
  partition: string;
  session: Session;
  slot: HtmlPreviewSlot;
  terminated?: Promise<boolean>;
  base: string;
  bootstrap: string;
  url: string;
  source: string;
  prepared?: string;
  companions?: HtmlPreviewCompanions;
  scope: HtmlPreviewScope;
  remembered?: string;
  remote: boolean;
  state: HtmlPreviewState['state'];
  reason?: string;
  guest?: WebContents;
  proxy: HtmlPreviewProxy;
  port: number;
  navigationCredit: string | null;
  openedAt: number;
  probeAt?: number;
  budget: HtmlPreviewBudget;
  resources: AbortController;
  requestsAt: number;
  requestCount: number;
  attached: boolean;
  disposed: boolean;
  unlisten?: () => void;
}
const views = new Map<string, View>();
const sessions = new HtmlPreviewSessions();
let opening = 0;
let sampleTimer: ReturnType<typeof setInterval> | undefined;
const live = (view: View) =>
  !view.disposed &&
  !view.owner.isDestroyed() &&
  view.owner.mainFrame === view.ownerFrame &&
  view.owner.getOSProcessId() === view.ownerPid;
const summary = (view: View): HtmlPreviewState => ({
  id: view.id,
  partition: view.partition,
  url: view.bootstrap,
  remote: view.remote,
  companionsAvailable: !!view.companions && view.state !== 'unavailable',
  state: view.state,
  ...(view.reason && { reason: view.reason }),
  ...(view.remembered && { remembered: view.remembered }),
  canRememberFile: !!view.scope.fileKey,
  canRememberProject: !!view.scope.projectKey,
});
function owned(owner: WebContents, id: string): View {
  const view = views.get(id);
  if (!view || view.owner !== owner || !live(view)) throw new Error('This HTML preview view is no longer available.');
  return view;
}
function exclusive(guest: WebContents): boolean {
  const pid = guest.getOSProcessId();
  try {
    return pid > 0 && !webContents.getAllWebContents().some((other) =>
      other.id !== guest.id && !other.isDestroyed() && (
        other.getOSProcessId() === pid ||
        other.mainFrame.framesInSubtree.some((frame) =>
          webContents.fromFrame(frame)?.id !== guest.id && frame.osProcessId === pid
        )
      ),
    );
  } catch {
    // telemetry-exempt: a detached frame cannot establish exclusive process ownership.
    return false;
  }
}
/** Preserve inherited settings: Chromium uses only the last blink-settings switch. */
export function htmlPreviewArguments(inherited: string, additional: readonly string[] = []): string[] {
  const settings = inherited.split(',').filter(Boolean);
  const args: string[] = [];
  for (let index = 0; index < additional.length; index++) {
    const arg = additional[index];
    if (arg.startsWith('--blink-settings=')) settings.push(...arg.slice('--blink-settings='.length).split(','));
    else if (arg === '--blink-settings') {
      if (additional[index + 1] && !additional[index + 1].startsWith('--')) settings.push(...additional[++index].split(','));
    } else args.push(arg);
  }
  const preserved = settings.filter((setting) => setting && setting.split('=')[0].trim() !== 'dnsPrefetchingEnabled');
  return [...args, '--blink-settings=' + [...preserved, 'dnsPrefetchingEnabled=false'].join(',')];
}
/** Why this reading ends the view, if it does. */
const overBudget = (view: View, metric: ProcessMetric, now: number) => view.budget.sample({
  pid: metric.pid,
  ownerPid: view.ownerPid,
  cpuSeconds: metric.cpu.cumulativeCPUUsage,
  memoryKiB: metric.memory?.workingSetSize,
  now,
});
function stopResources(view: View): void {
  view.resources.abort();
  view.resources = new AbortController();
  setMaxListeners(32, view.resources.signal);
  view.proxy.abort();
}
function retire(view: View, reason: string): void {
  if (view.disposed || view.state === 'unavailable') return;
  view.state = 'unavailable';
  view.reason = reason;
  view.remote = false;
  view.navigationCredit = null;
  stopResources(view);
  view.proxy.close();
  const guest = view.guest;
  if (guest && !guest.isDestroyed()) {
    view.terminated = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        guest.off('destroyed', done);
        resolve(false);
      }, LIMIT.hangMs);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      guest.once('destroyed', done);
    });
    guest.stop();
    // Never kill another app or guest renderer even if an isolation invariant failed.
    if (exclusive(guest)) guest.forcefullyCrashRenderer();
    guest.close({ waitForBeforeUnload: false });
  }
}
function dispose(view: View): void {
  if (!view.disposed) retire(view, 'This HTML preview was closed.');
  view.disposed = true;
  view.unlisten?.();
  views.delete(view.id);
  void sessions.release(view.slot, view.terminated || Promise.resolve(!view.attached));
  if (!views.size && sampleTimer) {
    clearInterval(sampleTimer);
    sampleTimer = undefined;
  }
}
function startSampler(): void {
  if (sampleTimer) return;
  sampleTimer = setInterval(() => {
    const now = Date.now();
    const metrics = app.getAppMetrics();
    let total = 0;
    const liveMemory: Array<{ view: View; memory: number }> = [];
    for (const view of views.values()) {
      if (!live(view)) {
        dispose(view);
        continue;
      }
      if (view.state === 'unavailable') continue;
      if (view.state === 'starting' && now - view.openedAt > LIMIT.initialMs) {
        retire(view, 'HTML Preview exceeded its initial-load time budget.');
        continue;
      }
      const guest = view.guest;
      if (!guest || guest.isDestroyed()) continue;
      if (!exclusive(guest)) {
        retire(view, 'HTML Preview could not maintain a separate renderer process.');
        continue;
      }
      const metric = metrics.find((metric) => metric.pid === guest.getOSProcessId());
      if (metric) {
        const failure = overBudget(view, metric, now);
        if (failure) {
          retire(view, failure);
          continue;
        }
        total += metric.memory.workingSetSize;
        liveMemory.push({ view, memory: metric.memory.workingSetSize });
      } else if (view.state === 'ready') {
        retire(view, 'HTML Preview resource limits are unavailable on this host.');
        continue;
      }
      if (view.probeAt !== undefined) {
        if (now - view.probeAt > LIMIT.hangMs) retire(view, 'HTML Preview stopped responding and was closed.');
      } else {
        view.probeAt = now;
        // Constant internal liveness probe, not a page/Browser execution API.
        void guest.executeJavaScript('void 0').then(
          () => {
            if (view.probeAt === now) view.probeAt = undefined;
          },
          () => {
            if (view.state !== 'unavailable') retire(view, 'HTML Preview is no longer available.');
          },
        );
      }
    }
    if (total > LIMIT.totalMemoryKiB) {
      const biggest = liveMemory.sort((a, b) => b.memory - a.memory)[0];
      if (biggest) retire(biggest.view, 'HTML previews exceeded their combined memory budget.');
    }
  }, LIMIT.sampleMs);
  sampleTimer.unref();
}

function requestAllowed(view: View, details: Electron.OnBeforeRequestListenerDetails): boolean {
  if (!live(view) || view.state === 'unavailable') return false;
  if (details.resourceType === 'mainFrame') {
    if (details.url !== view.navigationCredit) return false;
    view.navigationCredit = null;
    return true;
  }
  if (['subFrame', 'webSocket', 'ping', 'object', 'cspReport'].includes(details.resourceType)) return false;
  if (details.url.startsWith('data:') || details.url.startsWith('blob:'))
    return ['image', 'font', 'media'].includes(details.resourceType);
  const types = ['script', 'stylesheet', 'image', 'font', 'media', 'xhr'];
  if (!types.includes(details.resourceType)) return false;
  if (details.url.startsWith(view.base)) {
    return !!view.companions && details.url !== view.url && details.url !== view.bootstrap &&
      (details.method === 'GET' || details.method === 'HEAD');
  }
  if (!view.remote || !htmlPreviewNetworkUrl(details.url)) return false;
  const now = Date.now();
  if (now - view.requestsAt > 60_000) {
    view.requestsAt = now;
    view.requestCount = 0;
  }
  if (++view.requestCount > 256) {
    retire(view, 'HTML Preview exceeded its network request budget.');
    return false;
  }
  return true;
}
const canServe = (view: View) => live(view) && view.state !== 'unavailable';
async function serveLocal(view: View, url: string, method: string, range: string | null): Promise<Response> {
  if (!canServe(view)) return new Response(null, { status: 410 });
  // Only the exact issued URLs resolve to documents. Relative assets still resolve at the origin root.
  if (method === 'GET' && url === view.bootstrap)
    return new Response(HTML_PREVIEW_BOOTSTRAP, { headers: htmlPreviewHeaders(false, true) });
  if (method === 'GET' && url === view.url && view.prepared)
    return new Response(view.prepared, { headers: htmlPreviewHeaders(view.remote, false, view.companions && view.base) });
  return view.companions?.resource(view.base, url, method, range, view.resources.signal) ??
    new Response(null, { status: 403 });
}
async function setupSession(view: View): Promise<void> {
  const ses = view.session;
  // Remove Chromium's implicit loopback bypass too. No direct fallback is configured.
  await ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: `http=127.0.0.1:${view.port};https=127.0.0.1:${view.port};socks=127.0.0.1:${view.port}`,
    proxyBypassRules: '<-loopback>',
  });
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setCertificateVerifyProc(null);
  ses.allowNTLMCredentialsForDomains('');
  ses.setDevicePermissionHandler(() => false);
  for (const preload of ses.getPreloadScripts()) ses.unregisterPreloadScript(preload.id);
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !requestAllowed(view, details) }));
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    const speculative = Object.entries(headers).some(
      ([key, value]) => /^(?:sec-)?purpose$/i.test(key) && /prefetch|prerender/i.test(String(value)),
    );
    for (const key of Object.keys(headers))
      if (['cookie', 'authorization', 'referer'].includes(key.toLowerCase())) delete headers[key];
    callback({ cancel: speculative || !live(view), requestHeaders: headers });
  });
  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) if (/^set-cookie2?$/i.test(key)) delete headers[key];
    callback({ responseHeaders: headers });
  });
  // When companions are present, HTTP stays on Chromium's network path for opaque-origin CORS.
  // Snapshot-only views retain the existing HTTP(S) protocol handlers.
  const schemes = view.companions ? ['https'] as const : ['https', 'http'] as const;
  for (const scheme of schemes) {
    ses.protocol.handle(scheme, async (request) => {
      if (!canServe(view)) return new Response(null, { status: 410 });
      if (request.url.startsWith(view.base))
        return serveLocal(view, request.url, request.method, request.headers.get('range'));
      try {
        return await view.proxy.resource(request, view.resources.signal);
      } catch {
        // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
        return new Response('', { status: 502 });
      } // telemetry-exempt: no URL/body/error leaves the private guest session.
    });
    view.slot.protocols.push(scheme);
  }
}

export async function openHtmlPreview(owner: WebContents, input: HtmlPreviewOpen): Promise<HtmlPreviewState> {
  if (Buffer.byteLength(input.source, 'utf8') > LIMIT.sourceBytes)
    throw new Error('This snapshot is too large for HTML Preview. Source remains available.');
  if (opening + views.size >= LIMIT.active)
    throw new Error('Close another HTML preview before opening this one. Source remains available.');
  opening++;
  let acquiredSlot: HtmlPreviewSlot | undefined;
  try {
    const ownerFrame = owner.mainFrame,
      ownerPid = owner.getOSProcessId();
    const scope = await resolveHtmlPreviewScope(input.target);
    const companions = scope.localFile && input.target.agentId === undefined
      ? await openHtmlPreviewCompanions(scope.localFile, input.source, [
        app.getPath('userData'),
        getBaseDirPath(),
        path.join(app.getPath('home'), app.isPackaged ? '.clubhouse-dev' : '.clubhouse'),
        getGlobalPluginDataDir(),
        ...(scope.projectMetadataDirectories ?? []),
      ])
      : undefined;
    if (owner.isDestroyed() || owner.mainFrame !== ownerFrame || owner.getOSProcessId() !== ownerPid)
      throw new Error('The file view changed before HTML Preview opened.');
    const slot = sessions.acquire();
    acquiredSlot = slot;
    const id = randomUUID(),
      base = `${companions ? 'http' : 'https'}://${id}.html-preview.invalid/`;
    const remembered = htmlRememberedChoice(scope);
    const view: View = {
      id,
      owner,
      ownerFrame,
      ownerPid,
      partition: slot.partition,
      session: slot.session,
      slot,
      base,
      bootstrap: base + 'bootstrap',
      url: base + 'document?generation=0',
      source: input.source,
      companions,
      scope,
      remembered,
      remote: !!remembered,
      state: 'starting',
      proxy: new HtmlPreviewProxy({
        allowed: () => live(view) && view.remote && view.state !== 'unavailable',
        exceeded: () => retire(view, 'HTML Preview exceeded its network budget.'),
        local: companions && {
          base,
          live: () => canServe(view),
          respond: (url, method, range) => serveLocal(view, url, method, range),
        },
      }, randomUUID()),
      port: 0,
      navigationCredit: base + 'bootstrap',
      openedAt: Date.now(),
      budget: new HtmlPreviewBudget(),
      resources: new AbortController(),
      requestsAt: Date.now(),
      requestCount: 0,
      attached: false,
      disposed: false,
    };
    setMaxListeners(32, view.resources.signal);
    try {
      view.port = await view.proxy.start();
      await setupSession(view);
    } catch {
      // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
      view.proxy.close();
      throw new Error('An isolated HTML Preview session could not be created. Source remains available.');
    }
    views.set(id, view);
    startSampler();
    const gone = () => dispose(view);
    owner.once('destroyed', gone);
    owner.once('render-process-gone', gone);
    view.unlisten = () => {
      owner.off('destroyed', gone);
      owner.off('render-process-gone', gone);
    };
    return summary(view);
  } catch (error) {
    if (acquiredSlot) {
      const view = [...views.values()].find((view) => view.slot === acquiredSlot);
      if (view) dispose(view);
      else void sessions.release(acquiredSlot, Promise.resolve(true));
    }
    throw error;
  } finally {
    opening--;
  }
}
export function htmlPreviewState(owner: WebContents, id: string): HtmlPreviewState {
  return summary(owned(owner, id));
}
export function closeHtmlPreview(owner: WebContents, id: string): void {
  const view = views.get(id);
  if (view && view.owner === owner) dispose(view);
}
export async function allowHtmlPreviewRemote(
  owner: WebContents,
  id: string,
  remember?: 'file' | 'project',
): Promise<HtmlPreviewState> {
  const view = owned(owner, id);
  if (view.state === 'unavailable') return summary(view);
  if (remember) view.remembered = await rememberHtmlPreview(view.scope, remember);
  if (!live(view)) throw new Error('This HTML preview was closed.');
  view.remote = true;
  if (view.prepared && view.guest && !view.guest.isDestroyed()) await reload(view);
  return summary(view);
}
async function reload(view: View): Promise<void> {
  if (!view.guest || !live(view) || view.state === 'unavailable') return;
  stopResources(view);
  view.state = 'starting';
  view.openedAt = Date.now();
  view.probeAt = undefined;
  view.url = view.base + 'document?generation=' + randomUUID();
  view.navigationCredit = view.url;
  try {
    await view.guest.loadURL(view.url);
    if (live(view) && !view.reason) view.state = 'ready';
  } catch {
    // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
    retire(view, 'HTML Preview could not load this snapshot. Source remains available.');
  }
}
/** Only an app-owned, exact, one-use bootstrap registration enters this surface. */
export function prepareHtmlPreviewAttachment(
  owner: WebContents,
  prefs: WebPreferences,
  params: Record<string, string>,
): boolean {
  const view = [...views.values()].find(
    (view) => !view.disposed && view.state !== 'unavailable' && view.partition === params.partition,
  );
  if (!view) return false;
  if (view.owner !== owner || !live(view) || view.attached || params.src !== view.bootstrap)
    throw new Error('Unregistered HTML preview attachment');
  view.attached = true;
  delete prefs.preload;
  delete (prefs as WebPreferences & { preloadURL?: string }).preloadURL;
  Object.assign(prefs, {
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    disableDialogs: true,
    spellcheck: false,
    navigateOnDragDrop: false,
    additionalArguments: htmlPreviewArguments(
      app.commandLine.getSwitchValue('blink-settings'),
      prefs.additionalArguments,
    ),
  });
  return true;
}
export function attachHtmlPreview(owner: WebContents, guest: WebContents): boolean {
  const view = [...views.values()].find(
    (view) =>
      !view.disposed &&
      view.state !== 'unavailable' &&
      live(view) &&
      !view.guest &&
      view.owner === owner &&
      view.session === guest.session,
  );
  if (!view) {
    if (!sessions.slots.some((slot) => slot.session === guest.session)) return false;
    if (!guest.isDestroyed()) {
      guest.stop();
      guest.close({ waitForBeforeUnload: false });
    }
    return true;
  }
  view.guest = guest;
  if (view.companions) guest.on('login', (event, _details, auth, callback) => {
    event.preventDefault();
    if (canServe(view) && auth.isProxy && auth.host === '127.0.0.1' &&
      auth.port === view.port && auth.scheme.toLowerCase() === 'basic') callback('preview', view.proxy.token);
    else callback();
  });
  guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  const loadURL = guest.loadURL.bind(guest);
  guest.loadURL = ((url: string, options?: Electron.LoadURLOptions) =>
    url === view.navigationCredit
      ? loadURL(url, options)
      : Promise.reject(new Error('HTML Preview navigation is blocked.'))) as typeof guest.loadURL;
  guest.on('did-start-navigation', (_event, url) => {
    if (url !== view.bootstrap && url !== view.url)
      setImmediate(() => retire(view, 'HTML Preview blocked a navigation. Source remains available.'));
  });
  guest.setWindowOpenHandler(() => ({ action: 'deny' }));
  guest.on('certificate-error', (event, _url, _error, _certificate, callback) => {
    event.preventDefault();
    callback(false);
  });
  guest.on('select-client-certificate', (event, _url, _certificates, callback) => {
    event.preventDefault();
    callback(undefined as never);
  });
  guest.on('will-navigate', (event) => event.preventDefault());
  guest.on('will-frame-navigate', (event) => event.preventDefault());
  guest.on('will-redirect', (event) => event.preventDefault());
  guest.on('will-attach-webview', (event) => event.preventDefault());
  guest.on('frame-created', (_event, { frame }) => {
    if (frame.parent) retire(view, 'Nested frames are not available in HTML Preview. Source remains available.');
  });
  guest.on('unresponsive', () => retire(view, 'HTML Preview stopped responding and was closed.'));
  guest.on('render-process-gone', () => retire(view, 'HTML Preview stopped or exceeded its resource budget.'));
  guest.once('destroyed', () => {
    view.terminated = Promise.resolve(true);
    if (view.state !== 'unavailable') retire(view, 'HTML Preview was closed.');
  });
  guest.once('did-finish-load', () => {
    void (async () => {
      if (!live(view) || view.state === 'unavailable') return;
      if (guest.getOSProcessId() === view.ownerPid || !exclusive(guest)) {
        retire(view, 'HTML Preview could not establish a separate renderer process.');
        return;
      }
      // The inert bootstrap is the only document until isolation and independent budgets are live.
      const measured = () => app.getAppMetrics().find((metric) => metric.pid === guest.getOSProcessId());
      let metric = measured();
      for (let attempt = 0; !metric && attempt < 10 && live(view) && !view.reason; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        metric = measured();
      }
      if (!live(view) || view.reason) return;
      const failure = metric
        ? overBudget(view, metric, Date.now())
        : 'HTML Preview resource limits are unavailable on this host.';
      if (failure) {
        retire(view, failure);
        return;
      }
      try {
        const prepared = await guest.executeJavaScript(htmlPreviewPreparation(view.source));
        if (typeof prepared !== 'string' || Buffer.byteLength(prepared, 'utf8') > LIMIT.sourceBytes + 16 * 1024)
          throw new Error('limit');
        if (!live(view) || view.reason) return;
        view.prepared = prepared;
        await reload(view);
      } catch {
        // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
        retire(view, 'HTML Preview could not prepare this snapshot safely. Source remains available.');
      }
    })();
  });
  return true;
}
onHtmlPermissionRevoked((id) => {
  for (const view of views.values())
    if (view.remembered === id && live(view)) {
      view.remembered = undefined;
      view.remote = false;
      void reload(view);
    }
});
export const htmlPreviewTesting = { views, sessions, requestAllowed, retire, dispose };
