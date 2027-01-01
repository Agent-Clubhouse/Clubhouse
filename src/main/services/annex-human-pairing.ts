import { createHash, randomUUID } from 'crypto';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import type { AnnexPeer } from '../../shared/types';

/** Saved artifact owners survive reload; captured request witnesses remain process-local. */
export class HumanPairingLifetimes {
  private readonly observed = new Map<string, { frame: string; key: string }>();
  private readonly sessions = new WeakMap<AnnexPeer, string>();
  constructor(private readonly read: (fingerprint: string) => { peer: AnnexPeer; session: boolean } | undefined,
    private readonly trustOf: (peer: AnnexPeer) => unknown) {}
  private sample(fingerprint: string) {
    let selected: ReturnType<HumanPairingLifetimes['read']>;
    try { selected = this.read(fingerprint); } catch { selected = undefined; /* telemetry-exempt: an unreadable pairing is treated as no pairing */ }
    if (!selected) { this.observed.delete(fingerprint); return undefined; }
    const { peer, session } = selected;
    let incarnation = session ? undefined : savedPairingIncarnation(peer);
    if (session) {
      incarnation = this.sessions.get(peer);
      if (!incarnation) { incarnation = randomUUID(); this.sessions.set(peer, incarnation); }
    }
    const frame = JSON.stringify([session ? 'session' : 'saved', this.trustOf(peer), peer.kind, incarnation]);
    let observed = this.observed.get(fingerprint);
    if (!observed || observed.frame !== frame) { observed = { frame, key: !session && incarnation
      ? createHash('sha256').update('saved-pairing-v1\0').update(frame).digest('hex') : randomUUID() }; this.observed.set(fingerprint, observed); }
    return observed;
  }
  capture(fingerprint: string) {
    const key = this.sample(fingerprint)?.key;
    const observed = this.observed.get(fingerprint);
    return { key, current: () => key !== undefined && this.sample(fingerprint) === observed };
  }
  /** Presence emits synchronously, so remove/re-add and mode transitions cannot disappear in a UI debounce. */
  observe(): void { for (const fingerprint of this.observed.keys()) this.sample(fingerprint); }
  /** A newly accepted PIN pairing starts a lifetime even if all saved trust scalars happen to match. */
  renew(fingerprint: string): void { this.observed.delete(fingerprint); }
}
