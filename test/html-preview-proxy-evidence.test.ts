/** Real loopback proxy events; fake only Electron's session container, never launch Electron. */
import { afterEach, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import * as http from 'http';
import * as net from 'net';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HtmlPreviewProxy } from '../src/main/services/html-preview-network';
import {
  installHtmlPreviewEvidence,
  collectHtmlPreviewEvidence,
  setHtmlPreviewFixtureRole,
  htmlPreviewSessionEvidenceFailures,
  HTML_PREVIEW_OBSERVABILITY_CAPS,
  type HtmlPreviewFixtureRole,
} from '../e2e/html-preview-session-evidence';
import { htmlPreviewFixtureEvidenceFailures } from '../e2e/html-preview-netlog';

class FakeSession {
  config!: Electron.ProxyConfig;
  before!: (details: { url: string }, callback: (result: { cancel: boolean }) => void) => void;
  handlers = new Map<string, (request: Request) => Response | Promise<Response>>();
  webRequest = { onBeforeRequest: (listener: typeof this.before) => { this.before = listener; } };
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
  cleanups.push(async () => { if (!collected && (globalThis as any).__htmlEvidence) await collectHtmlPreviewEvidence(electron); });
  const proxy = new HtmlPreviewProxy({ allowed: () => false, exceeded: () => {} }, 'synthetic-test-token');
  cleanups.push(() => proxy.close());
  const port = await proxy.start();
  const session = new FakeSession();
  await session.setProxy({ mode: 'fixed_servers', proxyBypassRules: '<-loopback>', proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port};socks=127.0.0.1:${port}` });
  session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url.includes('native-probe') }));
  session.protocol.handle('https', () => new Response('fixture', { headers: { 'content-security-policy': "sandbox allow-scripts; connect-src 'none'" } }));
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
  (fixture.proxy as any).tunnel = async (_request: unknown, client: net.Socket) => {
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
  const closed = new Promise<void>((resolve) => (fixture.proxy as any).server.once('close', resolve));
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

const ALLOWED_OBSERVABILITY_ENUMS = new Set<string>([
  'benign',
  'hostile',
  'unknown',
  'default',
  'remote',
  'too_long',
  'cap_reached',
  'invalid_json',
  'non_object',
  'schema_mismatch',
  'listener_attached_before_first_document',
  'listener_attached_after_first_document',
  'listener_attached_no_document',
  'listener_not_attached',
  'set_proxy',
  'web_contents_created',
  'console_listener_attached',
  'bootstrap_document',
  'owned_document',
  'proof_accepted',
  'proof_rejected',
]);

function makeFakeWebContents(session: FakeSession, type: 'webview' | 'window' = 'webview') {
  return Object.assign(new EventEmitter(), {
    session,
    getType: () => type,
  });
}

async function setupObservability(opts?: { preExistingWebviews?: number }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-obs-'));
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
  const app = Object.assign(new EventEmitter(), { getPath: () => dir });
  const existing = Array.from({ length: opts?.preExistingWebviews ?? 0 }, () =>
    makeFakeWebContents(new FakeSession(), 'webview'),
  );
  const electron = {
    app,
    webContents: { getAllWebContents: () => existing },
    session: { defaultSession: new FakeSession() },
  } as unknown as typeof import('electron');
  await installHtmlPreviewEvidence(electron, 'recording-control.html-preview-test.invalid');
  let collected = false;
  cleanups.push(async () => {
    if (!collected && (globalThis as any).__htmlEvidence) await collectHtmlPreviewEvidence(electron);
  });
  const configureSession = async (session: FakeSession, csp = "sandbox allow-scripts; connect-src 'none'") => {
    await session.setProxy({
      mode: 'fixed_servers',
      proxyBypassRules: '<-loopback>',
      proxyRules: `http=127.0.0.1:${stubPort};https=127.0.0.1:${stubPort};socks=127.0.0.1:${stubPort}`,
    });
    session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url.includes('native-probe') }));
    session.protocol.handle('https', () => new Response('inert', { headers: { 'content-security-policy': csp } }));
  };
  return {
    app,
    electron,
    existing,
    configureSession,
    setRole: (role: HtmlPreviewFixtureRole) => setHtmlPreviewFixtureRole(electron, role),
    bootstrap: (session: FakeSession) =>
      session.handlers.get('https')!(new Request('https://fixture.html-preview.invalid/bootstrap')),
    document: (session: FakeSession, suffix = 'generation=0') =>
      session.handlers.get('https')!(new Request(`https://fixture.html-preview.invalid/document?${suffix}`)),
    collect: async () => {
      const value = await collectHtmlPreviewEvidence(electron);
      collected = true;
      return value;
    },
  };
}

it('executes deserialized install, role setter, and collect functions with zero outer runtime references', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-serial-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const install = new Function(`return (${installHtmlPreviewEvidence.toString()});`)() as typeof installHtmlPreviewEvidence;
  const setRole = new Function(`return (${setHtmlPreviewFixtureRole.toString()});`)() as typeof setHtmlPreviewFixtureRole;
  const collect = new Function(`return (${collectHtmlPreviewEvidence.toString()});`)() as typeof collectHtmlPreviewEvidence;
  const app = Object.assign(new EventEmitter(), { getPath: () => dir });
  const electron = {
    app,
    webContents: { getAllWebContents: () => [] },
    session: { defaultSession: new FakeSession() },
  } as unknown as typeof import('electron');
  await install(electron, 'recording-control.html-preview-test.invalid');
  let collected = false;
  cleanups.push(async () => {
    if (!collected && (globalThis as any).__htmlEvidence) await collect(electron);
  });
  setRole(electron, 'benign');
  const session = new FakeSession();
  await session.setProxy({
    mode: 'fixed_servers',
    proxyBypassRules: '<-loopback>',
    proxyRules: 'http=127.0.0.1:41234;https=127.0.0.1:41234;socks=127.0.0.1:41234',
  });
  session.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }));
  const wc = makeFakeWebContents(session, 'webview');
  app.emit('web-contents-created', {}, wc);
  wc.emit('console-message', { message: VALID_INERT_PROOF });
  const captured = await collect(electron);
  collected = true;
  expect(captured.observability.sessions).toHaveLength(1);
  expect(captured.observability.sessions[0].createdUnderRole).toBe('benign');
  expect(captured.observability.sessions[0].proofCounts.accepted).toBe(1);
});

it('associates static fixture roles, monotonic document ordinals, and listener readiness orders', async () => {
  const obs = await setupObservability({ preExistingWebviews: 1 });

  // Pre-existing webview console messages before/after install are never attached.
  obs.existing[0].emit('console-message', { message: VALID_INERT_PROOF });

  // Unmatched web-contents-created before any setProxy for that session.
  const unmatchedSession = new FakeSession();
  obs.app.emit('web-contents-created', {}, makeFakeWebContents(unmatchedSession, 'webview'));

  // Session 1: benign role, listener attached before first document, bootstrap + default document.
  const s1 = new FakeSession();
  obs.setRole('benign');
  await obs.configureSession(s1);
  const wc1 = makeFakeWebContents(s1, 'webview');
  obs.app.emit('web-contents-created', {}, wc1);
  await obs.bootstrap(s1);
  await obs.document(s1);

  // Session 2: hostile role, document served BEFORE listener attached, then valid proof.
  const s2 = new FakeSession();
  obs.setRole('hostile');
  await obs.configureSession(s2, 'sandbox allow-scripts; connect-src https: http:');
  await obs.document(s2);
  const wc2 = makeFakeWebContents(s2, 'webview');
  obs.app.emit('web-contents-created', {}, wc2);
  wc2.emit('console-message', { message: VALID_INERT_PROOF });

  // Session 3: unexpected role coerced to unknown, listener attached with no document.
  const s3 = new FakeSession();
  obs.setRole('unrecognized-role' as HtmlPreviewFixtureRole);
  await obs.configureSession(s3);
  obs.app.emit('web-contents-created', {}, makeFakeWebContents(s3, 'webview'));

  // Session 4: document served with no webview listener attached.
  const s4 = new FakeSession();
  await obs.configureSession(s4, 'sandbox allow-scripts');
  await obs.document(s4);

  const captured = await obs.collect();
  const report = captured.observability;
  expect(report.schemaVersion).toBe(1);
  expect(report.caps).toEqual(HTML_PREVIEW_OBSERVABILITY_CAPS);
  expect(report.installOrder).toBe(1);
  expect(report.preExistingWebviewsAtInstall).toBe(1);
  expect(report.totalObservedDocuments).toBe(3);
  expect(report.unmatchedWebContentsCreated).toBe(1);
  expect(report.unmatchedWebContentsEvents).toHaveLength(1);
  expect(report.unmatchedWebContentsEvents[0].role).toBe('unknown');
  expect(report.sessions).toHaveLength(4);

  const [r1, r2, r3, r4] = report.sessions;
  expect(r1.sessionOrdinal).toBe(1);
  expect(r1.createdUnderRole).toBe('benign');
  expect(r1.bootstrapCount).toBe(1);
  expect(r1.ownedDocumentCount).toBe(1);
  expect(r1.firstDocumentOrdinal).toBe(1);
  expect(r1.documentRoleCounts).toEqual({ benign: 1, hostile: 0, unknown: 0 });
  expect(r1.documentPolicyCounts).toEqual({ default: 1, remote: 0, unknown: 0 });
  expect(r1.listenerReadinessOrder).toBe('listener_attached_before_first_document');
  expect(r1.firstConsoleListenerAttachedOrder!).toBeLessThan(r1.firstDocumentOrder!);

  expect(r2.sessionOrdinal).toBe(2);
  expect(r2.createdUnderRole).toBe('hostile');
  expect(r2.firstDocumentOrdinal).toBe(2);
  expect(r2.documentRoleCounts).toEqual({ benign: 0, hostile: 1, unknown: 0 });
  expect(r2.documentPolicyCounts).toEqual({ default: 0, remote: 1, unknown: 0 });
  expect(r2.listenerReadinessOrder).toBe('listener_attached_after_first_document');
  expect(r2.firstConsoleListenerAttachedOrder!).toBeGreaterThan(r2.firstDocumentOrder!);
  expect(r2.proofCounts.accepted).toBe(1);

  expect(r3.createdUnderRole).toBe('unknown');
  expect(r3.listenerReadinessOrder).toBe('listener_attached_no_document');
  expect(r3.firstDocumentOrder).toBeNull();

  expect(r4.createdUnderRole).toBe('unknown');
  expect(r4.firstDocumentOrdinal).toBe(3);
  expect(r4.documentPolicyCounts).toEqual({ default: 0, remote: 0, unknown: 1 });
  expect(r4.listenerReadinessOrder).toBe('listener_not_attached');
  expect(r4.firstConsoleListenerAttachedOrder).toBeNull();
});

it('counts received, accepted, and fixed rejection categories while preserving proof oracle semantics', async () => {
  const obs = await setupObservability();
  const s1 = new FakeSession();
  obs.setRole('hostile');
  await obs.configureSession(s1);
  const wc = makeFakeWebContents(s1, 'webview');
  obs.app.emit('web-contents-created', {}, wc);

  wc.emit('console-message', { message: 'inert non-proof console line' });
  wc.emit('console-message', { message: VALID_INERT_PROOF });
  wc.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:${'x'.repeat(1025)}` });
  wc.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:{not-valid-json' });
  wc.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:123' });
  wc.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:null' });
  wc.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:{"attempted":"false"}' });
  wc.emit('console-message', { message: 'HTML_PREVIEW_FIXTURE_PROOF:[]' });

  const captured = await obs.collect();
  const counts = captured.observability.sessions[0].proofCounts;
  expect(counts.nonProofConsoleCount).toBe(1);
  expect(counts.received).toBe(7);
  expect(counts.accepted).toBe(1);
  expect(counts.rejected).toBe(6);
  expect(counts.overflow).toBe(0);
  expect(counts.rejectedByReason).toEqual({
    too_long: 1,
    cap_reached: 0,
    invalid_json: 1,
    non_object: 2,
    schema_mismatch: 2,
  });
  expect(counts.accepted + counts.rejected).toBe(counts.received);
  expect(Object.values(counts.rejectedByReason).reduce((a, b) => a + b, 0)).toBe(counts.rejected);
  // Original fixture-proof oracle remains satisfied by the valid proof row.
  expect(htmlPreviewFixtureEvidenceFailures(captured.fixtureProof)).toEqual([]);
});

it('enforces all observability caps and saturation bounds without altering original proof collection', async () => {
  const obs = await setupObservability();

  // 1) Stored proof cap (256) triggers cap_reached on 257th message, events capped at 32.
  const s1 = new FakeSession();
  obs.setRole('hostile');
  await obs.configureSession(s1);
  const wc1 = makeFakeWebContents(s1, 'webview');
  obs.app.emit('web-contents-created', {}, wc1);
  for (let i = 0; i < 257; i++) wc1.emit('console-message', { message: VALID_INERT_PROOF });

  // 2) Counter saturation (1024) still allows the 1101st valid proof into fixtureProof.
  const s2 = new FakeSession();
  await obs.configureSession(s2);
  const wc2 = makeFakeWebContents(s2, 'webview');
  obs.app.emit('web-contents-created', {}, wc2);
  const oversized = `HTML_PREVIEW_FIXTURE_PROOF:${'z'.repeat(1025)}`;
  for (let i = 0; i < 1100; i++) wc2.emit('console-message', { message: oversized });
  wc2.emit('console-message', { message: VALID_INERT_PROOF });

  // 3) Unmatched webContents events capped at 32.
  for (let i = 0; i < 35; i++) {
    obs.app.emit('web-contents-created', {}, makeFakeWebContents(new FakeSession(), 'webview'));
  }

  // 4) Sessions in observability capped at 32 while full sessions/fixtureProof arrays remain intact.
  for (let i = 0; i < 32; i++) {
    const extra = new FakeSession();
    await obs.configureSession(extra);
  }

  const captured = await obs.collect();
  const report = captured.observability;

  expect(captured.fixtureProof[0]).toHaveLength(256);
  expect(report.sessions[0].proofCounts.accepted).toBe(256);
  expect(report.sessions[0].proofCounts.rejectedByReason.cap_reached).toBe(1);
  expect(report.sessions[0].events).toHaveLength(HTML_PREVIEW_OBSERVABILITY_CAPS.maxEventsPerSession);
  expect(report.sessions[0].eventsTruncated).toBeGreaterThan(0);

  expect(report.sessions[1].proofCounts.received).toBe(HTML_PREVIEW_OBSERVABILITY_CAPS.maxCounter);
  expect(report.sessions[1].proofCounts.rejected).toBe(HTML_PREVIEW_OBSERVABILITY_CAPS.maxCounter);
  expect(report.sessions[1].proofCounts.accepted).toBe(0);
  expect(report.sessions[1].proofCounts.overflow).toBe(77);
  expect(captured.fixtureProof[1]).toHaveLength(1);
  expect(htmlPreviewFixtureEvidenceFailures([captured.fixtureProof[1]])).toEqual([]);

  expect(report.unmatchedWebContentsCreated).toBe(35);
  expect(report.unmatchedWebContentsEvents).toHaveLength(HTML_PREVIEW_OBSERVABILITY_CAPS.maxUnmatchedWebContents);
  expect(report.unmatchedWebContentsTruncated).toBe(3);

  expect(captured.sessions).toHaveLength(34);
  expect(captured.fixtureProof).toHaveLength(34);
  expect(report.sessions).toHaveLength(HTML_PREVIEW_OBSERVABILITY_CAPS.maxSessions);
  expect(report.sessionsTruncated).toBe(2);
});

it('never leaks raw messages, HTML, URLs, paths, identifiers, or tokens into observability output', async () => {
  const obs = await setupObservability();
  const canaries = [
    'CANARY_SECRET_TOKEN_9F2A',
    'file:///private/user/secret.html',
    '<html>canary-body</html>',
    'https://canary.invalid/path?token=xyz',
  ];
  const s1 = new FakeSession();
  obs.setRole(canaries[0] as HtmlPreviewFixtureRole);
  await obs.configureSession(s1, `sandbox allow-scripts; report-uri ${canaries[3]}`);
  const wc = makeFakeWebContents(s1, 'webview');
  obs.app.emit('web-contents-created', {}, wc);
  await obs.document(s1, `secret=${encodeURIComponent(canaries[0])}`);
  wc.emit('console-message', { message: `non-proof ${canaries[1]} ${canaries[2]}` });
  wc.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:${canaries[2]}` });
  wc.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:{"note":"${canaries[0]}"}` });
  wc.emit('console-message', { message: `HTML_PREVIEW_FIXTURE_PROOF:${canaries[3]}${'a'.repeat(1025)}` });

  const captured = await obs.collect();
  const serialized = JSON.stringify(captured.observability);
  for (const canary of canaries) {
    expect(serialized).not.toContain(canary);
  }
  const walk = (value: unknown): void => {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      expect(ALLOWED_OBSERVABILITY_ENUMS.has(value)).toBe(true);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (typeof value === 'object') {
      for (const child of Object.values(value as Record<string, unknown>)) walk(child);
    }
  };
  walk(captured.observability);
});
