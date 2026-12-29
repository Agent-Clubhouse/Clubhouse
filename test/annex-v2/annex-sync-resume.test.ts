import { on, once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import { connect } from 'node:tls';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { generateTestIdentity } from '../../e2e/annex-v2/tls-test-utils';
import { suiteTls } from '../../src/main/services/__fixtures__/annex-server-parent-mocks';
import { createAnnexServerTestHarness, TEST_CONTROLLER } from '../../src/main/services/__fixtures__/annex-server-harness';
import * as annexServer from '../../src/main/services/annex-server';
import * as annexSettings from '../../src/main/services/annex-settings';
import * as annexTls from '../../src/main/services/annex-tls';
import * as groupProjects from '../../src/main/services/group-project-registry';
import * as pluginManifestRegistry from '../../src/main/services/plugin-manifest-registry';
import * as themeService from '../../src/main/services/theme-service';
import * as peers from '../../src/main/services/annex-peers';
import * as replay from '../../src/main/services/annex-event-replay';
import { freshSavedPairing } from '../../src/main/services/annex-pairing-incarnation';

const { suiteCredentials, startAndPair } = createAnnexServerTestHarness({ annexServer, annexSettings, annexTls });
suiteTls.credentials = suiteCredentials;

// Startup can fail after only one listener binds, before any socket exists.
afterEach(() => annexServer.stop());

async function receive(messages: ReturnType<typeof on>): Promise<Record<string, unknown>> {
  const { value } = await messages.next();
  return JSON.parse((value[0] as RawData).toString()) as Record<string, unknown>;
}

/** A paired phone, told by the certificate it really connects with. */
async function pairPhone() {
  const tls = await vi.importActual<typeof annexTls>('../../src/main/services/annex-tls');
  const phone = generateTestIdentity();
  const peer = freshSavedPairing({
    ...TEST_CONTROLLER, kind: 'phone', fingerprint: phone.fingerprint, publicKey: phone.ed25519PublicKeyBase64,
    tlsCertificateFingerprint: new X509Certificate(phone.certPem).fingerprint256,
  });
  vi.mocked(peers.getPeer).mockImplementation(fp => fp === peer.fingerprint ? peer : undefined);
  vi.mocked(annexTls.extractPeerFingerprint).mockImplementation(tls.extractPeerFingerprint);
  vi.mocked(annexTls.extractPeerCertificateFingerprint).mockImplementation(tls.extractPeerCertificateFingerprint);
  return phone;
}

it('sends a cold snapshot in two tiers over a pinned TLS WebSocket', async () => {
  const phone = await pairPhone();
  // mockReset clears these shared fixture defaults before every test.
  vi.mocked(groupProjects.groupProjectRegistry.list).mockResolvedValue([]);
  vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
  vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' });
  const { port } = await startAndPair();
  const tlsOptions = {
    cert: phone.certPem, key: phone.keyPem, ca: suiteCredentials().cert,
    servername: 'annex-server-test', handshakeTimeout: 2000,
  };
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws?client=mobile&progressive=1&streamScope=1`, tlsOptions);
  const messages = on(ws, 'message');
  try {
    const first = await receive(messages);
    expect(first).toMatchObject({ type: 'snapshot:tier1', payload: { tier: 1, epoch: annexServer._testing.mobileEpoch() } });
    // Tier 1 is its baseline, so its stream scope doesn't wait for Tier 2.
    const between: unknown[] = [];
    let second = await receive(messages);
    while (second.type !== 'snapshot:tier2') { between.push(second.type); second = await receive(messages); }
    expect(between).toContain('annex:stream-scope');
    const { snapshotId, lastSeq } = first.payload as { snapshotId: string; lastSeq: number };
    expect(second).toMatchObject({ payload: { tier: 2, snapshotId, lastSeq } });
  } finally {
    ws.terminate();
  }
});

it('refuses a removed phone that resumes its TLS session', async () => {
  const phone = await pairPhone();
  const { port } = await startAndPair();
  /** Opens the socket's request on a TLS connection, resuming `session` if there is one. */
  const upgrade = async (session?: Buffer) => {
    const peer = connect({ host: '127.0.0.1', port, cert: phone.certPem, key: phone.keyPem, ca: suiteCredentials().cert, servername: 'annex-server-test', session });
    peer.on('error', () => {});
    let ticket: Buffer | undefined, reply = '';
    peer.on('session', (next) => { ticket = next; });
    await once(peer, 'secureConnect');
    const result = { protocol: peer.getProtocol(), resumed: peer.isSessionReused() };
    peer.write('GET /ws?client=mobile HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    await new Promise<void>((resolve) => {
      peer.on('data', (data) => { reply += data.toString('latin1'); if (reply.includes('\r\n')) resolve(); });
      peer.on('close', () => resolve());
    });
    peer.destroy();
    return { ...result, ticket, status: /^HTTP\/1\.1 (\d+)/.exec(reply)?.[1] };
  };
  const first = await upgrade();
  expect(first).toMatchObject({ protocol: 'TLSv1.3', resumed: false, status: '101', ticket: expect.any(Buffer) });
  expect(await upgrade(first.ticket)).toMatchObject({ resumed: true, status: '101' });
  vi.mocked(peers.getPeer).mockReturnValue(undefined);
  // The ticket still saves the handshake. It doesn't stand in for the pairing.
  const removed = await upgrade(first.ticket);
  expect(removed.resumed).toBe(true);
  expect(removed.status).toBe('401');
});

it('resumes a leased session over a new pinned TLS WebSocket', async () => {
  const phone = await pairPhone();
  const { port } = await startAndPair();
  const epoch = annexServer._testing.mobileEpoch();
  const since = replay.getLastSeq();
  const sessionId = 'go-session:tls';
  const open = (cursor: number) => {
    const query = new URLSearchParams({ client: 'mobile', sessionId, epoch, sinceSeq: String(cursor), streamScope: '1' });
    const tlsOptions = {
      cert: phone.certPem, key: phone.keyPem, ca: suiteCredentials().cert,
      servername: 'annex-server-test', handshakeTimeout: 2000,
    };
    return new WebSocket(`wss://127.0.0.1:${port}/ws?${query}`, tlsOptions);
  };
  const first = open(since);
  const firstMessages = on(first, 'message');
  let second: WebSocket | undefined;
  try {
    expect(await receive(firstMessages)).toMatchObject({ type: 'resume:ok', payload: { epoch, sessionId, reattachedLease: false } });
    expect(await receive(firstMessages)).toMatchObject({ type: 'replay:start', fromSeq: since, toSeq: since, count: 0 });
    expect(await receive(firstMessages)).toEqual({ type: 'replay:end', epoch, lastSeq: since });
    const firstScope = await receive(firstMessages);
    expect(firstScope).toMatchObject({ type: 'annex:stream-scope', payload: { version: 1, token: expect.any(String) } });
    first.send(JSON.stringify({ type: 'client:backgrounding', payload: { sessionId, leaseMs: 10_000 } }));
    expect(await receive(firstMessages)).toMatchObject({ type: 'lease:ack', payload: { sessionId, lastSeq: since } });
    const closed = once(first, 'close');
    first.terminate();
    await closed;

    const last = replay.pushEvent('agent:status', { agentId: 'lease-agent', status: 'running' });
    second = open(since);
    const secondMessages = on(second, 'message');
    expect(await receive(secondMessages)).toMatchObject({ type: 'resume:ok', payload: { sessionId, reattachedLease: true } });
    expect(await receive(secondMessages)).toMatchObject({ type: 'replay:start', fromSeq: last, toSeq: last, count: 1 });
    expect(await receive(secondMessages)).toMatchObject({ type: 'agent:status', seq: last, replayed: true });
    expect(await receive(secondMessages)).toEqual({ type: 'replay:end', epoch, lastSeq: last });
    const secondScope = await receive(secondMessages);
    expect(secondScope).toMatchObject({ type: 'annex:stream-scope', payload: { version: 1, token: expect.any(String) } });
    expect(secondScope.payload).not.toEqual(firstScope.payload);
    expect(annexServer._testing.sessionPauseOwner).toBe(phone.fingerprint);
  } finally {
    first.terminate();
    second?.terminate();
  }
});
