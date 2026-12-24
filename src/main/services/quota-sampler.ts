/** Activity-gated scheduling only. The injected reader owns token-free probing, cache, backoff and single-flight. */
import { antigravityGroupForModel, type QuotaWindow } from '../../shared/helper-routing';
import type { ChatEvent } from '../../shared/chat/events';
import type { QuotaActivity } from '../../shared/quota-pace';

export const QUOTA_SAMPLE_INTERVAL_MS = 10 * 60_000;

export interface QuotaSamplerSession {
  provider: string;
  helper: boolean;
  model?: string;
}

/**
 * The model a session runs on: the last one it reported, else the saved one.
 * null/default/unrecognized live reports deliberately suppress a stale saved pool.
 */
export function sessionModel(events: readonly ChatEvent[] = [], savedModel?: string): string | undefined {
  let liveModel: string | null | undefined;
  for (const event of events) {
    if ((event.type === 'session_started' || event.type === 'session_info') && event.data.model !== undefined) liveModel = event.data.model;
    else if (event.type === 'model_changed') liveModel = event.data.modelId;
  }
  const model = liveModel !== undefined ? liveModel : savedModel;
  return model && model !== 'default' ? model : undefined;
}

export interface QuotaSamplerDependencies {
  activeSessions(): readonly QuotaSamplerSession[];
  /** Enabled reader providers only; unsupported and disabled CLIs must never be probed. */
  enabledReaders(): readonly string[];
  readQuota(provider: string): Promise<unknown>;
  onActivityChanged(listener: () => void): () => void;
  reportError(error: unknown): void;
}

export class QuotaSampler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private running = false;
  private inFlight = false;
  private nextDueAt = 0;

  constructor(private readonly deps: QuotaSamplerDependencies) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribe = this.deps.onActivityChanged(() => this.refresh());
    this.refresh();
  }

  /** No cooldown polling: the last active session going idle removes the timer immediately. */
  private refresh(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      if (!this.running || this.inFlight || !this.deps.activeSessions().length) return;
      this.timer = setTimeout(() => { void this.sample(); }, Math.max(0, this.nextDueAt - performance.now()));
      this.timer.unref?.();
    } catch (err) {
      // telemetry-exempt: reported; a failed activity snapshot must not leave an idle timer.
      this.deps.reportError(err);
    }
  }

  private async sample(): Promise<void> {
    this.timer = undefined;
    if (!this.running || this.inFlight) return;
    this.inFlight = true;
    try {
      if (!this.deps.activeSessions().length) return;
      // Serial admission rechecks activity and settings before each probe, including after a slow read.
      for (const provider of new Set(this.deps.enabledReaders())) {
        if (!this.running || !this.deps.activeSessions().length) break;
        if (!this.deps.enabledReaders().includes(provider)) continue;
        try { await this.deps.readQuota(provider); }
        catch (err) {
          // telemetry-exempt: reader failure reported by the injected production logger.
          this.deps.reportError(err);
        }
      }
    } catch (err) {
      // telemetry-exempt: schedule/snapshot failures are reported without breaking session lifecycle.
      this.deps.reportError(err);
    } finally {
      this.inFlight = false;
      this.nextDueAt = performance.now() + QUOTA_SAMPLE_INTERVAL_MS;
      this.refresh();
    }
  }

  /** Synchronous completion-time attribution; unidentifiable model pools remain untagged. */
  activityFor(provider: string, window: QuotaWindow, windows: readonly QuotaWindow[]): QuotaActivity | undefined {
    const sessions = this.deps.activeSessions().filter((s) => s.provider === provider);
    const counts: QuotaActivity = { fixedActive: 0, helperActive: 0 };
    for (const session of sessions) {
      if (window.name === 'agy_bucket') {
        const groups = windows.filter((w) => w.name === 'agy_bucket').map((w) => ({ group: w.group ?? '', ...(w.models && { models: w.models }) }));
        const group = session.model ? antigravityGroupForModel(session.model, groups) : undefined;
        if (!group) return undefined;
        if (group !== window.group) continue;
      }
      if (session.helper) counts.helperActive++;
      else counts.fixedActive++;
    }
    return counts;
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  dispose(): void { this.stop(); }
}
