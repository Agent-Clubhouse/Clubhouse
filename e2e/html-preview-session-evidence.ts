/** CI-only observations. These helpers call through to the application's actual guards. */
export interface HtmlPreviewSessionCounters {
  fixedProxy: boolean;
  proxyChecks: number;
  unknownPolicy: number;
  documents: number;
  defaultExternalAllowed: number;
  defaultProtocolSuccess: number;
  nativeProbeDenied: number;
  nativeProbeAllowed: number;
  nativeProbeRejected: number;
  defaultLookups: number;
  defaultRequests: number;
  defaultConnects: number;
  remoteLookups: number;
  remoteRequests: number;
  remoteConnects: number;
}
export function htmlPreviewSessionEvidenceFailures(rows: HtmlPreviewSessionCounters[]): string[] {
  const failures: string[] = [];
  if (!rows.length) failures.push('no-preview-session-observations');
  for (const [index, row] of rows.entries()) {
    if (row.fixedProxy !== true || !(row.proxyChecks > 0)) failures.push(`${index}:proxy-not-verified`);
    if (!(row.documents > 0)) failures.push(`${index}:no-owned-document`);
    if (!(row.nativeProbeDenied > 0 && row.nativeProbeRejected > 0)) failures.push(`${index}:no-native-cancellation-control`);
    for (const key of ['unknownPolicy', 'defaultExternalAllowed', 'defaultProtocolSuccess', 'nativeProbeAllowed', 'defaultLookups', 'defaultRequests', 'defaultConnects'] as const)
      if (row[key] !== 0) failures.push(`${index}:${key}`);
  }
  // This exercises the real production broker and every observation hook across awaits.
  for (const key of ['remoteLookups', 'remoteRequests', 'remoteConnects'] as const)
    if (!rows.some((row) => row[key] > 0)) failures.push(`no-positive-broker-control:${key}`);
  return failures;
}

/** Serialized into Electron main by Playwright; intentionally has no runtime outer references. */
export async function installHtmlPreviewEvidence(
  { app, webContents, session }: typeof import('electron'), controlHost: string,
) {
  const path = process.getBuiltinModule('path'), crypto = process.getBuiltinModule('crypto');
  const dns = process.getBuiltinModule('dns/promises');
  const http = process.getBuiltinModule('http'), https = process.getBuiltinModule('https');
  const net = process.getBuiltinModule('net');
  const { AsyncLocalStorage } = process.getBuiltinModule('async_hooks');
  type Record = {
    session: Electron.Session; file: string; started: Promise<void>; seen: boolean;
    fixtureProof: Array<{ attempted: string; static: string; dynamic: string }>;
    mode: 'default' | 'remote';
    counters: HtmlPreviewSessionCounters; restore: Array<() => void>;
  };
  const scoped = new AsyncLocalStorage<{ record: Record; mode: 'default' | 'remote' }>();
  const originalLookup = dns.lookup, originalHttp = http.request, originalHttps = https.request;
  const originalConnect = net.Socket.prototype.connect;
  const prototype = Object.getPrototypeOf(session.defaultSession), originalSetProxy = prototype.setProxy;
  const evidence = {
    records: [] as Record[], seenSessions: new Set<Electron.Session>(),
    windows: webContents.getAllWebContents().filter((value) => value.getType() === 'window').length,
  };
  const count = (kind: 'Lookups' | 'Requests' | 'Connects') => {
    const scope = scoped.getStore();
    if (scope) scope.record.counters[`${scope.mode}${kind}`]++;
  };
  const state = { evidence, created: undefined as ((event: unknown, child: Electron.WebContents) => void) | undefined, originalLookup, originalHttp, originalHttps, originalConnect, prototype, originalSetProxy };
  (globalThis as any).__htmlEvidence = state;
  dns.lookup = ((...args: Parameters<typeof dns.lookup>) => {
    count('Lookups');
    return Reflect.apply(originalLookup, dns, args);
  }) as typeof dns.lookup;
  http.request = ((...args: unknown[]) => {
    count('Requests');
    return Reflect.apply(originalHttp, http, args);
  }) as typeof http.request;
  https.request = ((...args: unknown[]) => {
    count('Requests');
    return Reflect.apply(originalHttps, https, args);
  }) as typeof https.request;
  net.Socket.prototype.connect = function (...args: unknown[]) {
    count('Connects');
    return Reflect.apply(originalConnect, this, args);
  } as typeof originalConnect;
  const external = (value: string) => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.hostname.endsWith('.html-preview.invalid');
    } catch { return false; }
  };
  prototype.setProxy = async function (this: Electron.Session, config: Electron.ProxyConfig) {
    if (!(config.mode === 'fixed_servers' && config.proxyBypassRules === '<-loopback>' &&
      /^http=127\.0\.0\.1:\d+;https=127\.0\.0\.1:\d+;socks=127\.0\.0\.1:\d+$/.test(config.proxyRules || '')))
      return originalSetProxy.call(this, config);
    await originalSetProxy.call(this, config);
    let record = evidence.records.find((record) => record.session === this);
    if (!record) {
      const file = path.join(app.getPath('temp'), `html-preview-netlog-${crypto.randomUUID()}.json`);
      const started = this.netLog.startLogging(file, { captureMode: 'default' });
      void started.catch(() => {});
      record = { session: this, file, started, seen: false, fixtureProof: [], restore: [], mode: 'default', counters: {
        fixedProxy: true, proxyChecks: 0, unknownPolicy: 0, documents: 0, defaultExternalAllowed: 0, defaultProtocolSuccess: 0,
        nativeProbeDenied: 0, nativeProbeAllowed: 0, nativeProbeRejected: 0,
        defaultLookups: 0, defaultRequests: 0, defaultConnects: 0,
        remoteLookups: 0, remoteRequests: 0, remoteConnects: 0,
      } };
      evidence.records.push(record);
      const own = record;
      const requests = this.webRequest, before = requests.onBeforeRequest;
      let registration: unknown[] | undefined;
      requests.onBeforeRequest = function (...args: unknown[]) {
        registration = args;
        const listener = args[args.length - 1];
        if (typeof listener !== 'function') return Reflect.apply(before, this, args);
        const wrapped = (details: Electron.OnBeforeRequestListenerDetails, callback: (result: Electron.CallbackResponse) => void) => {
          const mode = own.mode;
          listener(details, (result: Electron.CallbackResponse) => {
            if (details.url === 'https://native-probe.html-preview-test.invalid/probe')
              own.counters[result.cancel ? 'nativeProbeDenied' : 'nativeProbeAllowed']++;
            if (mode === 'default' && external(details.url) && !result.cancel) own.counters.defaultExternalAllowed++;
            callback(result);
          });
        };
        return Reflect.apply(before, this, [...args.slice(0, -1), wrapped]);
      } as typeof before;
      const protocol = this.protocol, handle = protocol.handle;
      protocol.handle = (scheme, handler) => handle.call(protocol, scheme, (request) =>
        scoped.run({ record: own, mode: own.mode }, async () => {
          const mode = own.mode;
          const response = await handler(request);
          if (!external(request.url) && /\.html-preview\.invalid\/(?:bootstrap|document\?)/.test(request.url) && response.status === 200) {
            own.counters.documents++;
            // Derive permission from the app-owned response, never the fixture/test phase.
            const csp = response.headers.get('content-security-policy') || '';
            if (csp.includes("connect-src 'none'")) own.mode = 'default';
            else if (csp.includes('connect-src https: http:')) own.mode = 'remote';
            else own.counters.unknownPolicy++;
          }
          if (mode === 'default' && external(request.url) && response.status >= 200 && response.status < 300)
            own.counters.defaultProtocolSuccess++;
          return response;
        }),
      );
      own.restore.push(() => {
        requests.onBeforeRequest = before;
        if (registration) Reflect.apply(before, requests, registration);
        protocol.handle = handle;
      });
    }
    await record.started;
    const port = /http=127\.0\.0\.1:(\d+)/.exec(config.proxyRules!)![1];
    const verified = (await this.resolveProxy('https://route-control.html-preview-test.invalid')) === `PROXY 127.0.0.1:${port}`;
    record.counters.proxyChecks++;
    record.counters.fixedProxy = record.counters.fixedProxy && verified;
    await this.resolveHost('127.0.0.1', { source: 'localOnly' });
    await this.resolveHost(controlHost, { source: 'localOnly' }).catch(() => {});
  };
  const created = (_event: unknown, child: Electron.WebContents) => {
    if (child.getType() !== 'webview') return;
    evidence.seenSessions.add(child.session);
    const record = evidence.records.find((record) => record.session === child.session);
    if (!record) return;
    record.seen = true;
    child.on('console-message', (details) => {
      const prefix = 'HTML_PREVIEW_FIXTURE_PROOF:';
      if (!details.message.startsWith(prefix) || details.message.length > 1024 || record.fixtureProof.length >= 256) return;
      try {
        const proof = JSON.parse(details.message.slice(prefix.length));
        if (proof && typeof proof === 'object') record.fixtureProof.push(proof);
      } catch { /* Missing or invalid proof fails coverage. */ }
    });
  };
  app.on('web-contents-created', created);
  // Register cleanup state before invoking any guarded app setup, preserving early errors.
  state.created = created;
}

/** No default-session changes, and no inference that global NetLog events have session identity. */
export async function collectHtmlPreviewEvidence({ app, webContents }: typeof import('electron')) {
  const state = (globalThis as any).__htmlEvidence;
  if (!state) throw new Error('HTML preview evidence was not initialized');
  const { evidence, created, originalLookup, originalHttp, originalHttps, originalConnect, prototype, originalSetProxy } = state;
  const fs = process.getBuiltinModule('fs');
  const logs = [];
  try {
    for (const record of evidence.records) {
      // Trusted main-process request bypasses page CSP and custom protocol handlers.
      await record.session.fetch('https://native-probe.html-preview-test.invalid/probe', {
        bypassCustomProtocolHandlers: true, signal: AbortSignal.timeout(2_000),
      }).then(() => {}, () => { record.counters.nativeProbeRejected++; });
    }
    await Promise.all(evidence.records.map((record: any) => record.started));
    for (const record of evidence.records) {
      await record.session.netLog.stopLogging();
      try { logs.push(JSON.parse(await fs.promises.readFile(record.file, 'utf8'))); }
      finally { await fs.promises.unlink(record.file).catch(() => {}); }
    }
    return {
      logs, sessions: evidence.records.map((record: any) => record.counters as HtmlPreviewSessionCounters),
      fixtureProof: evidence.records.map((record: any) => record.fixtureProof),
      distinctSessions: evidence.seenSessions.size,
      unobservedRecords: evidence.records.filter((record: any) => !record.seen).length,
      extraWindows: webContents.getAllWebContents().filter((value) => value.getType() === 'window').length - evidence.windows,
    };
  } finally {
    if (created) app.off('web-contents-created', created);
    prototype.setProxy = originalSetProxy;
    process.getBuiltinModule('dns/promises').lookup = originalLookup;
    process.getBuiltinModule('http').request = originalHttp;
    process.getBuiltinModule('https').request = originalHttps;
    process.getBuiltinModule('net').Socket.prototype.connect = originalConnect;
    for (const record of evidence.records) for (const restore of record.restore) restore();
    delete (globalThis as any).__htmlEvidence;
  }
}
