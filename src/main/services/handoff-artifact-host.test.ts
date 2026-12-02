/** The production private-owner adapter with actual incarnation encoding; no pairing/network effects. */
import { expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/unused-artifact-host-fixture' } }));
vi.mock('./annex-client', () => ({ captureHandoffArtifactTransport: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: vi.fn() }));
vi.mock('./annex-settings', () => ({ getSettings: vi.fn(), networkEnabled: vi.fn() }));
vi.mock('./annex-peers', () => ({ getPeer: vi.fn(), peerNeedsPairing: (peer: { tlsCertificateFingerprint?: string }) => !peer.tlsCertificateFingerprint, trustOf: (peer: { tlsCertificateFingerprint?: string }) => peer.tlsCertificateFingerprint }));
vi.mock('./handoff-quarantine-windows', () => ({ verifyWindowsQuarantineRoot: vi.fn() }));
vi.mock('./handoff-artifact-service', () => ({ HumanArtifactService: vi.fn() }));
import { artifactPeerOwner } from './handoff-artifact-host';
import { copySavedPairing, decodeSavedPairing, encodeSavedPairings, freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import type { AnnexPeer } from '../../shared/types';
const peer = () => ({ fingerprint: Array(32).fill('aa').join(':'), alias: 'Computer', publicKey: 'public', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop', pairedAt: 'same', lastSeen: 'same', tlsCertificateFingerprint: 'CERTIFICATE' } as AnnexPeer);
it('survives actual private-record encode/reload and trusted cosmetic copies without projecting owner or incarnation', () => {
  const original = freshSavedPairing(peer()), owner = artifactPeerOwner(original)!;
  const reloaded = decodeSavedPairing(JSON.parse(encodeSavedPairings([original]))[0]);
  expect(owner).toMatch(/^[a-f0-9]{64}$/); expect(artifactPeerOwner(reloaded)).toBe(owner);
  expect(artifactPeerOwner(copySavedPairing(original, { ...original, alias: 'Updated alias', lastSeen: 'later' }))).toBe(owner);
  expect(JSON.stringify(original)).not.toContain(savedPairingIncarnation(original)); expect(JSON.stringify(original)).not.toContain(owner);
});
it('replaces the private artifact owner on equal-scalar re-PIN and never borrows a saved shadow for a session copy', () => {
  const original = freshSavedPairing(peer()), replacement = freshSavedPairing(original);
  expect(replacement).toEqual(original); expect(artifactPeerOwner(replacement)).not.toBe(artifactPeerOwner(original));
  expect(artifactPeerOwner({ ...original })).toBeUndefined(); expect(artifactPeerOwner(undefined)).toBeUndefined();
});
it.each([{ role: 'controller' }, { kind: 'phone' }, { networkPending: true }, { tlsCertificateFingerprint: undefined }])('refuses non-network saved admission %j', override => {
  expect(artifactPeerOwner(freshSavedPairing({ ...peer(), ...override } as AnnexPeer))).toBeUndefined();
});
