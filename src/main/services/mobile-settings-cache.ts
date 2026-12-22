/**
 * Keeps a phone's settings pages warm: what they show costs CLI probes and
 * model lists, and a page is often opened again within seconds. A value is
 * served as it is while fresh, served once more while a new one is built when a
 * little older, and never past that. It holds display values only: every
 * request is still authorized by its route, before and after the read.
 */

export interface WarmCacheOptions {
  /** Served as it is for this long. */
  freshMs: number;
  /** Then served while a new one is built, up to this age. */
  staleMs: number;
  maxEntries: number;
}

export interface WarmReadOptions<T> {
  /** Build now, whatever is kept, and keep the result. */
  refresh?: boolean;
  /** False when the value just built shouldn't be kept, such as one whose inputs moved while it was read. */
  keep?: (value: T) => boolean;
}

export class WarmCache<T> {
  private readonly entries = new Map<string, { value: T; at: number }>();
  private readonly building = new Map<string, { order: number; result: Promise<T> }>();
  /**
   * For each key being built: how many builds are under way, and the latest-started one that has
   * answered, whether its value was kept or not. Gone with the last build, when no older one is left to come in late.
   */
  private readonly runs = new Map<string, { count: number; answered: number }>();
  private builds = 0;

  constructor(private readonly options: WarmCacheOptions) {}

  async get(key: string, build: () => Promise<T>, { refresh = false, keep }: WarmReadOptions<T> = {}): Promise<T> {
    // A read already on its way may have started before what the person asked to see again.
    if (refresh) return this.run(key, ++this.builds, build, keep);
    const entry = this.entries.get(key);
    const age = entry ? Date.now() - entry.at : Infinity;
    // A clock set back gives a negative age: not trusted.
    if (entry && age >= 0 && age < this.options.staleMs) {
      if (age >= this.options.freshMs) {
        // The next request has the new value, or builds its own once this one is too old.
        this.share(key, build, keep).catch(() => { /* telemetry-exempt: the value being served stays until it's too old, then the request reports it */ });
      }
      return entry.value;
    }
    return this.share(key, build, keep);
  }

  clear(): void {
    this.entries.clear();
    this.building.clear();
    this.runs.clear();
  }

  /** One build at a time per key, for everyone waiting on it. */
  private share(key: string, build: () => Promise<T>, keep?: (value: T) => boolean): Promise<T> {
    const running = this.building.get(key);
    if (running) return running.result;
    const order = ++this.builds;
    const result = this.run(key, order, build, keep).finally(() => {
      if (this.building.get(key)?.order === order) this.building.delete(key);
    });
    this.building.set(key, { order, result });
    return result;
  }

  private async run(key: string, order: number, build: () => Promise<T>, keep?: (value: T) => boolean): Promise<T> {
    const runs = this.runs.get(key) ?? { count: 0, answered: 0 };
    runs.count += 1;
    this.runs.set(key, runs);
    try {
      const value = await build();
      // Not into a cache cleared meanwhile, and not after a build that started later: even one whose value wasn't kept.
      if (this.runs.get(key) !== runs || runs.answered > order) return value;
      runs.answered = order;
      // Whoever asks next shouldn't wait on an older build either.
      if ((this.building.get(key)?.order ?? order) < order) this.building.delete(key);
      this.entries.delete(key);
      if (keep && !keep(value)) return value;
      this.entries.set(key, { value, at: Date.now() });
      if (this.entries.size > this.options.maxEntries) this.entries.delete(this.entries.keys().next().value!);
      return value;
    } finally {
      runs.count -= 1;
      if (runs.count === 0 && this.runs.get(key) === runs) this.runs.delete(key);
    }
  }
}

/** Helper routing, whose key carries its revision. Shorter, because it shows live quota readings. */
export const HELPER_ROUTING_CACHE = { freshMs: 10_000, staleMs: 60_000, maxEntries: 64 } as const;
/** What an agent's settings can be set to: CLIs, their availability and model lists. */
export const AGENT_OPTIONS_CACHE = { freshMs: 30_000, staleMs: 120_000, maxEntries: 64 } as const;

export const helperRoutingCache = new WarmCache<import('../../shared/helper-routing').HelperRoutingSettings>(HELPER_ROUTING_CACHE);
export const agentOptionsCache = new WarmCache<Awaited<ReturnType<typeof import('./mobile-agents').buildAgentOptions>>>(AGENT_OPTIONS_CACHE);

/** Another server run starts cold. */
export function clearMobileSettingsCaches(): void {
  helperRoutingCache.clear();
  agentOptionsCache.clear();
}
