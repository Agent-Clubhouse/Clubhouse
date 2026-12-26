import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import { setSatelliteHost } from './annex-client-address';
import { candidatesFor, connect, connectToSatellite, ownListenerPorts, resetReconnect } from './annex-client-connect';
import { newSatellite, satellites, type SatelliteState } from './annex-client-satellites';
import { abortControllerReads, broadcastSatellitesChanged } from './annex-client-streams';
import { commitVerifiedRoute, getPeer, listPeers, setTypedHost } from './annex-peers';
import { createPinnedTlsClientOptions, verifyPinnedEndpoint } from './annex-tls';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getOrCreateIdentity: () => ({ fingerprint: 'local' }) }));
vi.mock('./annex-tls', () => ({
  PIN_MISMATCH_CODE: 'ERR_ANNEX_PIN_MISMATCH',
  createPinnedTlsClientOptions: vi.fn(), verifyPinnedEndpoint: vi.fn(),
}));
vi.mock('./annex-peers', async (original) => ({
  ...await original<typeof import('./annex-peers')>(),
  getPeer: vi.fn(), listPeers: vi.fn(), commitVerifiedRoute: vi.fn(), setTypedHost: vi.fn(),
}));
vi.mock('./annex-client-streams', () => ({
  abortControllerReads: vi.fn(), broadcastSatellitesChanged: vi.fn(), NEEDS_PAIRING_MESSAGE: 'Pair again',
}));
vi.mock('./annex-client-connect', async (original) => ({
  ...await original<typeof import('./annex-client-connect')>(),
  ownListenerPorts: vi.fn(), connect: vi.fn(), connectToSatellite: vi.fn(), candidatesFor: vi.fn(), resetReconnect: vi.fn(),
}));
const settings = vi.hoisted(() => ({ enableClient: true }));
vi.mock('./annex-settings', () => ({ getSettings: () => settings }));

const id = 'peer-fingerprint';
let peer: AnnexPeer;
function attach(state: SatelliteState = 'disconnected') {
  const sat = newSatellite(peer, state);
  satellites.set(id, sat);
  return sat;
}

beforeEach(() => {
  settings.enableClient = true;
  peer = {
    fingerprint: id, publicKey: 'public', role: 'satellite', alias: 'Studio', icon: 'computer', color: 'red',
    pairedAt: '2026-01-01', lastSeen: '2026-01-02', tlsCertificateFingerprint: 'pin', tlsCertificatePem: 'pem',
    typedHost: 'old.local:1234', mainPort: 9443,
  };
  vi.mocked(getPeer).mockReturnValue(peer);
  vi.mocked(listPeers).mockReturnValue([peer]);
  vi.mocked(commitVerifiedRoute).mockReturnValue(true);
  vi.mocked(ownListenerPorts).mockReturnValue({ mainPort: 443, pairingPort: 444 });
  vi.mocked(createPinnedTlsClientOptions).mockReturnValue({ ca: 'pinned CA' });
  vi.mocked(verifyPinnedEndpoint).mockResolvedValue(undefined);
  vi.mocked(candidatesFor).mockReturnValue([]);
});
afterEach(() => { satellites.clear(); });

function expectUnchanged() {
  expect(setTypedHost).not.toHaveBeenCalled();
  expect(commitVerifiedRoute).not.toHaveBeenCalled();
  expect(abortControllerReads).not.toHaveBeenCalled();
  expect(broadcastSatellitesChanged).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  expect(connectToSatellite).not.toHaveBeenCalled();
}

describe('setSatelliteHost', () => {
  it('allows an unpinned peer to clear its address but refuses a replacement', async () => {
    peer.tlsCertificatePem = undefined;
    expect(await setSatelliteHost(id, 'studio')).toEqual({ ok: false, error: expect.stringContaining('Pair with Studio') });
    expectUnchanged();
    expect(await setSatelliteHost(id, '  ')).toEqual({ ok: true });
    expect(setTypedHost).toHaveBeenCalledWith(id, undefined);
    expect(abortControllerReads).toHaveBeenCalledWith(id);
    expect(broadcastSatellitesChanged).toHaveBeenCalledOnce();
    expect(verifyPinnedEndpoint).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', () => vi.mocked(getPeer).mockReturnValue(undefined), 'studio', /isn't one/],
    ['controller', () => { peer.role = 'controller'; }, 'studio', /isn't one/],
    ['URL', () => {}, 'https://studio', /Type a name/],
    ['missing port', () => { peer.mainPort = undefined; }, 'studio', /add its port/],
    ['pending network', () => { peer.networkPending = true; }, 'studio', /Pair with Studio/],
    ['missing pin', () => { peer.tlsCertificateFingerprint = undefined; peer.alias = ''; }, 'studio', /Pair with that computer/],
    ['pairing halt', () => attach().link.haltFor('pairing'), 'studio', /Pair with Studio/],
    ['own listener', () => { peer.alias = ''; }, 'localhost:443', /443 .*own Annex port.*that computer/],
    ['other forward', () => vi.mocked(listPeers).mockReturnValue([peer, {
      ...peer, fingerprint: 'other', alias: '', typedHost: '127.0.0.1:8000',
    }]), '[::1]:8000', /8000 .*already saved for another computer/],
  ] as const)('refuses %s before probing', async (_reason, prepare, address, message) => {
    prepare();
    expect(await setSatelliteHost(id, address)).toEqual({ ok: false, error: expect.stringMatching(message) });
    expect(verifyPinnedEndpoint).not.toHaveBeenCalled();
    expectUnchanged();
  });

  it.each([
    ['  [FD00::1]:7000 ', 'fd00::1', 7000, '[fd00::1]:7000'],
    ['STUDIO.local', 'studio.local', 8443, 'studio.local:8443'],
    ['constructor', 'constructor', 9443, 'constructor:9443'], // Ignore inherited port-map keys.
  ] as const)('pins and saves the checked endpoint for %s', async (input, host, port, saved) => {
    peer.hostPorts = { 'studio.local': 8443, 'fd00::1': 8444 };
    const saving = setSatelliteHost(id, input);
    expect(getPeer).toHaveBeenCalledWith(id);
    // While verification is pending, a new announcement changes both defaults.
    peer.mainPort = 9555;
    peer.hostPorts[host] = 9556;
    expect(await saving).toEqual({ ok: true });
    expect(createPinnedTlsClientOptions).toHaveBeenCalledWith({ fingerprint: 'local' }, { certPem: 'pem', fingerprint: 'pin' });
    expect(verifyPinnedEndpoint).toHaveBeenCalledWith(host, port, { ca: 'pinned CA' }, 5000);
    expect(commitVerifiedRoute).toHaveBeenCalledWith(id, expect.objectContaining({ fingerprint: id }), saved, host);
    expect(commitVerifiedRoute).toHaveBeenCalledBefore(vi.mocked(abortControllerReads));
    expect(abortControllerReads).toHaveBeenCalledWith(id);
    expect(connect).toHaveBeenCalledWith(id);
    expect(broadcastSatellitesChanged).toHaveBeenCalledOnce();
  });

  it('uses the live port when none is saved, even with the client disabled', async () => {
    peer.mainPort = undefined;
    settings.enableClient = false;
    attach().mainPort = 9090;
    expect(await setSatelliteHost(id, 'studio')).toEqual({ ok: true });
    expect(commitVerifiedRoute).toHaveBeenCalledWith(id, expect.anything(), 'studio:9090', 'studio');
    expect(broadcastSatellitesChanged).toHaveBeenCalledOnce();
    expect(candidatesFor).not.toHaveBeenCalled();
  });

  it.each([
    ['ERR_ANNEX_PIN_MISMATCH', '', /isn't that computer.*different certificate/],
    ['SELF_SIGNED_CERT_IN_CHAIN', 'Studio', /isn't Studio.*different certificate/],
    ['ECONNREFUSED', 'Studio', /Studio isn't accepting.*local forward/],
    [null, 'Studio', /Couldn't connect to Studio/],
  ] as const)('keeps the old route and stop after %s', async (code, alias, message) => {
    peer.alias = alias;
    const sat = attach();
    sat.link.haltFor('mismatch');
    vi.mocked(verifyPinnedEndpoint).mockRejectedValue(code === null ? null : { code });
    expect(await setSatelliteHost(id, 'localhost:8000')).toEqual({ ok: false, error: expect.stringMatching(message) });
    expect(sat.link.halt).toBe('mismatch');
    expectUnchanged();
  });

  it('holds the original trust snapshot across the probe and stops when commit refuses it', async () => {
    peer.alias = '';
    vi.mocked(commitVerifiedRoute).mockReturnValue(false);
    const saving = setSatelliteHost(id, 'studio');
    expectUnchanged();
    peer.tlsCertificateFingerprint = 'replacement';
    expect(await saving).toEqual({ ok: false, error: expect.stringContaining('That computer changed') });
    expect(commitVerifiedRoute).toHaveBeenCalledExactlyOnceWith(id,
      expect.objectContaining({ tlsCertificateFingerprint: 'pin' }), 'studio:9443', 'studio');
    expect(abortControllerReads).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(broadcastSatellitesChanged).not.toHaveBeenCalled();
  });

  it('clears a mismatch and prefers the typed route to discovery for the next try', async () => {
    const sat = attach();
    sat.link.haltFor('mismatch');
    sat.mismatches = 2;
    sat.ownListenerHits = 1;
    vi.mocked(candidatesFor).mockReturnValue([
      { source: 'discovered', host: 'lan', port: 8000 }, { source: 'typed', host: 'studio', port: 9443 },
    ]);
    expect(await setSatelliteHost(id, 'studio')).toEqual({ ok: true });
    expect(sat.link.halt).toBeNull();
    expect(sat).toMatchObject({ host: 'studio', mainPort: 9443, mismatches: 0, ownListenerHits: 0 });
    expect(resetReconnect).toHaveBeenCalledWith(sat);
    expect(connectToSatellite).toHaveBeenCalledWith(sat);
    expect(broadcastSatellitesChanged).toHaveBeenCalledOnce();
  });

  it('reuses its own forward and falls back to the first route when discovery already lists it', async () => {
    peer.typedHost = 'localhost:8000';
    const sat = attach('discovering');
    sat.candidateIndex = 4;
    vi.mocked(candidatesFor).mockReturnValue([{ source: 'discovered', host: 'localhost', port: 8000 }]);
    expect(await setSatelliteHost(id, 'localhost:8000')).toEqual({ ok: true });
    expect(sat).toMatchObject({ candidateIndex: 0, host: 'localhost', mainPort: 8000 });
    expect(connectToSatellite).toHaveBeenCalledWith(sat);
  });

  it('checks the current satellite again if a pairing stop arrived during verification', async () => {
    attach();
    const saving = setSatelliteHost(id, 'studio');
    const current = attach();
    current.link.haltFor('pairing');
    expect(await saving).toEqual({ ok: true });
    expect(current.link.halt).toBe('pairing');
    expect(resetReconnect).not.toHaveBeenCalled();
    expect(connectToSatellite).not.toHaveBeenCalled();
  });

  it('does not dial an incomplete candidate', async () => {
    const sat = attach();
    sat.mainPort = 9000;
    await setSatelliteHost(id, 'studio');
    expect(resetReconnect).toHaveBeenCalledWith(sat);
    expect(connectToSatellite).not.toHaveBeenCalled();
  });

  it('does not interrupt a connected satellite', async () => {
    attach('connected');
    await setSatelliteHost(id, 'studio');
    expect(resetReconnect).not.toHaveBeenCalled();
    expect(connectToSatellite).not.toHaveBeenCalled();
  });
});
