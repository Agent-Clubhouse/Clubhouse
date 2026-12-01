import { randomUUID } from 'crypto';
import type { AnnexPeer } from '../../shared/types';

/** Process-local effective pairing lifetimes, separate from connection lifetime or display edits. */
export class HumanPairingLifetimes {
  private readonly observed = new Map<string, { frame: string; key: string }>();
  private readonly sessions = new WeakMap<AnnexPeer, string>();
  constructor(private readonly read: (fingerprint: string) => { peer: AnnexPeer; session: boolean } | undefined,
    private readonly trustOf: (peer: AnnexPeer) => unknown) {}
  private sample(fingerprint: string) {
    let selected: ReturnType<HumanPairingLifetimes['read']>;
    try { selected = this.read(fingerprint); } catch { selected = undefined; }
    if (!selected) { this.observed.delete(fingerprint); return undefined; }
    const { peer, session } = selected;
    let incarnation: string | undefined;
    if (session) {
      incarnation = this.sessions.get(peer);
      if (!incarnation) { incarnation = randomUUID(); this.sessions.set(peer, incarnation); }
    }
    const frame = JSON.stringify([session ? 'session' : 'saved', this.trustOf(peer), peer.kind, incarnation]);
    let observed = this.observed.get(fingerprint);
    if (!observed || observed.frame !== frame) { observed = { frame, key: randomUUID() }; this.observed.set(fingerprint, observed); }
    return observed;
  }
  capture(fingerprint: string) {
    const key = this.sample(fingerprint)?.key;
    return { key, current: () => key !== undefined && this.sample(fingerprint)?.key === key };
  }
  /** Presence emits synchronously, so remove/re-add and mode transitions cannot disappear in a UI debounce. */
  observe(): void { for (const fingerprint of this.observed.keys()) this.sample(fingerprint); }
  /** A newly accepted PIN pairing starts a lifetime even if all saved trust scalars happen to match. */
  renew(fingerprint: string): void { this.observed.delete(fingerprint); }
}
