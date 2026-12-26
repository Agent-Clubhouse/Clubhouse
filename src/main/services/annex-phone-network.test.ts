import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetworkMember } from '../../shared/annex-network-protocol';
import type { AnnexPeer } from '../../shared/types';
import { localAnnexClientInfo } from './annex-client-info';
import { getIdentity } from './annex-identity';
import { connectedMembers } from './annex-network-channel';
import { currentView } from './annex-network-membership';
import { readClientInfo } from './annex-peers';
import { isPhoneMember, NETWORK_CAPABILITY, networkForPhone } from './annex-phone-network';
import { networkEnabled } from './annex-settings';
import { connectedPeerFingerprints, findPairedPeer, mobileSessionPeers } from './annex-sockets';

vi.mock('./annex-client-info', () => ({ localAnnexClientInfo: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: vi.fn() }));
vi.mock('./annex-network-channel', () => ({ connectedMembers: vi.fn() }));
vi.mock('./annex-network-membership', () => ({ currentView: vi.fn() }));
vi.mock('./annex-peers', () => ({ readClientInfo: vi.fn() }));
vi.mock('./annex-settings', () => ({ networkEnabled: vi.fn() }));
vi.mock('./annex-sockets', () => ({
  connectedPeerFingerprints: vi.fn(), findPairedPeer: vi.fn(), mobileSessionPeers: new Map(),
}));

const joinedAt = '2026-01-01T00:00:00Z';
const removals = [{ fingerprint: 'old', removedAt: '2026-01-02T00:00:00Z', pairingId: 'old-pair', joinedAt }];
const local = { app: 'desktop', build: 'local' };

function member(fingerprint: string, kind: NetworkMember['kind']): NetworkMember {
  return {
    fingerprint, kind, name: `device-${fingerprint}`, icon: 'star', color: 'green', joinedAt,
    publicKey: `key-${fingerprint}`, certFingerprint: `pin-${fingerprint}`, hosts: [],
  };
}

function peer(fingerprint: string, kind: AnnexPeer['kind'], role: AnnexPeer['role']): AnnexPeer {
  return {
    fingerprint, kind, role, alias: fingerprint, icon: 'star', color: 'green', publicKey: `key-${fingerprint}`,
    pairedAt: joinedAt, lastSeen: joinedAt,
  };
}

describe('Annex phone network', () => {
  it('advertises the versioned discovery, membership and change contracts', () => {
    expect(NETWORK_CAPABILITY).toStrictEqual({
      version: 1, path: '/api/v1/mobile/network', membersPath: '/api/v1/mobile/network/members',
      event: 'network:changed', pairField: 'network',
    });
  });

  it('requires a known phone with the network member role', () => {
    expect(isPhoneMember(undefined)).toBe(false);
    expect(findPairedPeer).not.toHaveBeenCalled();
    expect(isPhoneMember('unknown')).toBe(false);
    for (const [kind, role, allowed] of [
      ['phone', 'controller', false], ['desktop', 'member', false], ['phone', 'member', true],
    ] as const) {
      vi.mocked(findPairedPeer).mockReturnValueOnce(peer('paired', kind, role));
      expect(isPhoneMember('paired')).toBe(allowed);
    }
  });
});

describe('networkForPhone', () => {
  const self = { ...member('Aa', 'desktop'), hosts: ['desk.local'], port: 444, certPem: 'desk-pem' };
  const answering = { ...self, online: true, self: true, client: local };

  beforeEach(() => {
    mobileSessionPeers.clear();
    vi.mocked(networkEnabled).mockReturnValue(true);
    vi.mocked(getIdentity).mockReturnValue({ fingerprint: 'AA', publicKey: 'key', privateKey: 'private', createdAt: joinedAt });
    vi.mocked(localAnnexClientInfo).mockReturnValue(local);
    vi.mocked(connectedPeerFingerprints).mockReturnValue(new Set());
    vi.mocked(connectedMembers).mockReturnValue(new Set());
    vi.mocked(currentView).mockReturnValue({ members: [self], removals });
    vi.mocked(findPairedPeer).mockImplementation(fp => mobileSessionPeers.get(fp));
    vi.mocked(readClientInfo).mockReturnValue(null);
  });

  it.each([
    { principal: undefined, enabled: true, role: undefined },
    { principal: 'visitor', enabled: true, role: 'controller' },
    { principal: 'member', enabled: false, role: 'member' },
  ] as const)('scopes the view and withholds removals for $principal (enabled=$enabled)', ({ principal, enabled, role }) => {
    vi.mocked(networkEnabled).mockReturnValue(enabled);
    if (principal) mobileSessionPeers.set(principal, peer(principal, 'phone', role));
    expect(networkForPhone(principal)).toStrictEqual({ version: 1, joined: false, members: [answering], removals: [] });
    expect(currentView).toHaveBeenCalledExactlyOnceWith(principal ?? '');
  });

  it('projects the full view for a joined phone, matching both connection sources case-insensitively', () => {
    const desktop = { ...member('Bb', 'desktop'), hosts: ['other.local'], port: 888, certPem: 'peer-pem' };
    const phone = { ...member('Cc', 'phone'), pairingId: 'cell-pair' };
    const offline = member('Dd', 'desktop');
    const caller = member('Ee', 'phone');
    vi.mocked(currentView).mockReturnValue({
      members: [self, desktop, { ...phone, hosts: ['private'], port: 999, certPem: 'secret' }, offline, caller], removals,
    });
    vi.mocked(connectedPeerFingerprints).mockReturnValue(new Set(['CC', 'EE']));
    vi.mocked(connectedMembers).mockReturnValue(new Set(['BB']));
    mobileSessionPeers.set('Ee', { ...peer('Ee', 'phone', 'member'), client: { app: 'older' } });
    mobileSessionPeers.set('Cc', { ...peer('Cc', 'phone', 'member'), client: { app: 'go', version: 'bad value', protocol: 2 } });
    const cached = { app: 'go', version: '1.2' };
    vi.mocked(readClientInfo).mockImplementation(p => p.fingerprint === 'Ee' ? cached : null);

    expect(networkForPhone('Ee')).toStrictEqual({
      version: 1, joined: true, removals,
      members: [
        answering,
        { ...desktop, online: true },
        { ...phone, online: true, client: { app: 'go', protocol: 2 } },
        { ...offline, online: false },
        { ...caller, online: true, client: cached },
      ],
    });
    expect(currentView).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it('does not invent a self or a client when local identity and valid client metadata are missing', () => {
    vi.mocked(getIdentity).mockReturnValue(null);
    mobileSessionPeers.set('Aa', { ...peer('Aa', 'desktop', 'member'), client: { protocol: 0 } });
    expect(networkForPhone(undefined).members).toStrictEqual([{ ...self, online: false }]);
    expect(localAnnexClientInfo).not.toHaveBeenCalled();
  });
});
