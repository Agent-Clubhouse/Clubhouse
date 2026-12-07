/**
 * Per-plugin resource budget tracker for isolated community plugin runtimes
 * (#4939 step 4), modelled directly on `HtmlPreviewBudget`
 * (`src/main/services/html-preview-budget.ts`).
 *
 * Independent of the plugin's JS event loop. Every sample contributes actual
 * cumulative CPU time (not resettable percentages), checks working-set memory,
 * and asserts that the plugin frame remains in a distinct OS process from the
 * host renderer.
 */
import {
  PLUGIN_ISOLATION_WATCHDOG_LIMITS,
  type PluginIsolationRetireReason,
  type PluginIsolationWatchdogLimits,
} from '../../shared/plugin-isolation-runtime-types';

export interface PluginIsolationSample {
  readonly pid: number;
  readonly ownerPid: number;
  readonly cpuSeconds?: number;
  readonly memoryKiB?: number;
  readonly now: number;
}

export class PluginIsolationBudget {
  private readonly limits: PluginIsolationWatchdogLimits;
  private pid = 0;
  private previousCpu = 0;
  private cpuWindow: Array<{ at: number; used: number }> = [];

  constructor(limits: Partial<PluginIsolationWatchdogLimits> = {}) {
    this.limits = { ...PLUGIN_ISOLATION_WATCHDOG_LIMITS, ...limits };
  }

  sample(value: PluginIsolationSample): PluginIsolationRetireReason | undefined {
    if (value.pid <= 0 || value.pid === value.ownerPid) {
      return 'process_isolation_lost';
    }
    if (
      !Number.isFinite(value.cpuSeconds)
      || !Number.isFinite(value.memoryKiB)
      || value.cpuSeconds! < 0
      || value.memoryKiB! <= 0
    ) {
      return 'metrics_unavailable';
    }
    if (value.memoryKiB! > this.limits.memoryKiB) {
      return 'memory_budget_exceeded';
    }

    const used = this.pid === value.pid
      ? Math.max(0, value.cpuSeconds! - this.previousCpu)
      : 0;
    this.pid = value.pid;
    this.previousCpu = value.cpuSeconds!;

    this.cpuWindow.push({ at: value.now, used });
    const cutoff = value.now - this.limits.cpuWindowMs;
    this.cpuWindow = this.cpuWindow.filter((entry) => entry.at > cutoff);

    const totalCpu = this.cpuWindow.reduce((sum, entry) => sum + entry.used, 0);
    if (totalCpu > this.limits.cpuSeconds) {
      return 'cpu_budget_exceeded';
    }
    return undefined;
  }
}
