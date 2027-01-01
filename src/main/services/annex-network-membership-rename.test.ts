import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import type { NetworkMember, NetworkMessage } from '../../shared/annex-network-protocol';

const fp = (n: string) => Array.from({ length: 16 }, () => n).join(':');
const SELF = fp('01');
const A = fp('0a');
const B = fp('0b');

const peers = new Map<string, AnnexPeer>();
let stored: Record<string, unknown> = {};
let hear: (from: string, message: NetworkMessage) => void;

vi.mock('./settings-store', () => ({
  createSettingsStore: (_file: string, defaults: Record<string, unknown>) => ({
    get: () => (Object.keys(stored).length ? stored : defaults),
    save: (v: Record<string, unknown>) => { stored = JSON.parse(JSON.stringify(v)); return Promise.resolve(); },
  }),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ enableClient: false }), networkEnabled: () => true }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: SELF }), computeFingerprint: (key: string) => key }));
vi.mock('./annex-tls', () => ({
  certificateFingerprint: (pem: string) => pem,
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && a === b,
  certificateNamesIdentity: () => true,
}));
vi.mock('./annex-peers', () => ({
  listPeers: () => [...peers.values()],
  getPeer: (f: string) => peers.get(f.toLowerCase()),
  addPeer: (p: AnnexPeer) => { peers.set(p.fingerprint.toLowerCase(), { ...p }); },
  peerNeedsPairing: () => false,
}));
vi.mock('./annex-network-channel', () => ({
  setUnknownPeerReasonProvider: vi.fn(),
  setMembersProvider: vi.fn(),
  setSelfPairingProvider: vi.fn(),
  localMember: () => member(SELF, 'This Mac'),
  onNetworkMessage: (l: typeof hear) => { hear = l; return () => {}; },
  broadcast: vi.fn(() => 1),
}));

import * as membership from './annex-network-membership';

function member(f: string, name: string): NetworkMember {
  return {
    fingerprint: f, publicKey: f, certFingerprint: `cert-${f}`, certPem: `cert-${f}`,
    name, icon: 'computer', color: 'indigo', kind: 'desktop', hosts: ['10.0.0.9'], port: 9443, joinedAt: '2026-11-08T10:00:00.000Z',
  };
}

function pair(f: string, name: string): void {
  const m = member(f, name);
  peers.set(f, {
    fingerprint: f, publicKey: m.publicKey, alias: name, icon: 'computer', color: 'indigo', pairedAt: m.joinedAt, lastSeen: '',
    role: 'member', kind: 'desktop', tlsCertificateFingerprint: m.certFingerprint, tlsCertificatePem: m.certPem, knownHosts: m.hosts, mainPort: 9443, addedBy: SELF,
  });
}

/** What a device sends each time its channel opens: its hello, then its view. */
function reconnects(f: string, name: string): void {
  hear(f, { v: 1, type: 'hello', member: member(f, name) });
  hear(f, { v: 1, type: 'members', members: [member(f, name), member(SELF, 'This Mac')], removals: [] });
}
const nameOf = (f: string) => peers.get(f)?.alias;

describe('a renamed Annex Network member reconnecting (D209)', () => {
  beforeEach(() => {
    peers.clear();
    stored = {};
    membership.resetMembershipForTests();
    membership.initNetworkMembership({ connect: vi.fn(), endDevice: vi.fn() });
    pair(A, 'runner-a');
    pair(B, 'runner-b');
    reconnects(A, 'runner-a');
  });

  it('keeps a rename made here when the device repeats its own name', () => {
    expect(membership.renameMember(A, 'Studio')).toBe(true);
    reconnects(A, 'runner-a');
    expect(nameOf(A)).toBe('Studio');
    expect(membership.renameMember(A, 'Studio in the network')).toBe(true);
    reconnects(A, 'runner-a');
    expect(nameOf(A)).toBe('Studio in the network');
  });

  it('keeps a rename made by another member', () => {
    hear(B, { v: 1, type: 'member-renamed', fingerprint: A, name: 'Studio', at: '2026-11-09T10:00:00.000Z' });
    reconnects(A, 'runner-a');
    expect(nameOf(A)).toBe('Studio');
  });

  it("takes the device's own later rename, including back to its first name", () => {
    membership.renameMember(A, 'Studio');
    reconnects(A, 'Studio Pro');
    expect(nameOf(A)).toBe('Studio Pro');
    reconnects(A, 'runner-a');
    expect(nameOf(A)).toBe('runner-a');
  });

  it('follows a device that takes the name a member gave it', () => {
    membership.renameMember(A, 'Studio');
    reconnects(A, 'Studio');
    expect(nameOf(A)).toBe('Studio');
    expect(stored.renamedFrom).toEqual({});
    reconnects(A, 'runner-a');
    expect(nameOf(A)).toBe('runner-a');
  });

  it('keeps a later rename of a device that took the name a member gave it', () => {
    membership.renameMember(A, 'Studio');
    reconnects(A, 'Studio');
    membership.renameMember(A, 'Desk');
    reconnects(A, 'Studio');
    expect(nameOf(A)).toBe('Desk');
  });

  it('starts from its own name when it pairs again', () => {
    membership.renameMember(A, 'Studio');
    pair(A, 'runner-a');
    membership.noteLocalJoin(A);
    expect(nameOf(A)).toBe('runner-a');
    reconnects(A, 'Studio Pro');
    reconnects(A, 'runner-a');
    expect(nameOf(A)).toBe('runner-a');
  });
});
