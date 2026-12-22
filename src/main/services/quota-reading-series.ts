/**
 * One way to compare two readings of a plan-limit window (#5472). Callers say
 * how close two reset times have to be; whether they are one window is always
 * `sameReset`. Pure: no persistence, clock or logging.
 */
import { sameReset, SAME_RESET_TOLERANCE_MS } from '../../shared/quota-pace';

export interface QuotaReading {
  atMs: number;
  /** Absent when the provider gave no percentage. */
  usedBp?: number;
  /** Null when the reading names no reset. */
  resetsAtMs: number | null;
}

export interface QuotaWindowDelta {
  previous: QuotaReading;
  /** As `sameReset` says, so two untimed readings count as one window. */
  sameWindow: boolean;
  /** Current less previous, whatever the window; absent unless both have a percentage. */
  deltaBp?: number;
  spanMs: number;
}

export function quotaWindowDelta(previous: QuotaReading, current: QuotaReading, toleranceMs = SAME_RESET_TOLERANCE_MS): QuotaWindowDelta {
  return {
    previous,
    sameWindow: sameReset(previous.resetsAtMs, current.resetsAtMs, toleranceMs),
    ...(previous.usedBp !== undefined && current.usedBp !== undefined && { deltaBp: current.usedBp - previous.usedBp }),
    spanMs: current.atMs - previous.atMs,
  };
}

/**
 * The latest reading of each window, so the next one can be compared with it.
 * In memory only, and owned by whoever creates it.
 */
export class QuotaReadingSeries {
  private readonly latest = new Map<string, Map<string, QuotaReading>>();

  /**
   * Records windows read at the same moment, all or none: undefined, and nothing
   * changes, when any of them already has a reading that new. Otherwise each
   * window that had an earlier reading says how it changed.
   */
  recordTogether<W extends string>(
    seriesKey: string, atMs: number, readings: Record<W, Omit<QuotaReading, 'atMs'>>, toleranceMs = SAME_RESET_TOLERANCE_MS,
  ): Partial<Record<W, QuotaWindowDelta>> | undefined {
    const windows = this.latest.get(seriesKey) ?? new Map<string, QuotaReading>();
    const windowKeys = Object.keys(readings) as W[];
    if (windowKeys.some((key) => {
      const previous = windows.get(key);
      return previous !== undefined && atMs <= previous.atMs;
    })) return undefined;
    const deltas: Partial<Record<W, QuotaWindowDelta>> = {};
    for (const key of windowKeys) {
      const current = { ...readings[key], atMs };
      const previous = windows.get(key);
      if (previous) deltas[key] = quotaWindowDelta(previous, current, toleranceMs);
      windows.set(key, current);
    }
    this.latest.set(seriesKey, windows);
    return deltas;
  }

  forget(seriesKey: string): void {
    this.latest.delete(seriesKey);
  }

  clear(): void {
    this.latest.clear();
  }
}
