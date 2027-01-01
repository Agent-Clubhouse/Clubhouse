import { randomBytes, randomUUID } from 'node:crypto';
import { REMOTE_FILE_WATCH_LIMITS as LIMIT, type RemoteFileWatchTicket, type RemoteFileWatchBatch, type RemoteFileWatchEvent, type RemoteFileWatchIntent } from '../../shared/remote-file-watch';
export class RemoteFileWatchError extends Error { constructor(readonly code: string) { super(code); } }
const fail = (code: string): never => { throw new RemoteFileWatchError(code); };
export interface RemoteWatchSink { events(events: RemoteFileWatchEvent[]): void; reset(): void; error(code: string): void }
export interface RemoteWatchSource { close(): void }
/** Host-only admission witness; no caller-selected authority, path or transport. */
export interface RemoteWatchTarget {
  current(): void;
  open(sink: RemoteWatchSink): Promise<RemoteWatchSource>;
}
interface Entry {
  id: string; token: string; generation: string; owner: string; pair: string; window: string; target: RemoteWatchTarget;
  source?: RemoteWatchSource; retired: boolean; opening: boolean; expires: number; sequence: number;
  events: Array<{ sequence: number; event: RemoteFileWatchEvent }>; ack: number; bytes: number; state: RemoteFileWatchBatch['state']; error?: string;
  waiter?: { after: number; resolve(value: RemoteFileWatchBatch): void; reject(error: Error): void; cleanup(): void };
}
/** No global event replay: one original-owner lease, one waiting poll and one private batch buffer. */
export class RemoteFileWatches {
  private readonly entries = new Map<string, Entry>();
  private timer?: ReturnType<typeof setTimeout>;
  constructor(onOwnersChanged: (listener: () => void) => () => void,
    private readonly now: () => number = () => performance.now()) {
    this.unsubscribe = onOwnersChanged(() => this.revalidate());
  }
  private readonly unsubscribe: () => void;
  private schedule() {
    clearTimeout(this.timer);
    const expires = Math.min(...[...this.entries.values()].map(r => r.expires));
    if (!Number.isFinite(expires)) return;
    this.timer = setTimeout(() => { for (const r of this.entries.values()) if (r.expires <= this.now()) { if (r.retired) this.entries.delete(r.id); else this.close(r, 'watch_expired'); } this.schedule(); }, Math.max(1, expires - this.now()));
    this.timer.unref?.();
  }
  private batch(r: Entry): RemoteFileWatchBatch {
    const events: RemoteFileWatchEvent[] = []; let bytes = 1024, sequence = r.ack;
    if (r.state === 'active') for (const queued of r.events) {
      const size = Buffer.byteLength(JSON.stringify(queued.event)) + 1;
      if (events.length >= LIMIT.events || bytes + size > LIMIT.responseBytes) break;
      events.push(queued.event); sequence = queued.sequence; bytes += size;
    }
    return { version: 1, watch: r.id, generation: r.generation, sequence: r.retired ? r.sequence : sequence,
      events, state: r.state, ...(r.error && { error: r.error }) };
  }
  private flush(r: Entry) {
    if (!r.waiter || r.sequence <= r.waiter.after && r.state === 'active') return;
    const waiting = r.waiter; r.waiter = undefined; waiting.cleanup(); waiting.resolve(this.batch(r));
  }

  private trimTombstones(pair: string) {
    const oldest = (entries: Entry[]) => entries.sort((a, b) => a.expires - b.expires);
    const own = oldest([...this.entries.values()].filter(r => r.retired && r.pair === pair));
    for (const r of own.slice(0, Math.max(0, own.length - LIMIT.tombstonesPerPair))) this.entries.delete(r.id);
    const all = oldest([...this.entries.values()].filter(r => r.retired));
    for (const r of all.slice(0, Math.max(0, all.length - LIMIT.host))) this.entries.delete(r.id);
  }
  private close(r: Entry, error: string, reset = false) {
    if (r.retired) return;
    r.retired = true; r.state = reset ? 'reset' : 'closed'; r.error = error; r.events = []; r.bytes = 0; r.sequence++;
    try { r.source?.close(); } catch { /* telemetry-exempt: teardown of one failed native watcher must not retain the other leases. */ } r.source = undefined; r.expires = this.now() + LIMIT.leaseMs; this.flush(r);
    if (r.opening) this.entries.delete(r.id);
    else this.trimTombstones(r.pair);
  }
  revalidate() {
    for (const r of this.entries.values()) {
      try { r.target.current(); } catch { /* telemetry-exempt: a revoked target closes the watch as watch_authorization_revoked */ this.close(r, 'watch_authorization_revoked'); }
    }
    this.schedule();
  }
  private current(r: Entry) {
    if (r.retired || this.entries.get(r.id) !== r) return fail('watch_unavailable');
    if (r.expires <= this.now()) { this.close(r, 'watch_expired'); return fail('watch_unavailable'); }
    try { r.target.current(); } catch { /* telemetry-exempt: a revoked target closes the watch and refuses as watch_authorization_revoked */ this.close(r, 'watch_authorization_revoked'); return fail('watch_authorization_revoked'); }
  }
  private lookup(owner: string, window: string, ticket: RemoteFileWatchTicket, closed = false) {
    const r = this.entries.get(ticket.watch);
    if (!r || r.owner !== owner || r.window !== window || r.token !== ticket.token || r.generation !== ticket.generation) return fail('watch_unavailable');
    if (r.retired && r.expires <= this.now()) { this.entries.delete(r.id); return fail('watch_unavailable'); }
    // Even a minimal terminal disposition is private to the original live stream/owner.
    try { r.target.current(); } catch { /* telemetry-exempt: a revoked target closes the watch and refuses as watch_authorization_revoked */ this.close(r, 'watch_authorization_revoked'); return fail('watch_authorization_revoked'); }
    if (!r.retired || !closed) this.current(r); return r;
  }
  async start(owner: string, window: string, intent: RemoteFileWatchIntent, target: RemoteWatchTarget, pair = owner): Promise<RemoteFileWatchTicket> {
    target.current();
    if (intent.version !== 1 || typeof intent.glob !== 'string' || !intent.glob || Buffer.byteLength(intent.glob) > LIMIT.pathBytes) return fail('watch_invalid');
    if (this.entries.size >= LIMIT.host * 2 || [...this.entries.values()].filter(r => !r.retired).length >= LIMIT.host || ([...this.entries.values()].filter(r => !r.retired && r.pair === pair).length >= LIMIT.perPair || [...this.entries.values()].filter(r => r.pair === pair).length >= LIMIT.perPair + LIMIT.tombstonesPerPair)
      || [...this.entries.values()].filter(r => !r.retired && r.pair === pair && r.window === window).length >= LIMIT.perWindow) return fail('watch_busy');
    const r: Entry = { id: randomUUID(), token: randomBytes(32).toString('hex'), generation: randomUUID(), owner, pair, window, target,
      retired: false, opening: true, expires: this.now() + LIMIT.leaseMs, sequence: 0, ack: 0, events: [], bytes: 0, state: 'active' };
    this.entries.set(r.id, r); this.schedule();
    try {
      const source = await target.open({
        events: events => {
          try { this.current(r); } catch { /* telemetry-exempt: current() already closed a stale or revoked watch; later events are dropped */ return; }
          for (const event of events) {
            if (!['created', 'modified', 'deleted'].includes(event.type) || typeof event.path !== 'string' || !event.path || event.path.startsWith('/') || event.path.startsWith('\\')
              || /^[a-z]:/i.test(event.path) || event.path.split('/').includes('..') || event.path.includes('\0') || Buffer.byteLength(event.path) > LIMIT.pathBytes) { this.close(r, 'watch_failed'); return; }
            const size = Buffer.byteLength(JSON.stringify(event));
            if (r.events.length >= LIMIT.pending || size > LIMIT.pathBytes + 128 || r.bytes + size > LIMIT.responseBytes * 4) { this.close(r, 'watch_overflow', true); return; }
            r.events.push({ event, sequence: ++r.sequence }); r.bytes += size;
          }
          this.flush(r);
        },
        reset: () => this.close(r, 'watch_overflow', true),
        error: () => this.close(r, 'watch_failed'),
      });
      r.source = source;
      if (r.retired) { source.close(); return fail('watch_unavailable'); }
      this.current(r); r.opening = false; return { version: 1, watch: r.id, token: r.token, generation: r.generation };
    } catch (error) { this.close(r, 'watch_failed'); throw error instanceof RemoteFileWatchError ? error : new RemoteFileWatchError('watch_failed'); }
  }
  async poll(owner: string, window: string, ticket: RemoteFileWatchTicket, after: number, signal: AbortSignal, pollMs: number = LIMIT.pollMs): Promise<RemoteFileWatchBatch> {
    const r = this.lookup(owner, window, ticket, true);
    if (!Number.isSafeInteger(pollMs) || pollMs < LIMIT.debounceMs || pollMs > LIMIT.pollMs || !Number.isSafeInteger(after) || after < r.ack || after > r.sequence || signal.aborted) return fail('watch_invalid');
    if (r.retired) return this.batch(r);
    if (r.waiter) return fail('watch_poll_in_progress');
    r.events = r.events.filter(queued => queued.sequence > after); r.ack = after; r.bytes = r.events.reduce((n, q) => n + Buffer.byteLength(JSON.stringify(q.event)), 0);
    r.expires = this.now() + LIMIT.leaseMs; this.schedule();
    if (r.sequence > after) return this.batch(r);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (r.waiter !== waiting) return;
        try { this.current(r); } catch (error) { /* telemetry-exempt: the refusal rejects the waiting poll */ waiting.cleanup(); r.waiter = undefined; reject(error); return; }
        r.waiter = undefined; waiting.cleanup(); resolve(this.batch(r));
      }, pollMs);
      timer.unref?.();
      const aborted = () => { if (r.waiter !== waiting) return; r.waiter = undefined; waiting.cleanup(); this.close(r, 'watch_cancelled'); reject(new RemoteFileWatchError('watch_cancelled')); };
      const waiting = { after, resolve, reject, cleanup: () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); } };
      r.waiter = waiting; signal.addEventListener('abort', aborted, { once: true }); if (signal.aborted) aborted();
    });
  }
  /** Last-await route fence: a stopped/failed lease cannot publish a previously resolved active batch. */
  currentBatch(owner: string, window: string, ticket: RemoteFileWatchTicket): RemoteFileWatchBatch { return this.batch(this.lookup(owner, window, ticket, true)); }
  stop(owner: string, window: string, ticket: RemoteFileWatchTicket) { this.close(this.lookup(owner, window, ticket, true), 'watch_stopped'); this.schedule(); }
  dispose() { this.unsubscribe(); clearTimeout(this.timer); for (const r of this.entries.values()) this.close(r, 'watch_host_stopped'); this.entries.clear(); }
}
