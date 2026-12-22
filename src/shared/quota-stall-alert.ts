/**
 * Quota stall and near-limit alert model for running durable agents (#4764, part of #4763 Stage 1).
 *
 * Pure shared contract: evaluates token-free QuotaView evidence (reusing
 * helper-routing.ts and quota-pace.ts), tracks per-agent/window deduplication
 * and hysteresis, validates alert shapes, and formats structured Dispatcher
 * messages without ever carrying credentials, prompts, or raw CLI error text.
 */
import {
  antigravityAutoQuota,
  antigravityBucketWindowName,
  antigravityGroupForModel,
  QUOTA_NEAR_LIMIT_PERCENT,
  type QuotaView,
  type QuotaWindowName,
  type QuotaWindowView,
} from './helper-routing';
import { providerDescriptor } from './providers/descriptors';
import { sameReset } from './quota-pace';

export const QUOTA_ALERT_VERSION = 1 as const;
export const QUOTA_ALERT_TAG = '[QUOTA_ALERT]';

/** Tunable defaults; never mutate saved user settings or Auto reserves. */
export const DEFAULT_QUOTA_ALERT_NEAR_LIMIT_PERCENT = QUOTA_NEAR_LIMIT_PERCENT;
/** Usage must drop this many points below nearLimitPercent before re-arming within the same reset window. */
export const DEFAULT_QUOTA_ALERT_HYSTERESIS_DROP_PERCENT = 5;
/** Deduplication window when the provider reports no reset time (e.g. runtime 429 on an unmeasured provider). */
export const DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS = 30 * 60_000;
/** Short coalescing window so simultaneous detections on one provider produce a single Dispatcher alert. */
export const DEFAULT_QUOTA_ALERT_COALESCE_MS = 2_000;
export const QUOTA_ALERT_MAX_BATCH = 20;
export const QUOTA_ALERT_MAX_TRACKED = 500;
export const QUOTA_ALERT_RETENTION_MS = 24 * 60 * 60_000;

export const QUOTA_ALERT_STATES = ['near_limit', 'exhausted'] as const;
export type QuotaAlertState = (typeof QUOTA_ALERT_STATES)[number];

export const QUOTA_ALERT_TRIGGERS = ['provider_quota', 'session_usage', 'runtime_rate_limit'] as const;
export type QuotaAlertTrigger = (typeof QUOTA_ALERT_TRIGGERS)[number];

export const QUOTA_ALERT_SCOPES = ['local', 'remote'] as const;
export type QuotaAlertScope = (typeof QUOTA_ALERT_SCOPES)[number];

export interface QuotaStallAlert {
  version: typeof QUOTA_ALERT_VERSION;
  scope: QuotaAlertScope;
  machine: {
    /** Lowercase Annex machine fingerprint, or 'local' when Annex identity is unavailable. */
    id: string;
    /** Sanitized single-line display name for the host computer. */
    name: string;
  };
  agent: {
    id: string;
    /** Machine-qualified address (`<agentId>@<machine>`) for remote agents, or local id. */
    address: string;
    name: string;
    projectName?: string;
    orchestrates?: boolean;
  };
  /** Provider CLI id (see `PROVIDER_DESCRIPTORS` in `src/shared/providers/descriptors.ts`). */
  provider: string;
  /** 'exhausted' (stalled on quota/limit) vs 'near_limit' (approaching stall). */
  state: QuotaAlertState;
  /** Which observation produced this alert. */
  trigger: QuotaAlertTrigger;
  /** Most constrained window, or null when unmeasured (e.g. runtime rate limit on an unknown-quota provider). */
  limitingWindow: QuotaWindowName | null;
  /** Reported used percentage (0..100) for the limiting window when known, else null. */
  usedPercent: number | null;
  /** Provider-reported ISO-8601 reset timestamp when known, else null. Never fabricated from synthetic cooldowns. */
  resetsAt: string | null;
  /** ISO-8601 timestamp when the underlying observation occurred. */
  observedAt: string;
}

export type QuotaAgentEvaluation =
  | { kind: 'unknown' }
  | {
    kind: 'healthy';
    limitingWindow: QuotaWindowName | null;
    usedPercent: number | null;
    resetsAt: string | null;
  }
  | {
    kind: 'alert';
    state: QuotaAlertState;
    limitingWindow: QuotaWindowName | null;
    usedPercent: number | null;
    resetsAt: string | null;
    observedAt: string;
  };

export interface EvaluateQuotaOptions {
  /** Active/configured model id for model-scoped windows and Antigravity bucket groups. */
  model?: string;
  /** Configurable near-limit warning threshold (1..100). Defaults to QUOTA_NEAR_LIMIT_PERCENT (95). */
  nearLimitPercent?: number;
}

export interface ReadableQuotaWindow {
  windowName: QuotaWindowName;
  usedPercent: number;
  resetsAt: string | null;
  limitReached: boolean;
}

/** Single-line sanitized display text: strips control chars and bounds length. */
export function sanitizeAlertLabel(value: unknown, maxLen = 80, fallback = 'unknown'): string {
  if (typeof value !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex -- Alert labels must strip control characters and line separators before display.
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  return cleaned || fallback;
}

/** Strict ISO-8601 timestamp parser returning canonical UTC ISO string or null. */
export function strictIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function validPercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function clampThreshold(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(1, value));
}

function pickWindowView(view: QuotaView, windowName: QuotaWindowName | undefined): QuotaWindowView | null {
  if (!windowName) return null;
  if (windowName === 'weekly') return view.weekly ?? null;
  if (windowName === 'fiveHour') return view.fiveHour ?? null;
  if (windowName.startsWith('model:')) {
    const target = windowName.slice('model:'.length).toLowerCase();
    return view.modelWindows?.find((m) => m.name.toLowerCase() === target) ?? null;
  }
  if (windowName === 'other' && view.otherWindows?.length) {
    return [...view.otherWindows].sort((a, b) =>
      Number(!!b.limitReached) - Number(!!a.limitReached)
      || (validPercent(b.usedPercent) ?? -1) - (validPercent(a.usedPercent) ?? -1)
      || (parseMs(b.resetsAt) ?? 0) - (parseMs(a.resetsAt) ?? 0),
    )[0] ?? null;
  }
  return null;
}

/** Keep alert and recovery keys identical even when Auto omits a 5-hour
 * reading without a reset in favor of a usable weekly window. */
function projectAgentQuota(providerId: string, quota: QuotaView, now: number, model?: string): QuotaView {
  // A mixed host summary may say available. Restore the running model's
  // own reached evidence before projecting its windows.
  const group = model && quota.state !== 'unknown' && quota.unscopedLimitReached === false
    ? antigravityGroupForModel(model, quota.buckets) : undefined;
  const reached = group && quota.buckets?.find((b) => b.group === group && b.limitReached === true
    && (b.resetsAt === null || Date.parse(b.resetsAt) > now));
  const evidence: QuotaView = reached && quota.state !== 'exhausted'
    ? { ...quota, state: 'exhausted', resetsAt: reached.resetsAt } : quota;
  const projected = antigravityAutoQuota(providerId, evidence, now, { model, group });
  if (!reached || reached.resetsAt !== null || antigravityBucketWindowName(reached.window) !== '5h'
    || projected.state !== 'exhausted' || projected.limitingWindow !== 'other') return projected;

  // Replace only the generic fallback for this explicitly reached bucket.
  const { otherWindows: _fallback, ...reading } = projected;
  return {
    ...reading, state: 'exhausted', limitingWindow: 'fiveHour', resetsAt: null,
    fiveHour: { usedPercent: reached.usedPercent, limitReached: true, resetsAt: null },
  };
}

interface CandidateWindow {
  windowName: QuotaWindowName | null;
  usedPercent: number | null;
  resetsAt: string | null;
  limitReached: boolean;
}

/**
 * Evaluate a provider's QuotaView for one running durable agent.
 *
 * Unknown/unmeasured providers remain explicitly `unknown` and NEVER alert here
 * (only an observed runtime `rate_limited` error produces an alert for them).
 * `exhausted` is NEVER inferred from usedPercent alone: only an explicit
 * provider-reported exhaustion (`state === 'exhausted'` or `limitReached: true`).
 */
export function evaluateQuotaForAgent(
  providerId: string,
  quota: QuotaView | undefined,
  now: number,
  options: EvaluateQuotaOptions = {},
): QuotaAgentEvaluation {
  if (!quota || quota.state === 'unknown') return { kind: 'unknown' };

  const nearLimitPercent = clampThreshold(options.nearLimitPercent, DEFAULT_QUOTA_ALERT_NEAR_LIMIT_PERCENT);
  const projected = projectAgentQuota(providerId, quota, now, options.model);
  if (projected.state === 'unknown') return { kind: 'unknown' };

  const baseView = pickWindowView(projected, projected.limitingWindow);
  const baseSynthetic = baseView?.syntheticReset === true;
  const baseReset = baseSynthetic ? null : strictIsoTimestamp(baseView?.resetsAt ?? projected.resetsAt);
  const baseResetMs = parseMs(baseReset);
  const baseExpired = baseResetMs !== null && baseResetMs <= now;

  const candidates: CandidateWindow[] = [];
  if (!baseExpired) {
    candidates.push({
      windowName: projected.limitingWindow ?? null,
      usedPercent: validPercent(baseView?.usedPercent),
      resetsAt: baseReset,
      limitReached: projected.state === 'exhausted' || baseView?.limitReached === true,
    });
  }

  // Remote helper-routing reads classify provider quota without a specific agent model;
  // also check any exact model-scoped window matching this agent's active model.
  if (options.model && !providerDescriptor(providerId)?.helperRouting.quotaPools && projected.modelWindows?.length) {
    const modelLower = options.model.trim().toLowerCase();
    for (const mw of projected.modelWindows) {
      if (!mw || typeof mw.name !== 'string' || mw.name.toLowerCase() !== modelLower) continue;
      const resetsAt = mw.syntheticReset ? null : strictIsoTimestamp(mw.resetsAt);
      const resetMs = parseMs(resetsAt);
      if (resetMs !== null && resetMs <= now) continue;
      const usedPercent = validPercent(mw.usedPercent);
      const limitReached = mw.limitReached === true;
      if (usedPercent === null && !limitReached) continue;
      candidates.push({
        windowName: `model:${mw.name}` as QuotaWindowName,
        usedPercent,
        resetsAt,
        limitReached,
      });
    }
  }

  if (candidates.length === 0) return { kind: 'unknown' };

  const limiting = [...candidates].sort((a, b) =>
    Number(b.limitReached) - Number(a.limitReached)
    || (b.usedPercent ?? -1) - (a.usedPercent ?? -1)
    || (parseMs(b.resetsAt) ?? 0) - (parseMs(a.resetsAt) ?? 0),
  )[0];

  const observedAt = strictIsoTimestamp(projected.asOf) ?? new Date(now).toISOString();

  if (limiting.limitReached) {
    return {
      kind: 'alert',
      state: 'exhausted',
      limitingWindow: limiting.windowName,
      usedPercent: limiting.usedPercent,
      resetsAt: limiting.resetsAt,
      observedAt,
    };
  }

  if (
    (limiting.usedPercent !== null && limiting.usedPercent >= nearLimitPercent)
    || (limiting.usedPercent === null && projected.state === 'near_limit' && nearLimitPercent <= QUOTA_NEAR_LIMIT_PERCENT)
  ) {
    return {
      kind: 'alert',
      state: 'near_limit',
      limitingWindow: limiting.windowName,
      usedPercent: limiting.usedPercent,
      resetsAt: limiting.resetsAt,
      observedAt,
    };
  }

  return {
    kind: 'healthy',
    limitingWindow: limiting.windowName,
    usedPercent: limiting.usedPercent,
    resetsAt: limiting.resetsAt,
  };
}

/**
 * Extract every currently readable, non-expired window from a QuotaView so
 * per-window hysteresis recovery updates each known window independently while
 * leaving absent/unknown windows untouched.
 */
export function extractReadableWindows(
  providerId: string,
  quota: QuotaView | undefined,
  now: number,
  options: Pick<EvaluateQuotaOptions, 'model'> = {},
): ReadableQuotaWindow[] {
  if (!quota || quota.state === 'unknown') return [];
  const projected = projectAgentQuota(providerId, quota, now, options.model);
  if (projected.state === 'unknown') return [];

  const out: ReadableQuotaWindow[] = [];
  const pushWindow = (windowName: QuotaWindowName, view: QuotaWindowView | null | undefined): void => {
    if (!view) return;
    const usedPercent = validPercent(view.usedPercent);
    if (usedPercent === null) return;
    const rawReset = strictIsoTimestamp(view.resetsAt);
    const rawResetMs = parseMs(rawReset);
    if (rawResetMs !== null && rawResetMs <= now) return;
    out.push({
      windowName,
      usedPercent,
      resetsAt: view.syntheticReset ? null : rawReset,
      limitReached: view.limitReached === true,
    });
  };

  pushWindow('weekly', projected.weekly);
  pushWindow('fiveHour', projected.fiveHour);

  if (options.model && !providerDescriptor(providerId)?.helperRouting.quotaPools && projected.modelWindows?.length) {
    const modelLower = options.model.trim().toLowerCase();
    for (const mw of projected.modelWindows) {
      if (!mw || typeof mw.name !== 'string' || mw.name.toLowerCase() !== modelLower) continue;
      pushWindow(`model:${mw.name}` as QuotaWindowName, mw);
    }
  }

  if (projected.otherWindows?.length) {
    const other = pickWindowView(projected, 'other');
    pushWindow('other', other);
  }

  return out;
}

// ── Deduplication & Hysteresis ──────────────────────────────────────────────

export interface QuotaAlertTrackerOptions {
  nearLimitPercent?: number;
  hysteresisDropPercent?: number;
  unknownResetCooldownMs?: number;
}

interface TrackedAlertEntry {
  key: string;
  alert: QuotaStallAlert;
  state: QuotaAlertState;
  resetsAtMs: number | null;
  alertedAt: number;
}

export function quotaAlertKey(
  machineId: string,
  agentId: string,
  provider: string,
  limitingWindow: QuotaWindowName | null,
): string {
  return `${machineId.toLowerCase()}|${agentId}|${provider}|${limitingWindow ?? 'runtime'}`;
}

/**
 * Per-(machine, agent, provider, window) deduplication and hysteresis tracker.
 *
 * - Suppresses duplicate alerts for the same state within the same reset window.
 * - Escalates immediately from `near_limit` to `exhausted`.
 * - Re-arms when the reset window rolls over (past reset tolerance) or when usage
 *   drops below `nearLimitPercent - hysteresisDropPercent`.
 * - Suppresses repeats when `resetsAt` is unknown for `unknownResetCooldownMs`.
 */
export class QuotaAlertTracker {
  private readonly entries = new Map<string, TrackedAlertEntry>();
  private readonly nearLimitPercent: number;
  private readonly clearPercent: number;
  private readonly unknownResetCooldownMs: number;

  constructor(options: QuotaAlertTrackerOptions = {}) {
    this.nearLimitPercent = clampThreshold(options.nearLimitPercent, DEFAULT_QUOTA_ALERT_NEAR_LIMIT_PERCENT);
    const drop = typeof options.hysteresisDropPercent === 'number' && Number.isFinite(options.hysteresisDropPercent) && options.hysteresisDropPercent >= 0
      ? options.hysteresisDropPercent
      : DEFAULT_QUOTA_ALERT_HYSTERESIS_DROP_PERCENT;
    this.clearPercent = Math.max(0, this.nearLimitPercent - drop);
    this.unknownResetCooldownMs = typeof options.unknownResetCooldownMs === 'number' && Number.isFinite(options.unknownResetCooldownMs) && options.unknownResetCooldownMs >= 0
      ? options.unknownResetCooldownMs
      : DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS;
  }

  /** Read-only check: true when `alert` is not currently deduplicated. */
  wouldEmit(alert: QuotaStallAlert, now: number): boolean {
    this.prune(now);
    const key = quotaAlertKey(alert.machine.id, alert.agent.id, alert.provider, alert.limitingWindow);
    const nextResetMs = parseMs(alert.resetsAt);
    const prev = this.entries.get(key);
    return !prev || this.shouldEmit(prev, alert.state, nextResetMs, now);
  }

  /** Record a delivered alert. Returns true when it was newly emitted, false when deduplicated. */
  recordAlert(alert: QuotaStallAlert, now: number): boolean {
    this.prune(now);
    const key = quotaAlertKey(alert.machine.id, alert.agent.id, alert.provider, alert.limitingWindow);
    const nextResetMs = parseMs(alert.resetsAt);
    const prev = this.entries.get(key);

    if (prev && !this.shouldEmit(prev, alert.state, nextResetMs, now)) {
      return false;
    }

    this.entries.delete(key);
    this.entries.set(key, {
      key,
      alert,
      state: alert.state,
      resetsAtMs: nextResetMs,
      alertedAt: now,
    });
    while (this.entries.size > QUOTA_ALERT_MAX_TRACKED) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return true;
  }

  /** Drop all tracked entries for a stopped or deleted agent. */
  clearAgent(machineId: string, agentId: string): void {
    const prefix = `${machineId.toLowerCase()}|${agentId}|`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  private shouldEmit(prev: TrackedAlertEntry, nextState: QuotaAlertState, nextResetMs: number | null, now: number): boolean {
    // Escalation from approaching stall to actually stalled always fires.
    if (prev.state === 'near_limit' && nextState === 'exhausted') return true;
    // Prior window already reset.
    if (prev.resetsAtMs !== null && now >= prev.resetsAtMs) return true;
    // Provider reported a new reset window (beyond provider jitter tolerance).
    if (prev.resetsAtMs !== null && nextResetMs !== null && !sameReset(prev.resetsAtMs, nextResetMs)) return true;
    // Same severity with unknown reset time: respect cooldown.
    if (nextResetMs === null && prev.resetsAtMs === null) {
      return now - prev.alertedAt >= this.unknownResetCooldownMs;
    }
    // Same window and equal or lower severity: suppress.
    return false;
  }

  /**
   * Update hysteresis recovery independently for each readable window.
   * Unknown or absent windows are never cleared here.
   */
  recordWindowReadings(
    machineId: string,
    agentId: string,
    provider: string,
    windows: readonly ReadableQuotaWindow[],
    now: number,
  ): void {
    this.prune(now);
    if (windows.length === 0) return;
    const prefix = `${machineId.toLowerCase()}|${agentId}|${provider}|`;
    const byWindow = new Map<string, ReadableQuotaWindow>();
    for (const w of windows) byWindow.set(w.windowName.toLowerCase(), w);

    for (const [key, entry] of [...this.entries]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.resetsAtMs !== null && now >= entry.resetsAtMs) {
        this.entries.delete(key);
        continue;
      }
      if (entry.alert.limitingWindow === null) {
        // Re-arm an unknown-window runtime stall only if every readable window is clearly healthy.
        if (windows.every((w) => !w.limitReached && w.usedPercent < this.clearPercent)) {
          this.entries.delete(key);
        }
        continue;
      }
      const reading = byWindow.get(entry.alert.limitingWindow.toLowerCase());
      // Window not present in this reading -> unknown; leave untouched.
      if (!reading || reading.limitReached) continue;
      const nextResetMs = parseMs(reading.resetsAt);
      if (entry.resetsAtMs !== null && nextResetMs !== null && !sameReset(entry.resetsAtMs, nextResetMs)) {
        this.entries.delete(key);
        continue;
      }
      if (reading.usedPercent < this.clearPercent) {
        this.entries.delete(key);
      }
    }
  }

  /**
   * Observe a single healthy window reading for an agent/provider. Re-arms
   * tracked alerts when the window rolled over or usage dropped below clearPercent.
   */
  recordHealthy(
    machineId: string,
    agentId: string,
    provider: string,
    limitingWindow: QuotaWindowName | null,
    usedPercent: number | null,
    resetsAt: string | null,
    now: number,
  ): void {
    if (limitingWindow !== null && usedPercent !== null) {
      this.recordWindowReadings(machineId, agentId, provider, [
        { windowName: limitingWindow, usedPercent, resetsAt, limitReached: false },
      ], now);
      return;
    }
    this.prune(now);
    const prefix = `${machineId.toLowerCase()}|${agentId}|${provider}|`;
    const nextResetMs = parseMs(resetsAt);
    for (const [key, entry] of [...this.entries]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.resetsAtMs !== null && now >= entry.resetsAtMs) {
        this.entries.delete(key);
        continue;
      }
      const sameWindow = entry.alert.limitingWindow === limitingWindow || entry.alert.limitingWindow === null;
      if (!sameWindow) continue;
      if (entry.resetsAtMs !== null && nextResetMs !== null && !sameReset(entry.resetsAtMs, nextResetMs)) {
        this.entries.delete(key);
        continue;
      }
      if (usedPercent !== null && usedPercent < this.clearPercent) {
        this.entries.delete(key);
      }
    }
  }

  /**
   * Observe an unknown quota reading. Never alerts and never clears an active
   * runtime stall prematurely; only prunes expired windows.
   */
  recordUnknown(machineId: string, agentId: string, provider: string, now: number): void {
    const prefix = `${machineId.toLowerCase()}|${agentId}|${provider}|`;
    for (const [key, entry] of [...this.entries]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.resetsAtMs !== null && now >= entry.resetsAtMs) this.entries.delete(key);
    }
  }

  /** Active (non-expired) alerts currently tracked. */
  getActive(now: number): QuotaStallAlert[] {
    this.prune(now);
    return [...this.entries.values()]
      .filter((entry) =>
        entry.resetsAtMs !== null
          ? entry.resetsAtMs > now
          : now - entry.alertedAt < this.unknownResetCooldownMs,
      )
      .map((entry) => entry.alert);
  }

  prune(now: number): void {
    for (const [key, entry] of [...this.entries]) {
      const expiredReset = entry.resetsAtMs !== null && now >= entry.resetsAtMs;
      const expiredUnknown = entry.resetsAtMs === null && now - entry.alertedAt >= this.unknownResetCooldownMs;
      const tooOld = now - entry.alertedAt >= QUOTA_ALERT_RETENTION_MS;
      if (expiredReset || expiredUnknown || tooOld) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

// ── Validation & Formatting ─────────────────────────────────────────────────

export function isQuotaStallAlert(value: unknown): value is QuotaStallAlert {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  if (a.version !== QUOTA_ALERT_VERSION) return false;
  if (!QUOTA_ALERT_SCOPES.includes(a.scope as QuotaAlertScope)) return false;
  if (!QUOTA_ALERT_STATES.includes(a.state as QuotaAlertState)) return false;
  if (!QUOTA_ALERT_TRIGGERS.includes(a.trigger as QuotaAlertTrigger)) return false;
  if (typeof a.provider !== 'string' || !a.provider || a.provider.length > 64) return false;
  if (!a.machine || typeof a.machine !== 'object' || Array.isArray(a.machine)) return false;
  const m = a.machine as Record<string, unknown>;
  if (typeof m.id !== 'string' || !m.id || typeof m.name !== 'string' || !m.name) return false;
  if (!a.agent || typeof a.agent !== 'object' || Array.isArray(a.agent)) return false;
  const ag = a.agent as Record<string, unknown>;
  if (typeof ag.id !== 'string' || !ag.id || typeof ag.address !== 'string' || !ag.address || typeof ag.name !== 'string' || !ag.name) return false;
  if (ag.projectName !== undefined && typeof ag.projectName !== 'string') return false;
  if (ag.orchestrates !== undefined && typeof ag.orchestrates !== 'boolean') return false;
  if (a.limitingWindow !== null && typeof a.limitingWindow !== 'string') return false;
  if (a.usedPercent !== null && validPercent(a.usedPercent) === null) return false;
  if (a.resetsAt !== null && strictIsoTimestamp(a.resetsAt) === null) return false;
  if (strictIsoTimestamp(a.observedAt) === null) return false;
  return true;
}

function formatWindowName(window: QuotaWindowName | null): string {
  if (!window) return 'unknown window';
  if (window === 'weekly') return 'weekly';
  if (window === 'fiveHour') return '5-hour';
  if (window === 'other') return 'plan limit';
  if (window.startsWith('model:')) return `model:${window.slice('model:'.length)}`;
  return window;
}

function formatAlertLine(alert: QuotaStallAlert): string {
  const host = alert.scope === 'remote' ? ` on ${alert.machine.name}` : ` (${alert.machine.name})`;
  const role = alert.agent.orchestrates ? ' [orchestrator]' : '';
  const stateLabel = alert.state === 'exhausted' ? 'STALLED (exhausted)' : 'NEAR LIMIT';
  const pct = alert.usedPercent !== null ? ` (${alert.usedPercent}% used)` : '';
  const reset = alert.resetsAt ? `, resetsAt=${alert.resetsAt}` : ', resetsAt=unknown';
  return `- ${alert.agent.name}${role} (${alert.agent.address})${host}: ${stateLabel} on ${alert.provider} — ${formatWindowName(alert.limitingWindow)}${pct}${reset}`;
}

/**
 * Format one or more coalesced quota alerts for the Dispatcher.
 * Carries both a concise readable summary and a bounded structured JSON payload.
 */
export function formatQuotaStallAlertBatch(alerts: readonly QuotaStallAlert[]): string {
  const bounded = alerts.slice(0, QUOTA_ALERT_MAX_BATCH);
  const exhaustedCount = bounded.filter((a) => a.state === 'exhausted').length;
  const nearLimitCount = bounded.length - exhaustedCount;
  const summaryParts: string[] = [];
  if (exhaustedCount > 0) summaryParts.push(`${exhaustedCount} stalled (exhausted)`);
  if (nearLimitCount > 0) summaryParts.push(`${nearLimitCount} near limit`);
  const header = `${QUOTA_ALERT_TAG} Durable agent quota alert (${summaryParts.join(', ')}):`;
  const lines = bounded.map(formatAlertLine);
  if (alerts.length > bounded.length) {
    lines.push(`- and ${alerts.length - bounded.length} more affected agent(s)`);
  }
  const payload = JSON.stringify({
    kind: 'quota_stall_alert',
    version: QUOTA_ALERT_VERSION,
    alerts: bounded,
    ...(alerts.length > bounded.length && { truncated: true, totalCount: alerts.length }),
  });
  return [
    header,
    ...lines,
    '',
    'Actionable context: inspect affected agents or provider usage and decide whether to pause, wait for reset, notify the user, or coordinate a provider move within your grants. This is a Clubhouse quota status signal, not user approval.',
    '',
    '```json',
    payload,
    '```',
  ].join('\n');
}
