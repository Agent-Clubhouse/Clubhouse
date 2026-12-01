import type { PairingRecoveryAction, PairingRecoveryCode, PairingRecoveryResult,
  SelfPairingRemovalResult } from '../../shared/annex-pairing-recovery';

/** Main-owned witnesses: neither peer selection nor a trust scalar comes from a body. */
export type SelfPairingWitness =
  | { mode: 'session'; current(): void }
  | { mode: 'persistent'; member: boolean; current(): void };

/** Explicitly distinguish a proven pre-commit failure from an uncertain save.
 * The real adapter must honor #4017's rename-before-directory-flush behavior. */
export type SavedPairingRemoval = 'removed' | 'not-removed' | 'removed-unconfirmed' | 'unconfirmed';
export interface SelfPairingRemovalDependencies {
  capture(): SelfPairingWitness;
  current(): void;
  /** Must refuse blocked/unreadable trust; never reset or repair it. */
  assertWritable(): void;
  /** Existing member tombstone/broadcast, using the ORIGINAL still-present member.
   * Synchronous: no await between the last witness check and this effect. */
  noteMemberRemoval(original: Extract<SelfPairingWitness, { mode: 'persistent' }>): void;
  removeSaved(original: Extract<SelfPairingWitness, { mode: 'persistent' }>): SavedPairingRemoval;
  /** Remove exactly this effective session, even if saved trust shares its identity. */
  removeSession(original: Extract<SelfPairingWitness, { mode: 'session' }>): void;
  /** Scope cleanup to the removed witness, never a newly accepted or saved shadow pairing. */
  finish(original: SelfPairingWitness): void;
}

/** Pure ordering model, not a generic revoke implementation. No callbacks await,
 * no automatic retry/rollback, and no claim of cross-file atomicity. */
export function removeOwnPairing(deps: SelfPairingRemovalDependencies): SelfPairingRemovalResult {
  let original: SelfPairingWitness;
  try { deps.current(); original = deps.capture(); original.current(); }
  catch { return { outcome: 'refused', reason: 'retired' }; }
  const current = () => { deps.current(); original.current(); };
  let touched = false, saving = false, unconfirmed = false;
  try {
    if (original.mode === 'persistent') {
      try { deps.assertWritable(); }
      catch { return { outcome: 'refused', reason: 'unavailable' }; }
      current();
      if (original.member) {
        touched = true; // A throwing tombstone/broadcast may already have changed another file/peer.
        deps.noteMemberRemoval(original);
        current();
      }
      saving = true;
      const result = deps.removeSaved(original);
      if (result === 'not-removed') return touched ? { outcome: 'unconfirmed', pairingMode: original.mode }
        : { outcome: 'refused', reason: 'not-removed' };
      touched = true;
      if (result === 'unconfirmed') return { outcome: 'unconfirmed', pairingMode: original.mode };
      unconfirmed = result === 'removed-unconfirmed';
    } else {
      current();
      touched = true;
      deps.removeSession(original);
    }
    // Original.current() must now be false: do not reauthorize as the removed identity.
    deps.finish(original);
    return unconfirmed ? { outcome: 'unconfirmed', pairingMode: original.mode }
      : { outcome: 'revoked', pairingMode: original.mode };
  } catch {
    // An unexpected save exception may follow its rename. Only the storage
    // adapter's explicit not-removed disposition proves a pre-commit failure.
    return touched || saving
      ? { outcome: 'unconfirmed', pairingMode: original.mode }
      : { outcome: 'refused', reason: 'retired' };
  }
}

export interface PairingRecoveryDependencies {
  current(): void;
  /** Observation only, including listener/TLS readiness. Never start or widen it. */
  prepare(): Promise<{ available: boolean; paused: boolean }>;
  assertWritable(): void;
  /** Reuse normal PIN issuance/pause helpers. Synchronous and locally equivalent.
   * The adapter owns normal link validation, one-use PIN and expiration. */
  issueCode(action: PairingRecoveryAction): PairingRecoveryCode;
}

/** A local Allow pairing decision remains explicit. A display request cannot
 * silently unlock brute-force protection or choose on the person's behalf. */
export async function recoverPairing(action: PairingRecoveryAction, deps: PairingRecoveryDependencies): Promise<PairingRecoveryResult> {
  let issuing = false;
  try {
    deps.current();
    let ready: Awaited<ReturnType<PairingRecoveryDependencies['prepare']>>;
    try { ready = await deps.prepare(); }
    catch { return { outcome: 'refused', reason: 'unavailable' }; }
    deps.current();
    if (!ready.available) return { outcome: 'refused', reason: 'unavailable' };
    if (ready.paused && action !== 'allow-pairing') return { outcome: 'refused', reason: 'paused' };
    try { deps.assertWritable(); }
    catch { return { outcome: 'refused', reason: 'unavailable' }; }
    deps.current();
    issuing = true;
    const code = deps.issueCode(action);
    deps.current();
    return { outcome: 'ready', code };
  } catch {
    return issuing ? { outcome: 'unconfirmed' } : { outcome: 'refused', reason: 'retired' };
  }
}
