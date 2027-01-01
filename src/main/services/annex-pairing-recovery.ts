import type { PairingRecoveryAction, PairingRecoveryCode, PairingRecoveryResult,
  SelfPairingRemovalResult } from '../../shared/annex-pairing-recovery';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

/** A read-before-remove seam for v1 intents. A new read
 * authorizes one attempt against one effective pairing, never a later pairing
 * with equal certificate scalars. No peer objects, credentials or PINs retained. */
export class SelfPairingReviews {
  private readonly pending = new Map<string, { pairing: string; until: number }>();
  constructor(private readonly now = () => performance.now()) {}
  private time() {
    const value = this.now();
    if (!Number.isFinite(value) || value < 0) throw new Error('pairing_review_unavailable');
    return value;
  }
  issue(pairing: string, current: () => void): string {
    current();
    if (typeof pairing !== 'string' || !pairing || pairing.length > 256) throw new Error('pairing_review_unavailable');
    const now = this.time();
    for (const [key, value] of this.pending) if (value.until <= now) this.pending.delete(key);
    if (this.pending.size >= 128) throw new Error('pairing_review_busy');
    const review = randomUUID();
    this.pending.set(review, { pairing, until: now + 60_000 });
    try { current(); return review; } catch (error) { this.pending.delete(review); throw error; }
  }
  consume(review: unknown, pairing: string, current: () => void): boolean {
    current();
    if (typeof review !== 'string') return false;
    const value = this.pending.get(review);
    if (!value || value.pairing !== pairing) return false;
    this.pending.delete(review); // An admitted attempt is spent before any announcement/save.
    return value.until > this.time();
  }
}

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
  catch { /* telemetry-exempt: a retired pairing is refused with a closed reason. */ return { outcome: 'refused', reason: 'retired' }; }
  const current = () => { deps.current(); original.current(); };
  let touched = false, saving = false, unconfirmed = false;
  try {
    if (original.mode === 'persistent') {
      try { deps.assertWritable(); }
      catch { /* telemetry-exempt: an unwritable store is refused with a closed reason. */ return { outcome: 'refused', reason: 'unavailable' }; }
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
    // telemetry-exempt: returned as a closed outcome, never as native detail.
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
    catch { /* telemetry-exempt: an unavailable pairing store is refused with a closed reason. */ return { outcome: 'refused', reason: 'unavailable' }; }
    deps.current();
    if (!ready.available) return { outcome: 'refused', reason: 'unavailable' };
    if (ready.paused && action !== 'allow-pairing') return { outcome: 'refused', reason: 'paused' };
    try { deps.assertWritable(); }
    catch { /* telemetry-exempt: an unwritable store is refused with a closed reason. */ return { outcome: 'refused', reason: 'unavailable' }; }
    deps.current();
    issuing = true;
    const code = deps.issueCode(action);
    deps.current();
    return { outcome: 'ready', code };
  } catch {
    // telemetry-exempt: returned as a closed outcome (unconfirmed or retired), never as native detail.
    return issuing ? { outcome: 'unconfirmed' } : { outcome: 'refused', reason: 'retired' };
  }
}
