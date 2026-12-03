/** Real loopback proxy events; fake only Electron's session container, never launch Electron. */
import { afterEach, expect, it } from 'vitest';
import { EventEmitter } from 'events';
import * as http from 'http';
import * as net from 'net';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HtmlPreviewProxy } from '../src/main/services/html-preview-network';
import { installHtmlPreviewEvidence, collectHtmlPreviewEvidence, htmlPreviewSessionEvidenceFailures } from '../e2e/html-preview-session-evidence';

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
