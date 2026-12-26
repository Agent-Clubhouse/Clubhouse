import { describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import {
  AGENT_CALL_MAX_BYTES, AGENT_CALL_VERSION, CLOCK_SKEW_MS, directEpoch, directMember, isNetworkComputer,
  offlineAnswer, outgoingEpoch, pairedPeerLifetimes, peerOf, remoteMachineOf, selfFingerprint,
} from './annex-agent-call-peers';
import type { AgentCallTransport } from './annex-agent-call-state';
import { getIdentity } from './annex-identity';
import { ownPairing } from './annex-network-membership';
import { copySavedPairing, freshSavedPairing } from './annex-pairing-incarnation';
import { listPeers, trustOf } from './annex-peers';

vi.mock('./annex-identity', () => ({ getIdentity: vi.fn() }));
vi.mock('./annex-network-membership', () => ({ ownPairing: vi.fn() }));
vi.mock('./annex-peers', () => ({ listPeers: vi.fn(), trustOf: vi.fn((peer: AnnexPeer) => peer.publicKey) }));

const local = Array(16).fill('ab').join(':');
const remote = Array(16).fill('cd').join(':');
const desktop: AnnexPeer = {
  fingerprint: remote.toUpperCase(), alias: 'Studio', publicKey: 'key', role: 'member', kind: 'desktop',
  pairingId: 'theirs', pairedAt: '2026-01-01', lastSeen: '2026-01-02', color: 'blue', icon: 'computer',
};

describe('agent call routing', () => {
  it('uses the v1 wire limits', () => {
    expect(AGENT_CALL_VERSION).toBe(1);
    expect(CLOCK_SKEW_MS).toBe(300_000);
    expect(AGENT_CALL_MAX_BYTES).toBe(524_288);
  });

  it('only routes well-formed addresses naming another machine remotely', () => {
    vi.mocked(getIdentity).mockReturnValue({ fingerprint: local.toUpperCase(), publicKey: '', privateKey: '', createdAt: '' });
    expect(selfFingerprint()).toBe(local);
    expect(remoteMachineOf('agent')).toBeNull();
    expect(remoteMachineOf('agent@ab:cd')).toBeNull();
    expect(remoteMachineOf('agent@' + local)).toBeNull();
    expect(remoteMachineOf('agent@' + remote.toUpperCase())).toBe(remote);

    vi.mocked(getIdentity).mockReturnValue(null);
    expect(selfFingerprint()).toBeUndefined();
    expect(remoteMachineOf('agent@' + local)).toBe(local);
  });

  it('finds a mixed-case saved fingerprint by its canonical address and rejects unknown peers', () => {
    vi.mocked(listPeers).mockReturnValue([{ ...desktop, fingerprint: local }, desktop]);
    expect(peerOf(remote)).toBe(desktop);
    expect(isNetworkComputer(remote.toUpperCase())).toBe(true);
    vi.mocked(listPeers).mockReturnValue([]);
    expect(peerOf(remote)).toBeUndefined();
    expect(isNetworkComputer(remote)).toBe(false);
    expect(directMember(remote)).toBe(false);
  });

  it.each<[string, Partial<AnnexPeer>, boolean, boolean]>([
    ['confirmed desktop', {}, true, true],
    ['pending desktop', { networkPending: true }, true, false],
    ['unspecified device', { kind: undefined }, true, false],
    ['phone', { kind: 'phone' }, false, false],
    ['one-to-one pairing', { role: 'controller' }, false, false],
    ['guest outside the known roles', { role: 'guest' as AnnexPeer['role'] }, false, false],
    ['legacy pairing', { role: undefined }, false, false],
  ])('checks network and direct access for a %s', (_, overrides, network, direct) => {
    vi.mocked(listPeers).mockReturnValue([{ ...desktop, ...overrides }]);
    expect(isNetworkComputer(remote)).toBe(network);
    expect(directMember(remote)).toBe(direct);
  });
});

describe('pairing epochs and lifetimes', () => {
  it('takes each end from its own pairing, falling back independently', () => {
    vi.mocked(listPeers).mockReturnValue([desktop]);
    expect(outgoingEpoch(remote)).toEqual({ sender: 'legacy', receiver: 'theirs' });
    vi.mocked(ownPairing).mockReturnValue({ id: 'ours', joinedAt: '2026-01-01' });
    expect(outgoingEpoch(remote)).toEqual({ sender: 'ours', receiver: 'theirs' });
    expect(outgoingEpoch(local)).toEqual({ sender: 'ours', receiver: 'legacy' });
  });

  it.each(['sender', 'receiver'])('requires a current 1–200 character %s, allowing extra fields', field => {
    const valid = { sender: 's', receiver: 'r', extra: true };
    expect(directEpoch(valid)).toBe(true);
    expect(directEpoch({ ...valid, [field]: 'a'.repeat(200) })).toBe(true);
    for (const invalid of [undefined, 1, '', 'legacy', 'a'.repeat(201)]) {
      expect(directEpoch({ ...valid, [field]: invalid })).toBe(false);
    }
  });

  it('keeps a saved lifetime across reloads but retires it on trust changes or removal', () => {
    const peer = freshSavedPairing(desktop);
    vi.mocked(listPeers).mockReturnValue([peer]);
    const lifetimes = pairedPeerLifetimes();
    const first = lifetimes.capture(remote);
    expect(first.key).toBeDefined();
    expect(trustOf).toHaveBeenCalledWith(peer);
    vi.mocked(listPeers).mockReturnValue([copySavedPairing(peer, { ...peer, alias: 'Renamed' })]);
    expect(first.current()).toBe(true);
    expect(pairedPeerLifetimes().capture(remote).key).toBe(first.key);

    vi.mocked(listPeers).mockReturnValue([copySavedPairing(peer, { ...peer, publicKey: 'changed' })]);
    expect(first.current()).toBe(false);
    const changed = lifetimes.capture(remote);
    vi.mocked(listPeers).mockReturnValue([]);
    expect(changed.current()).toBe(false);
    expect(lifetimes.capture(remote).key).toBeUndefined();
  });
});

describe('offline answers', () => {
  function transport(): AgentCallTransport {
    return { connected: vi.fn(), post: vi.fn(), supportsDurableDelivery: vi.fn(), onConnected: vi.fn(), machineName: vi.fn() };
  }

  it('reports when the named machine was actually heard from and rounds age in seconds', () => {
    const owner = transport();
    owner.lastHeardAt = vi.fn(() => 1_500);
    owner.machineName = vi.fn(() => 'Studio');
    vi.spyOn(Date, 'now').mockReturnValue(4_000);
    const answer = offlineAnswer(owner, remote);
    expect(owner.lastHeardAt).toHaveBeenCalledWith(remote);
    expect(owner.machineName).toHaveBeenCalledWith(remote);
    expect(answer.isError).toBe(true);
    expect(answer.content).toEqual([{ type: 'text', text: expect.any(String) }]);
    expect(JSON.parse(answer.content[0].text!)).toEqual({
      status: 'offline', machine: { fingerprint: remote, name: 'Studio' },
      last_heard: { as_of: '1970-01-01T00:00:01.500Z', age_seconds: 3 },
      message: 'That computer is offline. Nothing was sent or queued.',
    });
    expect(owner.post).not.toHaveBeenCalled();
  });

  it('distinguishes a zero age from a missing, non-finite or future observation', () => {
    const owner = transport();
    const answer = () => JSON.parse(offlineAnswer(owner, remote, 2_000).content[0].text!);
    expect(answer().machine).toEqual({ fingerprint: remote, name: remote });
    const unknown: { as_of: null; age_seconds: null } = { as_of: null, age_seconds: null };
    expect(answer().last_heard).toEqual(unknown);
    for (const at of [NaN, Infinity, -Infinity, 2_001]) {
      owner.lastHeardAt = () => at;
      expect(answer().last_heard).toEqual(unknown);
    }
    owner.lastHeardAt = () => 1_501;
    expect(answer().last_heard).toEqual({ as_of: '1970-01-01T00:00:01.501Z', age_seconds: 0 });
    owner.lastHeardAt = () => 2_000;
    expect(answer().last_heard).toEqual({ as_of: '1970-01-01T00:00:02.000Z', age_seconds: 0 });
  });
});
