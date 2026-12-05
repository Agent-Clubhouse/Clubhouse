/**
 * For tests whose fixtures stand in for paired computers without a saved peer
 * file: each peer the code asks about is answered with a saved, pinned row
 * that has its own pairing, as a paired computer has. The ledger stays in
 * memory. Removal and re-pairing are tested with explicit rows instead.
 *
 * Imports are dynamic so a test that resets modules seeds the instances its
 * code under test uses.
 */
import type { AnnexPeer } from '../src/shared/types';

export async function seedPairedPeers(self: () => string | undefined = () => undefined): Promise<void> {
  // The real peer store configures its own host when first loaded: load it first, then replace it here.
  await import('../src/main/services/annex-peers');
  const { configurePairingBindings } = await import('../src/main/services/pairing-bindings');
  const { freshSavedPairing } = await import('../src/main/services/annex-pairing-incarnation');
  const rows = new Map<string, AnnexPeer>();
  configurePairingBindings({
    peer: (fingerprint) => {
      let row = rows.get(fingerprint);
      if (!row) {
        row = freshSavedPairing({ fingerprint, publicKey: 'fixture', alias: 'Fixture computer', pairedAt: '', role: 'member', kind: 'desktop',
          tlsCertificateFingerprint: 'fixture-pin', tlsCertificatePem: 'fixture-cert' } as AnnexPeer);
        rows.set(fingerprint, row);
      }
      return row;
    },
    approved: () => true,
    self: () => self()?.toLowerCase(),
    file: () => undefined,
  });
}

export async function clearPairedPeers(): Promise<void> {
  (await import('../src/main/services/pairing-bindings'))._resetPairingBindingsForTesting();
}
