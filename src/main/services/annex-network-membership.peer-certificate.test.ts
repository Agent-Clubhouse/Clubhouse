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
    listPeers: vi.fn(() => [...peers.values()]),
    getPeer: vi.fn((f: string) => peers.get(f.toLowerCase())),
    addPeer: vi.fn((p: AnnexPeer) => { peers.set(p.fingerprint.toLowerCase(), JSON.parse(JSON.stringify(p))); }),
    peerNeedsPairing: vi.fn((p: AnnexPeer) => !p.role || !p.tlsCertificateFingerprint),
  };
});
vi.mock('./annex-network-channel', () => ({
  setUnknownPeerReasonProvider: vi.fn(), setMembersProvider: vi.fn(), setSelfPairingProvider: vi.fn(),
  localMember: vi.fn(() => undefined),
  onNetworkMessage: vi.fn((l: (from: string, message: NetworkMessage) => void) => { listener = l; return () => { listener = null; }; }),
  broadcast: vi.fn(() => 0),
}));

import * as membership from './annex-network-membership';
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
    role: 'member', kind: m.kind, tlsCertificateFingerprint: m.certFingerprint, tlsCertificatePem: m.certPem, knownHosts: ['10.0.0.2'], mainPort: 9443,
    ...(m.pairingId && { pairingId: m.pairingId }), ...extra,
  };
}
const view = (members: NetworkMember[]): NetworkMessage => ({ v: 1, type: 'members', members, removals: [] });
const deps = { findPeer: (f: string) => peers.get(f.toLowerCase()), isSessionOnly: () => false, networkEnabled: () => true };
const accepts = (fp: string, pin: string, via: 'direct' | 'reverse') => authorize({ fingerprint: fp, pin, via }, deps).ok;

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
  membership.initNetworkMembership({ connect: vi.fn(), endDevice: vi.fn() });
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
