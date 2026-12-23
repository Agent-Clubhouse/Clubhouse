/** A sliding-window limit on calls per key. Bounded in keys too, so a hostile peer can't grow it. */
export class CallWindow {
  private readonly times = new Map<string, number[]>();
  constructor(private readonly calls: number, private readonly windowMs: number, private readonly maxKeys: number) {}

  /** Counts a call at `now` and returns true, or returns false and counts nothing. */
  admit(key: string, now: number): boolean {
    // A time ahead of `now` is from before the clock was set back; it doesn't count.
    const recent = (times: readonly number[]) => times.filter((at) => now >= at && now - at < this.windowMs);
    for (const [other, times] of this.times) if (!recent(times).length) this.times.delete(other);
    const times = recent(this.times.get(key) ?? []);
    if (times.length >= this.calls || !this.times.has(key) && this.times.size >= this.maxKeys) return false;
    this.times.set(key, [...times, now]);
    return true;
  }

  clear(): void { this.times.clear(); }
}
