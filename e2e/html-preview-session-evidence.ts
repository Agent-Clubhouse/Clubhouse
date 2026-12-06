/** CI-only observations. These helpers call through to the application's actual guards. */
export type HtmlPreviewFixtureRole = 'benign' | 'hostile' | 'unknown';
export type HtmlPreviewObservedPolicy = 'default' | 'remote' | 'unknown';
export type HtmlPreviewProofRejectionReason =
  | 'too_long'
  | 'cap_reached'
  | 'invalid_json'
  | 'non_object'
  | 'schema_mismatch';
export type HtmlPreviewListenerReadinessOrder =
  | 'listener_attached_before_first_document'
  | 'listener_attached_after_first_document'
  | 'listener_attached_no_document'
  | 'listener_not_attached';
export type HtmlPreviewObservedEventKind =
  | 'set_proxy'
  | 'web_contents_created'
  | 'console_listener_attached'
  | 'bootstrap_document'
  | 'owned_document'
  | 'proof_accepted'
  | 'proof_rejected';

export const HTML_PREVIEW_OBSERVABILITY_CAPS = {
  maxCounter: 1024,
  maxSessions: 32,
  maxEventsPerSession: 32,
  maxUnmatchedWebContents: 32,
  maxProofMessageLength: 1024,
  maxProofStoredPerSession: 256,
} as const;

export interface HtmlPreviewProofCounts {
  received: number;
  accepted: number;
  rejected: number;
  overflow: number;
  rejectedByReason: Record<HtmlPreviewProofRejectionReason, number>;
  nonProofConsoleCount: number;
}

export interface HtmlPreviewObservedEvent {
  seq: number;
  kind: HtmlPreviewObservedEventKind;
  policy: HtmlPreviewObservedPolicy;
  role: HtmlPreviewFixtureRole;
  documentOrdinal?: number;
  rejectionReason?: HtmlPreviewProofRejectionReason;
}

export interface HtmlPreviewSessionObservability {
  sessionOrdinal: number;
  createdUnderRole: HtmlPreviewFixtureRole;
  firstSetProxyOrder: number;
  lastSetProxyOrder: number;
  setProxyCount: number;
  firstWebContentsCreatedOrder: number | null;
  webContentsCreatedCount: number;
  firstConsoleListenerAttachedOrder: number | null;
  consoleListenerAttachedCount: number;
  firstBootstrapOrder: number | null;
  bootstrapCount: number;
  firstDocumentOrder: number | null;
  lastDocumentOrder: number | null;
  firstDocumentOrdinal: number | null;
  lastDocumentOrdinal: number | null;
  ownedDocumentCount: number;
  firstProofOrder: number | null;
  lastProofOrder: number | null;
  listenerReadinessOrder: HtmlPreviewListenerReadinessOrder;
  leaseRoleCounts: Record<HtmlPreviewFixtureRole, number>;
  documentRoleCounts: Record<HtmlPreviewFixtureRole, number>;
  documentPolicyCounts: Record<HtmlPreviewObservedPolicy, number>;
  proofCounts: HtmlPreviewProofCounts;
  events: HtmlPreviewObservedEvent[];
  eventsTruncated: number;
}

export interface HtmlPreviewObservability {
  schemaVersion: 1;
  caps: {
    maxCounter: number;
    maxSessions: number;
    maxEventsPerSession: number;
    maxUnmatchedWebContents: number;
    maxProofMessageLength: number;
    maxProofStoredPerSession: number;
  };
  installOrder: number;
  preExistingWebviewsAtInstall: number;
  totalObservedDocuments: number;
  unmatchedWebContentsCreated: number;
  unmatchedWebContentsEvents: Array<{ seq: number; role: HtmlPreviewFixtureRole }>;
  unmatchedWebContentsTruncated: number;
  sessions: HtmlPreviewSessionObservability[];
  sessionsTruncated: number;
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

/** Serialized into Electron main by Playwright; associates only a fixed static role enum. */
export function setHtmlPreviewFixtureRole(
  _electron: typeof import('electron'),
  role: HtmlPreviewFixtureRole,
) {
  const state = (globalThis as any).__htmlEvidence;
  if (!state?.evidence) return;
  state.evidence.currentRole = role === 'benign' || role === 'hostile' ? role : 'unknown';
}

/**
 * Serialized into Electron main by Playwright; intentionally has no runtime outer references.
 * Events emitted prior to installHtmlPreviewEvidence or prior to console-message listener
 * attachment on a given webview (including pre-existing or unmatched webviews) are live-only
 * in Electron and remain unknowable to this observer.
 */
export async function installHtmlPreviewEvidence(
  { app, webContents, session }: typeof import('electron'), controlHost: string,
) {
  const MAX_COUNTER = 1024;
  const MAX_SESSIONS = 32;
  const MAX_EVENTS_PER_SESSION = 32;
  const MAX_UNMATCHED_WEBCONTENTS = 32;
  const MAX_PROOF_LEN = 1024;
  const MAX_PROOF_STORED = 256;
  const inc = (value: number) => (value < MAX_COUNTER ? value + 1 : MAX_COUNTER);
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
    obs: HtmlPreviewSessionObservability;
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
    currentRole: 'unknown' as HtmlPreviewFixtureRole,
    eventSeq: 1,
    documentSeq: 0,
    preExistingWebviewsAtInstall: Math.min(
      MAX_COUNTER,
      webContents.getAllWebContents().filter((value) => value.getType() === 'webview').length,
    ),
    unmatchedWebContentsCreated: 0,
    unmatchedWebContentsEvents: [] as Array<{ seq: number; role: HtmlPreviewFixtureRole }>,
    unmatchedWebContentsTruncated: 0,
    caps: {
      maxCounter: MAX_COUNTER,
      maxSessions: MAX_SESSIONS,
      maxEventsPerSession: MAX_EVENTS_PER_SESSION,
      maxUnmatchedWebContents: MAX_UNMATCHED_WEBCONTENTS,
      maxProofMessageLength: MAX_PROOF_LEN,
      maxProofStoredPerSession: MAX_PROOF_STORED,
    },
  };
  const currentRole = (): HtmlPreviewFixtureRole =>
    evidence.currentRole === 'benign' || evidence.currentRole === 'hostile' ? evidence.currentRole : 'unknown';
  const nextSeq = () => {
    if (evidence.eventSeq < MAX_COUNTER) evidence.eventSeq++;
    return evidence.eventSeq;
  };
  const pushSessionEvent = (
    obs: HtmlPreviewSessionObservability,
    seq: number,
    kind: HtmlPreviewObservedEventKind,
    policy: HtmlPreviewObservedPolicy,
    role: HtmlPreviewFixtureRole,
    extra?: { documentOrdinal?: number; rejectionReason?: HtmlPreviewProofRejectionReason },
  ) => {
    if (obs.events.length >= MAX_EVENTS_PER_SESSION) {
      obs.eventsTruncated = inc(obs.eventsTruncated);
      return;
    }
    const entry: HtmlPreviewObservedEvent = { seq, kind, policy, role };
    if (extra?.documentOrdinal !== undefined) entry.documentOrdinal = extra.documentOrdinal;
    if (extra?.rejectionReason !== undefined) entry.rejectionReason = extra.rejectionReason;
    obs.events.push(entry);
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
    const proxySeq = nextSeq();
    const roleAtProxy = currentRole();
    let record = evidence.records.find((record) => record.session === this);
    if (!record) {
      const file = path.join(app.getPath('temp'), `html-preview-netlog-${crypto.randomUUID()}.json`);
      const started = this.netLog.startLogging(file, { captureMode: 'default' });
      void started.catch(() => {});
      const obs: HtmlPreviewSessionObservability = {
        sessionOrdinal: Math.min(MAX_COUNTER, evidence.records.length + 1),
        createdUnderRole: roleAtProxy,
        firstSetProxyOrder: proxySeq,
        lastSetProxyOrder: proxySeq,
        setProxyCount: 0,
        firstWebContentsCreatedOrder: null,
        webContentsCreatedCount: 0,
        firstConsoleListenerAttachedOrder: null,
        consoleListenerAttachedCount: 0,
        firstBootstrapOrder: null,
        bootstrapCount: 0,
        firstDocumentOrder: null,
        lastDocumentOrder: null,
        firstDocumentOrdinal: null,
        lastDocumentOrdinal: null,
        ownedDocumentCount: 0,
        firstProofOrder: null,
        lastProofOrder: null,
        listenerReadinessOrder: 'listener_not_attached',
        leaseRoleCounts: { benign: 0, hostile: 0, unknown: 0 },
        documentRoleCounts: { benign: 0, hostile: 0, unknown: 0 },
        documentPolicyCounts: { default: 0, remote: 0, unknown: 0 },
        proofCounts: {
          received: 0,
          accepted: 0,
          rejected: 0,
          overflow: 0,
          rejectedByReason: {
            too_long: 0,
            cap_reached: 0,
            invalid_json: 0,
            non_object: 0,
            schema_mismatch: 0,
          },
          nonProofConsoleCount: 0,
        },
        events: [],
        eventsTruncated: 0,
      };
      record = { session: this, file, started, seen: false, fixtureProof: [], restore: [], obs, counters: {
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
                let docPolicy: HtmlPreviewObservedPolicy = 'unknown';
                if (csp.includes("connect-src 'none'")) { lease.mode = 'default'; docPolicy = 'default'; }
                else if (csp.includes('connect-src https: http:')) { lease.mode = 'remote'; docPolicy = 'remote'; }
                else own.counters.unknownPolicy++;
                const docSeq = nextSeq();
                evidence.documentSeq = inc(evidence.documentSeq);
                const docOrdinal = evidence.documentSeq;
                const docRole = currentRole();
                if (own.obs.firstDocumentOrder === null) {
                  own.obs.firstDocumentOrder = docSeq;
                  own.obs.firstDocumentOrdinal = docOrdinal;
                  if (own.obs.firstConsoleListenerAttachedOrder !== null) {
                    own.obs.listenerReadinessOrder = 'listener_attached_before_first_document';
                  }
                }
                own.obs.lastDocumentOrder = docSeq;
                own.obs.lastDocumentOrdinal = docOrdinal;
                own.obs.ownedDocumentCount = inc(own.obs.ownedDocumentCount);
                own.obs.documentRoleCounts[docRole] = inc(own.obs.documentRoleCounts[docRole]);
                own.obs.documentPolicyCounts[docPolicy] = inc(own.obs.documentPolicyCounts[docPolicy]);
                pushSessionEvent(own.obs, docSeq, 'owned_document', docPolicy, docRole, { documentOrdinal: docOrdinal });
                if (lease.mode === 'default' && !lease.probeStarted) {
                  lease.probeStarted = true;
                  await probeProxy(own, lease);
                }
              } else {
                const bootSeq = nextSeq();
                const bootRole = currentRole();
                if (own.obs.firstBootstrapOrder === null) own.obs.firstBootstrapOrder = bootSeq;
                own.obs.bootstrapCount = inc(own.obs.bootstrapCount);
                pushSessionEvent(own.obs, bootSeq, 'bootstrap_document', lease.mode, bootRole);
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
    record.obs.lastSetProxyOrder = proxySeq;
    record.obs.setProxyCount = inc(record.obs.setProxyCount);
    record.obs.leaseRoleCounts[roleAtProxy] = inc(record.obs.leaseRoleCounts[roleAtProxy]);
    pushSessionEvent(record.obs, proxySeq, 'set_proxy', 'default', roleAtProxy);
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
    const createdSeq = nextSeq();
    const createdRole = currentRole();
    const record = evidence.records.find((record) => record.session === child.session);
    if (!record) {
      evidence.unmatchedWebContentsCreated = inc(evidence.unmatchedWebContentsCreated);
      if (evidence.unmatchedWebContentsEvents.length < MAX_UNMATCHED_WEBCONTENTS) {
        evidence.unmatchedWebContentsEvents.push({ seq: createdSeq, role: createdRole });
      } else {
        evidence.unmatchedWebContentsTruncated = inc(evidence.unmatchedWebContentsTruncated);
      }
      return;
    }
    record.seen = true;
    const obs = record.obs;
    const leasePolicy = (): HtmlPreviewObservedPolicy => record.lease?.mode ?? 'unknown';
    if (obs.firstWebContentsCreatedOrder === null) obs.firstWebContentsCreatedOrder = createdSeq;
    obs.webContentsCreatedCount = inc(obs.webContentsCreatedCount);
    pushSessionEvent(obs, createdSeq, 'web_contents_created', leasePolicy(), createdRole);
    const attachSeq = nextSeq();
    if (obs.firstConsoleListenerAttachedOrder === null) {
      obs.firstConsoleListenerAttachedOrder = attachSeq;
      obs.listenerReadinessOrder = obs.firstDocumentOrder === null
        ? 'listener_attached_no_document'
        : 'listener_attached_after_first_document';
    }
    obs.consoleListenerAttachedCount = inc(obs.consoleListenerAttachedCount);
    pushSessionEvent(obs, attachSeq, 'console_listener_attached', leasePolicy(), createdRole);
    child.on('console-message', (details) => {
      const prefix = 'HTML_PREVIEW_FIXTURE_PROOF:';
      const message = typeof details?.message === 'string' ? details.message : '';
      if (!message.startsWith(prefix)) {
        obs.proofCounts.nonProofConsoleCount = inc(obs.proofCounts.nonProofConsoleCount);
        return;
      }
      const proofSeq = nextSeq();
      const proofRole = currentRole();
      if (obs.firstProofOrder === null) obs.firstProofOrder = proofSeq;
      obs.lastProofOrder = proofSeq;
      const canCount = obs.proofCounts.received < MAX_COUNTER;
      if (canCount) obs.proofCounts.received++;
      else obs.proofCounts.overflow = inc(obs.proofCounts.overflow);
      const recordRejection = (reason: HtmlPreviewProofRejectionReason) => {
        if (canCount) {
          obs.proofCounts.rejected++;
          obs.proofCounts.rejectedByReason[reason]++;
        }
        pushSessionEvent(obs, proofSeq, 'proof_rejected', leasePolicy(), proofRole, { rejectionReason: reason });
      };
      if (message.length > MAX_PROOF_LEN) {
        recordRejection('too_long');
        return;
      }
      if (record.fixtureProof.length >= MAX_PROOF_STORED) {
        recordRejection('cap_reached');
        return;
      }
      try {
        const proof = JSON.parse(message.slice(prefix.length));
        if (proof && typeof proof === 'object') {
          record.fixtureProof.push(proof);
          const valid =
            !Array.isArray(proof) &&
            proof.attempted === 'true' &&
            proof.static === 'static-dns-prefetch.html-preview-test.invalid' &&
            proof.dynamic === 'dynamic-dns-prefetch.html-preview-test.invalid';
          if (valid) {
            if (canCount) obs.proofCounts.accepted++;
            pushSessionEvent(obs, proofSeq, 'proof_accepted', leasePolicy(), proofRole);
          } else {
            recordRejection('schema_mismatch');
          }
        } else {
          recordRejection('non_object');
        }
      } catch {
        /* Missing or invalid proof fails coverage. */
        recordRejection('invalid_json');
      }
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
    const maxSessions: number = evidence.caps.maxSessions;
    const allObs: HtmlPreviewSessionObservability[] = evidence.records.map(
      (record: any) => record.obs as HtmlPreviewSessionObservability,
    );
    const observability: HtmlPreviewObservability = {
      schemaVersion: 1,
      caps: evidence.caps,
      installOrder: 1,
      preExistingWebviewsAtInstall: evidence.preExistingWebviewsAtInstall,
      totalObservedDocuments: evidence.documentSeq,
      unmatchedWebContentsCreated: evidence.unmatchedWebContentsCreated,
      unmatchedWebContentsEvents: evidence.unmatchedWebContentsEvents,
      unmatchedWebContentsTruncated: evidence.unmatchedWebContentsTruncated,
      sessions: allObs.slice(0, maxSessions),
      sessionsTruncated: Math.min(evidence.caps.maxCounter, Math.max(0, allObs.length - maxSessions)),
    };
    return {
      logs, sessions: evidence.records.map((record: any) => record.counters as HtmlPreviewSessionCounters),
      fixtureProof: evidence.records.map((record: any) => record.fixtureProof),
      distinctSessions: evidence.seenSessions.size,
      unobservedRecords: evidence.records.filter((record: any) => !record.seen).length,
      extraWindows: webContents.getAllWebContents().filter((value) => value.getType() === 'window').length - evidence.windows,
      observability,
    };
  } finally {
    if (created) app.off('web-contents-created', created);
    prototype.setProxy = originalSetProxy;
    process.getBuiltinModule('dns/promises').lookup = originalLookup;
    process.getBuiltinModule('http').request = originalHttp;
    process.getBuiltinModule('https').request = originalHttps;
    process.getBuiltinModule('net').Socket.prototype.connect = originalConnect;
    process.getBuiltinModule('net').Socket.prototype.write = originalWrite;
    process.getBuiltinModule('http').Server.prototype.emit = originalEmit;
    for (const record of evidence.records) for (const restore of record.restore) restore();
    delete (globalThis as any).__htmlEvidence;
  }
}
