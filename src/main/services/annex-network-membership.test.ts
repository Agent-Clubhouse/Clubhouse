import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import type { NetworkMember, NetworkMessage } from '../../shared/annex-network-protocol';

const fp = (n: string) => Array.from({ length: 16 }, () => n).join(':');
const cert = (n: string) => Array.from({ length: 32 }, () => n).join(':');
const SELF = fp('01');
const A = fp('0a');
const B = fp('0b');
const N = fp('0e');

const peers = new Map<string, AnnexPeer>();
let stored: Record<string, unknown> = {};
let listener: ((from: string, message: NetworkMessage) => void) | null = null;
const broadcasts: Array<{ message: NetworkMessage; to: string[] }> = [];
let open: string[] = [];
/** Set to make a save reach memory but not the disk. */
let diskFails = false;

vi.mock('./settings-store', () => ({
  createSettingsStore: (_file: string, defaults: Record<string, unknown>) => ({
    get: () => (Object.keys(stored).length ? stored : defaults),
    save: (v: Record<string, unknown>) => { stored = JSON.parse(JSON.stringify(v)); return diskFails ? Promise.reject(new Error('disk full')) : Promise.resolve(); },
  }),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-settings', () => ({
  getSettings: vi.fn(() => ({ enableClient: true })),
  networkEnabled: vi.fn(() => true),
}));
vi.mock('./annex-identity', () => ({
  getIdentity: vi.fn(() => ({ fingerprint: SELF })),
  // A test key "key-<fp>" hashes to <fp>.
  computeFingerprint: vi.fn((key: string) => (key.startsWith('key-') ? key.slice(4) : 'nope')),
}));
vi.mock('./annex-tls', () => ({
  // A test certificate "PEM-<cert>" hashes to <cert>.
  certificateFingerprint: vi.fn((pem: string) => pem.replace('-----BEGIN CERTIFICATE-----PEM-', '')),
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && a === b,
  // Test certificates carry no CN; the real check is covered with real certificates.
  certificateNamesIdentity: () => true,
}));
vi.mock('./annex-peers', () => ({
  listPeers: vi.fn(() => [...peers.values()]),
  getPeer: vi.fn((f: string) => peers.get(f.toLowerCase())),
  addPeer: vi.fn((p: AnnexPeer) => { peers.set(p.fingerprint.toLowerCase(), { ...p }); }),
  peerNeedsPairing: vi.fn((p: AnnexPeer) => !p.role || !p.tlsCertificateFingerprint),
}));
vi.mock('./annex-network-channel', () => ({
  setUnknownPeerReasonProvider: vi.fn(),
  localMember: vi.fn(() => member(SELF, '01', 'This Mac')),
  setMembersProvider: vi.fn(),
  setSelfPairingProvider: vi.fn(),
  onNetworkMessage: vi.fn((l: (from: string, message: NetworkMessage) => void) => { listener = l; return () => { listener = null; }; }),
  broadcast: vi.fn((message: NetworkMessage, to: (f: string) => boolean = () => true) => {
    const reached = open.filter(to);
    broadcasts.push({ message, to: reached });
    return reached.length;
  }),
}));

import * as membership from './annex-network-membership';
import * as annexIdentity from './annex-identity';
import * as annexSettings from './annex-settings';
import * as networkChannel from './annex-network-channel';
import { appLog } from './log-service';
import { reachCandidates } from './annex-reach';

function member(f: string, c: string, name: string, extra: Partial<NetworkMember> = {}): NetworkMember {
  return {
    fingerprint: f, publicKey: `key-${f}`, certFingerprint: cert(c), certPem: `-----BEGIN CERTIFICATE-----PEM-${cert(c)}`,
    name, icon: 'computer', color: 'indigo', kind: 'desktop', hosts: ['10.0.0.9'], port: 9443, joinedAt: '2026-11-08T10:00:00.000Z', ...extra,
  };
}

function memberPeer(f: string, c: string, name: string, extra: Partial<AnnexPeer> = {}): AnnexPeer {
  const m = member(f, c, name);
  return {
    fingerprint: f, publicKey: m.publicKey, alias: name, icon: 'computer', color: 'indigo', pairedAt: m.joinedAt, lastSeen: '',
    role: 'member', kind: 'desktop', tlsCertificateFingerprint: m.certFingerprint, tlsCertificatePem: m.certPem, knownHosts: ['10.0.0.2'], mainPort: 9443, addedBy: SELF, ...extra,
  };
}

const view = (members: NetworkMember[], removals: Array<{ fingerprint: string; removedAt: string; pairingId?: string; joinedAt?: string }> = []): NetworkMessage =>
  ({ v: 1, type: 'members', members, removals });

const hooks = { connect: vi.fn(), endDevice: vi.fn((f: string) => { peers.delete(f.toLowerCase()); }) };

describe('Annex Network membership (#3061)', () => {
  beforeEach(() => {
    peers.clear();
    stored = {};
    broadcasts.length = 0;
    open = [];
    diskFails = false;
    vi.clearAllMocks();
    vi.mocked(annexSettings.networkEnabled).mockReturnValue(true);
    vi.mocked(annexSettings.getSettings).mockReturnValue({ enableClient: true } as never);
    membership.resetMembershipForTests();
    membership.initNetworkMembership(hooks);
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio'));
    peers.set(B.toLowerCase(), memberPeer(B, '0b', 'Laptop'));
  });

  it('tells others its view: itself, its members with their certificates, and removals', () => {
    const v = membership.currentView();
    expect(v.members.map((m) => m.name)).toEqual(['This Mac', 'Studio', 'Laptop']);
    expect(v.members[1]).toMatchObject({ certPem: expect.stringContaining('PEM-'), hosts: ['10.0.0.2'], port: 9443 });
    expect(v.removals).toEqual([]);
  });

  it('keeps the existing wire contract and never shares local forward addresses or remapped ports', () => {
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
      knownHosts: ['127.0.0.1', 'localhost', '::1', '0x7f000001', '10.0.0.2', 'other.local'],
      hostPorts: { '127.0.0.1': 7443, localhost: 7443, '::1': 7443, '0x7f000001': 9443, '10.0.0.2': 9443, 'other.local': 8443 },
      mainPort: 9443,
    }));
    expect(membership.currentView().members.find((m) => m.fingerprint === A)).toMatchObject({ hosts: ['10.0.0.2'], port: 9443 });
  });

  describe('a member never travels with an older removal of itself (#3608, phone safety)', () => {
    const OLD = 'pairing-old';
    const NEW = 'pairing-new';
    const oldRemoval = { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z', pairingId: OLD, joinedAt: '2026-11-01T09:00:00.000Z' };
    // Its only addresses are this computer's own forward, so it is listed with no hosts and no port.
    const newer = (extra: Partial<NetworkMember> = {}) => member(N, '0e', 'Forwarded Mac', { pairingId: NEW, joinedAt: '2026-11-10T09:00:00.000Z', hosts: [], port: undefined, ...extra });

    /** What every phone and member is sent: no removal of a listed member unless it ends that member's pairing. */
    function expectNoNewerMemberWithOlderRemoval(): void {
      const v = membership.currentView();
      for (const r of v.removals) {
        const m = v.members.find((x) => x.fingerprint.toLowerCase() === r.fingerprint.toLowerCase());
        if (!m) continue;
        const ends = r.pairingId ? (!m.pairingId || m.pairingId === r.pairingId || (!!r.joinedAt && Date.parse(m.joinedAt) <= Date.parse(r.joinedAt)))
          : Date.parse(r.removedAt) >= Date.parse(m.joinedAt);
        expect(ends).toBe(true);
      }
    }
    const listed = () => membership.currentView().members.find((m) => m.fingerprint === N);
    const removed = () => membership.currentView().removals.find((r) => r.fingerprint === N);

    it('a member update: both in one message, removal first, as a sender orders them', () => {
      listener!(A, view([member(A, '0a', 'Studio'), newer()], [oldRemoval]));
      expect(listed()).toMatchObject({ pairingId: NEW, hosts: [] });
      expect(listed()?.port).toBeUndefined();
      expect(removed()).toBeUndefined();
      expectNoNewerMemberWithOlderRemoval();
    });

    it('catching up after being offline: an old removal kept from before, then the newer member', () => {
      listener!(A, view([], [oldRemoval]));
      expect(removed()).toBeDefined();
      listener!(B, view([member(B, '0b', 'Laptop'), newer()]));
      expect(listed()?.pairingId).toBe(NEW);
      expect(removed()).toBeUndefined();
      expectNoNewerMemberWithOlderRemoval();
    });

    it('an old removal relayed again later never comes back beside the newer member', () => {
      listener!(A, view([member(A, '0a', 'Studio'), newer()]));
      listener!(B, view([], [oldRemoval]));
      listener!(B, { v: 1, type: 'member-removed', removal: oldRemoval });
      expect(listed()?.pairingId).toBe(NEW);
      expect(removed()).toBeUndefined();
      expectNoNewerMemberWithOlderRemoval();
    });

    it.each([
      ['same id with a later clock', NEW, '2026-11-12T09:00:00.000Z'],
      ['different id with an equal clock', 'pairing-conflict', '2026-11-10T09:00:00.000Z'],
      ['different id with an older clock', OLD, '2026-11-01T09:00:00.000Z'],
      ['legacy input with a later clock', undefined, '2026-11-12T09:00:00.000Z'],
    ])('keeps the known epoch across restart and %s, but still applies its actual revocation', (_case, pairingId, joinedAt) => {
      listener!(A, view([newer()]));
      membership.resetMembershipForTests();
      membership.initNetworkMembership(hooks);
      listener!(B, view([newer({ pairingId, joinedAt })], [oldRemoval]));
      expect(listed()).toMatchObject({ pairingId: NEW, joinedAt: '2026-11-10T09:00:00.000Z', hosts: [] });
      expect(removed()).toBeUndefined();
      expect(hooks.endDevice).not.toHaveBeenCalled();
      // A stamp alone grants no immunity to a real removal, even one with an earlier wall clock.
      listener!(A, view([], [{ ...oldRemoval, pairingId: NEW, joinedAt: '2026-11-10T09:00:00.000Z' }]));
      expect(listed()).toBeUndefined();
      expect(hooks.endDevice).toHaveBeenCalledWith(N.toLowerCase());
    });

    it('pairing again here drops the old removal', () => {
      listener!(A, view([], [oldRemoval]));
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'Forwarded Mac', { pairingId: NEW, pairedAt: '2026-11-10T09:00:00.000Z', knownHosts: ['127.0.0.1'], hostPorts: { '127.0.0.1': 7555 }, mainPort: 7555 }));
      membership.noteLocalJoin(N);
      expect(listed()).toMatchObject({ pairingId: NEW, hosts: [] });
      expect(removed()).toBeUndefined();
      expectNoNewerMemberWithOlderRemoval();
    });

    it('a phone vouching for it again drops the old removal', () => {
      const PHONE = fp('0f');
      peers.set(PHONE.toLowerCase(), memberPeer(PHONE, '0f', 'Phone', { kind: 'phone', knownHosts: [] }));
      listener!(A, view([], [oldRemoval]));
      membership.vouchFromPhone(PHONE, [newer()]);
      expect(listed()).toBeDefined();
      expect(removed()).toBeUndefined();
      expectNoNewerMemberWithOlderRemoval();
    });

    it('a removal that does end its pairing ends the member, so the two are not left side by side', () => {
      listener!(A, view([member(A, '0a', 'Studio'), newer()]));
      listener!(A, view([], [{ ...oldRemoval, pairingId: NEW, joinedAt: '2026-11-10T09:00:00.000Z', removedAt: '2026-11-11T09:00:00.000Z' }]));
      expect(hooks.endDevice).toHaveBeenCalledWith(N.toLowerCase());
      expect(listed()).toBeUndefined();
      expectNoNewerMemberWithOlderRemoval();
    });
  });

  describe("this computer's own routes are never shared (#3608)", () => {
    const viewOf = () => membership.currentView().members.find((m) => m.fingerprint === A)!;

    it('does not activate or export the resolved endpoint retained in held evidence', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: [], hostPorts: {}, mainPort: undefined,
        heldRoutes: { typedHost: 'old-studio.local:7555', certFingerprint: 'OLD-CERT', heldAt: '2026-11-01T09:00:00.000Z' },
      }));
      const wire = viewOf();
      expect(wire.hosts).toEqual([]);
      expect(wire.port).toBeUndefined();
      for (const local of ['old-studio.local', '7555', 'OLD-CERT', 'heldRoutes']) expect(JSON.stringify(wire)).not.toContain(local);
    });

    it('leaves out a non-loopback pairing override address', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: ['10.20.0.5', '192.168.1.5'], hostPorts: { '10.20.0.5': 9443, '192.168.1.5': 9443 }, mainPort: 9443,
        privateHosts: ['10.20.0.5'], sharedEndpoints: { '192.168.1.5': 9443 },
      }));
      expect(viewOf()).toMatchObject({ hosts: ['192.168.1.5'], port: 9443 });
    });

    it('leaves out the address used to pair without a link, and its port', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: ['10.20.0.5'], hostPorts: { '10.20.0.5': 7443 }, mainPort: 7443, privateHosts: ['10.20.0.5'],
      }));
      const m = viewOf();
      expect(m.hosts).toEqual([]);
      expect(m.port).toBeUndefined();
    });

    it('never shares a loopback-first default port as `port`', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', { knownHosts: ['127.0.0.1'], hostPorts: { '127.0.0.1': 7443 }, mainPort: 7443 }));
      expect(viewOf()).toMatchObject({ hosts: [] });
      expect(viewOf().port).toBeUndefined();
    });

    it('shares only the shared hosts of a mixed set, with their port', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: ['127.0.0.1', 'studio.ts.net', '10.20.0.5', '192.168.1.5', 'studio.local'],
        hostPorts: { '127.0.0.1': 7443, 'studio.ts.net': 9443, '10.20.0.5': 9443, '192.168.1.5': 9443, 'studio.local': 9443 },
        mainPort: 9443, privateHosts: ['studio.ts.net', '10.20.0.5'], typedHost: 'studio.ts.net',
      }));
      expect(viewOf()).toMatchObject({ hosts: ['192.168.1.5', 'studio.local'], port: 9443 });
      const wire = JSON.stringify(membership.currentView());
      for (const own of ['studio.ts.net', '10.20.0.5', '127.0.0.1', '7443']) expect(wire).not.toContain(own);
    });

    it('still shares an address the device itself gave, even if it was also typed here', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: ['192.168.1.5'], hostPorts: { '192.168.1.5': 9443 }, mainPort: 9443,
        privateHosts: ['192.168.1.5'], sharedEndpoints: { '192.168.1.5': 9443 },
      }));
      expect(viewOf()).toMatchObject({ hosts: ['192.168.1.5'], port: 9443 });
    });

    it('before its hello, a continuity re-pair through a private remapped port exports the link endpoint at the link port, never the private one', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: ['10.20.0.5'], hostPorts: { '10.20.0.5': 7443 }, mainPort: 7443,
        privateHosts: ['10.20.0.5'], sharedEndpoints: { '10.20.0.5': 9443 },
      }));
      expect(viewOf()).toMatchObject({ hosts: ['10.20.0.5'], port: 9443 });
      expect(JSON.stringify(membership.currentView())).not.toContain('7443');
    });

    it('a private host and port on another IP never decides the port for a shared one', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: ['10.30.0.7', '192.168.1.5'], hostPorts: { '10.30.0.7': 7443, '192.168.1.5': 9443 }, mainPort: 7443,
        privateHosts: ['10.30.0.7'], sharedEndpoints: { '192.168.1.5': 9443 },
      }));
      expect(viewOf()).toMatchObject({ hosts: ['192.168.1.5'], port: 9443 });
      const wire = JSON.stringify(membership.currentView());
      expect(wire).not.toContain('10.30.0.7');
      expect(wire).not.toContain('7443');
    });

    it('keeps its own forward when the device announces itself, and still never shares it', () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
        knownHosts: ['10.20.0.5'], hostPorts: { '10.20.0.5': 7443 }, mainPort: 7443, privateHosts: ['10.20.0.5'],
      }));
      listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts: ['192.168.1.5'], port: 9443 }) });
      const saved = peers.get(A.toLowerCase())!;
      expect(saved.knownHosts).toContain('10.20.0.5');
      expect(saved.hostPorts?.['10.20.0.5']).toBe(7443);
      expect(viewOf()).toMatchObject({ hosts: ['192.168.1.5'], port: 9443 });
    });

    it.each([3, 5])('in a forward-only mesh of %i computers, no member record carries anyone\'s local forward', (machines) => {
      const others = Array.from({ length: machines - 1 }, (_, i) => fp((0x40 + i).toString(16)));
      peers.clear();
      others.forEach((f, i) => peers.set(f.toLowerCase(), memberPeer(f, (0x40 + i).toString(16), `Target ${i + 1}`, {
        knownHosts: ['127.0.0.1'], hostPorts: { '127.0.0.1': 7501 + i }, mainPort: 7501 + i,
        typedHost: `127.0.0.1:${7501 + i}`, privateHosts: ['127.0.0.1'],
      })));
      const v = membership.currentView();
      expect(v.members).toHaveLength(machines);
      for (const m of v.members.filter((x) => others.includes(x.fingerprint))) {
        expect(m.hosts).toEqual([]);
        expect(m.port).toBeUndefined();
      }
      const wire = JSON.stringify(v);
      for (let i = 0; i < machines - 1; i++) expect(wire).not.toContain(String(7501 + i));
    });

    it('merges a member record from an older build, which has hosts and a port', () => {
      listener!(A, view([member(A, '0a', 'Studio'), member(N, '0e', 'Old Mac', { hosts: ['10.0.0.30'], port: 9443 })]));
      expect(peers.get(N.toLowerCase())).toMatchObject({ knownHosts: ['10.0.0.30'], mainPort: 9443 });
    });

    it('merges a record with no hosts and no port, as this build may now send', () => {
      listener!(A, view([member(A, '0a', 'Studio'), member(N, '0e', 'Forwarded Mac', { hosts: [], port: undefined })]));
      expect(peers.get(N.toLowerCase())).toMatchObject({ role: 'member', alias: 'Forwarded Mac', knownHosts: [] });
      expect(peers.get(N.toLowerCase())?.mainPort).toBeUndefined();
    });
  });

  it.each([undefined, 9443])('shares a self-announced loopback endpoint and follows its later port change (saved port: %s)', (port) => {
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
      knownHosts: ['127.0.0.1'], hostPorts: port ? { '127.0.0.1': port } : undefined, mainPort: port,
    }));
    listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts: ['127.0.0.1'] }) });
    expect(peers.get(A.toLowerCase())?.hostPorts?.['127.0.0.1']).toBe(9443);
    expect(membership.currentView().members.find((m) => m.fingerprint === A)).toMatchObject({
      hosts: ['127.0.0.1'], port: 9443,
    });

    listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts: ['127.0.0.1'], port: 9000 }) });
    expect(peers.get(A.toLowerCase())?.hostPorts?.['127.0.0.1']).toBe(9000);
    expect(membership.currentView().members.find((m) => m.fingerprint === A)).toMatchObject({
      hosts: ['127.0.0.1'], port: 9000,
    });
  });

  it('shares the announced loopback port without overwriting or exporting a local forward on the same host', () => {
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
      knownHosts: ['127.0.0.1', '10.0.0.2'], hostPorts: { '127.0.0.1': 7443, '10.0.0.2': 9443 }, mainPort: 9443,
    }));
    listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts: ['127.0.0.1'] }) });
    const saved = peers.get(A.toLowerCase())!;
    expect(reachCandidates({ known: saved.knownHosts, ports: saved.hostPorts, port: saved.mainPort })[0]).toEqual({
      host: '127.0.0.1', port: 7443, source: 'known',
    });
    expect(membership.currentView().members.find((m) => m.fingerprint === A)).toMatchObject({
      hosts: ['127.0.0.1', '10.0.0.2'], port: 9443,
    });
  });

  it('keeps a saved forward available after a member announces a full set of direct hosts', () => {
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
      knownHosts: ['127.0.0.1', '10.0.0.2'], hostPorts: { '127.0.0.1': 7443, '10.0.0.2': 9443 }, mainPort: 9443,
    }));
    const hosts = Array.from({ length: 6 }, (_, index) => `192.168.1.${index + 1}`);
    listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts }) });
    const saved = peers.get(A.toLowerCase())!;
    const candidates = reachCandidates({ known: saved.knownHosts, ports: saved.hostPorts, port: saved.mainPort });
    expect(candidates[0]).toMatchObject({ host: '127.0.0.1', port: 7443 });
    expect(candidates).toContainEqual({ host: hosts[0], port: 9443, source: 'known' });
    expect(saved.knownHosts).toHaveLength(6);
    expect(membership.currentView().members.find((m) => m.fingerprint === A)).toMatchObject({ hosts, port: 9443 });
  });

  it('keeps each saved port when a member announces a different direct address or port', () => {
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', {
      knownHosts: ['127.0.0.1', '10.0.0.2'], hostPorts: { '127.0.0.1': 7443 }, mainPort: 9443,
    }));
    listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts: ['192.168.1.4'], port: 7000 }) });
    expect(peers.get(A.toLowerCase())).toMatchObject({
      mainPort: 7000, hostPorts: { '127.0.0.1': 7443, '10.0.0.2': 9443, '192.168.1.4': 7000 },
    });
    listener!(B, view([member(A, '0a', 'Studio', { hosts: ['192.168.1.4', 'new.local'], port: 8000 })]));
    expect(peers.get(A.toLowerCase())?.hostPorts).toEqual({ '127.0.0.1': 7443, '10.0.0.2': 9443, '192.168.1.4': 7000, 'new.local': 8000 });
    listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts: ['192.168.1.4'], port: 9000 }) });
    expect(peers.get(A.toLowerCase())?.hostPorts?.['192.168.1.4']).toBe(9000);
    expect(peers.get(A.toLowerCase())?.hostPorts?.['127.0.0.1']).toBe(7443);
    expect(membership.currentView().members.find((m) => m.fingerprint === A)).toMatchObject({ hosts: ['192.168.1.4'], port: 9000 });
  });

  it('adds a device a member vouches for, pins it, connects to it, and tells the other members', () => {
    open = [A, B];
    listener!(A, view([member(A, '0a', 'Studio'), member(N, '0e', 'New Mac')]));
    expect(peers.get(N.toLowerCase())).toMatchObject({
      role: 'member', alias: 'New Mac', addedBy: A, tlsCertificatePem: expect.stringContaining('PEM-'), knownHosts: ['10.0.0.9'], mainPort: 9443,
    });
    expect(hooks.connect).toHaveBeenCalledWith(N.toLowerCase());
    // The new view goes to every member that's connected.
    expect(broadcasts.at(-1)).toMatchObject({ message: { type: 'members' }, to: [A, B] });
    expect(appLog).toHaveBeenCalledWith('core:annex', 'info', 'Sent Annex Network joins to connected members', expect.objectContaining({ meta: expect.objectContaining({ told: [A, B] }) }));
    // The same view again changes nothing and sends nothing.
    broadcasts.length = 0;
    listener!(A, view([member(A, '0a', 'Studio'), member(N, '0e', 'New Mac')]));
    expect(broadcasts).toHaveLength(0);
  });

  it('refuses a vouched-for record that does not prove itself', () => {
    listener!(A, view([member(N, '0e', 'Liar', { publicKey: 'key-someone-else' })]));
    listener!(A, view([member(N, '0e', 'Liar', { certFingerprint: cert('ff') })]));
    listener!(A, view([member(N, '0e', 'No cert', { certPem: undefined })]));
    expect(peers.has(N.toLowerCase())).toBe(false);
  });

  it('follows only members: a one-to-one pairing is heard, not followed', () => {
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', { role: 'satellite' }));
    listener!(A, view([member(N, '0e', 'New Mac')]));
    expect(peers.has(N.toLowerCase())).toBe(false);
  });

  it('leaves an existing one-to-one pairing as it is until it is paired again', () => {
    peers.set(N.toLowerCase(), memberPeer(N, '0e', 'Old pairing', { role: 'satellite' }));
    listener!(A, view([member(N, '0e', 'New Mac')]));
    expect(peers.get(N.toLowerCase())?.role).toBe('satellite');
  });

  it('removes a device everywhere when a member says so, and remembers the removal for members that were off', () => {
    peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
    open = [A, B];
    listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z' } });
    expect(hooks.endDevice).toHaveBeenCalledWith(N);
    expect(membership.currentView().removals).toEqual([{ fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z' }]);
    // A member that was off and still lists it doesn't bring it back.
    listener!(B, view([member(B, '0b', 'Laptop'), member(N, '0e', 'New Mac')]));
    expect(peers.has(N.toLowerCase())).toBe(false);
  });

  describe('a removal ends the pairing it names, whatever the clocks say (#3107)', () => {
    const OLD = 'pairing-old-0001';
    const NEW = 'pairing-new-0002';

    it('names the pairing it ends when made here', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { pairedAt: '2026-11-08T10:00:00.000Z', pairingId: OLD }));
      membership.noteLocalRemoval(N);
      expect(membership.currentView().removals[0]).toMatchObject({ fingerprint: N.toLowerCase(), pairingId: OLD, joinedAt: '2026-11-08T10:00:00.000Z' });
    });

    it('a device paired again keeps its new pairing though the removal\'s clock runs ahead of the pairing member\'s', () => {
      // Removed at 12:00 by A's clock, ending the old pairing; paired again on B 30s later, but B's clock is 60s slow.
      listener!(A, view([], [{ fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z', pairingId: OLD, joinedAt: '2026-11-01T09:00:00.000Z' }]));
      listener!(B, view([member(N, '0e', 'Back again', { joinedAt: '2026-11-08T11:59:30.000Z', pairingId: NEW })]));
      expect(peers.get(N.toLowerCase())).toMatchObject({ alias: 'Back again', pairingId: NEW });
      expect(membership.currentView().removals).toEqual([]);
      listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z', pairingId: OLD, joinedAt: '2026-11-01T09:00:00.000Z' } });
      expect(peers.has(N.toLowerCase())).toBe(true);
      expect(hooks.endDevice).not.toHaveBeenCalledWith(N);
    });

    it('removing a device moments after it was paired takes, whatever the clocks', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { pairedAt: '2026-11-08T12:00:00.000Z', pairingId: NEW }));
      // A's clock runs 5 minutes slow: its removal is stamped before the pairing, but names it.
      listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: N, removedAt: '2026-11-08T11:55:10.000Z', pairingId: NEW, joinedAt: '2026-11-08T12:00:00.000Z' } });
      expect(hooks.endDevice).toHaveBeenCalledWith(N);
      listener!(B, view([member(N, '0e', 'New Mac', { joinedAt: '2026-11-08T12:00:00.000Z', pairingId: NEW })]));
      expect(peers.has(N.toLowerCase())).toBe(false);
    });

    it('a record without a pairing id never moves a pairing: a desktop\'s own stamp from pairing with it is not a pairing', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { pairedAt: '2026-11-01T09:00:00.000Z', pairingId: OLD }));
      listener!(A, view([member(N, '0e', 'New Mac', { joinedAt: '2026-11-08T10:00:00.000Z' })]));
      expect(peers.get(N.toLowerCase())).toMatchObject({ pairedAt: '2026-11-01T09:00:00.000Z', pairingId: OLD });
      // So a removal of that pairing, made where the stamp never arrived, still takes everywhere.
      listener!(B, { v: 1, type: 'member-removed', removal: { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z', pairingId: OLD, joinedAt: '2026-11-01T09:00:00.000Z' } });
      expect(hooks.endDevice).toHaveBeenCalledWith(N);
    });

    it('learns a pairing id it hadn\'t: a desktop this machine just paired with, from its own record', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { pairedAt: '2026-11-08T12:00:00.000Z' }));
      listener!(N, { v: 1, type: 'hello', member: member(N, '0e', 'New Mac', { joinedAt: '2026-10-01T09:00:00.000Z', pairingId: OLD }) });
      expect(peers.get(N.toLowerCase())).toMatchObject({ pairedAt: '2026-10-01T09:00:00.000Z', pairingId: OLD });
    });

    it('learns this machine\'s own pairing from a member\'s record of it, and a removal of an older one doesn\'t remove it', () => {
      listener!(A, view([member(SELF, '00', 'Me', { joinedAt: '2026-11-08T10:00:00.000Z', pairingId: NEW })]));
      listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: SELF, removedAt: '2026-11-08T12:00:00.000Z', pairingId: OLD, joinedAt: '2026-11-01T09:00:00.000Z' } });
      expect(hooks.endDevice).not.toHaveBeenCalled();
      listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: SELF, removedAt: '2026-11-08T12:00:00.000Z', pairingId: NEW, joinedAt: '2026-11-08T10:00:00.000Z' } });
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(membership.leaveRequest()).toMatchObject({ from: 'Studio' });
    });

    it('keeps the removal of the later pairing over one of an earlier pairing', () => {
      listener!(A, view([], [{ fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z', pairingId: NEW, joinedAt: '2026-11-08T11:00:00.000Z' }]));
      listener!(B, view([], [{ fingerprint: N, removedAt: '2026-11-08T13:00:00.000Z', pairingId: OLD, joinedAt: '2026-11-01T09:00:00.000Z' }]));
      expect(membership.currentView().removals).toEqual([{ fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z', pairingId: NEW, joinedAt: '2026-11-08T11:00:00.000Z' }]);
    });

    it('a device a phone vouches for keeps the pairing it has; one removed here gets a new pairing', () => {
      const PHONE = fp('0c');
      peers.set(PHONE.toLowerCase(), memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'New Mac', { joinedAt: '2026-01-01T00:00:00.000Z', pairingId: OLD })]);
      expect(peers.get(N.toLowerCase())).toMatchObject({ pairingId: OLD, pairedAt: '2026-01-01T00:00:00.000Z' });
      // Removed here, then vouched for again: a person is joining it again, so it's a new pairing.
      membership.noteLocalRemoval(N);
      peers.delete(N.toLowerCase());
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'New Mac', { joinedAt: '2026-01-01T00:00:00.000Z', pairingId: OLD })]);
      expect(peers.get(N.toLowerCase())?.pairingId).toBeTruthy();
      expect(peers.get(N.toLowerCase())?.pairingId).not.toBe(OLD);
    });

    it('the pairing exchange: a joiner keeps the pairing it offers unless a removal here ends it, and this machine starts its own once', () => {
      const offered = { id: OLD, joinedAt: '2026-11-01T09:00:00.000Z' };
      expect(membership.pairingForJoiner(N, offered)).toEqual(offered);
      expect(membership.pairingForJoiner(N, undefined).id).not.toBe(OLD);
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { pairedAt: offered.joinedAt, pairingId: OLD }));
      membership.noteLocalRemoval(N);
      expect(membership.pairingForJoiner(N, offered).id).not.toBe(OLD);
      expect(membership.ownPairing()).toBeUndefined();
      const own = membership.ensureOwnPairing();
      expect(membership.ensureOwnPairing()).toEqual(own);
      // A pairing answer sets this machine's own; a member's record of an older pairing of it doesn't move it,
      // and one of a later pairing (a phone joined it again where it had been removed) does.
      membership.adoptOwnPairing({ id: NEW, joinedAt: '2026-11-08T10:00:00.000Z' });
      listener!(A, view([member(SELF, '00', 'Me', { joinedAt: '2026-11-01T09:00:00.000Z', pairingId: OLD })]));
      expect(membership.ownPairing()).toEqual({ id: NEW, joinedAt: '2026-11-08T10:00:00.000Z' });
      listener!(A, view([member(SELF, '00', 'Me', { joinedAt: '2030-01-01T00:00:00.000Z', pairingId: 'pairing-later-03' })]));
      expect(membership.ownPairing()).toEqual({ id: 'pairing-later-03', joinedAt: '2030-01-01T00:00:00.000Z' });
    });

    it.each([
      ['that names the pairing', OLD],
      ['that names no pairing', undefined],
    ])('a new pairing made on a slow clock is just later than what the removal %s ends, and no further', (_what, pairingId) => {
      const PHONE = fp('0c');
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const old = '2026-11-20T12:00:00.000Z';
        const after = '2026-11-20T12:00:00.001Z';
        vi.setSystemTime(old);
        peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { pairedAt: old, pairingId }));
        membership.noteLocalRemoval(N);
        peers.delete(N.toLowerCase());
        vi.setSystemTime('2026-11-20T09:00:00.000Z');
        expect(membership.pairingForJoiner(N, { id: OLD, joinedAt: old }).joinedAt).toBe(after);
        // With the clock past it, it's the time now.
        vi.setSystemTime('2026-11-20T13:00:00.000Z');
        expect(membership.pairingForJoiner(N, { id: OLD, joinedAt: old }).joinedAt).toBe('2026-11-20T13:00:00.000Z');
        vi.setSystemTime('2026-11-20T09:00:00.000Z');
        membership.vouchFromPhone(PHONE, [member(N, '0e', 'New Mac', { joinedAt: old, pairingId: OLD })]);
        expect(peers.get(N.toLowerCase())?.pairedAt).toBe(after);
        expect(peers.get(N.toLowerCase())?.pairingId).not.toBe(OLD);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects a pairing record that doesn\'t hold together', () => {
      expect(membership.readPairing({ id: OLD, joinedAt: '2026-11-01T09:00:00.000Z' })).toEqual({ id: OLD, joinedAt: '2026-11-01T09:00:00.000Z' });
      for (const bad of [null, {}, { id: 'x', joinedAt: '2026-11-01T09:00:00.000Z' }, { id: OLD, joinedAt: 'soon' }, { id: 'has spaces in it', joinedAt: '2026-11-01T09:00:00.000Z' }]) {
        expect(membership.readPairing(bad)).toBeUndefined();
      }
    });

    it('leaving clears this machine\'s own pairing', async () => {
      membership.adoptOwnPairing({ id: NEW, joinedAt: '2026-11-08T10:00:00.000Z' });
      listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: SELF, removedAt: '2026-11-08T12:00:00.000Z', pairingId: NEW, joinedAt: '2026-11-08T10:00:00.000Z' } });
      expect(membership.ownPairing()).toEqual({ id: NEW, joinedAt: '2026-11-08T10:00:00.000Z' });
      expect(await membership.answerLeaveRequest(membership.leaveRequest()!.id, true)).toBe(true);
      expect(membership.ownPairing()).toBeUndefined();
    });
  });

  it('a later join beats an earlier removal', () => {
    listener!(A, view([], [{ fingerprint: N, removedAt: '2026-11-08T09:00:00.000Z' }]));
    listener!(A, view([member(N, '0e', 'Back again', { joinedAt: '2026-11-08T11:00:00.000Z' })]));
    expect(peers.get(N.toLowerCase())?.alias).toBe('Back again');
  });

  it('catches up a member that was off: its view brings joins it missed, and ours carries removals it missed', () => {
    // We know of a removal; B comes back with an older view.
    listener!(A, view([], [{ fingerprint: fp('0f'), removedAt: '2026-11-08T12:00:00.000Z' }]));
    broadcasts.length = 0;
    open = [A, B];
    listener!(B, view([member(B, '0b', 'Laptop'), member(N, '0e', 'Joined while we were off')]));
    expect(peers.has(N.toLowerCase())).toBe(true);
    const sent = broadcasts.at(-1)!.message as Extract<NetworkMessage, { type: 'members' }>;
    expect(sent.removals.map((r) => r.fingerprint)).toContain(fp('0f'));
  });

  describe('whose removal counts', () => {
    const PHONE = fp('0c');
    const removal = { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z' };
    const both: Array<[string, NetworkMessage]> = [
      ['a removal message', { v: 1, type: 'member-removed', removal }],
      ['a full view', view([], [removal])],
    ];

    it.each([
      ['introduced through a phone', PHONE],
      ['introduced by another computer', B],
      ['with no record of who added it', undefined],
      ['with an empty record of who added it', ''],
    ])('ignores one from a member %s, keeps nothing to pass on, and takes it from a member paired here', (_who, addedBy) => {
      peers.set(N, memberPeer(N, '0e', 'New Mac'));
      peers.set(A, memberPeer(A, '0a', 'Studio', { addedBy }));
      for (const [, message] of both) listener!(A, message);
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(peers.has(N)).toBe(true);
      expect(membership.currentView().removals).toEqual([]);
      listener!(B, both[0][1]);
      expect(hooks.endDevice).toHaveBeenCalledWith(N);
      expect(membership.currentView().removals).toEqual([removal]);
    });

    it('ignores one for a device not saved here, so it can still join', () => {
      peers.set(A, memberPeer(A, '0a', 'Studio', { addedBy: PHONE }));
      listener!(A, both[0][1]);
      listener!(B, view([member(N, '0e', 'New Mac', { joinedAt: '2026-11-01T10:00:00.000Z' })]));
      expect(peers.has(N)).toBe(true);
    });

    it('takes one from a member paired here whatever case its fingerprint was saved in', () => {
      const lettered = fp('ab');
      peers.set(N, memberPeer(N, '0e', 'New Mac'));
      peers.set(A, memberPeer(A, '0a', 'Studio', { addedBy: lettered.toUpperCase() }));
      vi.mocked(annexIdentity.getIdentity).mockReturnValue({ fingerprint: lettered } as never);
      try {
        listener!(A, both[0][1]);
        expect(hooks.endDevice).toHaveBeenCalledWith(N);
      } finally {
        vi.mocked(annexIdentity.getIdentity).mockReturnValue({ fingerprint: SELF } as never);
      }
    });

    it.each(['a removal message', 'a full view'])('a member removing itself, in %s, goes; this computer stays and takes nothing else from it', (how) => {
      peers.set(A, memberPeer(A, '0a', 'Studio', { addedBy: PHONE }));
      membership.adoptOwnPairing({ id: 'pairing-self-0001', joinedAt: '2026-11-08T10:00:00.000Z' });
      const own = { fingerprint: A, removedAt: '2026-11-08T12:00:00.000Z' };
      listener!(A, how === 'a full view' ? view([member(A, '0a', 'Studio'), member(N, '0e', 'Introduced')], [own]) : { v: 1, type: 'member-removed', removal: own });
      expect(hooks.endDevice).toHaveBeenCalledExactlyOnceWith(A);
      expect(peers.has(B)).toBe(true);
      expect(peers.has(N)).toBe(false);
      expect(membership.ownPairing()?.id).toBe('pairing-self-0001');
      expect(membership.leaveRequest()).toBeNull();
    });
  });

  describe('a removal of this computer waits for the person here', () => {
    const PAIRING = { id: 'pairing-self-0001', joinedAt: '2026-11-08T10:00:00.000Z' };
    const own = (extra: object = {}) => ({ fingerprint: SELF, removedAt: '2026-11-08T12:00:00.000Z', pairingId: PAIRING.id, joinedAt: PAIRING.joinedAt, ...extra });
    const say = (from: string, extra: object = {}) => listener!(from, { v: 1, type: 'member-removed', removal: own(extra) });
    /** Memory is gone; the membership file keeps `saved`, or what it held. */
    const restart = (saved: Record<string, unknown> = stored) => {
      const kept = JSON.parse(JSON.stringify(saved)) as Record<string, unknown>;
      membership.resetMembershipForTests();
      stored = kept;
      membership.initNetworkMembership(hooks);
    };
    const stays = () => {
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(peers.has(A) && peers.has(B)).toBe(true);
    };

    beforeEach(() => { membership.adoptOwnPairing(PAIRING); });

    it('asks once however often and from whomever it is heard, and never passes it on while it waits', () => {
      say(A);
      const asked = membership.leaveRequest();
      expect(asked).toEqual({ id: expect.any(String), from: 'Studio' });
      say(A);
      listener!(B, view([member(B, '0b', 'Laptop')], [own()]));
      expect(membership.leaveRequest()).toEqual(asked);
      expect(membership.currentView().removals).toEqual([]);
      expect(membership.ownPairing()).toEqual(PAIRING);
      stays();
    });

    it('asks, and does no more, when the member was introduced through a phone', () => {
      peers.set(A, memberPeer(A, '0a', 'Studio', { addedBy: fp('0c') }));
      say(A);
      expect(membership.leaveRequest()).toMatchObject({ from: 'Studio' });
      stays();
    });

    it('leaving ends every pairing', async () => {
      say(A);
      expect(await membership.answerLeaveRequest(membership.leaveRequest()!.id, true)).toBe(true);
      expect(hooks.endDevice).toHaveBeenCalledWith(A);
      expect(hooks.endDevice).toHaveBeenCalledWith(B);
      expect(membership.ownPairing()).toBeUndefined();
      expect(membership.leaveRequest()).toBeNull();
    });

    it('keeping stays, also across a restart, and no later time for the same pairing asks again', async () => {
      say(A);
      expect(await membership.answerLeaveRequest(membership.leaveRequest()!.id, false)).toBe(true);
      const kept = { id: expect.any(String), from: 'Studio', kept: true };
      for (const again of [() => {}, restart]) {
        again();
        say(A);
        listener!(B, view([], [own()]));
        expect(membership.leaveRequest()).toEqual(kept);
        expect(membership.currentView().removals).toEqual([]);
      }
      say(A, { removedAt: '2026-11-09T12:00:00.000Z' });
      say(B, { removedAt: '2030-01-01T00:00:00.000Z' });
      expect(membership.leaveRequest()).toEqual(kept);
      // A removal of a later pairing of this computer is another question.
      const later = { id: 'pairing-self-0002', joinedAt: '2026-11-10T10:00:00.000Z' };
      membership.adoptOwnPairing(later);
      expect(membership.leaveRequest()).toBeNull();
      say(A, { removedAt: '2026-11-11T12:00:00.000Z', pairingId: later.id, joinedAt: later.joinedAt });
      expect(membership.leaveRequest()).toEqual({ id: expect.any(String), from: 'Studio' });
      stays();
    });

    it('after Keep, the person can still leave', async () => {
      say(A);
      const { id } = membership.leaveRequest()!;
      expect(await membership.answerLeaveRequest(id, false)).toBe(true);
      restart();
      stays();
      expect(await membership.answerLeaveRequest(id, true)).toBe(true);
      expect(peers.size).toBe(0);
      expect(membership.leaveRequest()).toBeNull();
      say(A);
      expect(membership.leaveRequest()).toBeNull();
    });

    it('after Keep, a removal that names no pairing asks again only when it is newer', async () => {
      const unnamed = { pairingId: undefined, joinedAt: undefined };
      say(A, unnamed);
      expect(await membership.answerLeaveRequest(membership.leaveRequest()!.id, false)).toBe(true);
      say(A, unnamed);
      expect(membership.leaveRequest()).toMatchObject({ kept: true });
      say(A, { ...unnamed, removedAt: '2026-11-09T12:00:00.000Z' });
      expect(membership.leaveRequest()).toEqual({ id: expect.any(String), from: 'Studio' });
    });

    describe.each([
      ['that names the pairing', {}],
      ['that names no pairing', { pairingId: undefined, joinedAt: undefined }],
    ])('while a removal %s stands', (_what, extra) => {
      const PHONE = fp('0c');
      const NEW = member(N, '0e', 'New Mac', { pairingId: 'pairing-new-00001' });
      const refusesNew = () => {
        expect(membership.refusesNewMember(N)).toBe(true);
        expect(membership.vouchFromPhone(PHONE, [NEW, member(B, '0b', 'Laptop')])).toEqual({ added: [], skipped: [], refused: true });
        listener!(A, { v: 1, type: 'member-joined', member: NEW });
        listener!(A, view([member(A, '0a', 'Studio', { hosts: ['10.0.0.2'] }), NEW]));
        expect(peers.has(N.toLowerCase())).toBe(false);
        expect(hooks.connect).not.toHaveBeenCalledWith(N.toLowerCase());
      };

      beforeEach(() => {
        peers.set(PHONE, memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
        say(A, extra);
      });

      it.each([false, true])('no new member is taken, by any way in (kept: %s)', async (keeps) => {
        if (keeps) await membership.answerLeaveRequest(membership.leaveRequest()!.id, false);
        const asked = membership.leaveRequest();
        expect(asked).not.toBeNull();
        refusesNew();
        restart();
        refusesNew();
        expect(membership.leaveRequest()).toEqual(asked);
        expect(membership.ownPairing()).toEqual(PAIRING);
        // A device paired one-to-one isn't a member yet.
        peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { role: 'controller' }));
        expect(membership.refusesNewMember(N)).toBe(true);
        // The phone hears why it's skipped, unless there's a new one beside it.
        expect(membership.vouchFromPhone(PHONE, [NEW])).toEqual({ added: [], skipped: [{ fingerprint: N, reason: 'one-to-one' }] });
        expect(membership.vouchFromPhone(PHONE, [NEW, member(fp('0d'), '0d', 'Another Mac')])).toEqual({ added: [], skipped: [], refused: true });
        expect(peers.get(N.toLowerCase())?.role).toBe('controller');
        stays();
      });

      it('members it has stay as they are and still change, and can pair again', () => {
        for (const known of [A, B, PHONE, B.toUpperCase()]) expect(membership.refusesNewMember(known)).toBe(false);
        expect(membership.vouchFromPhone(PHONE, [member(B, '0b', 'Laptop')])).toEqual({ added: [], skipped: [{ fingerprint: B, reason: 'member' }] });
        listener!(B, { v: 1, type: 'hello', member: member(B, '0b', 'Renamed', { hosts: ['10.0.0.77'] }) });
        expect(peers.get(B)).toMatchObject({ alias: 'Renamed', knownHosts: expect.arrayContaining(['10.0.0.77']) });
        // Pairing again with one that has no removal of it keeps the pairing, so the removal stands.
        membership.noteLocalJoin(B);
        membership.noteLocalJoin(A);
        expect(membership.leaveRequest()).toMatchObject({ from: 'Studio' });
        refusesNew();
      });

      it('a device it removed counts as new, and the removal is kept', () => {
        membership.noteLocalRemoval(A);
        peers.delete(A);
        expect(membership.refusesNewMember(A)).toBe(true);
        expect(membership.vouchFromPhone(PHONE, [member(A, '0a', 'Studio')])).toEqual({ added: [], skipped: [], refused: true });
        // Not even with a later pairing, which would otherwise end the removal.
        listener!(B, view([member(A, '0a', 'Studio', { pairingId: 'pairing-later-001', joinedAt: '2030-01-01T00:00:00.000Z' })]));
        expect(peers.has(A)).toBe(false);
        expect(membership.currentView().removals).toEqual([expect.objectContaining({ fingerprint: A })]);
      });

      it('a later pairing of it from a member ends that, for the new members beside it too, whatever the order', () => {
        listener!(B, view([NEW, member(SELF, '01', 'This Mac', { pairingId: 'pairing-self-0002', joinedAt: '2026-11-20T10:00:00.000Z' })]));
        expect(membership.leaveRequest()).toBeNull();
        expect(membership.ownPairing()?.id).toBe('pairing-self-0002');
        expect(peers.has(N.toLowerCase())).toBe(true);
        expect(membership.refusesNewMember(fp('0d'))).toBe(false);
      });
    });

    it('with no pairing of its own known, the one the removal ended is used, not a later one', () => {
      stored = {};
      say(A);
      expect(membership.ownPairing()).toEqual(PAIRING);
      expect(membership.ensureOwnPairing()).toEqual(PAIRING);
      expect(membership.leaveRequest()).not.toBeNull();
    });

    it('after leaving, its new pairing is later than the removal, also on a slow clock', async () => {
      const joinedAt = '2030-01-01T00:00:00.000Z';
      membership.adoptOwnPairing({ id: 'pairing-self-0002', joinedAt });
      say(A, { pairingId: 'pairing-self-0002', joinedAt });
      await membership.answerLeaveRequest(membership.leaveRequest()!.id, true);
      expect(membership.ensureOwnPairing().joinedAt).toBe('2030-01-01T00:00:00.001Z');
    });

    it.each([['Keep', false], ['Leave', true]])('%s that cannot be saved fails and asks again, and answering again saves it', async (_name, leave) => {
      say(A);
      const asked = membership.leaveRequest()!;
      diskFails = true;
      await expect(membership.answerLeaveRequest(asked.id, leave)).rejects.toThrow('Could not save the answer');
      // After Leave the pairings have ended, so only saving that is left.
      expect(membership.leaveRequest()).toEqual(leave ? { ...asked, ended: true } : asked);
      expect(peers.size).toBe(leave ? 0 : 2);
      diskFails = false;
      expect(await membership.answerLeaveRequest(asked.id, false)).toBe(true);
      expect(membership.leaveRequest()).toEqual(leave ? null : { ...asked, kept: true });
      expect(peers.size).toBe(leave ? 0 : 2);
    });

    it('still waits after a restart, and leaves only once answered', async () => {
      say(A);
      const asked = membership.leaveRequest();
      restart();
      expect(membership.leaveRequest()).toEqual(asked);
      stays();
      expect(await membership.answerLeaveRequest(asked!.id, true)).toBe(true);
      expect(peers.size).toBe(0);
    });

    it.each([
      ['a file that could not be read, so it loads empty', {}],
      ['a request that is not one', { leaveRequest: 'yes' }],
      ['a request with no removal', { leaveRequest: { id: 'x', from: A, fromName: 'Studio' } }],
      ['a request about another device', { leaveRequest: { id: 'x', from: A, fromName: 'Studio', removal: { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z' } } }],
      ['a request with no time', { leaveRequest: { id: 'x', from: A, fromName: 'Studio', removal: { fingerprint: SELF, removedAt: 'soon' } } }],
      ['a turned-down request with no time', { leaveRequest: { id: 'x', from: A, fromName: 'Studio', kept: true, removal: { fingerprint: SELF } } }],
    ])('never leaves after a restart with %s: the next removal heard asks', async (_what, saved) => {
      restart(saved);
      expect(membership.leaveRequest()).toBeNull();
      expect(await membership.answerLeaveRequest('x', true)).toBe(false);
      say(A);
      expect(membership.leaveRequest()).toMatchObject({ from: 'Studio' });
      stays();
    });

    it('does not ask about a removal of an earlier pairing, and stops asking once this computer is paired again', async () => {
      say(A, { pairingId: 'pairing-self-0000', joinedAt: '2026-11-01T10:00:00.000Z' });
      expect(membership.leaveRequest()).toBeNull();
      say(A);
      const asked = membership.leaveRequest()!;
      membership.adoptOwnPairing({ id: 'pairing-self-0002', joinedAt: '2026-11-08T13:00:00.000Z' });
      expect(membership.leaveRequest()).toBeNull();
      expect(await membership.answerLeaveRequest(asked.id, true)).toBe(false);
      membership.noteLocalJoin(A);
      say(B);
      expect(membership.leaveRequest()).toBeNull();
      stays();
    });

    it('an answer never applies to a request that replaced the one shown', async () => {
      say(A);
      const shown = membership.leaveRequest()!;
      say(B, { removedAt: '2026-11-09T12:00:00.000Z', pairingId: undefined, joinedAt: undefined });
      expect(membership.leaveRequest()).toMatchObject({ from: 'Laptop' });
      expect(await membership.answerLeaveRequest(shown.id, true)).toBe(false);
      expect(await membership.answerLeaveRequest(shown.id, false)).toBe(false);
      expect(membership.leaveRequest()).toMatchObject({ from: 'Laptop' });
      stays();
    });

    it('still offers to leave with no members left, also after a restart', async () => {
      say(A);
      const asked = membership.leaveRequest();
      peers.clear();
      expect(membership.leaveRequest()).toEqual(asked);
      restart();
      expect(membership.leaveRequest()).toEqual(asked);
      expect(membership.refusesNewMember(A)).toBe(true);
      expect(await membership.answerLeaveRequest(asked!.id, true)).toBe(true);
      expect(membership.leaveRequest()).toBeNull();
      expect(membership.refusesNewMember(A)).toBe(false);
    });
  });

  it('leaving announces no removals: no member is told to remove another, or itself', async () => {
    // As the app ends a device: removing its pairing records a removal (revokePeer → noteLocalRemoval), unless leaving.
    hooks.endDevice.mockImplementation((f: string) => { membership.noteLocalRemoval(f); peers.delete(f.toLowerCase()); });
    open = [A, B];
    listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: SELF, removedAt: '2026-11-08T12:00:00.000Z' } });
    await membership.answerLeaveRequest(membership.leaveRequest()!.id, true);
    expect(hooks.endDevice).toHaveBeenCalledWith(B);
    expect(broadcasts.filter((b) => (b.message as { type: string }).type === 'member-removed')).toEqual([]);
    expect(membership.currentView().removals.map((r) => r.fingerprint.toLowerCase())).not.toContain(B.toLowerCase());
    // Afterwards, removing a member here is announced again.
    peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
    membership.noteLocalRemoval(N);
    expect(broadcasts.some((b) => (b.message as { type: string }).type === 'member-removed')).toBe(true);
  });

  it('removing a member here tells every member, the removed one included, and tracks where it is confirmed', () => {
    peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
    open = [A, B, N];
    membership.noteLocalRemoval(N);
    expect(broadcasts[0]).toMatchObject({ message: { type: 'member-removed', removal: { fingerprint: N.toLowerCase() } }, to: [A, B, N] });
    peers.delete(N.toLowerCase());
    expect(membership.pendingRemovals()).toEqual([{ fingerprint: N.toLowerCase(), name: 'New Mac', kind: 'desktop', confirmedBy: [], waitingOn: [A, B] }]);
    // A's view shows the removal: confirmed there.
    const removal = (stored.removals as Array<{ fingerprint: string; removedAt: string }>)[0];
    listener!(A, view([member(A, '0a', 'Studio')], [removal]));
    expect(membership.pendingRemovals()[0]).toMatchObject({ confirmedBy: [A], waitingOn: [B] });
    listener!(B, view([member(B, '0b', 'Laptop')], [removal]));
    expect(membership.pendingRemovals()).toEqual([]);
  });

  it('leaves a device it removed out of the view that says so, and lists it again once it is paired again', () => {
    const OLD = { pairingId: 'pairing-new-0001', pairedAt: '2026-11-08T10:00:00.000Z' };
    peers.set(N, memberPeer(N, '0e', 'New Mac', OLD));
    open = [A, B, N];
    const names = () => membership.currentView(A).members.map((m) => m.name);
    expect(names()).toContain('New Mac');
    membership.noteLocalRemoval(N);
    // The row is still here: the caller removes it after this.
    expect(peers.has(N)).toBe(true);
    const sent = broadcasts.at(-1)!;
    expect(sent.to).toEqual([A, B, N]);
    expect(sent.message).toMatchObject({ type: 'members', removals: [{ fingerprint: N, pairingId: OLD.pairingId }] });
    expect((sent.message as Extract<NetworkMessage, { type: 'members' }>).members.map((m) => m.name)).toEqual(['This Mac', 'Studio', 'Laptop']);
    expect(names()).not.toContain('New Mac');
    peers.set(N, memberPeer(N, '0e', 'New Mac', { pairingId: 'pairing-new-0002', pairedAt: '2026-11-09T10:00:00.000Z' }));
    expect(names()).toContain('New Mac');
    // Paired with here just now, before its pairing id is known.
    peers.set(N, memberPeer(N, '0e', 'New Mac', { pairedAt: '2026-11-09T10:00:00.000Z' }));
    membership.noteLocalJoin(N);
    expect(names()).toContain('New Mac');
  });

  describe('where a removal made here stands on a member that records nothing about it', () => {
    const PAIR = { pairingId: 'pairing-new-0001', joinedAt: '2026-11-08T10:00:00.000Z' };
    const me = member(SELF, '01', 'This Mac');
    beforeEach(() => {
      peers.delete(B);
      peers.set(N, memberPeer(N, '0e', 'New Mac', { pairingId: PAIR.pairingId, pairedAt: PAIR.joinedAt }));
      membership.noteLocalRemoval(N);
      peers.delete(N);
    });

    it.each([
      ['the removed pairing', PAIR],
      ['an older pairing', { pairingId: 'pairing-new-0000', joinedAt: '2026-11-01T10:00:00.000Z' }],
    ])('is still on it while its view lists the device under %s, and done once it does not', (_what, pairing) => {
      listener!(A, view([me, member(N, '0e', 'New Mac', pairing)]));
      expect(membership.pendingRemovals()).toEqual([expect.objectContaining({ fingerprint: N, confirmedBy: [], waitingOn: [], stillOn: [A] })]);
      listener!(A, view([me]));
      expect(membership.pendingRemovals()).toEqual([]);
      // Listed there again under that pairing: said again, never claimed done.
      listener!(A, view([me, member(N, '0e', 'New Mac', pairing)]));
      expect(membership.pendingRemovals()[0]).toMatchObject({ confirmedBy: [], stillOn: [A] });
    });

    it('still waits after a view that does not list this computer', () => {
      listener!(A, view([member(A, '0a', 'Studio')]));
      expect(membership.pendingRemovals()[0]).toMatchObject({ confirmedBy: [], waitingOn: [A] });
      expect(membership.pendingRemovals()[0]).not.toHaveProperty('stillOn');
    });
  });

  it('answers a removal it does not take with its view, to that member only', () => {
    open = [A, B];
    peers.set(N, memberPeer(N, '0e', 'New Mac'));
    peers.set(A, memberPeer(A, '0a', 'Studio', { addedBy: fp('0c') }));
    broadcasts.length = 0;
    listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z' } });
    expect(broadcasts).toEqual([{ message: expect.objectContaining({ type: 'members' }), to: [A] }]);
    // A view is never answered with one, so two members that ignore each other don't go on for ever.
    listener!(A, view([], [{ fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z' }]));
    expect(broadcasts).toHaveLength(1);
  });

  it('lists a removed device with its removal time once its pairing is gone (#3484)', () => {
    peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
    membership.noteLocalRemoval(N);
    expect(membership.removedDevices()).toEqual(new Map());
    peers.delete(N.toLowerCase());
    const [removal] = stored.removals as Array<{ removedAt: string }>;
    expect(membership.removedDevices()).toEqual(new Map([[N.toLowerCase(), Date.parse(removal.removedAt)]]));
  });

  it('tracks where a join made here is confirmed', () => {
    peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
    open = [A, B];
    membership.noteLocalJoin(N);
    expect(broadcasts.at(-1)!.message.type).toBe('members');
    expect(membership.joinConfirmation(N)).toEqual({ fingerprint: N, confirmedBy: [], waitingOn: [A, B] });
    listener!(A, view([member(A, '0a', 'Studio'), member(N, '0e', 'New Mac')]));
    expect(membership.joinConfirmation(N)).toMatchObject({ confirmedBy: [A], waitingOn: [B] });
  });

  it('renames everywhere, and an older rename never wins', () => {
    open = [A];
    expect(membership.renameMember(B, 'Travel laptop')).toBe(true);
    expect(broadcasts.at(-1)!.message).toMatchObject({ type: 'member-renamed', fingerprint: B, name: 'Travel laptop' });
    listener!(A, { v: 1, type: 'member-renamed', fingerprint: B, name: 'Old name', at: '2020-01-01T00:00:00.000Z' });
    expect(peers.get(B.toLowerCase())?.alias).toBe('Travel laptop');
  });

  it('rejects control, bidi, zero-width space/BOM, line/paragraph separator, lone-surrogate, empty, and oversized device names consistently (#4676)', () => {
    open = [A];
    const beforeAlias = peers.get(B.toLowerCase())?.alias;
    const beforeBroadcasts = broadcasts.length;
    const badNames = [
      '',
      '   ',
      'x'.repeat(201),
      'Studio\x00Mac',
      'Studio\nMac',
      'Studio\x7fMac',
      'Studio\u0085Mac',
      'Studio\u061cMac',
      'Studio\u200bMac',
      'Studio\u200eMac',
      'Studio\u200fMac',
      'Studio\u2028Mac',
      'Studio\u2029Mac',
      'Studio\u202aMac',
      'Studio\u202eMac',
      'Studio\u2066Mac',
      'Studio\u2069Mac',
      'Studio\ufeffMac',
      'Studio\ud800Mac',
      'Studio\udfffMac',
    ];
    for (const bad of badNames) {
      expect(membership.renameMember(B, bad), JSON.stringify(bad)).toBe(false);
    }
    expect(peers.get(B.toLowerCase())?.alias).toBe(beforeAlias);
    expect(broadcasts).toHaveLength(beforeBroadcasts);
  });

  it('accepts ZWJ emoji sequences and Persian ZWNJ device names (#4676)', () => {
    open = [A];
    const goodNames = [
      '👨‍👩‍👧 Family Mac',
      '👩‍💻 Work Mac',
      '🏳️‍🌈 Pride Mac',
      'مک\u200cبوک',
    ];
    for (const good of goodNames) {
      expect(membership.renameMember(B, good), JSON.stringify(good)).toBe(true);
      expect(peers.get(B.toLowerCase())?.alias).toBe(good);
      expect(broadcasts.at(-1)!.message).toMatchObject({ type: 'member-renamed', fingerprint: B, name: good });
    }
  });

  it('does nothing while Annex Network is off here', () => {
    vi.mocked(annexSettings.networkEnabled).mockReturnValue(false);
    listener!(A, view([member(N, '0e', 'New Mac')]));
    expect(peers.has(N.toLowerCase())).toBe(false);
  });

  it("learns a member's address from its own hello, and connects only to desktops while the client is on", () => {
    peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', { knownHosts: [], mainPort: undefined }));
    listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio', { hosts: ['192.168.1.4'], port: 7000 }) });
    expect(peers.get(A.toLowerCase())).toMatchObject({ knownHosts: ['192.168.1.4'], mainPort: 7000 });
    expect(hooks.connect).toHaveBeenCalledWith(A.toLowerCase());
    hooks.connect.mockClear();
    vi.mocked(annexSettings.getSettings).mockReturnValue({ enableClient: false } as never);
    listener!(A, view([member(N, '0e', 'New Mac')]));
    expect(peers.has(N.toLowerCase())).toBe(true);
    expect(hooks.connect).not.toHaveBeenCalled();
  });

  describe('after review', () => {
    it('ignores an old removal of this machine once it has joined again', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
      membership.noteLocalJoin(N); // this machine paired (again) now
      listener!(B, view([member(B, '0b', 'Laptop')], [{ fingerprint: SELF, removedAt: '2026-01-01T00:00:00.000Z' }]));
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(membership.currentView().removals).toEqual([]);
    });

    it('takes a newer join from a view, so an older removal no longer removes it, and drops that removal', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac', { pairedAt: '2026-11-08T08:00:00.000Z', pairingId: 'pairing-old-0001' }));
      // Paired again: a new pairing id with a later join time.
      listener!(A, view([member(N, '0e', 'New Mac', { joinedAt: '2026-11-08T12:00:00.000Z', pairingId: 'pairing-new-0002' })]));
      expect(peers.get(N.toLowerCase())).toMatchObject({ pairedAt: '2026-11-08T12:00:00.000Z', pairingId: 'pairing-new-0002' });
      listener!(B, view([], [{ fingerprint: N, removedAt: '2026-11-08T10:00:00.000Z' }]));
      expect(hooks.endDevice).not.toHaveBeenCalled();
      // A stale removal held here is dropped once a newer join is seen.
      listener!(B, view([member(N, '0e', 'New Mac', { joinedAt: '2026-11-08T13:00:00.000Z', pairingId: 'pairing-new-0003' })], []));
      expect(membership.currentView().removals.map((r) => r.fingerprint)).not.toContain(N);
    });

    it("never ends a one-to-one pairing on a member's word", () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'Phone', { role: 'controller' }));
      listener!(A, { v: 1, type: 'member-removed', removal: { fingerprint: N, removedAt: '2026-11-08T12:00:00.000Z' } });
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(peers.has(N.toLowerCase())).toBe(true);
    });

    it('tells a device that is not a member only about this machine', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'One-to-one', { role: 'satellite' }));
      expect(membership.currentView(N).members.map((m) => m.name)).toEqual(['This Mac']);
      expect(membership.currentView(A).members.map((m) => m.name)).toEqual(['This Mac', 'Studio', 'Laptop']);
      vi.mocked(annexSettings.networkEnabled).mockReturnValue(false);
      expect(membership.currentView(A).members.map((m) => m.name)).toEqual(['This Mac']);
    });

    it('tracks confirmations only for joins and removals made here', () => {
      listener!(A, view([member(A, '0a', 'Studio'), member(B, '0b', 'Laptop')]));
      expect(membership.joinConfirmation(B)).toBeNull();
    });

    it('keeps at most 200 removals, newest first', () => {
      const many = Array.from({ length: 230 }, (_, i) => ({ fingerprint: Array.from({ length: 16 }, () => (i % 250).toString(16).padStart(2, '0')).join(':').replace(/^../, (i >> 4).toString(16).padStart(2, '0')), removedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));
      listener!(A, view([], many.slice(0, 100)));
      listener!(A, view([], many.slice(100)));
      const kept = membership.currentView().removals;
      expect(kept.length).toBeLessThanOrEqual(200);
      expect(kept.map((r) => r.removedAt)).toContain(many[229].removedAt);
    });

    it('records a removal made here once, however many paths report it', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
      open = [A, B, N];
      membership.noteLocalRemoval(N);
      membership.noteLocalRemoval(N);
      expect(broadcasts.filter((b) => b.message.type === 'member-removed')).toHaveLength(1);
    });

    it("takes a member's own hello as where it is now, and its name", () => {
      peers.set(A.toLowerCase(), memberPeer(A, '0a', 'Studio', { knownHosts: ['10.0.0.2', 'a', 'b', 'c', 'd', 'e'], mainPort: 9443 }));
      listener!(A, { v: 1, type: 'hello', member: member(A, '0a', 'Studio Pro', { hosts: ['192.168.1.4'], port: 7000 }) });
      expect(peers.get(A.toLowerCase())).toMatchObject({ alias: 'Studio Pro', mainPort: 7000 });
      expect(peers.get(A.toLowerCase())?.knownHosts?.[0]).toBe('192.168.1.4');
    });
  });

  describe('the phone as a member (#3062)', () => {
    const PHONE = fp('0c');

    it.each(['member-renamed', 'member-removed', 'members.removals', 'self-removal'] as const)('defers mutation authority from a pending sender: %s', (kind) => {
      const self = member(SELF, '01', 'This Mac', { pairingId: 'pairing-self-0001' });
      vi.mocked(networkChannel.localMember).mockImplementation(() => self);
      membership.adoptOwnPairing({ id: self.pairingId!, joinedAt: self.joinedAt });
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Trusted phone', { kind: 'phone' }));
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'Pending Mac', { pairingId: 'pairing-pending-001' })]);
      hooks.endDevice.mockClear();
      const removal = { fingerprint: kind === 'self-removal' ? SELF : PHONE, removedAt: '2030-01-01T00:00:00.000Z' };
      const message: NetworkMessage = kind === 'member-renamed'
        ? { v: 1, type: 'member-renamed', fingerprint: PHONE, name: 'Forged name', at: removal.removedAt }
        : kind === 'members.removals' ? view([], [removal]) : { v: 1, type: 'member-removed', removal };
      listener!(N, message);
      expect(peers.get(PHONE)?.alias).toBe('Trusted phone');
      expect(peers.get(N)?.networkPending).toBe(true);
      expect(membership.currentView().removals).toEqual([]);
      expect(membership.ownPairing()?.id).toBe(self.pairingId);
      expect(hooks.endDevice).not.toHaveBeenCalled();

      // A desktop introduced through a phone never paired with this computer, so confirming it
      // grants no say over other devices, and a removal of this computer asks the person here.
      // An ignored rename is never replayed either.
      hooks.connect.mockClear();
      listener!(N, view([self]));
      if (kind === 'self-removal') {
        expect(membership.leaveRequest()).toMatchObject({ from: 'Pending Mac' });
      } else {
        expect(membership.leaveRequest()).toBeNull();
      }
      expect(membership.ownPairing()?.id).toBe(self.pairingId);
      expect(peers.get(PHONE)?.alias).toBe('Trusted phone');
      expect(membership.currentView().removals).toEqual([]);
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(hooks.connect).toHaveBeenCalledWith(N);
    });

    it.each(['pairing', 'pin'])('never replays a pending removal after the sender changes %s', (change) => {
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Trusted phone', { kind: 'phone' }));
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'Pending Mac', { pairingId: 'pairing-pending-001' })]);
      listener!(N, { v: 1, type: 'member-removed', removal: { fingerprint: PHONE, removedAt: '2030-01-01T00:00:00.000Z' } });
      peers.set(N, { ...peers.get(N)!, ...(change === 'pairing' ? { pairingId: 'pairing-replaced-002' } : { tlsCertificateFingerprint: cert('ff') }) });
      listener!(N, view([member(SELF, '01', 'This Mac')]));
      expect(peers.get(N)?.networkPending).toBeUndefined();
      expect(peers.get(PHONE)?.alias).toBe('Trusted phone');
    });

    it.each([
      ['pairing', false], ['pin', false], ['pairing and pin', false],
      ['pairing', true], ['pin', true], ['pairing and pin', true],
    ] as const)('discards deferred traffic when the confirming view changes the sender %s (duplicate: %s)', (change, duplicate) => {
      const original = member(N, '0e', 'Pending Mac', { pairingId: 'pairing-pending-001' });
      const replacement = member(N, change.includes('pin') ? 'ff' : '0e', 'Confirmed Mac', {
        pairingId: change.includes('pairing') ? 'pairing-replaced-002' : original.pairingId,
        joinedAt: change.includes('pairing') ? '2026-11-10T00:00:00.000Z' : original.joinedAt,
      });
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Trusted phone', { kind: 'phone' }));
      membership.vouchFromPhone(PHONE, [original]);
      listener!(N, { v: 1, type: 'member-removed', removal: { fingerprint: PHONE, removedAt: '2030-01-01T00:00:00.000Z' } });
      hooks.endDevice.mockClear();

      // The sender's replacement record arrives in the very message that
      // confirms us, before the ordinary members merge has adopted it locally.
      listener!(N, view([member(SELF, '01', 'This Mac'), ...(duplicate ? [original] : []), replacement]));
      expect(peers.get(N)?.networkPending).toBeUndefined();
      if (change.includes('pairing')) expect(peers.get(N)?.pairingId).toBe(replacement.pairingId);
      // A view never replaces the sender's saved certificate.
      expect(peers.get(N)?.tlsCertificateFingerprint).toBe(original.certFingerprint);
      expect(peers.get(PHONE)?.alias).toBe('Trusted phone');
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(membership.currentView().removals).toEqual([]);
      // Discarded traffic cannot reappear on the next reconciliation either.
      listener!(N, view([member(SELF, '01', 'This Mac')]));
      expect(peers.get(PHONE)?.alias).toBe('Trusted phone');
    });

    it('adopts a later self pairing before reconciling a deferred removal of the old one', () => {
      const self = member(SELF, '01', 'This Mac', { pairingId: 'pairing-self-old-001' });
      vi.mocked(networkChannel.localMember).mockImplementation(() => self);
      membership.adoptOwnPairing({ id: self.pairingId!, joinedAt: self.joinedAt });
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'Pending Mac')]);
      listener!(N, { v: 1, type: 'member-removed', removal: {
        fingerprint: SELF, pairingId: self.pairingId, joinedAt: self.joinedAt, removedAt: '2026-11-09T00:00:00.000Z',
      } });
      listener!(N, view([{ ...self, pairingId: 'pairing-self-new-002', joinedAt: '2026-11-10T00:00:00.000Z' }]));
      expect(membership.ownPairing()?.id).toBe('pairing-self-new-002');
      expect(peers.get(N)?.networkPending).toBeUndefined();
      expect(hooks.endDevice).not.toHaveBeenCalled();
      expect(membership.currentView().removals).toEqual([]);
    });

    it('discards old deferred traffic when the person explicitly pairs with the sender again', () => {
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Trusted phone', { kind: 'phone' }));
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'Pending Mac')]);
      listener!(N, { v: 1, type: 'member-removed', removal: { fingerprint: PHONE, removedAt: '2030-01-01T00:00:00.000Z' } });
      peers.set(N, { ...peers.get(N)!, networkPending: undefined });
      membership.noteLocalJoin(N);
      listener!(N, { v: 1, type: 'hello', member: member(N, '0e', 'Paired Mac') });
      expect(peers.get(PHONE)?.alias).toBe('Trusted phone');
      expect(hooks.endDevice).not.toHaveBeenCalled();
    });

    it('does not let a pending sender introduce a phone or update another member', () => {
      const spoofPhone = fp('0d');
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'Pending Mac')]);
      const introduced = member(spoofPhone, '0d', 'Spoofed phone', { kind: 'phone', hosts: [], port: undefined });
      const held = { ...peers.get(B)! };
      listener!(N, { v: 1, type: 'member-joined', member: introduced });
      listener!(N, view([introduced, member(B, 'ff', 'Repinned', { pairingId: 'pairing-forged-001', joinedAt: '2035-01-01T00:00:00.000Z' })]));
      expect(peers.has(spoofPhone)).toBe(false);
      expect(peers.get(B)).toEqual(held);
      expect(membership.vouchFromPhone(spoofPhone, [member(fp('0f'), '0f', 'Another Mac')])).toEqual({ added: [], skipped: [] });
      expect(peers.get(N)?.networkPending).toBe(true);
    });

    it('records which member acknowledged the current join, ignoring a stale pairing', () => {
      peers.set(N, memberPeer(N, '0e', 'New Mac', { pairingId: 'pairing-current-001' }));
      membership.noteLocalJoin(N);
      listener!(A, view([member(N, '0e', 'New Mac', { pairingId: 'pairing-previous-001', joinedAt: '2020-01-01T00:00:00.000Z' })]));
      expect(membership.joinConfirmation(N)?.confirmedBy).not.toContain(A);
      listener!(A, view([member(N, '0e', 'New Mac', { pairingId: 'pairing-current-001' })]));
      expect(membership.joinConfirmation(N)?.confirmedBy).toContain(A);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'info', 'A member acknowledged an Annex Network join', { meta: { fingerprint: N, acknowledgedBy: A } });
    });

    it('keeps a phone introduction pending until the desktop confirms this identity, pin and pairing', () => {
      peers.set(PHONE, memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
      const self = member(SELF, '01', 'This Mac', { pairingId: 'pairing-current-001' });
      vi.mocked(networkChannel.localMember).mockReturnValueOnce(self);
      membership.vouchFromPhone(PHONE, [member(N, '0e', 'Mini')]);
      expect(peers.get(N)?.networkPending).toBe(true);
      // A hello and a view naming an old identity do not confirm this computer.
      listener!(N, { v: 1, type: 'hello', member: member(N, '0e', 'Mini') });
      listener!(N, view([member(A, '0a', 'Old identity')]));
      expect(peers.get(N)?.networkPending).toBe(true);
      for (const stale of [
        { ...self, certFingerprint: cert('ff') },
        { ...self, pairingId: 'pairing-previous-001' },
        { ...self, joinedAt: '2020-01-01T00:00:00.000Z' },
      ]) {
        vi.mocked(networkChannel.localMember).mockReturnValueOnce(self);
        listener!(N, view([stale]));
        expect(peers.get(N)?.networkPending).toBe(true);
      }
      hooks.connect.mockClear();
      vi.mocked(networkChannel.localMember).mockReturnValueOnce(self);
      listener!(N, view([self]));
      expect(peers.get(N)?.networkPending).toBeUndefined();
      expect(hooks.connect).toHaveBeenCalledWith(N);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'info', 'A desktop confirmed reciprocal Annex Network membership', expect.objectContaining({ meta: expect.objectContaining({ fingerprint: N, pairingId: self.pairingId }) }));
    });

    it('takes devices a member phone vouches for, connects to desktops, and tracks the joins', () => {
      peers.set(PHONE.toLowerCase(), memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
      open = [A, B];
      expect(membership.vouchFromPhone(PHONE, [member(N, '0e', 'New Mac')])).toEqual({ added: [N.toLowerCase()], skipped: [] });
      expect(peers.get(N.toLowerCase())).toMatchObject({ role: 'member', addedBy: PHONE });
      expect(hooks.connect).toHaveBeenCalledWith(N.toLowerCase());
      // Phones never confirm over the channel, so only computers are waited on.
      expect(membership.joinConfirmation(N)?.waitingOn).toEqual([A, B]);
      expect(broadcasts.at(-1)!.message.type).toBe('members');
      // Known already: nothing added, and the phone is told why.
      expect(membership.vouchFromPhone(PHONE, [member(N, '0e', 'New Mac')])).toEqual({ added: [], skipped: [{ fingerprint: N.toLowerCase(), reason: 'member' }] });
    });

    it('refuses vouching from a phone that is not a member, a desktop, or with Annex Network off', () => {
      peers.set(PHONE.toLowerCase(), memberPeer(PHONE, '0c', 'Phone', { kind: 'phone', role: 'controller' }));
      const none = { added: [], skipped: [] };
      expect(membership.vouchFromPhone(PHONE, [member(N, '0e', 'New Mac')])).toEqual(none);
      expect(membership.vouchFromPhone(A, [member(N, '0e', 'New Mac')])).toEqual(none);
      peers.set(PHONE.toLowerCase(), memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' }));
      vi.mocked(annexSettings.networkEnabled).mockReturnValue(false);
      expect(membership.vouchFromPhone(PHONE, [member(N, '0e', 'New Mac')])).toEqual(none);
      expect(peers.has(N.toLowerCase())).toBe(false);
    });

    it('never connects to a phone it learns of', () => {
      listener!(A, view([member(fp('0d'), '0d', 'Another phone', { kind: 'phone', hosts: [], port: undefined })]));
      expect(peers.get(fp('0d'))).toMatchObject({ role: 'member', kind: 'phone' });
      expect(hooks.connect).not.toHaveBeenCalled();
    });

    it('tells listeners when the membership changes', () => {
      const heard = vi.fn();
      const off = membership.onMembershipChanged(heard);
      listener!(A, view([member(N, '0e', 'New Mac')]));
      expect(heard).toHaveBeenCalled();
      off();
    });
  });

  describe('the phone as a member, after review', () => {
    const PHONE = fp('0c');
    beforeEach(() => { peers.set(PHONE.toLowerCase(), memberPeer(PHONE, '0c', 'Phone', { kind: 'phone' })); });

    it('rejoins through the phone a desktop that was removed before: it counts as a fresh join', () => {
      listener!(A, view([], [{ fingerprint: N, removedAt: '2030-01-01T00:00:00.000Z' }]));
      expect(membership.vouchFromPhone(PHONE, [member(N, '0e', 'Back', { joinedAt: '2020-01-01T00:00:00.000Z' })]).added).toEqual([N.toLowerCase()]);
      expect(membership.currentView().removals.map((r) => r.fingerprint)).not.toContain(N);
    });

    it('says why a record was skipped: one-to-one here, this machine, or not holding together', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'Old', { role: 'satellite' }));
      expect(membership.vouchFromPhone(PHONE, [
        member(N, '0e', 'Old'),
        member(SELF, '01', 'This Mac'),
        member(fp('0f'), '0f', 'Liar', { publicKey: 'key-other' }),
      ]).skipped).toEqual([
        { fingerprint: N.toLowerCase(), reason: 'one-to-one' },
        { fingerprint: SELF.toLowerCase(), reason: 'self' },
        { fingerprint: fp('0f'), reason: 'invalid' },
      ]);
    });

    it('treats an uppercase fingerprint as the same device', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'One-to-one', { role: 'controller' }));
      listener!(A, view([member(N.toUpperCase(), '0e', 'Imposter', { publicKey: `key-${N.toUpperCase()}` })]));
      expect(peers.get(N.toLowerCase())?.role).toBe('controller');
    });

    it('a removal made here with a phone in the network still completes', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'New Mac'));
      membership.noteLocalRemoval(N);
      peers.delete(N.toLowerCase());
      const removal = (stored.removals as Array<{ fingerprint: string; removedAt: string }>)[0];
      listener!(A, view([member(A, '0a', 'Studio')], [removal]));
      listener!(B, view([member(B, '0b', 'Laptop')], [removal]));
      expect(membership.pendingRemovals()).toEqual([]);
    });

    it('remembers a removed phone as a phone', () => {
      membership.noteLocalRemoval(PHONE);
      peers.delete(PHONE.toLowerCase());
      expect(membership.pendingRemovals()[0]).toMatchObject({ fingerprint: PHONE.toLowerCase(), kind: 'phone' });
    });

    it('keeps a member\'s saved certificate when a newer join names another one', () => {
      peers.set(N.toLowerCase(), memberPeer(N, '0e', 'Phone 2', { kind: 'phone', pairingId: 'pairing-old-0001' }));
      listener!(A, view([member(N, '1e', 'Phone 2', { kind: 'phone', joinedAt: '2030-01-01T00:00:00.000Z', pairingId: 'pairing-new-0002' })]));
      // Only a local pairing changes a saved certificate; the newer pairing is still learned.
      expect(peers.get(N.toLowerCase())).toMatchObject({ tlsCertificateFingerprint: cert('0e'), pairingId: 'pairing-new-0002' });
      // Without a new pairing, a record never repins (or moves) anything.
      listener!(B, view([member(N, '2e', 'Phone 2', { kind: 'phone', joinedAt: '2031-01-01T00:00:00.000Z' })]));
      expect(peers.get(N.toLowerCase())).toMatchObject({ tlsCertificateFingerprint: cert('0e'), pairedAt: '2030-01-01T00:00:00.000Z' });
    });
  });
});
