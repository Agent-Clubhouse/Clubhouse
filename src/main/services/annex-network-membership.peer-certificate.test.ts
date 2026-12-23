import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as crypto from 'crypto';
import forge from 'node-forge';
import type { AnnexPeer } from '../../shared/types';
import type { NetworkMember, NetworkMessage } from '../../shared/annex-network-protocol';

// Real identity keys and certificates, as annex-identity and annex-tls make
// them: what a member record must hold to be taken, and that network data
// never replaces a saved peer's certificate or changes how it is trusted.

const SELF = 'ff:ff:ff:ff:ff:ff:ff:ff:ff:ff:ff:ff:ff:ff:ff:ff';
const peers = new Map<string, AnnexPeer>();
let stored: Record<string, unknown> = {};
let listener: ((from: string, message: NetworkMessage) => void) | null = null;

vi.mock('electron', () => ({ app: { getPath: () => '' } }));
vi.mock('./settings-store', () => ({
  createSettingsStore: (_file: string, defaults: Record<string, unknown>) => ({
    get: () => (Object.keys(stored).length ? stored : defaults),
    save: (v: Record<string, unknown>) => { stored = JSON.parse(JSON.stringify(v)); },
  }),
  peekStoredSettingsSync: () => undefined,
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-settings', () => ({ getSettings: vi.fn(() => ({ enableClient: true })), networkEnabled: vi.fn(() => true) }));
vi.mock('./annex-identity', async () => {
  const actual = await vi.importActual<typeof import('./annex-identity')>('./annex-identity');
  return { ...actual, getIdentity: vi.fn(() => ({ fingerprint: SELF })) };
});
vi.mock('./annex-peers', async () => {
  const actual = await vi.importActual<typeof import('./annex-peers')>('./annex-peers');
  return {
    controlsThisMachine: actual.controlsThisMachine,
    // As the real store: rows keep their spelling, lookups and removals are exact,
    // and adding replaces the row with the same identity in any case.
    listPeers: vi.fn(() => [...peers.values()]),
    getPeer: vi.fn((f: string) => peers.get(f)),
    addPeer: vi.fn((p: AnnexPeer) => {
      for (const key of [...peers.keys()]) if (key.toLowerCase() === p.fingerprint.toLowerCase()) peers.delete(key);
      peers.set(p.fingerprint, JSON.parse(JSON.stringify(p)));
    }),
    removePeer: vi.fn((f: string) => peers.delete(f)),
    peerNeedsPairing: vi.fn((p: AnnexPeer) => !p.role || !p.tlsCertificateFingerprint),
  };
});
vi.mock('./annex-network-channel', () => ({
  setUnknownPeerReasonProvider: vi.fn(), setMembersProvider: vi.fn(), setSelfPairingProvider: vi.fn(),
  localMember: vi.fn((): NetworkMember | undefined => undefined),
  onNetworkMessage: vi.fn((l: (from: string, message: NetworkMessage) => void) => { listener = l; return () => { listener = null; }; }),
  broadcast: vi.fn(() => 0),
}));

import * as membership from './annex-network-membership';
import * as annexPeers from './annex-peers';
import * as networkChannel from './annex-network-channel';
import { memoryKnownCertificatesForTests, resetKnownCertificatesForTests } from './annex-known-certificates';
import { computeFingerprint } from './annex-identity';
import { certificateFingerprint, certificateNamesIdentity, randomCertificateSerial } from './annex-tls';
import { authorize } from './annex-authorizer';

interface Identity { publicKey: string; fingerprint: string }
interface Cert { pem: string; fingerprint: string; key: forge.pki.rsa.PublicKey }

function identity(): Identity {
  const { publicKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const b64 = publicKey.toString('base64');
  return { publicKey: b64, fingerprint: computeFingerprint(b64) };
}

/** A self-signed certificate on its own RSA key, as generateSelfSignedCert makes one, with these subject attributes. */
function certWith(subject: forge.pki.CertificateField[]): Cert {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const c = forge.pki.createCertificate();
  c.publicKey = keys.publicKey;
  c.serialNumber = randomCertificateSerial();
  c.validity.notBefore = new Date(Date.now() - 60_000);
  c.validity.notAfter = new Date(Date.now() + 86_400_000);
  c.setSubject(subject);
  c.setIssuer(subject);
  c.sign(keys.privateKey, forge.md.sha256.create());
  const pem = forge.pki.certificateToPem(c);
  return { pem, fingerprint: certificateFingerprint(pem), key: keys.publicKey };
}
const certFor = (cn: string) => certWith([{ name: 'commonName', value: cn }]);

function record(id: Identity, cert: Pick<Cert, 'pem' | 'fingerprint'>, extra: Partial<NetworkMember> = {}): NetworkMember {
  return {
    fingerprint: id.fingerprint, publicKey: id.publicKey, certFingerprint: cert.fingerprint, certPem: cert.pem,
    name: 'Mac', icon: 'computer', color: 'indigo', kind: 'desktop', hosts: ['10.0.0.9'], port: 9443, joinedAt: '2026-11-08T10:00:00.000Z', ...extra,
  };
}
function savedPeer(m: NetworkMember, extra: Partial<AnnexPeer> = {}): AnnexPeer {
  return {
    fingerprint: m.fingerprint, publicKey: m.publicKey, alias: m.name, icon: 'computer', color: 'indigo', pairedAt: m.joinedAt, lastSeen: '',
    role: 'member', kind: m.kind, addedBy: SELF, tlsCertificateFingerprint: m.certFingerprint, tlsCertificatePem: m.certPem, knownHosts: ['10.0.0.2'], mainPort: 9443,
    ...(m.pairingId && { pairingId: m.pairingId }), ...extra,
  };
}
const view = (members: NetworkMember[]): NetworkMessage => ({ v: 1, type: 'members', members, removals: [] });
const deps = { findPeer: (f: string) => peers.get(f), isSessionOnly: () => false, networkEnabled: () => true };
const accepts = (fp: string, pin: string, via: 'direct' | 'reverse') => authorize({ fingerprint: fp, pin, via }, deps).ok;

/** What the real endDevice does (annexServer.revokePeer): note the removal here, then delete the row by its exact spelling. */
function revoke(fingerprint: string): void {
  membership.noteLocalRemoval(fingerprint);
  annexPeers.removePeer(fingerprint);
}

let disk: ReturnType<typeof memoryKnownCertificatesForTests>;
/** A restart: memory is gone, the saved peers, membership state and certificate record stay. */
function restart(): void {
  membership.resetMembershipForTests();
  resetKnownCertificatesForTests(disk);
  membership.initNetworkMembership({ connect: vi.fn(), endDevice: revoke });
}

let sender: NetworkMember;
let phone: NetworkMember;
let savedId: Identity;
let savedCert: Cert;
let saved: NetworkMember;
let otherCert: Cert;

beforeAll(() => {
  const s = identity();
  sender = record(s, certFor(s.fingerprint), { pairingId: 'pairing-sender-01' });
  const p = identity();
  phone = record(p, certFor(p.fingerprint), { kind: 'phone', hosts: [], port: undefined, pairingId: 'pairing-phone-001' });
  savedId = identity();
  savedCert = certFor(savedId.fingerprint);
  saved = record(savedId, savedCert, { pairingId: 'pairing-saved-001' });
  // Another key, carrying the saved identity's CN.
  otherCert = certFor(savedId.fingerprint);
});

beforeEach(() => {
  peers.clear();
  stored = {};
  membership.resetMembershipForTests();
  disk = memoryKnownCertificatesForTests();
  resetKnownCertificatesForTests(disk);
  vi.mocked(networkChannel.localMember).mockImplementation(() => undefined);
  membership.initNetworkMembership({ connect: vi.fn(), endDevice: revoke });
  peers.set(sender.fingerprint, savedPeer(sender));
  peers.set(phone.fingerprint, savedPeer(phone));
});

describe('a member record proves its identity', () => {
  it('takes a record whose certificate names the identity (canonical CN), and changes nothing on a repeat', () => {
    const id = identity();
    const m = record(id, certFor(id.fingerprint), { pairingId: 'pairing-new-0001' });
    listener!(sender.fingerprint, view([m]));
    const added = peers.get(id.fingerprint);
    expect(added).toMatchObject({ tlsCertificateFingerprint: m.certFingerprint, role: 'member', kind: 'desktop', networkPending: true });
    const before = JSON.stringify(added);
    listener!(sender.fingerprint, view([m]));
    expect(JSON.stringify(peers.get(id.fingerprint))).toBe(before);
  });

  it('documents that the certificate key is never the identity key: the CN is the only name a certificate carries', () => {
    // A SubjectPublicKeyInfo check doesn't apply: annex-tls certificates are on their own RSA key and the identity is Ed25519.
    const id = identity();
    const cert = certFor(id.fingerprint);
    expect(Buffer.from(forge.asn1.toDer(forge.pki.publicKeyToAsn1(cert.key)).getBytes(), 'binary').toString('base64')).not.toBe(id.publicKey);
    expect(certificateNamesIdentity(cert.pem, id.fingerprint)).toBe(true);
  });

  it.each([
    ['a malformed certificate', () => '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'],
    ['a certificate naming another identity', () => certFor(identity().fingerprint).pem],
    ['a CN in another case', (fp: string) => certFor(fp.toUpperCase()).pem],
    ['two CNs', (fp: string) => certWith([{ name: 'commonName', value: fp }, { name: 'commonName', value: fp }]).pem],
    ['no CN', () => certWith([{ name: 'organizationName', value: 'Clubhouse' }]).pem],
  ])('refuses %s', (_label, pemFor) => {
    const id = identity();
    const pem = pemFor(id.fingerprint);
    expect(certificateNamesIdentity(pem, id.fingerprint)).toBe(false);
    let fingerprint = 'aa:'.repeat(31) + 'aa';
    try { fingerprint = certificateFingerprint(pem); } catch { /* malformed: keep a well-formed placeholder */ }
    listener!(sender.fingerprint, view([record(id, { pem, fingerprint })]));
    expect(peers.has(id.fingerprint)).toBe(false);
  });

  it('refuses a record whose identity hash is another key, even with a certificate naming that hash', () => {
    const other = identity();
    listener!(sender.fingerprint, view([{ ...record(other, certFor(savedId.fingerprint)), fingerprint: savedId.fingerprint }]));
    expect(peers.has(savedId.fingerprint)).toBe(false);
  });

  it('records the first introduction of an unsaved identity with an independently keyed certificate', () => {
    // No proof of possession; CN match is consistency only. A record for an identity this computer
    // hasn't saved, with the identity's real public key and any certificate carrying its CN, is taken
    // as for any member record (a desktop starts pending). Nothing here authenticates the certificate.
    listener!(sender.fingerprint, view([record(savedId, otherCert, { pairingId: 'pairing-first-001' })]));
    expect(peers.get(savedId.fingerprint)).toMatchObject({ tlsCertificateFingerprint: otherCert.fingerprint, networkPending: true, addedBy: sender.fingerprint });
  });

  it('refuses a record from a computer whose identity was regenerated while its old certificate was kept', () => {
    // The kept certificate names the old identity. Nothing resets, regenerates or migrates it here.
    const old = identity();
    const regenerated = identity();
    listener!(sender.fingerprint, view([record(regenerated, certFor(old.fingerprint))]));
    expect(peers.has(regenerated.fingerprint)).toBe(false);
  });
});

describe('network data never replaces a saved certificate or changes how a peer is trusted', () => {
  const trust = (p: AnnexPeer | undefined) => p && ({
    tlsCertificateFingerprint: p.tlsCertificateFingerprint, tlsCertificatePem: p.tlsCertificatePem,
    kind: p.kind, role: p.role, addedBy: p.addedBy, networkPending: p.networkPending,
  });

  /** The saved row's trust is as it was, and the live pins: the saved certificate passes direct and reverse, the other none. */
  function expectUnchanged(before: AnnexPeer, fp = savedId.fingerprint): void {
    expect(trust(peers.get(fp))).toEqual(trust(before));
    const live = before.role === 'member' && before.kind === 'desktop' && !before.networkPending;
    expect(accepts(fp, before.tlsCertificateFingerprint!, 'direct')).toBe(before.role === 'controller' || (before.role === 'member' && !before.networkPending));
    expect(accepts(fp, before.tlsCertificateFingerprint!, 'reverse')).toBe(live);
    expect(accepts(fp, otherCert.fingerprint, 'direct')).toBe(false);
    expect(accepts(fp, otherCert.fingerprint, 'reverse')).toBe(false);
  }

  const forged = (extra: Partial<NetworkMember> = {}) => record(savedId, otherCert, { pairingId: saved.pairingId, ...extra });
  const newer = { pairingId: 'pairing-newer-02', joinedAt: '2035-01-01T00:00:00.000Z' };

  const paths: Array<[string, (m: NetworkMember) => void]> = [
    ['members', (m) => listener!(sender.fingerprint, view([m]))],
    ['member-joined', (m) => listener!(sender.fingerprint, { v: 1, type: 'member-joined', member: m })],
    ['hello from another member', (m) => listener!(sender.fingerprint, { v: 1, type: 'hello', member: m })],
    ['hello from the saved peer itself', (m) => listener!(savedId.fingerprint, { v: 1, type: 'hello', member: m })],
    ['members from the saved peer itself', (m) => listener!(savedId.fingerprint, view([m]))],
    ['a phone vouch', (m) => { membership.vouchFromPhone(phone.fingerprint, [m]); }],
  ];
  const variants: Array<[string, Partial<NetworkMember>]> = [
    ['same pairing metadata', {}],
    ['newer pairing metadata', newer],
    ['another kind', { kind: 'phone', hosts: [], port: undefined }],
    ['newer pairing metadata and another kind', { ...newer, kind: 'phone', hosts: [], port: undefined }],
  ];
  const states: Array<[string, () => Partial<AnnexPeer>]> = [
    ['an active member', () => ({})],
    ['a pending member', () => ({ networkPending: true, addedBy: phone.fingerprint })],
    ['a one-to-one controller', () => ({ role: 'controller' })],
  ];

  for (const [stateLabel, state] of states) {
    describe(stateLabel, () => {
      it.each(paths.flatMap(([p, send]) => variants.map(([v, extra]) => [p, v, send, extra] as const)))(
        '%s with %s keeps its certificate and trust',
        (_p, _v, send, extra) => {
          const before = savedPeer(saved, state());
          peers.set(savedId.fingerprint, before);
          send(forged(extra));
          expectUnchanged(before);
        },
      );
    });
  }

  it('a replay of an earlier record keeps the current certificate and pairing', () => {
    const earlierCert = certFor(savedId.fingerprint);
    const current = savedPeer(record(savedId, savedCert, { pairingId: 'pairing-current-02', joinedAt: '2026-11-20T00:00:00.000Z' }));
    peers.set(savedId.fingerprint, current);
    listener!(sender.fingerprint, view([record(savedId, earlierCert, { pairingId: 'pairing-earlier-1', joinedAt: '2026-11-01T00:00:00.000Z' })]));
    expectUnchanged(current);
    expect(peers.get(savedId.fingerprint)).toMatchObject({ pairingId: 'pairing-current-02', pairedAt: '2026-11-20T00:00:00.000Z' });
  });

  it('the saved peer\'s own certificate, repeated, changes nothing', () => {
    const before = savedPeer(saved);
    peers.set(savedId.fingerprint, before);
    listener!(sender.fingerprint, view([{ ...saved, hosts: before.knownHosts!, port: before.mainPort }]));
    expectUnchanged(before);
  });
});

describe('an identity keeps its certificate after its pairing ends', () => {
  const removed = (m: NetworkMember) => ({ fingerprint: m.fingerprint, removedAt: '2030-01-01T00:00:00.000Z', pairingId: m.pairingId, joinedAt: m.joinedAt });
  const later = { pairingId: 'pairing-later-0003', joinedAt: '2035-01-01T00:00:00.000Z' };
  const withViewRemovals = (members: NetworkMember[], removals: ReturnType<typeof removed>[]): NetworkMessage => ({ v: 1, type: 'members', members, removals });
  const pinOf = (fp = savedId.fingerprint) => peers.get(fp)?.tlsCertificateFingerprint;

  it('refuses another certificate re-introduced in the same view that removed it', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    listener!(sender.fingerprint, withViewRemovals([record(savedId, otherCert, later)], [removed(saved)]));
    expect(pinOf()).toBeUndefined();
  });

  it('refuses another certificate re-introduced after the removal, and on a replay of both', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    listener!(sender.fingerprint, withViewRemovals([], [removed(saved)]));
    expect(peers.has(savedId.fingerprint)).toBe(false);
    for (let i = 0; i < 2; i++) {
      listener!(sender.fingerprint, { v: 1, type: 'member-joined', member: record(savedId, otherCert, later) });
      listener!(sender.fingerprint, withViewRemovals([record(savedId, otherCert, later)], [removed(saved)]));
      membership.vouchFromPhone(phone.fingerprint, [record(savedId, otherCert, later)]);
      expect(pinOf()).toBeUndefined();
    }
  });

  it('refuses another certificate after a deferred removal is replayed on confirmation', () => {
    const pendingId = identity();
    const pending = record(pendingId, certFor(pendingId.fingerprint), { pairingId: 'pairing-pending-01' });
    peers.set(pendingId.fingerprint, savedPeer(pending, { networkPending: true }));
    peers.set(savedId.fingerprint, savedPeer(saved));
    listener!(pendingId.fingerprint, { v: 1, type: 'member-removed', removal: removed(saved) });
    expect(pinOf()).toBe(savedCert.fingerprint);
    const self: NetworkMember = { ...record(identity(), certFor(SELF)), fingerprint: SELF };
    vi.mocked(networkChannel.localMember).mockImplementation(() => self);
    listener!(pendingId.fingerprint, view([self]));
    expect(peers.get(pendingId.fingerprint)?.networkPending).toBeUndefined();
    expect(peers.has(savedId.fingerprint)).toBe(false);
    listener!(sender.fingerprint, view([record(savedId, otherCert, later)]));
    listener!(pendingId.fingerprint, view([record(savedId, otherCert, later)]));
    expect(pinOf()).toBeUndefined();
  });

  it('refuses another certificate for a removed phone', () => {
    const phoneId = identity();
    const savedPhone = record(phoneId, certFor(phoneId.fingerprint), { kind: 'phone', hosts: [], port: undefined, pairingId: 'pairing-phone-002' });
    peers.set(phoneId.fingerprint, savedPeer(savedPhone));
    listener!(sender.fingerprint, withViewRemovals([], [removed(savedPhone)]));
    expect(peers.has(phoneId.fingerprint)).toBe(false);
    listener!(sender.fingerprint, view([record(phoneId, certFor(phoneId.fingerprint), { ...later, kind: 'phone', hosts: [], port: undefined })]));
    expect(peers.has(phoneId.fingerprint)).toBe(false);
  });

  it('refuses another certificate after this computer removed the member or a one-to-one pairing', () => {
    for (const extra of [{}, { role: 'controller' as const }]) {
      peers.set(savedId.fingerprint, savedPeer(saved, extra));
      revoke(savedId.fingerprint);
      expect(peers.has(savedId.fingerprint)).toBe(false);
      listener!(sender.fingerprint, view([record(savedId, otherCert, later)]));
      expect(pinOf()).toBeUndefined();
    }
  });

  it('keeps a pin saved before this record existed, even when the row is deleted outside membership', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    disk = memoryKnownCertificatesForTests();
    restart();
    annexPeers.removePeer(savedId.fingerprint);
    restart();
    listener!(sender.fingerprint, view([record(savedId, otherCert, later)]));
    expect(pinOf()).toBeUndefined();
  });

  it('takes the same certificate back through the network', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    listener!(sender.fingerprint, withViewRemovals([], [removed(saved)]));
    listener!(sender.fingerprint, view([record(savedId, savedCert, later)]));
    expect(peers.get(savedId.fingerprint)).toMatchObject({ tlsCertificateFingerprint: savedCert.fingerprint, pairingId: later.pairingId, networkPending: true });
  });

  it('follows a local pairing to another certificate', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    revoke(savedId.fingerprint);
    // Paired again here, with another certificate: the person's decision.
    annexPeers.addPeer(savedPeer(record(savedId, otherCert, later)));
    membership.noteLocalJoin(savedId.fingerprint);
    revoke(savedId.fingerprint);
    const latest = { pairingId: 'pairing-latest-004', joinedAt: '2036-01-01T00:00:00.000Z' };
    listener!(sender.fingerprint, view([record(savedId, savedCert, latest)]));
    expect(pinOf()).toBeUndefined();
    listener!(sender.fingerprint, view([record(savedId, otherCert, latest)]));
    expect(pinOf()).toBe(otherCert.fingerprint);
  });
});

describe('a saved row matches its identity in any case', () => {
  const later = { pairingId: 'pairing-later-0003', joinedAt: '2035-01-01T00:00:00.000Z' };
  const upper = () => savedId.fingerprint.toUpperCase();

  it('keeps a row saved in another case: no second row, no new certificate', () => {
    peers.set(upper(), { ...savedPeer(saved), fingerprint: upper() });
    for (const send of [
      () => listener!(sender.fingerprint, view([record(savedId, otherCert, later)])),
      () => listener!(sender.fingerprint, { v: 1, type: 'member-joined', member: record(savedId, otherCert, later) }),
      () => membership.vouchFromPhone(phone.fingerprint, [record(savedId, otherCert, later)]),
    ]) {
      send();
      expect(peers.has(savedId.fingerprint)).toBe(false);
      expect(peers.get(upper())?.tlsCertificateFingerprint).toBe(savedCert.fingerprint);
    }
  });

  it('updates where a row saved in another case is reached, in its own spelling', () => {
    peers.set(upper(), { ...savedPeer(saved), fingerprint: upper() });
    listener!(sender.fingerprint, view([{ ...saved, hosts: ['10.0.0.77'] }]));
    expect(peers.has(savedId.fingerprint)).toBe(false);
    expect(peers.get(upper())).toMatchObject({ tlsCertificateFingerprint: savedCert.fingerprint, knownHosts: expect.arrayContaining(['10.0.0.77']) });
  });

  it('refuses an identity saved under two spellings, leaving both rows as they are', () => {
    const lowerRow = savedPeer(saved);
    const upperRow = { ...savedPeer(saved), fingerprint: upper(), knownHosts: ['10.0.0.3'] };
    peers.set(savedId.fingerprint, lowerRow);
    peers.set(upper(), upperRow);
    listener!(sender.fingerprint, view([{ ...saved, hosts: ['10.0.0.77'] }, record(savedId, otherCert, later)]));
    expect(peers.get(savedId.fingerprint)).toEqual(lowerRow);
    expect(peers.get(upper())).toEqual(upperRow);
  });
});

describe('the certificate record is on disk before a row ends', () => {
  const later = { pairingId: 'pairing-later-0003', joinedAt: '2035-01-01T00:00:00.000Z' };
  const removal = { fingerprint: '', removedAt: '2030-01-01T00:00:00.000Z' };
  const removedView = (): NetworkMessage => ({ v: 1, type: 'members', members: [], removals: [{ ...removal, fingerprint: saved.fingerprint, pairingId: saved.pairingId, joinedAt: saved.joinedAt }] });
  const onDisk = () => JSON.parse(disk.text ?? '{"certificates":{}}').certificates as Record<string, string>;
  const forgedJoin = () => listener!(sender.fingerprint, view([record(savedId, otherCert, later)]));

  it('writes the certificate while the row still exists, then removes the row', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    disk.text = undefined;
    const write = disk.write;
    let rowAtWrite: boolean | undefined;
    disk.write = (body) => { rowAtWrite ??= peers.has(savedId.fingerprint); write(body); };
    revoke(savedId.fingerprint);
    expect(rowAtWrite).toBe(true);
    expect(onDisk()[savedId.fingerprint]).toBe(savedCert.fingerprint);
    expect(peers.has(savedId.fingerprint)).toBe(false);
    restart();
    forgedJoin();
    expect(peers.has(savedId.fingerprint)).toBe(false);
  });

  it('keeps the row when a local removal cannot record its certificate, and across a restart', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    disk.text = undefined;
    disk.fail.write = new Error('disk full');
    expect(() => revoke(savedId.fingerprint)).toThrow();
    expect(peers.get(savedId.fingerprint)?.tlsCertificateFingerprint).toBe(savedCert.fingerprint);
    restart();
    forgedJoin();
    expect(peers.get(savedId.fingerprint)?.tlsCertificateFingerprint).toBe(savedCert.fingerprint);
    disk.fail = {};
    revoke(savedId.fingerprint);
    restart();
    forgedJoin();
    expect(peers.has(savedId.fingerprint)).toBe(false);
  });

  it('applies a network removal only once its certificate is recorded', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    disk.text = undefined;
    disk.fail.write = new Error('disk full');
    listener!(sender.fingerprint, removedView());
    expect(peers.get(savedId.fingerprint)?.tlsCertificateFingerprint).toBe(savedCert.fingerprint);
    disk.fail = {};
    listener!(sender.fingerprint, removedView());
    expect(peers.has(savedId.fingerprint)).toBe(false);
    restart();
    forgedJoin();
    expect(peers.has(savedId.fingerprint)).toBe(false);
  });

  it('leaves the network only once every certificate is recorded, and keeps asking until then', async () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    listener!(sender.fingerprint, { v: 1, type: 'member-removed', removal: { ...removal, fingerprint: SELF } });
    const asked = membership.leaveRequest()!;
    disk.text = undefined;
    disk.fail.write = new Error('disk full');
    await expect(membership.answerLeaveRequest(asked.id, true)).rejects.toThrow();
    expect(peers.has(savedId.fingerprint)).toBe(true);
    expect(membership.leaveRequest()).toEqual(asked);
    disk.fail = {};
    expect(await membership.answerLeaveRequest(asked.id, true)).toBe(true);
    expect(peers.size).toBe(0);
  });

  it('records rows saved before this record existed at startup, before any removal', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    disk = memoryKnownCertificatesForTests();
    restart();
    expect(onDisk()[savedId.fingerprint]).toBe(savedCert.fingerprint);
  });

  it('when startup cannot record them, a removal still refuses to end the row', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    disk = memoryKnownCertificatesForTests();
    disk.fail.write = new Error('read-only');
    restart();
    expect(() => revoke(savedId.fingerprint)).toThrow();
    expect(peers.has(savedId.fingerprint)).toBe(true);
  });

  it('an unreadable record refuses network joins of unsaved devices, is copied aside before it is replaced, and stays marked', () => {
    disk.text = '{not json';
    restart();
    const id = identity();
    listener!(sender.fingerprint, view([record(id, certFor(id.fingerprint), later)]));
    expect(peers.has(id.fingerprint)).toBe(false);
    // A saved peer's own record still updates it: only new rows depend on the record.
    listener!(sender.fingerprint, view([{ ...sender, hosts: ['10.0.0.55'] }]));
    expect(peers.get(sender.fingerprint)?.knownHosts).toContain('10.0.0.55');
    revoke(phone.fingerprint);
    expect(disk.copies).toEqual(['{not json']);
    restart();
    listener!(sender.fingerprint, view([record(id, certFor(id.fingerprint), later)]));
    expect(peers.has(id.fingerprint)).toBe(false);
  });

  it('never replaces an unreadable record it could not copy aside', () => {
    peers.set(savedId.fingerprint, savedPeer(saved));
    disk.text = '{not json';
    disk.fail.preserve = new Error('EACCES');
    restart();
    expect(() => revoke(savedId.fingerprint)).toThrow();
    expect(disk.text).toBe('{not json');
    expect(peers.has(savedId.fingerprint)).toBe(true);
  });

  it('a record that cannot be read at all is treated the same way', () => {
    disk.text = JSON.stringify({ version: 1, certificates: {} });
    disk.fail.read = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    restart();
    const id = identity();
    listener!(sender.fingerprint, view([record(id, certFor(id.fingerprint), later)]));
    expect(peers.has(id.fingerprint)).toBe(false);
  });
});
