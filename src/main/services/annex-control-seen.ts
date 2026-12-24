/** The requests a target remembers, so one sent again gets its first answer and never runs twice. */
import { createHash } from 'crypto';
import { type ControlErrorCode, type ControlHttpRequest, decodeControlBody } from '../../shared/annex-control-protocol';
import type { ControlResult } from './annex-control-types';

/** How long a target remembers a finished non-read request, so a retry with its id gets the same answer. */
export const SEEN_TTL_MS = 10 * 60_000;
/**
 * Remembered requests per requester, running ones included. The oldest
 * finished one goes first; a running one is never dropped, so at the bound a
 * new non-read request is answered `busy`.
 */
export const SEEN_MAX_PER_PEER = 512;
/** Largest answer kept for a retry. A bigger one is remembered as finished, and a retry gets `replay_unavailable`. */
export const SEEN_RETAIN_MAX_BYTES = 1024 * 1024;

/**
 * A finished request as the target remembers it. `not_retained`: it ran, or may
 * have, but there's no answer to replay: too large to keep, or its handler
 * never completed a response (timed out, cut off, failed). A retry gets
 * `replay_unavailable`, never a made-up answer and never a second run.
 */
export type Stored = { kind: 'response'; response: ControlResult; assertRecoveryCurrent?: () => void } | { kind: 'not_retained' } | { kind: 'error'; code: ControlErrorCode };

interface SeenEntry {
  peer: string;
  digest: string;
  at: number;
  done: Stored | null;
  settled: Promise<Stored>;
}

/**
 * What a target remembers about non-read requests it ran, by requester (identity
 * and certificate) and request id. A retry with the same id and the same request
 * gets the original answer, waiting for it if it's still running. The same id
 * with a different request is a conflict. A new pin starts over.
 */
export class SeenCache {
  private readonly entries = new Map<string, SeenEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  static key(principal: { fingerprint: string; pin: string }, id: string): string {
    return `${principal.fingerprint}\n${principal.pin}\n${id}`;
  }

  private prune(): void {
    const cutoff = this.now() - SEEN_TTL_MS;
    for (const [key, entry] of this.entries) if (entry.done && entry.at < cutoff) this.entries.delete(key);
  }

  /** Without changing anything: `same` (wait for or replay it), `conflict` (another request under that id) or `absent`. */
  peek(key: string, digest: string): { kind: 'same'; settled: Promise<Stored> } | { kind: 'conflict' } | { kind: 'absent' } {
    this.prune();
    const existing = this.entries.get(key);
    if (!existing) return { kind: 'absent' };
    return existing.digest === digest ? { kind: 'same', settled: existing.settled } : { kind: 'conflict' };
  }

  /**
   * `new`: run it and call `finish`. `same` / `conflict` as `peek`. `full`: the
   * requester already has the most remembered requests and none has finished.
   */
  begin(key: string, peer: string, digest: string): { kind: 'new'; finish: (stored: Stored) => void } | { kind: 'same'; settled: Promise<Stored> } | { kind: 'conflict' } | { kind: 'full' } {
    const known = this.peek(key, digest);
    if (known.kind !== 'absent') return known;
    if (!this.makeRoom(peer)) return { kind: 'full' };
    let finish!: (stored: Stored) => void;
    const settled = new Promise<Stored>((resolve) => { finish = resolve; });
    const entry: SeenEntry = { peer, digest, at: this.now(), done: null, settled };
    this.entries.set(key, entry);
    return {
      kind: 'new',
      finish: (stored) => {
        if (entry.done) return;
        entry.done = stored;
        entry.at = this.now();
        finish(stored);
      },
    };
  }

  /** Room for one more of `peer`'s: drops its oldest finished entry if it must. Never a running one. */
  private makeRoom(peer: string): boolean {
    const mine = [...this.entries].filter(([, e]) => e.peer === peer);
    if (mine.length < SEEN_MAX_PER_PEER) return true;
    const oldest = mine.filter(([, e]) => e.done).sort(([, a], [, b]) => a.at - b.at)[0];
    if (!oldest) return false;
    this.entries.delete(oldest[0]);
    return true;
  }

  forgetPeer(fingerprint: string): void {
    for (const [key, entry] of this.entries) if (entry.peer === fingerprint) this.entries.delete(key);
  }

  get size(): number { return this.entries.size; }

  clear(): void { this.entries.clear(); }
}

export const seen = new SeenCache();

export function requestDigest(request: ControlHttpRequest): string {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([request.method, request.path, request.headers?.['content-type'] ?? '']));
  hash.update('\n');
  hash.update(decodeControlBody(request.body, request.encoding));
  return hash.digest('hex');
}
