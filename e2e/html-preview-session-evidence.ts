/** CI-only observations. These helpers call through to the application's actual guards. */
export type HtmlPreviewDocumentPolicy = 'default' | 'remote' | 'unknown';
export type HtmlPreviewProofRejectionReason = 'too_long' | 'cap_reached' | 'invalid_json' | 'non_object' | 'schema_mismatch';
export type HtmlPreviewDiagnosticEventKind =
  | 'set_proxy' | 'web_contents_created' | 'console_listener_attached'
  | 'bootstrap_document' | 'owned_document' | 'proof_accepted' | 'proof_rejected';
export interface HtmlPreviewDiagnosticEvent {
  seq: number; kind: HtmlPreviewDiagnosticEventKind;
  documentOrdinal?: number; policy?: HtmlPreviewDocumentPolicy; rejectionReason?: HtmlPreviewProofRejectionReason;
}
export interface HtmlPreviewSessionDiagnostics {
  sessionOrdinal: number;
  proofs: { received: number; accepted: number; overflow: number; nonProof: number; rejected: Record<HtmlPreviewProofRejectionReason, number> };
  events: HtmlPreviewDiagnosticEvent[]; eventsTruncated: number;
}
export interface HtmlPreviewDiagnostics {
  sequenceSaturated: boolean; unmatchedWebContentsCreated: number; sessionsTruncated: number;
  sessions: HtmlPreviewSessionDiagnostics[];
}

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
  defaultProxyRequestAttempts: number;
  defaultProxyConnectAttempts: number;
  defaultProxyEstablishedTunnels: number;
  defaultProxyEgressLookups: number;
  defaultProxyEgressRequests: number;
  defaultProxyEgressConnects: number;
  defaultProxyProbesDenied: number;
  defaultProxyProbeFailures: number;
  remoteProxyRequestAttempts: number;
  remoteProxyConnectAttempts: number;
  remoteProxyEstablishedTunnels: number;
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
    for (const key of ['unknownPolicy', 'defaultExternalAllowed', 'defaultProtocolSuccess', 'nativeProbeAllowed', 'defaultProxyProbeFailures', 'defaultProxyEstablishedTunnels', 'defaultProxyEgressLookups', 'defaultProxyEgressRequests', 'defaultProxyEgressConnects', 'defaultLookups', 'defaultRequests', 'defaultConnects'] as const)
      if (row[key] !== 0) failures.push(`${index}:${key}`);
  }
  if (!rows.some((row) => row.defaultProxyRequestAttempts + row.defaultProxyConnectAttempts > 0 && row.defaultProxyProbesDenied > 0))
    failures.push('no-default-proxy-attempt-control');
  // This exercises the real production broker and every observation hook across awaits.
  for (const key of ['remoteLookups', 'remoteRequests', 'remoteConnects'] as const)
    if (!rows.some((row) => row[key] > 0)) failures.push(`no-positive-broker-control:${key}`);
  return failures;
}

/**
 * Serialized into Electron main by Playwright; intentionally has no runtime outer references.
 * Events emitted prior to installHtmlPreviewEvidence or prior to console-message listener
 * attachment on a given webview are live-only in Electron and remain unknowable.
 */
export async function installHtmlPreviewEvidence(
  { app, webContents, session }: typeof import('electron'), controlHost: string,
) {
  const MAX_COUNT = 1024, MAX_SESSIONS = 32, MAX_EVENTS = 32;
  const inc = (value: number) => (value < MAX_COUNT ? value + 1 : MAX_COUNT);
  const path = process.getBuiltinModule('path'), crypto = process.getBuiltinModule('crypto');
  const dns = process.getBuiltinModule('dns/promises');
  const http = process.getBuiltinModule('http'), https = process.getBuiltinModule('https');
  const net = process.getBuiltinModule('net');
  const { AsyncLocalStorage } = process.getBuiltinModule('async_hooks');
  type Lease = { port: number; mode: 'default' | 'remote'; probeStarted: boolean };
  type Record = {
    session: Electron.Session; file: string; started: Promise<void>; seen: boolean;
    fixtureProof: Array<{ attempted: string; static: string; dynamic: string }>;
    lease?: Lease;
    counters: HtmlPreviewSessionCounters; restore: Array<() => void>;
    diag?: HtmlPreviewSessionDiagnostics;
  };
  type Scope = { record: Record; mode: 'default' | 'remote'; path: 'protocol' | 'proxy' };
  const scoped = new AsyncLocalStorage<Scope>();
  const listeners = new Map<number, import('http').Server>();
  const servers = new WeakMap<import('http').Server, { record: Record; lease: Lease }>();
  const tunnels = new WeakMap<import('net').Socket, Scope & { established: boolean }>();
  const originalLookup = dns.lookup, originalHttp = http.request, originalHttps = https.request;
  const originalConnect = net.Socket.prototype.connect, originalWrite = net.Socket.prototype.write;
  const originalEmit = http.Server.prototype.emit;
  const prototype = Object.getPrototypeOf(session.defaultSession), originalSetProxy = prototype.setProxy;
  const evidence = {
    records: [] as Record[], seenSessions: new Set<Electron.Session>(),
    windows: webContents.getAllWebContents().filter((value) => value.getType() === 'window').length,
    seq: 0, sequenceSaturated: false, documentOrdinal: 0,
    unmatchedWebContentsCreated: 0, diagnosticSessions: 0, sessionsTruncated: 0,
  };
  const nextSeq = () => {
    if (evidence.seq >= MAX_COUNT) { evidence.sequenceSaturated = true; return MAX_COUNT; }
    return ++evidence.seq;
  };
  const pushEvent = (
    diag: HtmlPreviewSessionDiagnostics,
    kind: HtmlPreviewDiagnosticEventKind,
    extra?: { documentOrdinal?: number; policy?: HtmlPreviewDocumentPolicy; rejectionReason?: HtmlPreviewProofRejectionReason },
  ) => {
    const seq = nextSeq();
    if (diag.events.length >= MAX_EVENTS) { diag.eventsTruncated = inc(diag.eventsTruncated); return; }
    const entry: HtmlPreviewDiagnosticEvent = { seq, kind };
    if (extra?.documentOrdinal !== undefined) entry.documentOrdinal = extra.documentOrdinal;
    if (extra?.policy !== undefined) entry.policy = extra.policy;
    if (extra?.rejectionReason !== undefined) entry.rejectionReason = extra.rejectionReason;
    diag.events.push(entry);
  };
  const count = (kind: 'Lookups' | 'Requests' | 'Connects') => {
    const scope = scoped.getStore();
    if (scope) {
      scope.record.counters[`${scope.mode}${kind}`]++;
      if (scope.path === 'proxy' && scope.mode === 'default') scope.record.counters[`defaultProxyEgress${kind}`]++;
    }
  };
  const state = { evidence, created: undefined as ((event: unknown, child: Electron.WebContents) => void) | undefined, originalLookup, originalHttp, originalHttps, originalConnect, originalWrite, originalEmit, prototype, originalSetProxy };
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
  // Server events begin in the listener's own async context, independently of protocol handlers.
  http.Server.prototype.emit = function (event: string | symbol, ...args: any[]) {
    if (event === 'listening') {
      const address = this.address();
      if (address && typeof address !== 'string') listeners.set(address.port, this);
    } else if (event === 'close') {
      for (const [port, server] of listeners) if (server === this) listeners.delete(port);
    }
    if (!['connection', 'request', 'connect'].includes(String(event)))
      return Reflect.apply(originalEmit, this, [event, ...args]);
    // Bind only the server observed for this lease; later port reuse cannot label an unrelated server.
    const owner = servers.get(this);
    if (!owner) return Reflect.apply(originalEmit, this, [event, ...args]);
    const { record, lease } = owner;
    const scope: Scope = { record, mode: lease.mode, path: 'proxy' };
    if (event === 'request') record.counters[`${scope.mode}ProxyRequestAttempts`]++;
    if (event === 'connect') {
      record.counters[`${scope.mode}ProxyConnectAttempts`]++;
      tunnels.set(args[1], { ...scope, established: false });
    }
    return scoped.run(scope, () => Reflect.apply(originalEmit, this, [event, ...args]));
  } as typeof originalEmit;
  net.Socket.prototype.write = function (...args: unknown[]) {
    const tunnel = tunnels.get(this);
    if (tunnel && !tunnel.established) {
      const first = args[0];
      const prefix = typeof first === 'string' ? first.slice(0, 64) : Buffer.isBuffer(first) ? first.subarray(0, 64).toString('ascii') : '';
      if (/^HTTP\/1\.[01]\s+2\d\d(?:\s|\r|\n)/i.test(prefix)) {
        tunnel.established = true;
        tunnel.record.counters[`${tunnel.mode}ProxyEstablishedTunnels`]++;
      }
    }
    return Reflect.apply(originalWrite, this, args);
  } as typeof originalWrite;
  // A direct, unauthenticated probe exercises the real default-deny proxy despite page CSP.
  const probeProxy = (record: Record, lease: Lease) => scoped.exit(async () => {
    for (const method of ['GET', 'CONNECT']) await new Promise<void>((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: lease.port, method, agent: false,
        path: method === 'CONNECT' ? 'proxy-control.html-preview-test.invalid:443' : 'http://proxy-control.html-preview-test.invalid/probe',
      });
      const finish = (status: number | undefined) => {
        if (status === 403) record.counters.defaultProxyProbesDenied++;
        else record.counters.defaultProxyProbeFailures++;
        request.destroy();
        resolve();
      };
      request.once('response', (response) => { response.resume(); finish(response.statusCode); });
      request.once('connect', (response, socket) => { socket.destroy(); finish(response.statusCode); });
      request.once('error', reject);
      request.setTimeout(2_000, () => request.destroy(new Error('Proxy control timed out')));
      request.end();
    });
  });
  const external = (value: string) => {
    try {
      const url = new URL(value);
      return ['ws:', 'wss:'].includes(url.protocol) || (['http:', 'https:'].includes(url.protocol) && !url.hostname.endsWith('.html-preview.invalid'));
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
      let diag: HtmlPreviewSessionDiagnostics | undefined;
      if (evidence.diagnosticSessions < MAX_SESSIONS) {
        evidence.diagnosticSessions++;
        diag = {
          sessionOrdinal: evidence.diagnosticSessions,
          proofs: {
            received: 0, accepted: 0, overflow: 0, nonProof: 0,
            rejected: { too_long: 0, cap_reached: 0, invalid_json: 0, non_object: 0, schema_mismatch: 0 },
          },
          events: [],
          eventsTruncated: 0,
        };
      } else {
        evidence.sessionsTruncated = inc(evidence.sessionsTruncated);
      }
      record = { session: this, file, started, seen: false, fixtureProof: [], restore: [], diag, counters: {
        fixedProxy: true, proxyChecks: 0, unknownPolicy: 0, documents: 0, defaultExternalAllowed: 0, defaultProtocolSuccess: 0,
        nativeProbeDenied: 0, nativeProbeAllowed: 0, nativeProbeRejected: 0,
        defaultProxyRequestAttempts: 0, defaultProxyConnectAttempts: 0, defaultProxyEstablishedTunnels: 0,
        defaultProxyEgressLookups: 0, defaultProxyEgressRequests: 0, defaultProxyEgressConnects: 0,
        defaultProxyProbesDenied: 0, defaultProxyProbeFailures: 0, remoteProxyRequestAttempts: 0, remoteProxyConnectAttempts: 0, remoteProxyEstablishedTunnels: 0,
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
        const lease = own.lease!;
        if (typeof listener !== 'function') return Reflect.apply(before, this, args);
        const wrapped = (details: Electron.OnBeforeRequestListenerDetails, callback: (result: Electron.CallbackResponse) => void) => {
          const mode = lease.mode;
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
      protocol.handle = (scheme, handler) => {
        const lease = own.lease!;
        return handle.call(protocol, scheme, (request) =>
          scoped.run({ record: own, mode: lease.mode, path: 'protocol' }, async () => {
            const mode = lease.mode;
            const response = await handler(request);
            const owned = !external(request.url) && /\.html-preview\.invalid\/(?:bootstrap|document\?)/.test(request.url);
            if (owned && response.status === 200) {
              own.counters.documents++;
              // Only the actual document policy represents human permission; bootstrap is inert.
              if (request.url.includes('/document?')) {
                const csp = response.headers.get('content-security-policy') || '';
                let docPolicy: HtmlPreviewDocumentPolicy = 'unknown';
                if (csp.includes("connect-src 'none'")) { lease.mode = 'default'; docPolicy = 'default'; }
                else if (csp.includes('connect-src https: http:')) { lease.mode = 'remote'; docPolicy = 'remote'; }
                else own.counters.unknownPolicy++;
                if (own.diag) {
                  evidence.documentOrdinal = inc(evidence.documentOrdinal);
                  pushEvent(own.diag, 'owned_document', { documentOrdinal: evidence.documentOrdinal, policy: docPolicy });
                }
                if (lease.mode === 'default' && !lease.probeStarted) {
                  lease.probeStarted = true;
                  await probeProxy(own, lease);
                }
              } else if (own.diag) {
                pushEvent(own.diag, 'bootstrap_document');
              }
            }
            if (mode === 'default' && external(request.url) && response.status >= 200 && response.status < 300)
              own.counters.defaultProtocolSuccess++;
            return response;
          }),
        );
      };
      own.restore.push(() => {
        requests.onBeforeRequest = before;
        if (registration) Reflect.apply(before, requests, registration);
        protocol.handle = handle;
      });
    }
    if (record.diag) pushEvent(record.diag, 'set_proxy');
    const port = /http=127\.0\.0\.1:(\d+)/.exec(config.proxyRules!)![1];
    const lease: Lease = { port: Number(port), mode: 'default', probeStarted: false };
    record.lease = lease;
    const server = listeners.get(lease.port);
    if (server) servers.set(server, { record, lease });
    await record.started;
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
    if (!record) {
      evidence.unmatchedWebContentsCreated = inc(evidence.unmatchedWebContentsCreated);
      return;
    }
    record.seen = true;
    const diag = record.diag;
    if (diag) {
      pushEvent(diag, 'web_contents_created');
      pushEvent(diag, 'console_listener_attached');
    }
    child.on('console-message', (details) => {
      const prefix = 'HTML_PREVIEW_FIXTURE_PROOF:';
      const message = typeof details?.message === 'string' ? details.message : '';
      if (!message.startsWith(prefix)) {
        if (diag) diag.proofs.nonProof = inc(diag.proofs.nonProof);
        return;
      }
      const canCount = !!diag && diag.proofs.received < MAX_COUNT;
      if (diag) {
        if (canCount) diag.proofs.received++;
        else diag.proofs.overflow = inc(diag.proofs.overflow);
      }
      const reject = (reason: HtmlPreviewProofRejectionReason) => {
        if (!diag) return;
        if (canCount) diag.proofs.rejected[reason]++;
        pushEvent(diag, 'proof_rejected', { rejectionReason: reason });
      };
      if (message.length > 1024) { reject('too_long'); return; }
      if (record.fixtureProof.length >= 256) { reject('cap_reached'); return; }
      try {
        const proof = JSON.parse(message.slice(prefix.length));
        if (proof && typeof proof === 'object') {
          record.fixtureProof.push(proof);
          if (diag) {
            const valid = !Array.isArray(proof) && proof.attempted === 'true'
              && proof.static === 'static-dns-prefetch.html-preview-test.invalid'
              && proof.dynamic === 'dynamic-dns-prefetch.html-preview-test.invalid';
            if (valid) { if (canCount) diag.proofs.accepted++; pushEvent(diag, 'proof_accepted'); }
            else reject('schema_mismatch');
          }
        } else reject('non_object');
      } catch { /* Missing or invalid proof fails coverage. */ reject('invalid_json'); }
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
  const { evidence, created, originalLookup, originalHttp, originalHttps, originalConnect, originalWrite, originalEmit, prototype, originalSetProxy } = state;
  const fs = process.getBuiltinModule('fs');
  const logs = [];
  let hasCleanupError = false, cleanupError: unknown;
  let result: {
    logs: any[];
    sessions: HtmlPreviewSessionCounters[];
    fixtureProof: Array<Array<Record<string, unknown>>>;
    distinctSessions: number;
    unobservedRecords: number;
    extraWindows: number;
    diagnostics: HtmlPreviewDiagnostics;
  };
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
    const diagnostics: HtmlPreviewDiagnostics = {
      sequenceSaturated: evidence.sequenceSaturated,
      unmatchedWebContentsCreated: evidence.unmatchedWebContentsCreated,
      sessionsTruncated: evidence.sessionsTruncated,
      sessions: evidence.records
        .map((record: any) => record.diag as HtmlPreviewSessionDiagnostics | undefined)
        .filter((diag: HtmlPreviewSessionDiagnostics | undefined): diag is HtmlPreviewSessionDiagnostics => !!diag),
    };
    result = {
      logs, sessions: evidence.records.map((record: any) => record.counters as HtmlPreviewSessionCounters),
      fixtureProof: evidence.records.map((record: any) => record.fixtureProof),
      distinctSessions: evidence.seenSessions.size,
      unobservedRecords: evidence.records.filter((record: any) => !record.seen).length,
      extraWindows: webContents.getAllWebContents().filter((value) => value.getType() === 'window').length - evidence.windows,
      diagnostics,
    };
  } finally {
    const steps: Array<() => void> = [
      () => { if (created) app.off('web-contents-created', created); },
      () => { prototype.setProxy = originalSetProxy; },
      () => { process.getBuiltinModule('dns/promises').lookup = originalLookup; },
      () => { process.getBuiltinModule('http').request = originalHttp; },
      () => { process.getBuiltinModule('https').request = originalHttps; },
      () => { process.getBuiltinModule('net').Socket.prototype.connect = originalConnect; },
      () => { process.getBuiltinModule('net').Socket.prototype.write = originalWrite; },
      () => { process.getBuiltinModule('http').Server.prototype.emit = originalEmit; },
      ...evidence.records.flatMap((record: any) => record.restore as Array<() => void>),
      () => { delete (globalThis as any).__htmlEvidence; },
    ];
    for (const step of steps) {
      try { step(); } catch (err) { if (!hasCleanupError) { hasCleanupError = true; cleanupError = err; } }
    }
  }
  if (hasCleanupError) throw cleanupError;
  return result;
}
