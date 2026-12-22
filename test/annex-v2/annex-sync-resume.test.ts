import { on, once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { generateTestIdentity } from '../../e2e/annex-v2/tls-test-utils';
import { suiteTls } from '../../src/main/services/__fixtures__/annex-server-parent-mocks';
import { createAnnexServerTestHarness, TEST_CONTROLLER } from '../../src/main/services/__fixtures__/annex-server-harness';
import * as annexServer from '../../src/main/services/annex-server';
import * as annexSettings from '../../src/main/services/annex-settings';
import * as annexTls from '../../src/main/services/annex-tls';
import * as peers from '../../src/main/services/annex-peers';
import * as replay from '../../src/main/services/annex-event-replay';
import { freshSavedPairing } from '../../src/main/services/annex-pairing-incarnation';

const { suiteCredentials, startAndPair } = createAnnexServerTestHarness({ annexServer, annexSettings, annexTls });
suiteTls.credentials = suiteCredentials;

async function receive(messages: ReturnType<typeof on>): Promise<Record<string, unknown>> {
  const { value } = await messages.next();
  return JSON.parse((value[0] as RawData).toString()) as Record<string, unknown>;
}

it('resumes a leased session over a new pinned TLS WebSocket', async () => {
  const tls = await vi.importActual<typeof annexTls>('../../src/main/services/annex-tls');
  const phone = generateTestIdentity();
  const peer = freshSavedPairing({
    ...TEST_CONTROLLER, kind: 'phone', fingerprint: phone.fingerprint, publicKey: phone.ed25519PublicKeyBase64,
    tlsCertificateFingerprint: new X509Certificate(phone.certPem).fingerprint256,
  });
  vi.mocked(peers.getPeer).mockImplementation(fp => fp === peer.fingerprint ? peer : undefined);
  vi.mocked(annexTls.extractPeerFingerprint).mockImplementation(tls.extractPeerFingerprint);
  vi.mocked(annexTls.extractPeerCertificateFingerprint).mockImplementation(tls.extractPeerCertificateFingerprint);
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
    annexServer.stop();
  }
});
