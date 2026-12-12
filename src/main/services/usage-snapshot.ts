/** Staged snapshot service. Existing consumers are wired in a later slice. */
import { randomUUID } from 'node:crypto';
import { createUsageSnapshot, type UsageSnapshotBundle } from '../../shared/usage-snapshot';
import type { UsageSummary, UsageSummaryDays, UsageSummaryOptions } from '../../shared/usage-summary';
import { appLog } from './log-service';
import { readUsageSummary } from './usage-summary';

type SnapshotListener = (bundle: UsageSnapshotBundle) => void;
interface SnapshotDependencies {
  readSummary?: (days: UsageSummaryDays, options?: UsageSummaryOptions) => Promise<UsageSummary>;
  now?: () => number;
  newId?: () => string;
}

/** Two period slots only. Reads retain the existing reader's collection/cache behavior. */
export function createUsageSnapshotService(deps: SnapshotDependencies = {}) {
  const read = deps.readSummary ?? readUsageSummary;
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  const latest = new Map<UsageSummaryDays, UsageSnapshotBundle>();
  const generations = new Map<UsageSummaryDays, number>();
  const listeners = new Set<SnapshotListener>();

  return {
    async read(days: UsageSummaryDays, options?: UsageSummaryOptions): Promise<UsageSnapshotBundle> {
      if (days !== 1 && days !== 7) throw new Error('invalid_usage_period');
      const generation = (generations.get(days) ?? 0) + 1;
      generations.set(days, generation);
      const summary = options ? await read(days, options) : await read(days);
      if (summary.days !== days) throw new Error('usage_snapshot_period_mismatch');
      const bundle = createUsageSnapshot(summary, { id: newId(), readAt: new Date(now()).toISOString() });
      // A slower earlier read cannot replace the newer request for this period.
      if (generations.get(days) === generation) {
        latest.set(days, bundle);
        for (const listener of listeners) {
          try { listener(bundle); } catch {
            appLog('core:usage', 'warn', 'Usage snapshot listener failed');
          }
        }
      }
      return bundle;
    },
    peek(days: UsageSummaryDays): UsageSnapshotBundle | null {
      return latest.get(days) ?? null;
    },
    /** Subscriptions never trigger collection, timers or provider probes. */
    subscribe(listener: SnapshotListener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const usageSnapshots = createUsageSnapshotService();
