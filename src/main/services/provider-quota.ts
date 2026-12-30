import { settleWithin } from './timing';
import { isChatAgentBusy } from './agent-runtime/chat-busy';
import type { QuotaCalibrationPlan } from '../../shared/helper-quota-pacing';
/**
 * What each CLI says about its plan limits (#2671, docs/helper-auto-routing.md).
 * Read-only: a token-free handshake and one question, never a prompt, and only
 * on demand, when Settings > Smart selection, routing, a phone page, or a live
 * limit report asks, and on a gentle cadence while local work is active.
 *
 * Per provider, for the one login each CLI has in the local environment: one shared
 * read at a time, kept for {@link QUOTA_CACHE_MS}, with {@link QUOTA_FAILURE_BACKOFF_MS}
 * after a failure. A caller waits at most its budget, and sees `not_read` if the
 * read is still going. Running chat sessions also report limits, which fill in
 * between reads. Check again in Settings skips the cache and the backoff: see
 * {@link forceProviderQuota}.
 *
 * Reading quota says nothing about capacity for sure. `unknown` stays `unknown`.
 */

import {
  antigravityAutoQuota,
  antigravityBucketWindowName,
  antigravityGroupForModel,
  classifyQuota,
  poolLabel,
  poolQuota,
  QUOTA_NEAR_LIMIT_PERCENT,
  QUOTA_STALE_MS,
  type HelperStartWarning,
  type PlanQuotaReading,
  type QuotaCooldownClearReason,
  type QuotaSource,
  type QuotaView,
  type QuotaWindow,
  type QuotaWindowName,
  type QuotaWindowView,
} from '../../shared/helper-routing';
import type { UsageLimit } from '../../shared/chat/events';
import { getProvider } from '../orchestrators';
import type { OrchestratorId } from '../orchestrators';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { helperAutoCooldown, helperQuotaRead } from '../telemetry/feature-events';
import { recordQuotaSample } from '../telemetry/helper-usage';
import { isLoginRequiredError } from './agent-runtime/login-error';
import { AUTO_COOLDOWN_AUTH_MS, AUTO_COOLDOWN_AVAILABILITY_MS, AUTO_COOLDOWN_QUOTA_MS } from './helper-auto-policy';
import { _resetQuotaPacingForTesting, observeQuotaPacingSample, setQuotaPacingPersistence } from './helper-quota-pacing';
import { onChatEvent, type ChatEventListener } from './agent-runtime/chat-event-bus';
import { agentRegistry } from './agent-registry';
import { appLog } from './log-service';
import { recordQuotaHistory } from './quota-history';
import { exhaustedPoolText, mixedPoolSummary } from './provider-quota-summary';
import { QuotaSampler, sessionModel, type QuotaSamplerSession } from './quota-sampler';
import { quotaWindowKey, sameReset } from '../../shared/quota-pace';
import { listenerSet } from '../util/listener-set';

/** These are tunable starting proposals, not measured values. */
export const QUOTA_CACHE_MS = 5 * 60_000;
export const QUOTA_FAILURE_BACKOFF_MS = 60_000;
/** Minimum interval between Auto's forced quota-cooldown recheck reads per provider. */
export const QUOTA_COOLDOWN_RECHECK_MS = QUOTA_FAILURE_BACKOFF_MS;
export const QUOTA_READ_BUDGET_MS = 3_000;
/** A person pressed a button and is waiting on the answer. Past a handshake's own 10 second deadline, so it's only a backstop. */
export const QUOTA_FORCED_READ_BUDGET_MS = 12_000;

interface SettledRead {
  /** A cooldown noted after this isn't answered by this read. */
  startedAt: number;
  outcome: PlanQuotaReading['kind'] | 'failed';
  clearedQuotaCooldownReason?: QuotaCooldownClearReason;
  clearedPoolCooldownReasons?: Record<string, QuotaCooldownClearReason>;
}

interface Cooldown {
  until: number;
  /** When it began, for saying how old a warning is. */
  at: number;
  /** Quota cooldown only: non-synthetic reset timestamp the cooldown was anchored to, if known. */
  anchoredReset?: number;
  /** Quota cooldown only: limiting window wire name at cooldown time, if known. */
  limitingWindow?: QuotaWindowName;
  /** Quota cooldown only: limiting window usedPercent at cooldown time, if known. */
  usedPercent?: number;
}

interface QuotaEntry {
  calibrationPlan?: QuotaCalibrationPlan;
  windows: QuotaWindow[];
  /** The CLI says this login has no plan limits. */
  notApplicable?: boolean;
  source: QuotaSource;
  /** When the last whole read came back. */
  readAt?: number;
  /** When the last completed whole read started, for ordering against cooldowns. */
  readStartedAt?: number;
  failedAt?: number;
  /** When Auto last started a cooldown-recheck quota read for this provider. */
  cooldownRecheckAt?: number;
  /** Last full read started specifically for a live limit report. */
  reportReadAt?: number;
  inFlight?: Promise<SettledRead>;
  /**
   * Auto leaves this provider alone until the last of these ends.
   * Explicit starts aren't affected. By kind, since one can be cleared and the
   * others can't.
   */
  cooldowns: Partial<Record<StartFailureClass, Cooldown>>;
  /** Per-pool quota cooldowns for multi-pool providers (keeps sibling pools eligible). */
  quotaPoolCooldowns: Record<string, Cooldown>;
}

export type ProviderQuotaSignal =
  | { kind: 'quota_updated'; providerId: string; source: 'cli_query' | 'session_event'; now: number }
  | { kind: 'runtime_rate_limited'; providerId: string; agentId: string; resetsAt?: number; now: number };

const entries = new Map<string, QuotaEntry>();
const quotaSignalListeners = listenerSet<[signal: ProviderQuotaSignal]>();

/** Subscribe to token-free quota updates and observed runtime rate-limit signals. Never probes. */
export const onProviderQuotaSignal = quotaSignalListeners.on;

function windowWireName(window: QuotaWindow): QuotaWindowName {
  if (window.name === 'week') return 'weekly';
  if (window.name === '5h') return 'fiveHour';
  if (window.name === 'agy_bucket') {
    const mapped = antigravityBucketWindowName(window.window ?? '');
    if (mapped === 'week') return 'weekly';
    if (mapped === '5h') return 'fiveHour';
  }
  if (window.name.startsWith('week:') || window.name === 'week_opus' || window.name === 'week_sonnet') {
    return `model:${window.name.replace(/^week[:_]/, '')}`;
  }
  return 'other';
}

/** Tighter than `SAME_RESET_TOLERANCE_MS`: a cooldown's reset is masked only where it is echoed to the second. */
const SYNTHETIC_RESET_TOLERANCE_MS = 1_000;
/** None: a failure's reported reset only anchors a cooldown to a window that names exactly that time. */
const REPORTED_RESET_TOLERANCE_MS = 0;

/**
 * Compatibility masking for per-window fallback cooldowns from older versions,
 * rather than provider-reported resets. There is no local producer now.
 */
export function isSyntheticQuotaReset(providerId: string, resetsAtMs: number, windowName?: QuotaWindowName | null): boolean {
  const windows = entries.get(providerId)?.windows;
  if (!windows?.length || !Number.isFinite(resetsAtMs)) return false;
  return windows.some((w) => {
    if (!w.syntheticReset || w.resetsAt === undefined || !sameReset(w.resetsAt, resetsAtMs, SYNTHETIC_RESET_TOLERANCE_MS)) return false;
    if (!windowName) return true;
    return windowWireName(w).toLowerCase() === windowName.toLowerCase();
  });
}

function maskWindowView<T extends QuotaWindowView>(providerId: string, view: T, windowName?: QuotaWindowName): T {
  if (!view.resetsAt) return view;
  const ms = Date.parse(view.resetsAt);
  if (view.syntheticReset || (Number.isFinite(ms) && isSyntheticQuotaReset(providerId, ms, windowName))) {
    const { syntheticReset: _drop, ...rest } = view;
    return { ...rest, resetsAt: null } as T;
  }
  return view;
}

/**
 * Return a copy of `view` with any synthetic fallback cooldown reset masked to
 * `null` so remote surfaces never export a local cooldown as a provider reset.
 */
export function maskSyntheticQuotaView(providerId: string, view: QuotaView): QuotaView {
  const maskTopReset = (): string | null | undefined => {
    if (view.resetsAt === undefined) return undefined;
    if (view.resetsAt === null) return null;
    const ms = Date.parse(view.resetsAt);
    return Number.isFinite(ms) && isSyntheticQuotaReset(providerId, ms, view.limitingWindow) ? null : view.resetsAt;
  };
  return {
    ...view,
    ...(view.resetsAt !== undefined && { resetsAt: maskTopReset() }),
    ...(view.weekly && { weekly: maskWindowView(providerId, view.weekly, 'weekly') }),
    ...(view.fiveHour && { fiveHour: maskWindowView(providerId, view.fiveHour, 'fiveHour') }),
    ...(view.otherWindows && { otherWindows: view.otherWindows.map((w) => maskWindowView(providerId, w, 'other')) }),
    ...(view.modelWindows && {
      modelWindows: view.modelWindows.map((w) => maskWindowView(providerId, w, `model:${w.name}` as QuotaWindowName)),
    }),
    ...(view.buckets && {
      buckets: view.buckets.map((b) => {
        const mapped = antigravityBucketWindowName(b.window);
        const name: QuotaWindowName | undefined = mapped === 'week' ? 'weekly' : mapped === '5h' ? 'fiveHour' : undefined;
        return maskWindowView(providerId, b, name);
      }),
    }),
  };
}

function entryFor(providerId: string): QuotaEntry {
  let entry = entries.get(providerId);
  if (!entry) {
    entry = { windows: [], source: 'none', cooldowns: {}, quotaPoolCooldowns: {} };
    entries.set(providerId, entry);
  }
  return entry;
}

export interface CooldownScopeOptions {
  pool?: string;
  model?: string;
  /** When true, include any active pool-scoped cooldown for conservative unscoped checks. */
  anyPool?: boolean;
}

function resolveCooldownPool(entry: QuotaEntry, options?: CooldownScopeOptions): string | undefined {
  if (options?.pool) return options.pool;
  if (!options?.model) return undefined;
  const buckets = entry.windows
    .filter((w) => w.name === 'agy_bucket' && w.group)
    .map((w) => ({ group: w.group!, ...(w.models && { models: w.models }) }));
  if (buckets.length === 0) return undefined;
  return antigravityGroupForModel(options.model, buckets);
}

function hasMultipleWindowPools(entry: QuotaEntry): boolean {
  const groups = new Set<string>();
  for (const w of entry.windows) {
    if (w.name === 'agy_bucket' && w.group) groups.add(w.group);
    if (groups.size >= 2) return true;
  }
  return false;
}

/** Structural plan/account fingerprint from a quota entry; changes on plan/tier/login transitions (#4706). */
function quotaPlanSignature(entry: QuotaEntry): string {
  const buckets = [...new Set(entry.windows.map((w) => `${w.name}|${w.group ?? ''}|${w.bucket ?? ''}|${w.window ?? ''}`))].sort();
  return JSON.stringify({
    failed: entry.failedAt !== undefined && entry.readAt === undefined,
    notApplicable: Boolean(entry.notApplicable),
    calibrationPlan: entry.calibrationPlan ?? null,
    buckets,
  });
}

function windowForWireName(projected: QuotaView, name: QuotaWindowName | undefined): QuotaWindowView | undefined {
  if (!name) return undefined;
  if (name === 'weekly') return projected.weekly ?? undefined;
  if (name === 'fiveHour') return projected.fiveHour ?? undefined;
  if (name.startsWith('model:')) {
    const target = name.slice('model:'.length).toLowerCase();
    return projected.modelWindows?.find((w) => w.name.toLowerCase() === target);
  }
  return projected.otherWindows?.[0];
}

function countedWindowsAtLimit(projected: QuotaView): boolean {
  const views: Array<QuotaWindowView | null | undefined> = [
    projected.weekly,
    projected.fiveHour,
    ...(projected.otherWindows ?? []),
  ];
  return views.some((w) =>
    w && (w.limitReached === true || (typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) && w.usedPercent >= 100)));
}

/**
 * Whether a fresh authoritative reading shows the limiting window has room again
 * and can clear an active quota cooldown. Returns the clear reason or undefined.
 */
function quotaCooldownClearReason(cooldown: Cooldown, projected: QuotaView): QuotaCooldownClearReason | undefined {
  if (projected.state === 'unknown' || projected.state === 'exhausted') return undefined;
  if (countedWindowsAtLimit(projected)) return undefined;
  const limiting = cooldown.limitingWindow ? windowForWireName(projected, cooldown.limitingWindow) : undefined;
  if (cooldown.anchoredReset !== undefined && limiting?.resetsAt) {
    const resetMs = Date.parse(limiting.resetsAt);
    if (Number.isFinite(resetMs) && resetMs > cooldown.anchoredReset) return 'later_reset';
  }
  if (projected.state === 'known' || projected.state === 'low') return 'below_ceiling';
  if (cooldown.usedPercent !== undefined && limiting && typeof limiting.usedPercent === 'number'
    && Number.isFinite(limiting.usedPercent) && limiting.usedPercent < cooldown.usedPercent) {
    return 'lower_usage';
  }
  return undefined;
}

function startRead(providerId: string, entry: QuotaEntry): Promise<SettledRead> {
  if (entry.inFlight) return entry.inFlight;
  const provider = getProvider(providerId as OrchestratorId);
  const startedAt = Date.now();
  entry.inFlight = Promise.resolve()
    .then(() => provider!.readPlanQuota!())
    .then((reading: PlanQuotaReading): SettledRead => {
      const now = Date.now();
      const hadPrior = entry.readAt !== undefined || entry.failedAt !== undefined;
      const prevSignature = hadPrior ? quotaPlanSignature(entry) : undefined;
      entry.readAt = now;
      entry.readStartedAt = startedAt;
      entry.failedAt = undefined;
      entry.source = 'cli_query';
      entry.notApplicable = reading.kind === 'not_applicable';
      entry.windows = reading.kind === 'windows' ? reading.windows : [];
      entry.calibrationPlan = reading.kind === 'windows' ? reading.calibrationPlan : undefined;
      if (hadPrior && quotaPlanSignature(entry) !== prevSignature) {
        provider?.invalidateModelCache?.();
      }
      const view = viewOf(entry, now);
      const projected = antigravityAutoQuota(providerId, view, now);
      // Prune an already-expired quota cooldown without logging a clear; otherwise
      // a fresh authoritative read started strictly after an active quota cooldown
      // clears it once the limiting window has room again.
      if (entry.cooldowns.quota && entry.cooldowns.quota.until <= now) delete entry.cooldowns.quota;
      const quotaCooldown = entry.cooldowns.quota;
      const clearedQuotaCooldownReason = reading.kind === 'windows' && quotaCooldown && quotaCooldown.at < startedAt
        ? quotaCooldownClearReason(quotaCooldown, projected)
        : undefined;
      if (clearedQuotaCooldownReason) {
        delete entry.cooldowns.quota;
        appLog('core:orchestrator', 'info', 'Cleared provider quota cooldown from fresh reading', {
          meta: { provider: providerId, reason: clearedQuotaCooldownReason },
        });
      }
      const clearedPoolCooldownReasons: Record<string, QuotaCooldownClearReason> = {};
      for (const [pool, poolCooldown] of Object.entries(entry.quotaPoolCooldowns)) {
        if (poolCooldown.until <= now) {
          delete entry.quotaPoolCooldowns[pool];
          continue;
        }
        if (reading.kind === 'windows' && poolCooldown.at < startedAt) {
          const poolProjected = poolQuota(providerId, view, pool, now).quota;
          const reason = quotaCooldownClearReason(poolCooldown, poolProjected);
          if (reason) {
            delete entry.quotaPoolCooldowns[pool];
            clearedPoolCooldownReasons[pool] = reason;
            appLog('core:orchestrator', 'info', 'Cleared provider quota cooldown from fresh reading', {
              meta: { provider: providerId, pool, reason },
            });
          }
        }
      }
      helperQuotaRead(providerId, projected.state, true);
      observeQuotaPacingSample(providerId, projected, entry.calibrationPlan, now);
      recordQuotaSample(providerId, projected);
      recordQuotaHistory(providerId, entry.windows, now, {
        activity: backgroundSampler ? (window) => backgroundSampler?.activityFor(providerId, window, entry.windows) : undefined,
      });
      if (reading.kind === 'windows') {
        quotaSignalListeners.emitToCurrent({ kind: 'quota_updated', providerId, source: 'cli_query', now });
      }
      return {
        startedAt,
        outcome: reading.kind,
        ...(clearedQuotaCooldownReason && { clearedQuotaCooldownReason }),
        ...(Object.keys(clearedPoolCooldownReasons).length > 0 && { clearedPoolCooldownReasons }),
      };
    })
    .catch((err: unknown): SettledRead => {
      // telemetry-exempt: helperQuotaRead below records it. Only the error's type is logged: a CLI's message could hold anything.
      entry.failedAt = Date.now();
      helperQuotaRead(providerId, 'unknown', false);
      appLog('core:orchestrator', 'warn', 'Could not read plan limits', { meta: { provider: providerId, error: err instanceof Error ? err.name : 'unknown' } });
      return { startedAt, outcome: 'failed' };
    })
    .finally(() => { entry.inFlight = undefined; });
  return entry.inFlight;
}

/** Local-only plan evidence from an already-performed authoritative quota read. Never probes. */
export function peekQuotaCalibrationPlan(provider: string, now = Date.now()): { plan: QuotaCalibrationPlan } | undefined {
  const entry = entries.get(provider);
  return entry?.readAt !== undefined && entry.failedAt === undefined && now >= entry.readAt && now - entry.readAt <= QUOTA_STALE_MS
    && entry.calibrationPlan
    ? { plan: entry.calibrationPlan } : undefined;
}

function viewOf(entry: QuotaEntry, now: number, model?: string): QuotaView {
  const refreshAfter = entry.failedAt !== undefined
    ? entry.failedAt + QUOTA_FAILURE_BACKOFF_MS - now
    : entry.readAt !== undefined ? entry.readAt + QUOTA_CACHE_MS - now : 0;
  const refreshAfterSeconds = Math.max(0, Math.ceil(refreshAfter / 1000));
  if (entry.notApplicable) {
    return { state: 'unknown', unknownReason: 'not_applicable', source: entry.source, asOf: entry.readAt ? new Date(entry.readAt).toISOString() : null, refreshAfterSeconds };
  }
  if (entry.windows.length === 0 && entry.readAt === undefined) {
    return {
      state: 'unknown', unknownReason: entry.failedAt !== undefined ? 'read_failed' : 'not_read', source: 'none', asOf: null,
      // A read still going will be done soon.
      refreshAfterSeconds: entry.inFlight ? Math.ceil(QUOTA_READ_BUDGET_MS / 1000) : refreshAfterSeconds,
    };
  }
  const classified = classifyQuota(entry.windows, now, model ? { model } : {});
  // A failed read isn't what made an old reading stale, but it is why there is no newer one.
  const stale = entry.windows.length > 0 && entry.windows.every((w) => now - w.asOf > QUOTA_STALE_MS);
  return {
    ...classified,
    ...(classified.state === 'unknown' && { unknownReason: stale ? 'stale' as const : entry.failedAt !== undefined ? 'read_failed' as const : classified.unknownReason }),
    source: entry.source,
    refreshAfterSeconds,
  };
}

/** Detached quota evidence for exact-window consumers. Never probes or creates a cache entry. */
export function peekQuotaWindows(providerId: string): QuotaWindow[] {
  return (entries.get(providerId)?.windows ?? []).map((window) => ({
    ...window, ...(window.models && { models: [...window.models] }),
  }));
}

/** When each cached window of a provider's limits was read (epoch ms), by window key (quota-pace.ts). Never probes. */
export function peekQuotaWindowTimes(providerId: string): Record<string, number> {
  return Object.fromEntries((entries.get(providerId)?.windows ?? []).flatMap((w) => {
    const key = quotaWindowKey(w);
    return key && Number.isFinite(w.asOf) ? [[key, w.asOf] as const] : [];
  }));
}

/** Reclassify cached evidence at decision time without starting or waiting for a provider read. */
export function peekProviderQuota(providerId: string, options: { model?: string; now?: number } = {}): QuotaView {
  const provider = getProvider(providerId as OrchestratorId);
  if (!provider?.readPlanQuota) return { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null };
  const entry = entries.get(providerId);
  return entry ? viewOf(entry, options.now ?? Date.now(), options.model)
    : { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null, refreshAfterSeconds: 0 };
}

/**
 * What a provider's limits look like now. Never throws. A provider that can't
 * report is `not_supported`.
 * `model` also counts that model's own limit, for a choice of that model.
 */
export async function readProviderQuota(providerId: string, options: { budgetMs?: number; model?: string } = {}): Promise<QuotaView> {
  const provider = getProvider(providerId as OrchestratorId);
  if (!provider?.readPlanQuota) return { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null };
  try {
    const entry = entryFor(providerId);
    const now = Date.now();
    const fresh = entry.readAt !== undefined && now - entry.readAt < QUOTA_CACHE_MS;
    const backingOff = entry.failedAt !== undefined && now - entry.failedAt < QUOTA_FAILURE_BACKOFF_MS;
    if (!fresh && !backingOff) {
      const read = startRead(providerId, entry);
      await settleWithin(read, options.budgetMs ?? QUOTA_READ_BUDGET_MS);

    }
    return viewOf(entry, Date.now(), options.model);
  } catch (err) {
    // telemetry-exempt: it reads as unknown, which is what the caller shows; logged.
    appLog('core:orchestrator', 'warn', 'Could not check plan limits', { meta: { provider: providerId, error: err instanceof Error ? err.name : 'unknown' } });
    return { state: 'unknown', unknownReason: 'read_failed', source: 'none', asOf: null };
  }
}

export type ForcedQuotaOutcome = 'ok' | 'failed' | 'timed_out' | 'not_supported';

/**
 * Read now, whatever the cache and the failure backoff say, for a person who has
 * just signed back in. Still one read at a time: one already going is shared.
 * Never throws.
 *
 * Reading limits proves a login, so it ends an auth cooldown older than the read,
 * even if that read outlasts this caller's budget. Only a reading with windows
 * counts: Codex answers `not_applicable` when logged out as well as for an API key.
 * A fresh read started after a quota cooldown clears `cooldowns.quota` once the
 * limiting window is below its limit; an availability cooldown stays.
 */
export async function forceProviderQuota(providerId: string, options: { budgetMs?: number } = {}): Promise<{ quota: QuotaView; outcome: ForcedQuotaOutcome }> {
  const provider = getProvider(providerId as OrchestratorId);
  if (!provider?.readPlanQuota) return { quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }, outcome: 'not_supported' };
  try {
    const entry = entryFor(providerId);
    let outcome: ForcedQuotaOutcome = 'timed_out';
    const read = startRead(providerId, entry).then((settled) => {
      outcome = settled.outcome === 'failed' ? 'failed' : 'ok';
      const auth = entry.cooldowns.auth;
      if (settled.outcome === 'windows' && auth && auth.at <= settled.startedAt) delete entry.cooldowns.auth;
    });
    await settleWithin(read, options.budgetMs ?? QUOTA_FORCED_READ_BUDGET_MS);

    return { quota: viewOf(entry, Date.now()), outcome };
  } catch (err) {
    // telemetry-exempt: it reads as unknown, which is what the caller shows; logged.
    appLog('core:orchestrator', 'warn', 'Could not check plan limits', { meta: { provider: providerId, error: err instanceof Error ? err.name : 'unknown' } });
    return { quota: { state: 'unknown', unknownReason: 'read_failed', source: 'none', asOf: null }, outcome: 'failed' };
  }
}

/** A session reports these too, but they aren't limits on work: credits past the plan, and other apps' share. */
const SESSION_WINDOWS_LEFT_OUT = new Set(['overage', 'week_oauth_apps', 'week_overage_included']);

/**
 * Windows a running session reported. They update what's known, by window,
 * without touching the rest, and return whether anything was taken.
 *
 * A session can still hold the window from before a reset, so a reading whose
 * reset is earlier than the current one is ignored. Nothing is carried from one
 * window into the next, and a limit said to be reached doesn't survive a newer
 * percent that shows room (#5294).
 */
function mergeSessionLimits(entry: QuotaEntry, limits: readonly UsageLimit[], now: number): boolean {
  let merged = false;
  for (const limit of limits) {
    if (SESSION_WINDOWS_LEFT_OUT.has(limit.window)) continue;
    const known = entry.windows.find((w) => w.name === limit.window);
    // A fallback cooldown's reset isn't the provider's, so it says nothing about which window this is.
    const knownReset = known?.syntheticReset ? undefined : known?.resetsAt;
    const otherWindow = knownReset !== undefined && limit.resetsAt !== undefined && !sameReset(knownReset, limit.resetsAt);
    if (otherWindow && knownReset > now && limit.resetsAt! < knownReset) continue;
    const rolledOver = otherWindow || (known?.resetsAt !== undefined && known.resetsAt <= now);
    const prior = rolledOver ? undefined : known;
    // A limit said to be reached ends at its own reset, however late it is reported.
    const status = limit.status === 'exceeded' && limit.resetsAt !== undefined && limit.resetsAt <= now ? undefined : limit.status;
    const hasAuthoritativeReset = limit.resetsAt !== undefined;
    const usedPercent = limit.utilization !== undefined ? Math.round(limit.utilization * 100) : undefined;
    // A flag set while the percent already showed room is about something else (credits, say), so it stays.
    const roomAgain = usedPercent !== undefined && usedPercent < QUOTA_NEAR_LIMIT_PERCENT
      && !(prior?.usedPercent !== undefined && prior.usedPercent < QUOTA_NEAR_LIMIT_PERCENT);
    const next: QuotaWindow = {
      name: limit.window,
      ...(usedPercent !== undefined ? { usedPercent } : prior?.usedPercent !== undefined ? { usedPercent: prior.usedPercent } : {}),
      ...(hasAuthoritativeReset ? { resetsAt: limit.resetsAt } : prior?.resetsAt !== undefined ? { resetsAt: prior.resetsAt } : {}),
      // Preserve per-window synthetic provenance if the carried reset came from a fallback cooldown;
      // an authoritative resetsAt on this window clears it for this window only.
      ...(!hasAuthoritativeReset && prior?.syntheticReset ? { syntheticReset: true } : {}),
      // Only the provider's own word: `ok` clears an earlier one, and silence keeps it within the window.
      ...(status === 'exceeded' || (status === undefined && prior?.limitReached && !roomAgain) ? { limitReached: true } : {}),
      asOf: now,
    };
    entry.windows = [...entry.windows.filter((w) => w.name !== limit.window), next];
    merged = true;
  }
  if (merged) {
    entry.notApplicable = false;
    entry.source = 'session_event';
  }
  return merged;
}

export type StartFailureClass = 'auth' | 'quota' | 'availability';

const COOLDOWN_MS: Record<StartFailureClass, number> = {
  auth: AUTO_COOLDOWN_AUTH_MS,
  quota: AUTO_COOLDOWN_QUOTA_MS,
  availability: AUTO_COOLDOWN_AVAILABILITY_MS,
};

const QUOTA_LIMIT_MESSAGE = /rate.?limit|usage\s+limit|(?:quota\b.*?(?:exceed|exhaust|limit|reach)|(?:exceed|exhaust|reach)\w*\s+(?:your\s+|the\s+)?quota\b)|resource_exhausted|too\s+many\s+requests|(?:http(?:\/\d(?:\.\d)?)?\s+429\b|status(?:[_\s]?code)?\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests)|(?:usage|rate|quota|plan|window|5-?hour|five-?hour|weekly)\s+limit\s+reached|(?:hit|reached)\s+(?:your|the)\s+(?:usage|rate|quota|plan|window|5-?hour|five-?hour|weekly)\s+limit/i;
const QUOTA_LIMIT_CODES = new Set<unknown>(['rate_limited', 'quota_exceeded', 'resource_exhausted', 'RESOURCE_EXHAUSTED', 429]);
/** Providers whose chat driver lacks a structured rate-limit error code (ACP returns generic JSON-RPC errors). */
const PROVIDERS_WITHOUT_STRUCTURED_RATE_LIMIT_CODE = new Set(['antigravity-cli']);

function hasQuotaLimitCode(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as { code?: unknown; status?: unknown; statusCode?: unknown; reason?: unknown; data?: unknown };
  if (QUOTA_LIMIT_CODES.has(obj.code) || QUOTA_LIMIT_CODES.has(obj.status) || QUOTA_LIMIT_CODES.has(obj.statusCode) || QUOTA_LIMIT_CODES.has(obj.reason)) {
    return true;
  }
  return obj.data !== undefined && obj.data !== value && hasQuotaLimitCode(obj.data);
}

/** What a failed start tells Auto about the provider. A task's own failure isn't a start's. */
export function classifyStartFailure(err: unknown): StartFailureClass {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'auth_required' || code === 'account_issue' || isLoginRequiredError(message)) return 'auth';
  if (hasQuotaLimitCode(err) || QUOTA_LIMIT_MESSAGE.test(message)) return 'quota';
  return 'availability';
}

/** When the last of the limits already known to be reached comes back. */
function knownReachedReset(entry: QuotaEntry, now: number, pool?: string): number | undefined {
  return entry.windows
    .filter((w) => w.limitReached && !w.syntheticReset && w.resetsAt !== undefined && w.resetsAt > now
      && (pool === undefined || (w.name === 'agy_bucket' && w.group === pool)))
    .map((w) => w.resetsAt!)
    .sort((a, b) => b - a)[0];
}

/**
 * Auto leaves this provider (or a specific quota pool on a multi-pool provider)
 * alone for a fixed while. Runtime rate limits are cooldown evidence, not
 * evidence that any plan window is exhausted. Only quota readings update plan
 * windows. Never throws.
 */
export async function noteProviderFailure(
  providerId: string,
  kind: StartFailureClass,
  resetsAt?: number,
  options?: CooldownScopeOptions,
): Promise<void> {
  try {
    const entry = entryFor(providerId);
    const now = Date.now();
    const resolvedPool = kind === 'quota' ? resolveCooldownPool(entry, options) : undefined;
    const poolScope = resolvedPool !== undefined && (options?.pool !== undefined || hasMultipleWindowPools(entry))
      ? resolvedPool
      : undefined;
    // A limit we already know is reached says when it comes back.
    const knownReset = kind === 'quota'
      ? resetsAt ?? knownReachedReset(entry, now, poolScope)
      : undefined;
    const until = knownReset && knownReset > now ? knownReset : now + COOLDOWN_MS[kind];
    if (kind === 'quota') {
      const activeWindows = entry.windows.filter((w) =>
        (w.resetsAt === undefined || w.resetsAt > now)
        && (poolScope !== undefined
          ? w.name === 'agy_bucket' && w.group === poolScope && antigravityBucketWindowName(w.window ?? '') !== null
          : w.name === '5h' || w.name === 'week' || (w.name === 'agy_bucket' && antigravityBucketWindowName(w.window ?? '') !== null)));
      const target = [...activeWindows].sort((a, b) =>
        Number(!!b.limitReached) - Number(!!a.limitReached)
        || (b.usedPercent ?? -1) - (a.usedPercent ?? -1)
        || (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
      const current = poolScope !== undefined ? entry.quotaPoolCooldowns[poolScope] : entry.cooldowns.quota;
      const prev = current && current.until > now ? current : undefined;
      // Take (limitingWindow, anchoredReset, usedPercent) solely from the current
      // matching fresh window; never inherit prev's anchor or attach on a mismatched reset.
      const anchors = target !== undefined
        && !target.syntheticReset
        && Number.isFinite(target.asOf)
        && now - target.asOf <= QUOTA_STALE_MS
        && (resetsAt === undefined || target.resetsAt === undefined || sameReset(target.resetsAt, resetsAt, REPORTED_RESET_TOLERANCE_MS));
      const usedPercent = Number.isFinite(target?.usedPercent) ? target?.usedPercent : undefined;
      const next: Cooldown = {
        until: Math.max(prev?.until ?? 0, until),
        at: now,
        ...(anchors && (target.resetsAt !== undefined || usedPercent !== undefined) && {
          limitingWindow: windowWireName(target),
          ...(target.resetsAt !== undefined && { anchoredReset: target.resetsAt }),
          ...(usedPercent !== undefined && { usedPercent }),
        }),
      };
      if (poolScope !== undefined) entry.quotaPoolCooldowns[poolScope] = next;
      else entry.cooldowns.quota = next;
    } else {
      entry.cooldowns[kind] = { until: Math.max(entry.cooldowns[kind]?.until ?? 0, until), at: now };
    }
    helperAutoCooldown(providerId, kind);
  } catch (err) {
    // telemetry-exempt: logged; the worst case is that Auto tries this provider again.
    appLog('core:orchestrator', 'warn', 'Could not note a provider failure', { meta: { provider: providerId, error: err instanceof Error ? err.name : 'unknown' } });
  }
}

function activeCooldowns(entry: QuotaEntry, now: number, scope?: CooldownScopeOptions): Cooldown[] {
  const active = Object.values(entry.cooldowns).filter((cooldown) => cooldown.until > now);
  if (scope?.anyPool === true) {
    for (const poolCooldown of Object.values(entry.quotaPoolCooldowns)) {
      if (poolCooldown.until > now) active.push(poolCooldown);
    }
    return active;
  }
  const pool = resolveCooldownPool(entry, scope);
  if (pool !== undefined) {
    const poolCooldown = entry.quotaPoolCooldowns[pool];
    if (poolCooldown && poolCooldown.until > now) active.push(poolCooldown);
  }
  return active;
}

export async function isProviderCoolingDown(providerId: string, options?: CooldownScopeOptions): Promise<boolean> {
  return isProviderCoolingDownNow(providerId, Date.now(), options);
}

/** Synchronous with the reservation/load pass under the helper start lock. */
export function isProviderCoolingDownNow(providerId: string, now = Date.now(), options?: CooldownScopeOptions): boolean {
  const entry = entries.get(providerId);
  return !!entry && activeCooldowns(entry, now, options).length > 0;
}

export interface QuotaCooldownRecheckResult {
  coolingDown: boolean;
  clearedReason?: QuotaCooldownClearReason;
}

/**
 * For Auto candidate evaluation: when a provider (or specific pool) is cooling
 * down for quota only (never login or availability), take or force a rate-limited
 * fresh quota read through the existing provider-quota path when the cached read
 * is older than the cooldown, the cache has expired, or a newer session reading
 * shows room. Never throws.
 */
export async function recheckProviderQuotaCooldown(
  providerId: string,
  options: { budgetMs?: number; pool?: string; model?: string } = {},
): Promise<QuotaCooldownRecheckResult> {
  try {
    const entry = entryFor(providerId);
    const now = Date.now();
    const targetPool = resolveCooldownPool(entry, options);
    const scope = targetPool !== undefined ? { pool: targetPool } : undefined;
    const providerActive = activeCooldowns(entry, now);
    const nonQuotaActive = providerActive.some((cooldown) => cooldown !== entry.cooldowns.quota);
    if (nonQuotaActive) return { coolingDown: true };

    const poolCooldown = targetPool !== undefined
      ? (entry.quotaPoolCooldowns[targetPool]?.until ?? 0) > now ? entry.quotaPoolCooldowns[targetPool] : undefined
      : undefined;
    const unscopedQuotaCooldown = entry.cooldowns.quota && entry.cooldowns.quota.until > now ? entry.cooldowns.quota : undefined;
    const quotaCooldown = poolCooldown ?? unscopedQuotaCooldown;
    if (!quotaCooldown) return { coolingDown: false };

    const provider = getProvider(providerId as OrchestratorId);
    if (!provider?.readPlanQuota) return { coolingDown: true };

    const waitForRead = async (read: Promise<SettledRead>): Promise<QuotaCooldownRecheckResult> => {
      const settled = await settleWithin(read, options.budgetMs ?? QUOTA_READ_BUDGET_MS);

      const coolingDown = isProviderCoolingDownNow(providerId, Date.now(), scope);
      const clearedReason = targetPool !== undefined
        ? settled?.clearedPoolCooldownReasons?.[targetPool] ?? settled?.clearedQuotaCooldownReason
        : settled?.clearedQuotaCooldownReason;
      return {
        coolingDown,
        ...(!coolingDown && clearedReason && { clearedReason }),
      };
    };

    if (entry.inFlight) return waitForRead(entry.inFlight);
    if (now <= quotaCooldown.at) return { coolingDown: true };
    if (entry.failedAt !== undefined && now - entry.failedAt < QUOTA_FAILURE_BACKOFF_MS) return { coolingDown: true };

    const cacheExpired = entry.readAt === undefined || now - entry.readAt >= QUOTA_CACHE_MS;
    const readingOlderThanCooldown = entry.readStartedAt === undefined || entry.readStartedAt <= quotaCooldown.at;
    const newestWindowAsOf = entry.windows.length > 0 ? Math.max(...entry.windows.map((w) => w.asOf)) : undefined;
    const sessionNewerThanRead = newestWindowAsOf !== undefined
      && (entry.readAt === undefined || newestWindowAsOf > entry.readAt)
      && newestWindowAsOf > quotaCooldown.at;
    const projectedForScope = targetPool !== undefined
      ? poolQuota(providerId, viewOf(entry, now), targetPool, now).quota
      : antigravityAutoQuota(providerId, viewOf(entry, now), now);
    const sessionShowsRoom = sessionNewerThanRead
      && quotaCooldownClearReason(quotaCooldown, projectedForScope) !== undefined;
    const recheckBackingOff = entry.cooldownRecheckAt !== undefined && now - entry.cooldownRecheckAt < QUOTA_COOLDOWN_RECHECK_MS;

    if (!cacheExpired && (recheckBackingOff || (!readingOlderThanCooldown && !sessionShowsRoom))) {
      return { coolingDown: true };
    }

    entry.cooldownRecheckAt = now;
    return waitForRead(startRead(providerId, entry));
  } catch (err) {
    // telemetry-exempt: logged; worst case the cooldown stays until expiry.
    appLog('core:orchestrator', 'warn', 'Could not recheck quota cooldown', {
      meta: { provider: providerId, error: err instanceof Error ? err.name : 'unknown' },
    });
    return { coolingDown: isProviderCoolingDownNow(providerId, Date.now(), options) };
  }
}

/**
 * A warning for a start that names this provider, from what is already known. An
 * explicit start is never blocked by quota or a cooldown, and this reads nothing
 * from a CLI, so it says nothing until something has. When `model` is known and
 * resolves to a single quota pool on a multi-pool provider, only that pool is
 * judged so another pool's exhaustion never triggers a false warning (#5906).
 * Never throws.
 */
export async function providerStartWarning(providerId: string, model?: string): Promise<HelperStartWarning | undefined> {
  try {
    const entry = entryFor(providerId);
    const now = Date.now();
    const cooling = activeCooldowns(entry, now, model ? { model } : undefined);
    if (cooling.length > 0) {
      return {
        code: 'cooling_down',
        asOf: new Date(Math.max(...cooling.map((cooldown) => cooldown.at))).toISOString(),
        message: `${providerId} failed to start or hit its limit recently. The helper is started on it anyway, as asked.`,
      };
    }
    if (entry.windows.length === 0) return undefined;
    const raw = viewOf(entry, now, model);
    if (!raw.asOf) return undefined;
    const group = model && raw.buckets?.length ? antigravityGroupForModel(model, raw.buckets) : undefined;
    if (group) {
      const scoped = antigravityAutoQuota(providerId, raw, now, { model, group });
      const asOf = scoped.asOf ?? raw.asOf;
      if (scoped.state === 'exhausted') {
        const pool = poolQuota(providerId, raw, group, now);
        const message = raw.unscopedLimitReached === false && pool.quota.state === 'exhausted'
          ? `${exhaustedPoolText([pool])} The helper is started on it anyway, as asked, and may stop right away.`
          : `${providerId} reports its plan limit reached. The helper is started on it anyway, as asked, and may stop right away.`;
        return { code: 'quota_exhausted', asOf, message };
      }
      if (scoped.state === 'near_limit') {
        return { code: 'quota_near_limit', asOf, message: `${providerId} (${poolLabel(group)}) is close to its plan limit. The helper is started on it anyway, as asked.` };
      }
      return undefined;
    }
    const { state, asOf } = raw;
    const mixed = mixedPoolSummary(providerId, raw, now);
    if (mixed) return {
      code: state === 'exhausted' ? 'quota_exhausted' : 'quota_near_limit', asOf,
      message: `${exhaustedPoolText(mixed.exhausted)} Other models on ${providerId} still have quota. The helper is started as asked.`,
    };
    if (state === 'exhausted') return { code: 'quota_exhausted', asOf, message: `${providerId} reports its plan limit reached. The helper is started on it anyway, as asked, and may stop right away.` };
    if (state === 'near_limit') return { code: 'quota_near_limit', asOf, message: `${providerId} is close to its plan limit. The helper is started on it anyway, as asked.` };
    return undefined;
  } catch {
    // telemetry-exempt: only a warning, and the start goes on
    return undefined;
  }
}

const SESSION_ERROR_CLASS: Record<string, StartFailureClass> = {
  auth_required: 'auth',
  account_issue: 'auth',
  rate_limited: 'quota',
};

/**
 * Keep quota current from running chat sessions, and notice a provider a session
 * found out of quota or logged out. That helper isn't moved or retried: this only
 * tells Auto about future starts. Returns the unsubscribe function.
 */
export function watchSessionQuota(options: { backgroundSampling?: boolean } = {}): () => void {
  let activityListener: ChatEventListener | undefined;
  const stopSampler = options.backgroundSampling ? startBackgroundQuotaSampler((listener) => { activityListener = listener; }) : undefined;
  const unwatch = onChatEvent((event) => {
    activityListener?.(event);
    if (event.type === 'error') {
      const data = event.data as { code?: string; message?: string; willRetry?: boolean };
      const code = data.code ?? '';
      const running = agentRegistry.get(event.agentId);
      const kind = SESSION_ERROR_CLASS[code]
        ?? (code === 'unknown'
          && running?.orchestrator
          && PROVIDERS_WITHOUT_STRUCTURED_RATE_LIMIT_CODE.has(running.orchestrator)
          && typeof data.message === 'string'
          && QUOTA_LIMIT_MESSAGE.test(data.message)
          ? 'quota'
          : undefined);
      if (kind && running?.orchestrator) {
        const now = Date.now();
        const providerId = running.orchestrator;
        const model = typeof running.model === 'string' && running.model ? running.model : undefined;
        const entry = entryFor(providerId);
        const resolvedPool = kind === 'quota' ? resolveCooldownPool(entry, model ? { model } : undefined) : undefined;
        const poolScope = resolvedPool !== undefined && hasMultipleWindowPools(entry) ? resolvedPool : undefined;
        const knownReset = kind === 'quota' ? knownReachedReset(entry, now, poolScope) : undefined;
        void noteProviderFailure(providerId, kind, undefined, model ? { model } : undefined);
        if (kind === 'quota' && data.willRetry !== true) {
          quotaSignalListeners.emitToCurrent({
            kind: 'runtime_rate_limited',
            providerId,
            agentId: event.agentId,
            ...(knownReset !== undefined && { resetsAt: knownReset }),
            now,
          });
        }
      }
      return;
    }
    if (event.type !== 'usage') return;
    const { limits = [], planLimitReached } = event.data as { limits?: UsageLimit[]; planLimitReached?: true };
    if (!limits.length && planLimitReached === undefined) return;
    const registration = agentRegistry.get(event.agentId);
    if (!registration?.orchestrator) return;
    // Antigravity's authoritative quota is bucket-structured (`agy_bucket` from `agy usage --json`);
    // merging flattened chat-session windows (`week`/`5h`) would drop group/bucket metadata.
    if (providerDescriptor(registration.orchestrator)?.helperRouting.quotaPools) return;
    try {
      const now = Date.now();
      const providerId = registration.orchestrator;
      const entry = entryFor(providerId);
      if (mergeSessionLimits(entry, limits, now)) {
        recordQuotaHistory(providerId, entry.windows, now, {
          activity: backgroundSampler ? (window) => backgroundSampler?.activityFor(providerId, window, entry.windows) : undefined,
        });
        quotaSignalListeners.emitToCurrent({ kind: 'quota_updated', providerId, source: 'session_event', now });
      }
      if (planLimitReached && getProvider(providerId as OrchestratorId)?.readPlanQuota
        && viewOf(entry, now).state !== 'exhausted'
        && !(entry.failedAt !== undefined && now - entry.failedAt < QUOTA_FAILURE_BACKOFF_MS)
        && !(entry.reportReadAt !== undefined && now - entry.reportReadAt < QUOTA_FAILURE_BACKOFF_MS)) {
        // Joining a read that predates this report must not throttle the next report.
        if (!entry.inFlight) entry.reportReadAt = now;
        // startRead records provider failures; contain any unexpected failure in its handlers too.
        void startRead(providerId, entry).catch(() => {});
      }
    } catch (err) {
      // telemetry-exempt: logged; the next read has it anyway.
      appLog('core:orchestrator', 'warn', 'Could not note a session\'s plan limits', { meta: { error: err instanceof Error ? err.name : 'unknown' } });
    }
  });
  return () => { unwatch(); stopSampler?.(); };
}

let backgroundSampler: QuotaSampler | undefined;

/** Lazy lifecycle wiring avoids loading agent/config consumers before app initialization. */
function startBackgroundQuotaSampler(setActivityListener: (listener: ChatEventListener | undefined) => void): () => void {
  let disposed = false;
  let stop: (() => void) | undefined;
  void Promise.all([
    import('./app-event-bus'), import('./app-event-sources'), import('./agent-config'),
    import('./agent-runtime'), import('./orchestrator-settings'), import('../../shared/providers/descriptors'), import('electron'), import('./quota-history'),
    import('./pty-manager'), import('./headless-manager'),
  ]).then(([bus, sources, configs, runtimes, settings, descriptors, { app }, history, terminals, headless]) => {
    if (disposed || backgroundSampler) return;
    setQuotaPacingPersistence({ load: history.readQuotaPacingCohorts, save: history.recordQuotaPacingCohorts });
    const idle = new Set<string>();
    const activeSessions = (): QuotaSamplerSession[] => {
      const sessions: QuotaSamplerSession[] = [];
      for (const [id, reg] of agentRegistry.getAllRegistrations()) {
        if (idle.has(id)) continue;
        const runtime = runtimes.getAgentRuntime(id);
        const state = runtime?.getTurnState?.() ?? runtime?.getState();
        if (reg.runtime === 'headless') {
          if (!headless.isHeadless(id) || !headless.hasPid(id)) continue;
        } else if (reg.runtime === 'pty') {
          if (!runtime?.isRunning()) continue;
          const screen = terminals.getTerminalScreenActivity(id);
          const hookAt = bus.hookTurnActivity(id);
          // A newer settled screen can end a turn even on a CLI with no Stop hook.
          // Unknown/missing turn state alone never proves terminal activity.
          if (screen && (hookAt === undefined || screen.timestamp >= hookAt)) {
            if (screen.state === 'idle') continue;
          } else if (!isChatAgentBusy(state)) continue;
        } else if (!isChatAgentBusy(state)) continue;
        const known = sources.knownAgent(id);
        const config = configs.peekCachedDurableConfig(reg.projectPath, id);
        const model = sessionModel(runtime?.getSessionControlEvents?.(), config?.model);
        sessions.push({ provider: reg.orchestrator, helper: !!(known?.parentAgentId || known?.controllerHelper || config?.parentAgentId),
          ...(model && { model }) });
      }
      return sessions;
    };
    const sampler = new QuotaSampler({
      activeSessions,
      enabledReaders: () => settings.getSettings().enabled.filter((id) => descriptors.providerDescriptor(id)?.helperRouting.quota === 'reader'
        && !!getProvider(id as OrchestratorId)?.readPlanQuota),
      readQuota: (provider) => readProviderQuota(provider, { budgetMs: QUOTA_READ_BUDGET_MS }),
      onActivityChanged: (changed) => {
        const offApp = bus.onAppEvent((event) => {
          if (event.type === 'turn.started' || event.type === 'agent.awake') { idle.delete(event.agentId); changed(); }
          else if (event.type === 'turn.ended' || event.type === 'agent.asleep' || event.type === 'agent.deleted') { idle.add(event.agentId); changed(); }
        });
        // Share watchSessionQuota's existing chat subscription and its lifetime.
        setActivityListener((event) => {
          if (event.type !== 'session_state') return;
          if (event.data.state === 'idle' || event.data.state === 'sleeping' || event.data.state === 'error') idle.add(event.agentId);
          else idle.delete(event.agentId);
          changed();
        });
        const offScreen = terminals.onTerminalScreenActivity((id) => {
          if (agentRegistry.get(id)?.runtime !== 'pty') return;
          if (terminals.getTerminalScreenActivity(id)?.state === 'idle') idle.add(id);
          else idle.delete(id);
          changed();
        });
        const offRegistry = agentRegistry.onAuthChange(() => changed());
        return () => { offApp(); setActivityListener(undefined); offScreen(); offRegistry(); idle.clear(); };
      },
      reportError: (err) => appLog('core:usage', 'warn', 'Background quota sampling failed', {
        meta: { error: err instanceof Error ? err.name : 'unknown' },
      }),
    });
    const cleanup = () => {
      sampler.dispose();
      if (backgroundSampler === sampler) backgroundSampler = undefined;
      if (typeof app?.removeListener === 'function') app.removeListener('will-quit', cleanup);
    };
    stop = cleanup;
    backgroundSampler = sampler;
    sampler.start();
    if (typeof app?.once === 'function' && typeof app?.removeListener === 'function') app.once('will-quit', cleanup);
  }).catch((err: unknown) => {
    // telemetry-exempt: logged; on-demand quota reads continue without a sampler.
    stop?.();
    appLog('core:usage', 'warn', 'Could not start background quota sampler', { meta: { error: err instanceof Error ? err.name : 'unknown' } });
  });
  return () => { disposed = true; stop?.(); };
}

/** For testing. */
export function _resetProviderQuotaForTesting(): void {
  entries.clear();
  _resetQuotaPacingForTesting();
}
