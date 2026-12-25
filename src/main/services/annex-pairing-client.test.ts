import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pairingCalls, type PairingClient } from './annex-pairing-client';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import { buildPairingUrl } from './annex-pairing-url';
import type { AnnexPeer } from '../../shared/types';

const io = vi.hoisted(() => ({
  probe: vi.fn(), pinTls: vi.fn(), post: vi.fn(), save: vi.fn<(peer: AnnexPeer) => void>(),
  stored: vi.fn(), peers: vi.fn(), renewed: vi.fn(), enabled: vi.fn(), refuses: vi.fn(),
  own: vi.fn(), joiner: vi.fn(), adopt: vi.fn(), joined: vi.fn(), log: vi.fn(),
}));
vi.mock('./annex-tls', async (original) => ({
  ...await original<typeof import('./annex-tls')>(),
  probePeerCertificate: io.probe, createPinnedTlsClientOptions: io.pinTls, signCertBinding: () => 'binding',
}));
vi.mock('./annex-identity', () => ({
  getOrCreateIdentity: () => local,
  computeFingerprint: (key: string) => key === 'remote-key' ? remote : key === 'local-key' ? local.fingerprint.toLowerCase() : other,
}));
vi.mock('./annex-peers', () => ({
  getPeer: io.stored, listPeers: io.peers, addPeer: io.save,
  withSavedRoutes: (_previous: unknown, next: AnnexPeer) => next,
}));
vi.mock('./annex-request', () => ({ pinnedPost: io.post }));
vi.mock('./annex-client-info', () => ({ localAnnexClientInfo: () => ({ app: 'Desktop', protocol: 1 }) }));
vi.mock('./annex-pairing-renewal', () => ({ notePairingRenewed: io.renewed }));
vi.mock('./annex-settings', () => ({ getSettings: () => settings, networkEnabled: io.enabled }));
vi.mock('./annex-network-membership', () => ({
  refusesNewMember: io.refuses, ownPairing: io.own, adoptOwnPairing: io.adopt, noteLocalJoin: io.joined,
  readPairing: (value: unknown) => value, pairingForJoiner: io.joiner,
}));
vi.mock('./log-service', () => ({ appLog: io.log }));
vi.mock('../telemetry/annex-telemetry', () => ({ pairFlow: (run: () => unknown) => run() }));

const identity = (byte: string) => Array(16).fill(byte).join(':');
const local = { fingerprint: identity('AA'), publicKey: 'local-key' };
const settings = { alias: 'Here', icon: 'star', color: 'blue' };
const remote = identity('bc');
const other = identity('de');
const cert = { fingerprint: 'fa'.repeat(32), certPem: 'remote-pem' };
const pin = '012345';
const seen = { alias: 'Studio', host: 'studio.local', mainPort: 7443, pairingPort: 7001 };
const server = {
  fingerprint: remote.toUpperCase(), publicKey: 'remote-key', tlsCertificateFingerprint: cert.fingerprint,
  alias: 'Studio', icon: 'moon', color: 'red',
};
const link = (hosts = [seen.host], fingerprint = remote) => buildPairingUrl({
  hosts, fingerprint, port: seen.mainPort, name: seen.alias, certFingerprint: cert.fingerprint, pin,
})!;
const reply = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) });
function setup() {
  const client = {
    discovered: vi.fn<PairingClient['discovered']>().mockReturnValue(seen),
    known: vi.fn<PairingClient['known']>(), connectPaired: vi.fn(),
  };
  return { client, ...pairingCalls(client) };
}

beforeEach(() => {
  io.probe.mockResolvedValue(cert);
  io.pinTls.mockReturnValue({ ca: cert.certPem });
  io.post.mockResolvedValue(reply(server));
  io.peers.mockReturnValue([]);
  io.enabled.mockReturnValue(false);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('confirming a discovered certificate', () => {
  it('pins the original probe even if discovery changes and consumes it on successful pairing', async () => {
    const calls = setup();
    await expect(calls.pairWithService(remote, pin)).resolves.toMatchObject({ success: false, error: expect.stringMatching(/certificate code/) });
    expect(io.post).not.toHaveBeenCalled();
    await expect(calls.probeService(remote)).resolves.toEqual({ success: true, certFingerprint: cert.fingerprint });
    calls.client.discovered.mockReturnValue({ ...seen, host: 'changed', mainPort: 9999 });
    await expect(calls.pairWithService(remote, pin)).resolves.toEqual({ success: true, fingerprint: remote, alias: 'Studio' });
    expect(io.probe).toHaveBeenCalledExactlyOnceWith('studio.local', 7443);
    expect(io.pinTls).toHaveBeenCalledWith(local, cert);
    expect(io.post).toHaveBeenCalledWith('studio.local', 7443, '/pair', { ca: cert.certPem }, expect.any(String),
      { 'x-clubhouse-client': 'app=Desktop; protocol=1' }, 10_000, expect.any(String));
    expect(JSON.parse(io.post.mock.calls[0][4])).toEqual({ pin, publicKey: local.publicKey, ...settings, certBinding: 'binding' });
    const saved = io.save.mock.calls[0][0];
    expect(saved).toMatchObject({
      fingerprint: remote, publicKey: 'remote-key', alias: 'Studio', icon: 'moon', color: 'red', role: 'satellite',
      tlsCertificatePem: cert.certPem, tlsCertificateFingerprint: cert.fingerprint, privateHosts: ['studio.local'],
    });
    expect(savedPairingIncarnation(saved)).toBeDefined();
    expect(io.renewed).toHaveBeenCalledWith(remote);
    expect(calls.client.connectPaired).toHaveBeenCalledWith({ ...seen, fingerprint: remote, icon: 'moon', color: 'red' });
    expect(io.save).toHaveBeenCalledBefore(io.renewed);
    expect(io.renewed).toHaveBeenCalledBefore(calls.client.connectPaired);
    await expect(calls.pairWithService(remote, pin)).resolves.toMatchObject({ success: false });
    expect(io.post).toHaveBeenCalledTimes(1);
  });

  it('allows a retry after an incorrect PIN for a known peer without discarding the probe', async () => {
    const calls = setup();
    calls.client.discovered.mockReturnValue(undefined);
    calls.client.known.mockReturnValue(seen);
    io.post.mockResolvedValueOnce(reply({ error: 'invalid_pin' }, 403));
    await calls.probeService(remote);
    await expect(calls.pairWithService(remote, '000000')).resolves.toMatchObject({ success: false });
    await expect(calls.pairWithService(remote, pin)).resolves.toMatchObject({ success: true });
    expect(calls.client.connectPaired).toHaveBeenCalledWith(expect.objectContaining({ pairingPort: seen.pairingPort }));
    expect(io.probe).toHaveBeenCalledTimes(1);
  });

  it('uses a known address when offline and forgets every pending confirmation', async () => {
    const calls = setup();
    calls.client.discovered.mockReturnValue(undefined);
    await expect(calls.probeService(remote)).resolves.toMatchObject({ error: expect.stringMatching(/not found/) });
    calls.client.known.mockReturnValue({ ...seen, host: '' });
    await expect(calls.probeService(remote)).resolves.toMatchObject({ error: expect.stringMatching(/pairing link/) });
    expect(io.probe).not.toHaveBeenCalled();
    calls.client.known.mockReturnValue({ ...seen, mainPort: 0 });
    await expect(calls.probeService(remote)).resolves.toMatchObject({ success: false, error: expect.stringMatching(/pairing link/) });
    expect(io.probe).not.toHaveBeenCalled();
    calls.client.known.mockReturnValue(seen);
    await expect(calls.probeService(remote)).resolves.toMatchObject({ success: true });
    await calls.probeService(other);
    calls.forgetProbed();
    for (const id of [remote, other]) await expect(calls.pairWithService(id, pin)).resolves.toMatchObject({ success: false });
    expect(io.post).not.toHaveBeenCalled();
  });
});

describe('pairing links and manual endpoints', () => {
  it('rejects invalid inputs without making a network request', async () => {
    const calls = setup();
    await expect(calls.pairWithLink('https://studio')).resolves.toMatchObject({ error: expect.stringMatching(/pairing link/) });
    await expect(calls.pairWithLink(link(), 'https://studio')).resolves.toMatchObject({ error: expect.stringMatching(/host name/) });
    await expect(calls.pairWithEndpoint('studio', pin, cert.fingerprint)).resolves.toMatchObject({ error: expect.stringMatching(/TLS port/) });
    await expect(calls.pairWithEndpoint('studio:443', pin, '1234')).resolves.toMatchObject({ error: expect.stringMatching(/full certificate/) });
    await expect(calls.pairWithEndpoint('studio:443', '12345x', cert.fingerprint)).resolves.toMatchObject({ error: expect.stringMatching(/six-digit/) });
    expect(io.probe).not.toHaveBeenCalled();
    expect(io.post).not.toHaveBeenCalled();
  });

  it('tries unreachable and mismatched hosts but sends the PIN only to the first matching certificate', async () => {
    io.probe.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...cert, fingerprint: '11'.repeat(32) });
    const hosts = ['offline', 'wrong', 'right', 'spare'];
    await expect(setup().pairWithLink(link(hosts), '  ')).resolves.toMatchObject({ success: true });
    expect(io.probe.mock.calls).toEqual([['offline', 7443], ['wrong', 7443], ['right', 7443]]);
    expect(io.post).toHaveBeenCalledTimes(1);
    expect(io.post.mock.calls[0].slice(0, 2)).toEqual(['right', 7443]);
    expect(io.save.mock.calls[0][0]).not.toHaveProperty('privateHosts');
    expect(JSON.stringify(io.log.mock.calls)).not.toContain(pin);
  });

  it('keeps overrides private, shares only non-loopback link routes at the advertised port', async () => {
    const calls = setup();
    await calls.pairWithLink(link(['Studio.Local', '127.0.0.1']), 'Tunnel:9443');
    expect(io.probe).toHaveBeenCalledExactlyOnceWith('tunnel', 9443);
    expect(io.save.mock.calls[0][0]).toMatchObject({
      knownHosts: ['tunnel', 'Studio.Local', '127.0.0.1'], privateHosts: ['tunnel'], mainPort: 7443,
      hostPorts: { tunnel: 9443, 'studio.local': 7443, '127.0.0.1': 7443 },
    });
    expect(io.save.mock.calls[0][0].sharedEndpoints).toEqual({ 'studio.local': 7443 });
    expect(calls.client.connectPaired).toHaveBeenCalledWith(expect.objectContaining({ host: 'tunnel', mainPort: 9443, pairingPort: 0 }));
  });

  it('withholds credentials on an endpoint mismatch or a link to this computer', async () => {
    const calls = setup();
    await expect(calls.pairWithEndpoint('studio:443', pin, '00'.repeat(32))).resolves.toMatchObject({ error: expect.stringMatching(/not sent/) });
    await expect(calls.pairWithLink(link(['studio'], local.fingerprint))).resolves.toMatchObject({ error: expect.stringMatching(/this computer/) });
    expect(io.post).not.toHaveBeenCalled();
  });

  it.each([
    [{ publicKey: 'other-key' }, /identity/],
    [{ publicKey: 'other-key', fingerprint: other }, /identity/],
    [{ tlsCertificateFingerprint: '00'.repeat(32) }, /certificate/],
  ] as const)('saves nothing for an inconsistent answer %j', async (patch, error) => {
    io.post.mockResolvedValue(reply({ ...server, ...patch }));
    const calls = setup();
    await expect(calls.pairWithLink(link())).resolves.toMatchObject({ success: false, error: expect.stringMatching(error) });
    expect(io.save).not.toHaveBeenCalled();
    expect(io.renewed).not.toHaveBeenCalled();
    expect(calls.client.connectPaired).not.toHaveBeenCalled();
  });

  it('matches a saved endpoint by certificate and checks network removal before sending the PIN', async () => {
    io.enabled.mockReturnValue(true);
    io.peers.mockReturnValue([{ fingerprint: other, tlsCertificateFingerprint: '00'.repeat(32) },
      { fingerprint: remote, tlsCertificateFingerprint: cert.fingerprint }]);
    io.refuses.mockReturnValue(true);
    await expect(setup().pairWithEndpoint('studio:443', pin, cert.fingerprint)).resolves.toMatchObject({
      success: false, error: expect.stringContaining('removed'),
    });
    expect(io.refuses).toHaveBeenCalledExactlyOnceWith(remote);
    expect(io.post).not.toHaveBeenCalled();
  });

  it('adopts the local pairing separately from the server pairing when both agree to join', async () => {
    const own = { id: 'old', joinedAt: '2025-01-01T00:00:00Z' };
    const pairing = { ...own, id: 'new' };
    const serverPairing = { ...own, id: 'theirs' };
    const accepted = { id: 'accepted', joinedAt: '2025-12-01T00:00:00Z' };
    io.enabled.mockReturnValue(true);
    io.own.mockReturnValue(own);
    io.joiner.mockReturnValue(accepted);
    io.post.mockResolvedValue(reply({ ...server, network: 1, pairing, serverPairing }));
    await expect(setup().pairWithLink(link())).resolves.toMatchObject({ success: true });
    expect(JSON.parse(io.post.mock.calls[0][4])).toMatchObject({ network: 1, selfPairing: own });
    expect(io.joiner).toHaveBeenCalledWith(remote, serverPairing);
    expect(io.save.mock.calls[0][0]).toMatchObject({
      role: 'member', kind: 'desktop', addedBy: local.fingerprint, pairingId: accepted.id, pairedAt: accepted.joinedAt,
    });
    expect(io.adopt).toHaveBeenCalledWith(pairing);
    expect(io.joined).toHaveBeenCalledWith(remote);
    expect(io.save).toHaveBeenCalledBefore(io.adopt);
  });

  it.each([true, false])('preserves the default port for private routes only with certificate continuity (%s)', async (same) => {
    io.stored.mockReturnValue({ mainPort: 7443, tlsCertificateFingerprint: same ? cert.fingerprint : '00'.repeat(32) });
    io.post.mockResolvedValue(reply({ ...server, network: 1, alias: '', icon: null, color: false, pairing: { id: 'unexpected' } }));
    await expect(setup().pairWithEndpoint('[::1]:9443', pin, 'FA:'.repeat(31) + 'FA')).resolves.toMatchObject({ success: true });
    expect(io.save.mock.calls[0][0]).toMatchObject({
      mainPort: same ? 7443 : 9443, hostPorts: { '::1': 9443 }, privateHosts: ['::1'],
      alias: 'Clubhouse', icon: 'computer', color: 'indigo', role: 'satellite',
    });
    expect(io.refuses).not.toHaveBeenCalled();
    expect(io.adopt).not.toHaveBeenCalled();
    expect(io.joined).not.toHaveBeenCalled();
  });

  it('rejects a manual endpoint that answers with our own identity', async () => {
    io.post.mockResolvedValue(reply({ ...server, ...local }));
    await expect(setup().pairWithEndpoint('studio:443', pin, cert.fingerprint)).resolves.toMatchObject({
      success: false, error: expect.stringMatching(/this computer/),
    });
    expect(io.save).not.toHaveBeenCalled();
  });

  it('reports a connection failure without echoing the upstream text or retrying the PIN', async () => {
    io.post.mockRejectedValue(Object.assign(new Error('private details'), { code: 'ECONNREFUSED' }));
    const result = await setup().pairWithLink(link(['studio', 'spare']));
    expect(result.error).toContain("Studio isn't accepting connections");
    expect(result.error).not.toContain('private details');
    expect(io.post).toHaveBeenCalledOnce();
    expect(io.save).not.toHaveBeenCalled();
  });

  it('rechecks network removal after the answer before saving or joining', async () => {
    io.enabled.mockReturnValue(true);
    io.refuses.mockReturnValueOnce(false).mockReturnValueOnce(true);
    io.post.mockResolvedValue(reply({ ...server, network: 1 }));
    await expect(setup().pairWithLink(link())).resolves.toMatchObject({ error: expect.stringMatching(/nothing was saved here/) });
    expect(io.refuses.mock.calls).toEqual([[remote], [remote]]);
    expect(io.save).not.toHaveBeenCalled();
    expect(io.joined).not.toHaveBeenCalled();
  });

  it.each([
    [403, { error: 'invalid_pin' }, /code doesn't match/],
    [429, { error: 'rate_limited' }, /Too many attempts/],
    [404, {}, /newer version/],
    [404, { message: 'Try later' }, /^Try later$/],
    [503, {}, /HTTP 503/],
  ] as const)('returns the refusal for HTTP %i, without retrying a submitted PIN', async (status, body, error) => {
    io.post.mockResolvedValue(reply(body, status));
    await expect(setup().pairWithLink(link(['studio', 'backup']))).resolves.toMatchObject({ success: false, error: expect.stringMatching(error) });
    expect(io.post).toHaveBeenCalledTimes(1);
    expect(io.save).not.toHaveBeenCalled();
  });
});
