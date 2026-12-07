/**
 * Main-side watchdog for isolated community plugin runtimes (#4939 step 4).
 *
 * Applies hang, CPU, memory, combined-memory, and process-isolation budgets
 * modelled on `html-preview-host.ts` + `html-preview-budget.ts`.
 *
 * Runs only while at least one isolated plugin runtime is registered; dormant
 * and zero-overhead when no isolated plugins are active.
 */
import { app, type ProcessMetric, type WebContents, type WebFrameMain } from 'electron';
import {
  PLUGIN_ISOLATION_WATCHDOG_LIMITS,
  type PluginIsolationRetireReason,
  type PluginIsolationWatchdogLimits,
} from '../../shared/plugin-isolation-runtime-types';
import { PluginIsolationBudget } from './plugin-isolation-budget';
import { appLog } from './log-service';

export interface WatchdogFrameLike {
  readonly origin: string;
  readonly osProcessId: number;
  executeJavaScript(code: string): Promise<unknown>;
}

export interface WatchdogOwnerLike {
  isDestroyed(): boolean;
  getOSProcessId(): number;
  readonly mainFrame: {
    readonly osProcessId: number;
    readonly framesInSubtree: readonly WatchdogFrameLike[];
  };
}

export interface WatchdogEntryInput {
  readonly activationId: string;
  readonly pluginId: string;
  readonly origin: string;
  readonly owner: WatchdogOwnerLike;
  readonly onRetire: (activationId: string, pluginId: string, reason: PluginIsolationRetireReason) => void;
}

interface TrackedRuntime {
  readonly activationId: string;
  readonly pluginId: string;
  readonly origin: string;
  readonly owner: WatchdogOwnerLike;
  readonly ownerPid: number;
  readonly budget: PluginIsolationBudget;
  readonly onRetire: (activationId: string, pluginId: string, reason: PluginIsolationRetireReason) => void;
  probeAt?: number;
  retired: boolean;
}

export interface PluginIsolationWatchdogOptions {
  readonly limits?: Partial<PluginIsolationWatchdogLimits>;
  readonly getAppMetrics?: () => readonly ProcessMetric[];
  readonly now?: () => number;
  readonly setIntervalFn?: typeof setInterval;
  readonly clearIntervalFn?: typeof clearInterval;
}

export class PluginIsolationWatchdog {
  private readonly limits: PluginIsolationWatchdogLimits;
  private readonly getAppMetrics: () => readonly ProcessMetric[];
  private readonly now: () => number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;

  private readonly entries = new Map<string, TrackedRuntime>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: PluginIsolationWatchdogOptions = {}) {
    this.limits = { ...PLUGIN_ISOLATION_WATCHDOG_LIMITS, ...options.limits };
    this.getAppMetrics = options.getAppMetrics ?? (() => app.getAppMetrics());
    this.now = options.now ?? (() => Date.now());
    this.setIntervalFn = options.setIntervalFn ?? setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval;
  }

  track(input: WatchdogEntryInput): void {
    const ownerPid = input.owner.mainFrame?.osProcessId ?? input.owner.getOSProcessId();
    this.entries.set(input.activationId, {
      activationId: input.activationId,
      pluginId: input.pluginId,
      origin: input.origin,
      owner: input.owner,
      ownerPid,
      budget: new PluginIsolationBudget(this.limits),
      onRetire: input.onRetire,
      retired: false,
    });
    this.ensureTimer();
  }

  untrack(activationId: string): boolean {
    const removed = this.entries.delete(activationId);
    if (this.entries.size === 0) {
      this.stopTimer();
    }
    return removed;
  }

  getTrackedCount(): number {
    return this.entries.size;
  }

  isRunning(): boolean {
    return this.timer !== undefined;
  }

  stopAll(): void {
    this.entries.clear();
    this.stopTimer();
  }

  /** Run one watchdog polling tick. Exported for deterministic unit testing. */
  tick(): void {
    if (this.entries.size === 0) {
      this.stopTimer();
      return;
    }

    const now = this.now();
    const metrics = this.getAppMetrics();
    const metricsByPid = new Map<number, ProcessMetric>();
    for (const metric of metrics) {
      metricsByPid.set(metric.pid, metric);
    }

    // Deduplicate combined memory by OS PID so sibling frames in the same OOPIF aren't double-counted.
    const memoryByPid = new Map<number, { memoryKiB: number; entry: TrackedRuntime }>();

    for (const entry of Array.from(this.entries.values())) {
      if (entry.retired) continue;

      if (entry.owner.isDestroyed()) {
        this.untrack(entry.activationId);
        continue;
      }

      const frame = this.findRuntimeFrame(entry);
      if (!frame) {
        // Frame has not yet finished attaching or has already been removed.
        continue;
      }

      const pid = frame.osProcessId;
      if (pid <= 0 || pid === entry.ownerPid) {
        this.retire(entry, 'process_isolation_lost');
        continue;
      }

      const metric = metricsByPid.get(pid);
      if (metric) {
        const failure = entry.budget.sample({
          pid: metric.pid,
          ownerPid: entry.ownerPid,
          cpuSeconds: metric.cpu?.cumulativeCPUUsage,
          memoryKiB: metric.memory?.workingSetSize,
          now,
        });
        if (failure) {
          this.retire(entry, failure);
          continue;
        }
        const mem = metric.memory?.workingSetSize ?? 0;
        if (mem > 0 && !memoryByPid.has(pid)) {
          memoryByPid.set(pid, { memoryKiB: mem, entry });
        }
      }

      // Hang liveness probe: constant no-op expression, matching html-preview-host.ts.
      if (entry.probeAt !== undefined) {
        if (now - entry.probeAt > this.limits.hangMs) {
          this.retire(entry, 'hang_timeout');
          continue;
        }
      } else {
        const began = now;
        entry.probeAt = began;
        void frame.executeJavaScript('void 0').then(
          () => {
            if (entry.probeAt === began) {
              entry.probeAt = undefined;
            }
          },
          () => {
            if (!entry.retired && this.entries.has(entry.activationId)) {
              this.retire(entry, 'render_process_gone');
            }
          },
        );
      }
    }

    // Combined memory budget across all active isolated plugin processes.
    let totalMemoryKiB = 0;
    let largest: { memoryKiB: number; entry: TrackedRuntime } | undefined;
    for (const record of memoryByPid.values()) {
      totalMemoryKiB += record.memoryKiB;
      if (!largest || record.memoryKiB > largest.memoryKiB) {
        largest = record;
      }
    }
    if (totalMemoryKiB > this.limits.totalMemoryKiB && largest) {
      this.retire(largest.entry, 'total_memory_budget_exceeded');
    }
  }

  private findRuntimeFrame(entry: TrackedRuntime): WatchdogFrameLike | undefined {
    try {
      const frames = entry.owner.mainFrame?.framesInSubtree;
      if (!Array.isArray(frames)) return undefined;
      return frames.find((frame) => frame.origin === entry.origin);
    } catch {
      // telemetry-exempt: detached owner mainFrame during window teardown
      return undefined;
    }
  }

  private retire(entry: TrackedRuntime, reason: PluginIsolationRetireReason): void {
    if (entry.retired) return;
    entry.retired = true;
    this.entries.delete(entry.activationId);
    if (this.entries.size === 0) {
      this.stopTimer();
    }
    appLog('core:plugins', 'warn', 'Isolated plugin runtime retired by watchdog', {
      meta: { pluginId: entry.pluginId, reason },
    });
    entry.onRetire(entry.activationId, entry.pluginId, reason);
  }

  private ensureTimer(): void {
    if (this.timer !== undefined) return;
    this.timer = this.setIntervalFn(() => this.tick(), this.limits.sampleMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      this.clearIntervalFn(this.timer);
      this.timer = undefined;
    }
  }
}

export function asWatchdogOwner(owner: WebContents): WatchdogOwnerLike {
  return owner as unknown as WatchdogOwnerLike & { mainFrame: WebFrameMain };
}
