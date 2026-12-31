/** Real loopback proxy events; fake only Electron's session container, never launch Electron. */
import { afterEach, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import * as http from 'http';
import * as net from 'net';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { htmlPreviewHeaders } from '../src/main/services/html-preview-document';
import { HtmlPreviewProxy } from '../src/main/services/html-preview-network';
import { installHtmlPreviewEvidence, collectHtmlPreviewEvidence, htmlPreviewSessionEvidenceFailures } from '../e2e/html-preview-session-evidence';
import { htmlPreviewFixtureEvidenceFailures } from '../e2e/html-preview-netlog';

type DocumentHeaders = Pick<Electron.OnHeadersReceivedListenerDetails, 'url' | 'resourceType' | 'statusCode' | 'responseHeaders'>;
const evidenceGlobal = globalThis as typeof globalThis & {
  __htmlEvidence?: { evidence: { records: Array<{ restore: Array<() => void> }> } };
};

class FakeSession {
  config!: Electron.ProxyConfig;
  before!: (details: { url: string }, callback: (result: { cancel: boolean }) => void) => void;
  receive!: (details: DocumentHeaders, callback: (result: Electron.HeadersReceivedResponse) => void) => void;
  handlers = new Map<string, (request: Request) => Response | Promise<Response>>();
  webRequest = {
    onBeforeRequest: (listener: typeof this.before) => { this.before = listener; },
    onHeadersReceived: (listener: typeof this.receive) => { this.receive = listener; },
  };
  protocol = { handle: (scheme: string, handler: (request: Request) => Response | Promise<Response>) => { this.handlers.set(scheme, handler); } };
  netLog = {
    startLogging: async (file: string) => { this.file = file; },
    stopLogging: async () => { await fs.writeFile(this.file, JSON.stringify({ constants: { logEventTypes: {} }, events: [] })); },
  };
  file = '';
  async setProxy(config: Electron.ProxyConfig) { this.config = config; }
  async resolveHost() { return {}; }
  async resolveProxy() { return 'PROXY ' + this.config.proxyRules!.split(';')[1].split('=')[1]; }
  async fetch(url: string) {
    return new Promise<Response>((resolve, reject) => this.before({ url }, (result) => result.cancel ? reject(new Error('cancelled')) : resolve(new Response('allowed'))));
  }
}
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-proxy-observer-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const app = Object.assign(new EventEmitter(), { getPath: () => dir });
  const electron = { app, webContents: { getAllWebContents: () => [] }, session: { defaultSession: new FakeSession() } } as unknown as typeof import('electron');
  await installHtmlPreviewEvidence(electron, 'recording-control.html-preview-test.invalid');
  let collected = false;
  cleanups.push(async () => { if (!collected && evidenceGlobal.__htmlEvidence) await collectHtmlPreviewEvidence(electron); });
  const proxy = new HtmlPreviewProxy({ allowed: () => false, exceeded: () => {} }, 'synthetic-test-token');
  cleanups.push(() => proxy.close());
  const port = await proxy.start();
  const session = new FakeSession();
  await session.setProxy({ mode: 'fixed_servers', proxyBypassRules: '<-loopback>', proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port};socks=127.0.0.1:${port}` });
  session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url.includes('native-probe') }));
  session.protocol.handle('https', () => new Response('fixture', { headers: htmlPreviewHeaders(false) }));
  return {
    session, proxy, port,
    document: () => session.handlers.get('https')!(new Request('https://fixture.html-preview.invalid/document?generation=0')),
    collect: async () => { const value = await collectHtmlPreviewEvidence(electron); collected = true; return value.sessions[0]; },
  };
}
it('observes actual GET and CONNECT denials on the real production proxy despite no protocol egress', async () => {
  const fixture = await setup();
  await fixture.document();
  const row = await fixture.collect();
  expect(row.defaultProxyRequestAttempts).toBeGreaterThan(0);
  expect(row.defaultProxyConnectAttempts).toBeGreaterThan(0);
  expect(row.defaultProxyProbesDenied).toBe(2);
  expect(row.defaultProxyProbeFailures).toBe(0);
  expect(row.defaultProxyEstablishedTunnels).toBe(0);
  expect(row.defaultProxyEgressLookups).toBe(0);
  expect(row.defaultProxyEgressRequests).toBe(0);
  expect(row.defaultProxyEgressConnects).toBe(0);
  expect(row.defaultConnects).toBe(0); // Test client connections are deliberately outside the observer.
});
it('catches proxy DNS, HTTP/TCP egress and an established tunnel after awaits, outside protocol.handle', async () => {
  const fixture = await setup();
  const sink = http.createServer((_request, response) => response.end('synthetic'));
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => sink.close(() => resolve())));
  const port = (sink.address() as net.AddressInfo).port;
  // Fault injection stays on this test instance. Production policy is untouched.
  // Use request (not get) as production does, and a separate upstream TCP connection.
  (fixture.proxy as unknown as { tunnel(request: unknown, socket: net.Socket): Promise<void> }).tunnel = async (_request, client) => {
    await Promise.resolve();
    await process.getBuiltinModule('dns/promises').lookup('127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      const request = process.getBuiltinModule('http').request({ host: '127.0.0.1', port, path: '/', agent: false }, (response) => { response.resume(); response.once('end', resolve); });
      request.once('error', reject); request.end();
    });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    client.end();
  };
  await fixture.document();
  const row = await fixture.collect();
  expect(row.defaultProxyConnectAttempts).toBeGreaterThan(0);
  expect(row.defaultProxyEgressLookups).toBeGreaterThan(0);
  expect(row.defaultProxyEgressRequests).toBeGreaterThan(0);
  expect(row.defaultProxyEgressConnects).toBeGreaterThan(0);
  expect(row.defaultProxyEstablishedTunnels).toBe(1);
  const failures = htmlPreviewSessionEvidenceFailures([row]);
  for (const key of ['defaultProxyProbeFailures', 'defaultProxyEgressLookups', 'defaultProxyEgressRequests', 'defaultProxyEgressConnects', 'defaultProxyEstablishedTunnels'])
    expect(failures).toContain(`0:${key}`);
});
it.each(['ws://socket.html-preview-test.invalid', 'wss://socket.html-preview-test.invalid', 'ws://fixture.html-preview.invalid', 'wss://fixture.html-preview.invalid'])('counts an allowed %s as external', async (url) => {
  const fixture = await setup();
  await fixture.document();
  fixture.session.before({ url }, () => {});
  const row = await fixture.collect();
  expect(row.defaultExternalAllowed).toBe(1);
  expect(htmlPreviewSessionEvidenceFailures([row])).toContain('0:defaultExternalAllowed');
});

it('does not attribute an unrelated server to a preview after the port is reused', async () => {
  const fixture = await setup();
  await fixture.document();
  const server = (fixture.proxy as unknown as { server: http.Server }).server;
  const closed = new Promise<void>((resolve) => server.once('close', resolve));
  fixture.proxy.close();
  await closed;
  const other = http.createServer((_request, response) => response.end('unrelated'));
  await new Promise<void>((resolve) => other.listen(fixture.port, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => other.close(() => resolve())));
  await new Promise<void>((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: fixture.port, agent: false }, (response) => {
      response.resume(); response.once('end', resolve);
    });
    request.once('error', reject); request.end();
  });
  const row = await fixture.collect();
  expect(row.defaultProxyRequestAttempts).toBe(1);
  expect(row.defaultProxyConnectAttempts).toBe(1);
  expect(row.defaultProxyEgressConnects).toBe(0);
});

const VALID_INERT_PROOF =
  'HTML_PREVIEW_FIXTURE_PROOF:{"attempted":"true","static":"static-dns-prefetch.html-preview-test.invalid","dynamic":"dynamic-dns-prefetch.html-preview-test.invalid"}';

const ALLOWED_DIAGNOSTIC_ENUMS = new Set<string>([
  'default',
  'remote',
  'unknown',
  'too_long',
  'cap_reached',
  'invalid_json',
  'non_object',
  'schema_mismatch',
  'set_proxy',
  'web_contents_created',
  'console_listener_attached',
  'bootstrap_document',
  'owned_document',
  'proof_accepted',
  'proof_rejected',
]);

function makeFakeWebContents(session: FakeSession, type: 'webview' | 'window' = 'webview') {
  return Object.assign(new EventEmitter(), { session, getType: () => type });
}

async function setupDiagnostics(opts?: { deserialized?: boolean }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-diag-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const stubProxy = http.createServer((_req, res) => {
    res.statusCode = 403;
    res.setHeader('Connection', 'close');
    res.end();
  });
  stubProxy.on('connect', (_req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>((resolve) => stubProxy.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    stubProxy.closeAllConnections();
    stubProxy.close(() => resolve());
  }));
  const stubPort = (stubProxy.address() as net.AddressInfo).port;
  const install = opts?.deserialized
    ? (new Function(`return (${installHtmlPreviewEvidence.toString()});`)() as typeof installHtmlPreviewEvidence)
    : installHtmlPreviewEvidence;
  const collectFn = opts?.deserialized
    ? (new Function(`return (${collectHtmlPreviewEvidence.toString()});`)() as typeof collectHtmlPreviewEvidence)
    : collectHtmlPreviewEvidence;
  const app = Object.assign(new EventEmitter(), { getPath: () => dir });
  const electron = {
    app,
    webContents: { getAllWebContents: () => [] },
    session: { defaultSession: new FakeSession() },
  } as unknown as typeof import('electron');
  await install(electron, 'recording-control.html-preview-test.invalid');
  let collected = false;
  cleanups.push(async () => {
    if (!collected && evidenceGlobal.__htmlEvidence) await collectFn(electron);
  });
  const configureSession = async (session: FakeSession, { remote = false, csp }: { remote?: boolean; csp?: string } = {}) => {
    await session.setProxy({
      mode: 'fixed_servers',
      proxyBypassRules: '<-loopback>',
      proxyRules: `http=127.0.0.1:${stubPort};https=127.0.0.1:${stubPort};socks=127.0.0.1:${stubPort}`,
    });
    session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url.includes('native-probe') }));
    session.webRequest.onHeadersReceived((details, callback) => callback({ responseHeaders: details.responseHeaders }));
    session.protocol.handle('https', (request) => new Response('inert', {
      headers: csp === undefined ? htmlPreviewHeaders(remote, request.url.endsWith('/bootstrap')) : { 'content-security-policy': csp },
    }));
  };
  return {
    app,
    configureSession,
    bootstrap: (session: FakeSession) =>
      session.handlers.get('https')!(new Request('https://fixture.html-preview.invalid/bootstrap')),
    document: (session: FakeSession, suffix = 'generation=0') =>
      session.handlers.get('https')!(new Request(`https://fixture.html-preview.invalid/document?${suffix}`)),
    collect: async () => {
      collected = true;
      return collectFn(electron);
    },
  };
}

it('records bounded proof counts, rejection reasons, document CSP policy, and unmatched count when deserialized', async () => {
  const diag = await setupDiagnostics({ deserialized: true });

  // Unmatched web-contents-created increments count only.
  diag.app.emit('web-contents-created', {}, makeFakeWebContents(new FakeSession(), 'webview'));

  const s1 = new FakeSession();
  await diag.configureSession(s1);
  const wc1 = makeFakeWebContents(s1, 'webview');
  diag.app.emit('web-contents-created', {}, wc1);
  await diag.bootstrap(s1);
  await diag.document(s1);
  wc1.emit('console-message', { message: 'inert non-proof message' });
  wc1.emit('console-message', { message: VALID_INERT_PROOF });
  wc1.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:${'x'.repeat(1025)}` });
  wc1.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:{not-json' });
  wc1.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:123' });
  wc1.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:null' });
  wc1.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:{"attempted":"false"}' });
  wc1.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:[]' });

  const s2 = new FakeSession();
  await diag.configureSession(s2, { remote: true });
  await diag.document(s2);

  const captured = await diag.collect();
  const report = captured.diagnostics;
  expect(report.sequenceSaturated).toBe(false);
  expect(report.unmatchedWebContentsCreated).toBe(1);
  expect(report.sessionsTruncated).toBe(0);
  expect(report.sessions).toHaveLength(2);

  const [r1, r2] = report.sessions;
  expect(r1.sessionOrdinal).toBe(1);
  expect(r1.proofs).toEqual({
    received: 7,
    accepted: 1,
    overflow: 0,
    nonProof: 1,
    rejected: { too_long: 1, cap_reached: 0, invalid_json: 1, non_object: 2, schema_mismatch: 2 },
  });
  expect(r1.events.find((e) => e.kind === 'owned_document')).toMatchObject({ documentOrdinal: 1, policy: 'default' });
  expect(r1.events.find((e) => e.kind === 'proof_accepted')).not.toHaveProperty('policy');
  expect(r2.events.find((e) => e.kind === 'owned_document')).toMatchObject({ documentOrdinal: 2, policy: 'remote' });
  expect(htmlPreviewFixtureEvidenceFailures([captured.fixtureProof[0]])).toEqual([]);
});

it('classifies native companion document policies from delivered headers and flags a broadened default CSP', async () => {
  const diag = await setupDiagnostics({ deserialized: true });
  const session = new FakeSession();
  await diag.configureSession(session);
  diag.app.emit('web-contents-created', {}, makeFakeWebContents(session));
  const base = 'http://fixture.html-preview.invalid/';
  const receive = (url: string, csp: string) => new Promise<Electron.HeadersReceivedResponse>((resolve) => {
    session.receive({
      url: base + url,
      statusCode: 200,
      resourceType: 'mainFrame',
      responseHeaders: { 'Content-Security-Policy': [csp] },
    }, resolve);
  });
  await receive('bootstrap', htmlPreviewHeaders(false, true)['Content-Security-Policy']);
  const blocked = htmlPreviewHeaders(false, false, base)['Content-Security-Policy'];
  await receive('document?generation=0', blocked);
  session.before({ url: 'https://public.example/default' }, () => {});
  await receive('document?generation=1', htmlPreviewHeaders(true, false, base)['Content-Security-Policy']);
  session.before({ url: 'https://public.example/remote' }, () => {});
  await receive('document?generation=2', blocked.replace('img-src data: blob:', 'img-src https: data: blob:'));
  const captured = await diag.collect();
  expect(captured.sessions[0]).toMatchObject({
    documents: 3, proxyDocuments: 3, protocolDocuments: 0, defaultExternalAllowed: 1,
    defaultProxyProbesDenied: 2, unknownPolicy: 1,
  });
  expect(captured.diagnostics.sessions[0].events.filter(event => event.kind === 'owned_document').map(event => event.policy))
    .toEqual(['default', 'remote', 'unknown']);
});

it('enforces caps and sticky sequence saturation while preserving original session and proof oracles', async () => {
  const diag = await setupDiagnostics();

  // Session 1: 257 valid proofs hit stored cap (256 -> cap_reached) and 32-event cap.
  const s1 = new FakeSession();
  await diag.configureSession(s1);
  const wc1 = makeFakeWebContents(s1, 'webview');
  diag.app.emit('web-contents-created', {}, wc1);
  for (let i = 0; i < 257; i++) wc1.emit('console-message', { message: VALID_INERT_PROOF });

  // Session 2: 1100 oversized proofs saturate received/seq at 1024, yet 1101st valid proof still enters fixtureProof.
  const s2 = new FakeSession();
  await diag.configureSession(s2);
  const wc2 = makeFakeWebContents(s2, 'webview');
  diag.app.emit('web-contents-created', {}, wc2);
  const oversized = `HTML_PREVIEW_FIXTURE_PROOF:${'z'.repeat(1025)}`;
  for (let i = 0; i < 1100; i++) wc2.emit('console-message', { message: oversized });
  wc2.emit('console-message', { message: VALID_INERT_PROOF });

  // Sessions 3..34 exceed 32 diagnostic sessions; session 34 must still retain original counters and proof collection.
  let lastSession!: FakeSession;
  for (let i = 0; i < 32; i++) {
    lastSession = new FakeSession();
    await diag.configureSession(lastSession, { remote: true });
  }
  const wcLast = makeFakeWebContents(lastSession, 'webview');
  diag.app.emit('web-contents-created', {}, wcLast);
  await diag.document(lastSession);
  wcLast.emit('console-message', { message: VALID_INERT_PROOF });

  const captured = await diag.collect();
  const report = captured.diagnostics;

  expect(report.sequenceSaturated).toBe(true);
  expect(captured.fixtureProof[0]).toHaveLength(256);
  expect(report.sessions[0].proofs.accepted).toBe(256);
  expect(report.sessions[0].proofs.rejected.cap_reached).toBe(1);
  expect(report.sessions[0].events).toHaveLength(32);
  expect(report.sessions[0].eventsTruncated).toBeGreaterThan(0);

  expect(report.sessions[1].proofs.received).toBe(1024);
  expect(report.sessions[1].proofs.overflow).toBe(77);
  expect(report.sessions[1].proofs.accepted).toBe(0);
  expect(captured.fixtureProof[1]).toHaveLength(1);
  expect(htmlPreviewFixtureEvidenceFailures([captured.fixtureProof[1]])).toEqual([]);

  expect(report.sessions).toHaveLength(32);
  expect(report.sessionsTruncated).toBe(2);
  expect(captured.sessions).toHaveLength(34);
  expect(captured.sessions[33].documents).toBe(1);
  expect(captured.fixtureProof[33]).toHaveLength(1);
  expect(htmlPreviewFixtureEvidenceFailures([captured.fixtureProof[33]])).toEqual([]);
});

it('never leaks raw messages, HTML, URLs, paths, identifiers, or tokens into diagnostics output', async () => {
  const diag = await setupDiagnostics();
  const canaries = [
    'CANARY_SECRET_TOKEN_9F2A',
    'file:///private/user/secret.html',
    '<html>canary-body</html>',
    'https://canary.invalid/path?token=xyz',
  ];
  const s1 = new FakeSession();
  await diag.configureSession(s1, { csp: `sandbox allow-scripts; report-uri ${canaries[3]}` });
  const wc = makeFakeWebContents(s1, 'webview');
  diag.app.emit('web-contents-created', {}, wc);
  await diag.document(s1, `generation=0&secret=${encodeURIComponent(canaries[0])}`);
  wc.emit('console-message', { message: `non-proof ${canaries[1]} ${canaries[2]}` });
  wc.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:${canaries[2]}` });
  wc.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:{"note":"${canaries[0]}"}` });
  wc.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:${canaries[3]}${'a'.repeat(1025)}` });

  const captured = await diag.collect();
  const serialized = JSON.stringify(captured.diagnostics);
  for (const canary of canaries) expect(serialized).not.toContain(canary);
  const walk = (value: unknown): void => {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return;
    if (typeof value === 'string') { expect(ALLOWED_DIAGNOSTIC_ENUMS.has(value)).toBe(true); return; }
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (typeof value === 'object') { for (const child of Object.values(value as Record<string, unknown>)) walk(child); }
  };
  walk(captured.diagnostics);
});

it('always runs all collector cleanup steps, propagates a sole cleanup failure, and preserves primary failure', async () => {
  // 1) Sole cleanup failure propagates after remaining restore steps and __htmlEvidence teardown still run.
  const sole = await setupDiagnostics();
  const s1 = new FakeSession();
  await sole.configureSession(s1);
  let soleAfterThrow = false;
  evidenceGlobal.__htmlEvidence!.evidence.records[0].restore.push(
    () => { throw new Error('sole-cleanup-failure'); },
    () => { soleAfterThrow = true; },
  );
  await expect(sole.collect()).rejects.toThrow('sole-cleanup-failure');
  expect(soleAfterThrow).toBe(true);
  expect(evidenceGlobal.__htmlEvidence).toBeUndefined();

  // 2) Primary collection failure is preserved when cleanup also throws, and remaining cleanup still runs.
  const both = await setupDiagnostics();
  const s2 = new FakeSession();
  await both.configureSession(s2);
  s2.netLog.stopLogging = async () => { throw new Error('primary-collect-failure'); };
  let bothAfterThrow = false;
  evidenceGlobal.__htmlEvidence!.evidence.records[0].restore.push(
    () => { throw new Error('secondary-cleanup-failure'); },
    () => { bothAfterThrow = true; },
  );
  await expect(both.collect()).rejects.toThrow('primary-collect-failure');
  expect(bothAfterThrow).toBe(true);
  expect(evidenceGlobal.__htmlEvidence).toBeUndefined();
});
