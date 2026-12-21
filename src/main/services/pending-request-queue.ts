/** In-memory queue mechanics. Stores retain their own wire events and approval policy. */
export interface PendingRequestQueueOptions<Entry> {
  key(entry: Entry): string;
  owner?(entry: Entry): string;
  expiry?: {
    at(entry: Entry): number;
    /** Starts historically schedule from their lifetime, even with an injected record time. */
    timer: 'soonest' | { delay(entry: Entry): number };
    expired(entries: Entry[], now: number): void;
  };
  inFlight?: boolean;
}

export type PendingRequestRecordResult<Entry> =
  | { ok: true; entry: Entry; reused: boolean; previous?: Entry }
  | { ok: false; reason: 'too_many'; waiting: number };

export class PendingRequestQueue<Entry, Change> {
  private readonly pending = new Map<string, Entry>();
  private readonly answering = new Map<string, Entry>();
  private readonly listeners = new Set<(change: Change) => void>();
  private readonly owners = new Map<string, Set<string>>();
  private readonly ownerByKey = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: PendingRequestQueueOptions<Entry>) {}

  get(key: string): Entry | undefined { return this.pending.get(key); }
  has(key: string): boolean { return this.pending.has(key); }
  values(): IterableIterator<Entry> { return this.pending.values(); }
  ownerKeys(owner: string): ReadonlySet<string> | undefined { return this.owners.get(owner); }
  ownerOf(key: string): string | undefined { return this.ownerByKey.get(key); }

  emit(change: Change): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // telemetry-exempt: one listener failing must not stop the others
      }
    }
  }

  subscribe(listener: (change: Change) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Admission is lazy: reuse/refusal never creates an id or clones a request. */
  record(policy: {
    mine(entry: Entry): boolean;
    duplicate(entry: Entry): boolean;
    reuse(entry: Entry): boolean;
    limit?: number;
    beforeReplace?(entry: Entry): void;
    create(): Entry;
  }): PendingRequestRecordResult<Entry> {
    let mine = [...this.pending.values()].filter(policy.mine);
    const previous = mine.find(policy.duplicate);
    if (previous) {
      if (policy.reuse(previous)) return { ok: true, entry: previous, reused: true };
      // Grants withdraw changed scope before constructing the replacement;
      // single-slot dispose requests keep the old entry if construction fails.
      if (policy.beforeReplace) {
        this.remove(this.options.key(previous));
        policy.beforeReplace(previous);
      }
      mine = mine.filter((entry) => entry !== previous);
    }
    if (policy.limit !== undefined && mine.length >= policy.limit) return { ok: false, reason: 'too_many', waiting: mine.length };
    const entry = policy.create();
    if (previous && !policy.beforeReplace && this.options.key(previous) !== this.options.key(entry)) this.remove(this.options.key(previous));
    this.put(entry);
    return { ok: true, entry, reused: false, ...(previous && { previous }) };
  }

  put(entry: Entry): void {
    const key = this.options.key(entry);
    // Map.set preserves the slot's insertion order when a dispose replaces it.
    if (this.pending.has(key)) this.detach(key);
    this.pending.set(key, entry);
    const owner = this.options.owner?.(entry);
    if (owner !== undefined) {
      const ids = this.owners.get(owner) ?? new Set<string>();
      ids.add(key);
      this.owners.set(owner, ids);
      this.ownerByKey.set(key, owner);
    }
    const expiry = this.options.expiry;
    if (expiry && expiry.timer !== 'soonest') {
      const timer = setTimeout(() => this.expire(Date.now()), expiry.timer.delay(entry));
      timer.unref?.();
      this.timers.set(key, timer);
    }
    this.schedule();
  }

  remove(key: string): Entry | undefined {
    const entry = this.pending.get(key);
    if (!entry) return undefined;
    this.pending.delete(key);
    this.detach(key);
    this.schedule();
    return entry;
  }

  private detach(key: string): void {
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
    const owner = this.ownerByKey.get(key);
    if (owner !== undefined) {
      const ids = this.owners.get(owner);
      ids?.delete(key);
      if (ids?.size === 0) this.owners.delete(owner);
      this.ownerByKey.delete(key);
    }
  }

  /** Explicit times sweep only; timer delays continue to use the host clock. */
  expire(now: number): void {
    const expiry = this.options.expiry;
    if (!expiry) return;
    const gone = [...this.pending.values()].filter((entry) => expiry.at(entry) <= now);
    for (const entry of gone) this.remove(this.options.key(entry));
    expiry.expired(gone, now);
  }

  private schedule(): void {
    const expiry = this.options.expiry;
    if (!expiry || expiry.timer !== 'soonest') return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const soonest = Math.min(...[...this.pending.values()].map(expiry.at));
    if (!Number.isFinite(soonest)) return;
    this.timer = setTimeout(() => { this.expire(Date.now()); this.schedule(); }, Math.max(0, soonest - Date.now()) + 1);
    this.timer.unref?.();
  }

  take(key: string): Entry | undefined {
    const entry = this.remove(key);
    if (entry && this.options.inFlight) this.answering.set(key, entry);
    return entry;
  }

  taken(key: string): Entry | undefined { return this.answering.get(key); }
  finish(key: string): void { this.answering.delete(key); }

  /** Only a currently unfinished answer may restore, carrying the original private entry. */
  restore(key: string, accept: (entry: Entry) => boolean, restored: (entry: Entry) => Entry): boolean {
    const entry = this.answering.get(key);
    this.answering.delete(key);
    if (!entry || this.pending.has(key) || !accept(entry)) return false;
    this.put(restored(entry));
    return true;
  }

  forgetTaken(predicate: (entry: Entry) => boolean): void {
    for (const [key, entry] of this.answering) if (predicate(entry)) this.answering.delete(key);
  }

  reset(options: { keepListeners?: boolean } = {}): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    this.answering.clear();
    this.owners.clear();
    this.ownerByKey.clear();
    if (!options.keepListeners) this.listeners.clear();
  }
}
