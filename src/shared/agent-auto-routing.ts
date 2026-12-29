/**
 * Opt-in Auto provider routing for individual durable agents (#4766, Part of #4763).
 *
 * Pure data model, validation, and deterministic wake/switch selection policy.
 * Zero I/O, zero model calls, zero global state.
 *
 * Every threshold and cooldown below is a tunable starting proposal, not a
 * measured optimum. Each decision carries DURABLE_AUTO_POLICY_VERSION so
 * telemetry and future tuning can distinguish policy generations.
 */

import {
  isAutoCandidateProvider,
  isAutoLevel,
  poolLabel,
  QUOTA_LOW_PERCENT,
  type AutoLevel,
  type QuotaState,
  type QuotaUnknownReason,
} from './helper-routing';
import { providerDescriptor } from './providers/descriptors';
import type { OrchestratorId } from './types';

export const DURABLE_AUTO_POLICY_VERSION = 1;

/** Default Smart routing preset level when neither agent level nor provider override is set. */
export const DURABLE_AUTO_DEFAULT_LEVEL: AutoLevel = 'medium';

/** Maximum entries allowed in a durable agent's explicit providerOrder. */
export const DURABLE_AUTO_MAX_PROVIDER_ORDER = 16;

/**
 * Minimum remaining quota headroom (100 - usedPercent) for the current provider
 * to stay without seeking failover (20% remaining = 80% used, aligned with QUOTA_LOW_PERCENT).
 */
export const DURABLE_AUTO_STAY_HEADROOM_MIN_PERCENT = 100 - QUOTA_LOW_PERCENT;

/**
 * Minimum remaining quota headroom required for a measured target provider to
 * accept a proactive switch away from a degraded (`low`) current provider.
 */
export const DURABLE_AUTO_TARGET_HEADROOM_MIN_PERCENT = 100 - QUOTA_LOW_PERCENT;

/**
 * Hysteresis margin (percentage points):
 * - Proactive switch from a `low` current provider requires the target to have at
 *   least this many more percentage points of remaining headroom than current.
 * - Recovery back to a higher-preference provider (or off a last-resort provider)
 *   requires headroom of at least the target minimum plus this margin.
 */
export const DURABLE_AUTO_HYSTERESIS_MARGIN_PERCENT = 10;
const RECOVERY_HEADROOM_MIN_PERCENT = DURABLE_AUTO_TARGET_HEADROOM_MIN_PERCENT + DURABLE_AUTO_HYSTERESIS_MARGIN_PERCENT;

/** Anti-flap cooldown between non-emergency switches for the same durable agent. */
export const DURABLE_AUTO_SWITCH_COOLDOWN_MS = 10 * 60_000;

/**
 * Per-agent opt-in Auto routing configuration stored on DurableAgentConfig.
 * Off by default (absent or enabled=false). Saving this field never overwrites
 * or deletes the agent's pinned orchestrator, model, effort, contextWindow, or
 * legacy fields.
 */
export interface DurableAgentAutoRouting {
  /** Opt-in switch. Absent or false leaves the pinned/inherited provider unchanged. */
  enabled: boolean;
  /** Temporarily pause Auto routing without clearing the saved order or level. */
  paused?: boolean;
  /** Ordered provider preference list (highest preference first). */
  providerOrder?: OrchestratorId[];
  /** Default Smart routing Auto level used to resolve model and effort per candidate. */
  level?: AutoLevel;
  /** Optional per-provider Smart routing Auto level override. */
  providerLevels?: Partial<Record<string, AutoLevel>>;
}

const ALLOWED_CONFIG_KEYS = new Set(['enabled', 'paused', 'providerOrder', 'level', 'providerLevels']);

/**
 * Strictly validate an incoming DurableAgentAutoRouting write before mutating
 * any saved agent record. Throws an Error with a clear field name on invalid input.
 */
export function validateDurableAgentAutoRouting(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('autoRouting must be an object');
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown autoRouting field: ${key}`);
    }
  }
  if (typeof obj.enabled !== 'boolean') {
    throw new Error('autoRouting.enabled must be a boolean');
  }
  if (obj.paused !== undefined && typeof obj.paused !== 'boolean') {
    throw new Error('autoRouting.paused must be a boolean');
  }
  if (obj.providerOrder !== undefined) {
    if (!Array.isArray(obj.providerOrder)) {
      throw new Error('autoRouting.providerOrder must be an array of provider ids');
    }
    if (obj.providerOrder.length > DURABLE_AUTO_MAX_PROVIDER_ORDER) {
      throw new Error(`autoRouting.providerOrder cannot exceed ${DURABLE_AUTO_MAX_PROVIDER_ORDER} providers`);
    }
    const seen = new Set<string>();
    for (const item of obj.providerOrder) {
      if (typeof item !== 'string' || !isAutoCandidateProvider(item)) {
        throw new Error(`autoRouting.providerOrder contains an unsupported provider: ${String(item)}`);
      }
      if (seen.has(item)) {
        throw new Error(`autoRouting.providerOrder contains duplicate provider: ${item}`);
      }
      seen.add(item);
    }
  }
  if (obj.level !== undefined && !isAutoLevel(obj.level)) {
    throw new Error(`autoRouting.level must be a valid Auto level`);
  }
  if (obj.providerLevels !== undefined) {
    if (!obj.providerLevels || typeof obj.providerLevels !== 'object' || Array.isArray(obj.providerLevels)) {
      throw new Error('autoRouting.providerLevels must be an object');
    }
    for (const [provider, level] of Object.entries(obj.providerLevels as Record<string, unknown>)) {
      if (!isAutoCandidateProvider(provider)) {
        throw new Error(`autoRouting.providerLevels contains an unsupported provider: ${provider}`);
      }
      if (!isAutoLevel(level)) {
        throw new Error(`autoRouting.providerLevels.${provider} must be a valid Auto level`);
      }
    }
  }
}

/**
 * Defensively read a persisted autoRouting value without mutating or deleting
 * anything on disk. Ignores unknown/legacy keys gracefully.
 */
export function normalizeDurableAgentAutoRouting(raw: unknown): DurableAgentAutoRouting | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== 'boolean') return null;

  const result: DurableAgentAutoRouting = { enabled: obj.enabled };
  if (typeof obj.paused === 'boolean') result.paused = obj.paused;

  if (Array.isArray(obj.providerOrder)) {
    const order: OrchestratorId[] = [];
    const seen = new Set<string>();
    for (const item of obj.providerOrder) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue;
      seen.add(item);
      order.push(item);
      if (order.length >= DURABLE_AUTO_MAX_PROVIDER_ORDER) break;
    }
    if (order.length > 0) result.providerOrder = order;
  }

  if (isAutoLevel(obj.level)) result.level = obj.level;

  if (obj.providerLevels && typeof obj.providerLevels === 'object' && !Array.isArray(obj.providerLevels)) {
    const levels: Partial<Record<string, AutoLevel>> = {};
    for (const [provider, level] of Object.entries(obj.providerLevels as Record<string, unknown>)) {
      if (typeof provider === 'string' && provider && isAutoLevel(level)) {
        levels[provider] = level;
      }
    }
    if (Object.keys(levels).length > 0) result.providerLevels = levels;
  }

  return result;
}

/** Effective Smart routing Auto level for a candidate provider. */
export function effectiveAutoLevelForProvider(
  config: DurableAgentAutoRouting | null | undefined,
  provider: string,
): AutoLevel {
  const override = config?.providerLevels?.[provider];
  if (override && isAutoLevel(override)) return override;
  if (config?.level && isAutoLevel(config.level)) return config.level;
  return DURABLE_AUTO_DEFAULT_LEVEL;
}

// ── Selection types ────────────────────────────────────────────────────────

export type DurableAutoSkipReason =
  | 'cli_disabled'
  | 'cli_unavailable'
  | 'auto_disabled'
  | 'auto_not_supported'
  | 'no_valid_mapping'
  | 'cooling_down'
  | 'quota_near_limit'
  | 'quota_exhausted'
  | 'quota_incomplete'
  | 'incompatible_access'
  | 'incompatible_runtime';

export type DurableAutoStayReason =
  | 'auto_disabled'
  | 'paused'
  | 'project_off'
  | 'current_healthy'
  | 'hysteresis_hold'
  | 'switch_cooldown'
  | 'no_better_candidate'
  | 'no_eligible_candidate';

export type DurableAutoSwitchReason =
  | 'current_unavailable'
  | 'current_cooling_down'
  | 'current_quota_exhausted'
  | 'current_quota_near_limit'
  | 'current_quota_low'
  | 'higher_preference_recovered'
  | 'initial_selection';

export type DurableAutoHealthTier = 'healthy' | 'unmeasured' | 'low' | 'last_resort' | 'blocked';

export interface DurableAutoCandidatePreset {
  level: AutoLevel;
  model: string;
  effort: string | null;
  source: 'custom_mapping' | 'builtin_mapping';
  verified: boolean;
}

export interface DurableAutoCandidateInput {
  provider: OrchestratorId;
  enabled: boolean;
  available: boolean;
  policySkip?: 'auto_not_supported' | 'auto_disabled';
  coolingDown: boolean;
  preset: DurableAutoCandidatePreset | null;
  quota: {
    state: QuotaState;
    unknownReason?: QuotaUnknownReason;
    /** Tightest readable window's used percent (0..100), if available. */
    usedPercent?: number | null;
    weeklyUsedPercent?: number | null;
    fiveHourUsedPercent?: number | null;
  };
  /** Defaults to true when omitted. */
  compatibleAccess?: boolean;
  /** Defaults to true when omitted. */
  compatibleRuntime?: boolean;
  /** True for providers without a quota reader (e.g. Copilot) that rank last. */
  lastResort?: boolean;
}

export interface DurableAgentAutoSelectionInput {
  now: number;
  config: DurableAgentAutoRouting | null | undefined;
  projectAutoOff: boolean;
  currentProvider: OrchestratorId | null;
  candidates: readonly DurableAutoCandidateInput[];
  lastSwitchAtMs?: number | null;
}

export interface DurableAutoCandidateEvaluation {
  provider: OrchestratorId;
  orderIndex: number;
  eligible: boolean;
  excluded?: DurableAutoSkipReason;
  health: DurableAutoHealthTier;
  /** Remaining headroom percent (0..100) from the tightest readable window, or null when unmeasured. */
  headroomPercent: number | null;
  preset: DurableAutoCandidatePreset | null;
}

export type DurableAgentAutoSelectionResult =
  | {
    action: 'stay';
    provider: OrchestratorId | null;
    reason: DurableAutoStayReason;
    policyVersion: number;
    evaluations: DurableAutoCandidateEvaluation[];
  }
  | {
    action: 'switch';
    provider: OrchestratorId;
    model: string;
    effort: string | null;
    level: AutoLevel;
    presetSource: 'custom_mapping' | 'builtin_mapping';
    verified: boolean;
    reason: DurableAutoSwitchReason;
    /** Target quota pool when switching within or into a multi-pool provider. */
    pool?: string;
    policyVersion: number;
    evaluations: DurableAutoCandidateEvaluation[];
  };

export type DurableAgentAutoSwitchResult = Extract<DurableAgentAutoSelectionResult, { action: 'switch' }>;

const HEALTH_TIER_RANK: Readonly<Record<DurableAutoHealthTier, number>> = {
  healthy: 0,
  unmeasured: 1,
  low: 2,
  last_resort: 3,
  blocked: 4,
};

function finitePercent(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function headroomOf(quota: DurableAutoCandidateInput['quota']): number | null {
  if (quota.state === 'unknown') return null;
  const direct = finitePercent(quota.usedPercent);
  const readings = (direct !== null ? [direct] : [finitePercent(quota.weeklyUsedPercent), finitePercent(quota.fiveHourUsedPercent)])
    .filter((v): v is number => v !== null);
  if (readings.length === 0) return null;
  return Math.max(0, Math.min(100, 100 - Math.max(...readings)));
}

function exclusionOf(c: DurableAutoCandidateInput): DurableAutoSkipReason | undefined {
  if (!c.enabled) return 'cli_disabled';
  if (c.policySkip) return c.policySkip;
  if (!c.available) return 'cli_unavailable';
  if (c.compatibleAccess === false) return 'incompatible_access';
  if (c.compatibleRuntime === false) return 'incompatible_runtime';
  if (c.coolingDown) return 'cooling_down';
  if (!c.preset) return 'no_valid_mapping';
  if (c.quota.state === 'exhausted') return 'quota_exhausted';
  if (c.quota.state === 'near_limit') return 'quota_near_limit';
  if (providerDescriptor(c.provider)?.helperRouting.requireKnownWeeklyQuota && (c.quota.state === 'unknown' || finitePercent(c.quota.weeklyUsedPercent) === null)) {
    return 'quota_incomplete';
  }
  return undefined;
}

function healthOf(
  c: DurableAutoCandidateInput,
  headroomPercent: number | null,
): Exclude<DurableAutoHealthTier, 'blocked'> {
  if (c.lastResort && c.quota.state === 'unknown' && c.quota.unknownReason === 'not_supported') {
    return 'last_resort';
  }
  if (c.quota.state === 'unknown' || headroomPercent === null) {
    return 'unmeasured';
  }
  if (c.quota.state === 'low' || headroomPercent < DURABLE_AUTO_STAY_HEADROOM_MIN_PERCENT) {
    return 'low';
  }
  return 'healthy';
}

function rankCandidates(
  candidates: readonly DurableAutoCandidateEvaluation[],
  hasExplicitOrder: boolean,
): DurableAutoCandidateEvaluation[] {
  return [...candidates].sort((a, b) => {
    const tierDiff = HEALTH_TIER_RANK[a.health] - HEALTH_TIER_RANK[b.health];
    if (tierDiff !== 0) return tierDiff;
    const byHeadroom = a.health === 'low' || (a.health === 'healthy' && !hasExplicitOrder);
    return (byHeadroom && (b.headroomPercent ?? -1) - (a.headroomPercent ?? -1)) || a.orderIndex - b.orderIndex;
  });
}

function switchResult(
  chosen: DurableAutoCandidateEvaluation,
  reason: DurableAutoSwitchReason,
  evaluations: DurableAutoCandidateEvaluation[],
): DurableAgentAutoSelectionResult {
  const preset = chosen.preset!;
  return {
    action: 'switch',
    provider: chosen.provider,
    model: preset.model,
    effort: preset.effort,
    level: preset.level,
    presetSource: preset.source,
    verified: preset.verified,
    reason,
    policyVersion: DURABLE_AUTO_POLICY_VERSION,
    evaluations,
  };
}

function stayResult(
  provider: OrchestratorId | null,
  reason: DurableAutoStayReason,
  evaluations: DurableAutoCandidateEvaluation[],
): DurableAgentAutoSelectionResult {
  return {
    action: 'stay',
    provider,
    reason,
    policyVersion: DURABLE_AUTO_POLICY_VERSION,
    evaluations,
  };
}

function blockedSwitchReason(excluded: DurableAutoSkipReason | undefined): DurableAutoSwitchReason {
  if (excluded === 'quota_exhausted') return 'current_quota_exhausted';
  if (excluded === 'quota_near_limit') return 'current_quota_near_limit';
  if (excluded === 'cooling_down') return 'current_cooling_down';
  return 'current_unavailable';
}

/**
 * Pure, deterministic provider selection for an opted-in durable agent on wake
 * (and for PR 2 safe-point failover).
 *
 * Returns either `stay` (keep current/pinned provider untouched) or `switch`
 * (use the chosen provider with its resolved Smart routing preset).
 */
export function selectDurableAgentProvider(
  input: DurableAgentAutoSelectionInput,
): DurableAgentAutoSelectionResult {
  const { now, config, projectAutoOff, currentProvider, candidates, lastSwitchAtMs } = input;
  if (!config || config.enabled !== true) {
    return stayResult(currentProvider, 'auto_disabled', []);
  }
  if (config.paused === true) {
    return stayResult(currentProvider, 'paused', []);
  }
  if (projectAutoOff) {
    return stayResult(currentProvider, 'project_off', []);
  }

  const hasExplicitOrder = Array.isArray(config.providerOrder) && config.providerOrder.length > 0;
  const rawOrder = hasExplicitOrder ? config.providerOrder! : candidates.map((c) => c.provider);
  const evaluations = [...new Set(rawOrder.filter(Boolean))].map((provider, orderIndex): DurableAutoCandidateEvaluation => {
    const c = candidates.find((candidate) => candidate.provider === provider);
    const headroomPercent = c ? headroomOf(c.quota) : null;
    const excluded = c ? exclusionOf(c) : 'auto_not_supported';
    return {
      provider,
      orderIndex,
      eligible: !excluded,
      ...(excluded && { excluded }),
      health: c && !excluded ? healthOf(c, headroomPercent) : 'blocked',
      headroomPercent,
      preset: c?.preset ?? null,
    };
  });
  const stay = (reason: DurableAutoStayReason) => stayResult(currentProvider, reason, evaluations);
  const switchToBest = (from: DurableAutoCandidateEvaluation[], reason: DurableAutoSwitchReason) =>
    switchResult(rankCandidates(from, hasExplicitOrder)[0], reason, evaluations);

  const eligible = evaluations.filter((e) => e.eligible);
  if (eligible.length === 0) return stay('no_eligible_candidate');

  const currentEval = currentProvider ? evaluations.find((e) => e.provider === currentProvider) : undefined;
  const inSwitchCooldown = typeof lastSwitchAtMs === 'number'
    && Number.isFinite(lastSwitchAtMs)
    && now >= lastSwitchAtMs
    && (now - lastSwitchAtMs) < DURABLE_AUTO_SWITCH_COOLDOWN_MS;

  // 1. No current provider, or current provider is outside the user's explicit providerOrder.
  if (!currentEval) return switchToBest(eligible, 'initial_selection');

  // 2. Current provider is hard-blocked (exhausted, near_limit, cooling down, unavailable, incompatible).
  // Emergency failover is never blocked by switch cooldown or hysteresis margin.
  if (!currentEval.eligible) return switchToBest(eligible, blockedSwitchReason(currentEval.excluded));

  // 3. Current provider is degraded (`low` headroom): switch only if a measured candidate
  // has the target headroom AND beats current's headroom by at least the hysteresis margin.
  if (currentEval.health === 'low') {
    const curHeadroom = currentEval.headroomPercent ?? 0;
    const measuredOthers = eligible.filter((e) => e.provider !== currentEval.provider && e.headroomPercent !== null);
    const qualifying = measuredOthers.filter((e) => e.headroomPercent! >= DURABLE_AUTO_TARGET_HEADROOM_MIN_PERCENT
      && (e.headroomPercent! - curHeadroom) >= DURABLE_AUTO_HYSTERESIS_MARGIN_PERCENT);
    if (qualifying.length > 0) {
      return inSwitchCooldown ? stay('switch_cooldown') : switchToBest(qualifying, 'current_quota_low');
    }
    return stay(measuredOthers.some((e) => e.headroomPercent! > curHeadroom) ? 'hysteresis_hold' : 'no_better_candidate');
  }

  // 4. Current provider is healthy, temporarily unmeasured or last-resort (no quota reader):
  // move to a preferred healthy provider once it has comfortably recovered, past cooldown.
  // Any healthy provider is preferred to a last resort; otherwise only one placed
  // strictly higher in an explicit preference order.
  const preferred = eligible.filter((e) => e.health === 'healthy'
    && (currentEval.health === 'last_resort' || (hasExplicitOrder && e.orderIndex < currentEval.orderIndex)));
  if (preferred.length === 0) return stay('current_healthy');
  const recovered = preferred.filter((e) => (e.headroomPercent ?? 0) >= RECOVERY_HEADROOM_MIN_PERCENT);
  if (recovered.length === 0) return stay('hysteresis_hold');
  return inSwitchCooldown ? stay('switch_cooldown') : switchToBest(recovered, 'higher_preference_recovered');
}

// ── Safe-point classification & human-readable labels (#4766 PR 2) ─────────

export const DURABLE_AUTO_SAFE_POINTS = ['turn_boundary', 'idle', 'stalled_on_quota'] as const;
export type DurableAutoSafePointKind = (typeof DURABLE_AUTO_SAFE_POINTS)[number];

export type DurableAutoSwitchPoint = 'fresh_wake' | DurableAutoSafePointKind;

export type DurableAutoUnsafeReason =
  | 'terminal_runtime_unverified'
  | 'pending_approvals_or_questions'
  | 'in_flight_tool_call'
  | 'active_turn';

export interface DurableAutoSafePointInput {
  runtimeKind: 'chat' | 'pty';
  runtimeState: string;
  pendingPermissionsCount: number;
  pendingQuestionsCount: number;
  hasActiveTurn: boolean;
  inFlightToolsCount: number;
  atTurnBoundary?: boolean;
  stalledOnQuota?: boolean;
}

export type DurableAutoSafePointVerdict =
  | { safe: true; safePoint: DurableAutoSafePointKind }
  | { safe: false; reason: DurableAutoUnsafeReason };

/**
 * Operational record of the most recent Auto provider switch for a durable agent.
 * Read-only visibility metadata for Agent Details and Settings; never overrides
 * saved provider/model/effort preferences.
 */
export interface DurableAgentAutoSwitchRecord {
  fromProvider: OrchestratorId;
  toProvider: OrchestratorId;
  reason: DurableAutoSwitchReason;
  safePoint: DurableAutoSwitchPoint;
  switchedAt: string;
  level: AutoLevel;
  bootstrapped: boolean;
  preservedQueuedCount?: number;
  /** Target quota pool when switching between pools on a multi-pool provider. */
  toPool?: string;
  /** Target model id when switching pools/models within the same provider. */
  toModel?: string;
}

/**
 * Pure safe-point verifier for live durable-agent Auto failover (#4766).
 *
 * Fail-closed boundaries:
 * - Never switches on terminal/PTY runtimes (tool/approval state cannot be proven).
 * - Never switches with any unsettled approval or open question (only a human click
 *   answers approvals; never auto-answer or cancel them).
 * - Never switches while any tool call is in flight (never mid-tool-call or mid-write).
 * - Switches only at `stalled_on_quota`, `turn_boundary`, or `idle`.
 */
export function evaluateAutoFailoverSafePoint(
  input: DurableAutoSafePointInput,
): DurableAutoSafePointVerdict {
  if (input.runtimeKind !== 'chat') {
    return { safe: false, reason: 'terminal_runtime_unverified' };
  }
  if (
    input.pendingPermissionsCount > 0
    || input.pendingQuestionsCount > 0
    || input.runtimeState === 'waiting_permission'
  ) {
    return { safe: false, reason: 'pending_approvals_or_questions' };
  }
  if (input.inFlightToolsCount > 0) {
    return { safe: false, reason: 'in_flight_tool_call' };
  }
  if (input.stalledOnQuota) {
    return { safe: true, safePoint: 'stalled_on_quota' };
  }
  if (input.atTurnBoundary && !input.hasActiveTurn) {
    return { safe: true, safePoint: 'turn_boundary' };
  }
  if (input.runtimeState === 'idle' && !input.hasActiveTurn) {
    return { safe: true, safePoint: 'idle' };
  }
  return { safe: false, reason: 'active_turn' };
}

function providerName(providerId: string): string {
  return providerDescriptor(providerId)?.displayName ?? providerId;
}

const AUTO_SWITCH_REASON_LABELS: Readonly<Record<DurableAutoSwitchReason, string>> = {
  current_quota_exhausted: 'reached its plan limit',
  current_quota_near_limit: 'was close to its plan limit',
  current_quota_low: 'had low remaining quota headroom',
  current_cooling_down: 'is cooling down after a recent error or limit',
  current_unavailable: 'was unavailable',
  higher_preference_recovered: 'preferred provider recovered with sufficient headroom',
  initial_selection: 'selected from Auto preference order',
};

const AUTO_SAFE_POINT_LABELS: Readonly<Record<DurableAutoSwitchPoint, string>> = {
  fresh_wake: 'fresh wake',
  turn_boundary: 'turn boundary',
  idle: 'idle',
  stalled_on_quota: 'quota stall',
};

export function formatAutoSwitchReason(reason: DurableAutoSwitchReason): string {
  return AUTO_SWITCH_REASON_LABELS[reason] ?? 'provider routing policy';
}

export function formatAutoSafePointLabel(safePoint: DurableAutoSwitchPoint): string {
  return AUTO_SAFE_POINT_LABELS[safePoint] ?? safePoint;
}

function switchWords({
  fromProvider,
  toProvider,
  reason,
  toPool,
  toModel,
}: Pick<DurableAgentAutoSwitchRecord, 'fromProvider' | 'toProvider' | 'reason' | 'toPool' | 'toModel'>) {
  const from = providerName(fromProvider);
  const to = providerName(toProvider);
  const sameProvider = fromProvider === toProvider;
  const aboutFrom = reason !== 'higher_preference_recovered' && reason !== 'initial_selection';
  const safePool = toPool ? poolLabel(toPool) : '';
  const targetDetail = safePool || toModel || 'another model group';
  const why = sameProvider && aboutFrom
    ? `${from}'s previous model group ${formatAutoSwitchReason(reason)}`
    : `${aboutFrom ? `${from} ` : ''}${formatAutoSwitchReason(reason)}`;
  return { from, to, sameProvider, targetDetail, why };
}

/** Plain, secret-free chat notice posted on the new session after an Auto switch. */
export function formatAutoSwitchNotice(
  args: Pick<DurableAgentAutoSwitchRecord, 'fromProvider' | 'toProvider' | 'reason' | 'safePoint' | 'bootstrapped' | 'toPool' | 'toModel'>,
): string {
  const { from, to, sameProvider, targetDetail, why } = switchWords(args);
  const prefix = sameProvider
    ? args.safePoint === 'fresh_wake'
      ? `Auto routing started this session on ${to} (${targetDetail}): ${why}.`
      : `Auto routing switched within ${to} to ${targetDetail} at a safe point (${formatAutoSafePointLabel(args.safePoint)}): ${why}.`
    : args.safePoint === 'fresh_wake'
      ? `Auto routing started this session on ${to} instead of ${from}: ${why}.`
      : `Auto routing switched from ${from} to ${to} at a safe point (${formatAutoSafePointLabel(args.safePoint)}): ${why}.`;
  return args.bootstrapped
    ? `${prefix} Session continuity was bootstrapped from a transcript summary.`
    : prefix;
}

/** One-line plain summary for Agent Details and Settings. */
export function formatAutoSwitchSummary(record: DurableAgentAutoSwitchRecord): string {
  const { from, to, sameProvider, targetDetail, why } = switchWords(record);
  if (sameProvider) {
    return `Switched within ${to} to ${targetDetail} (${formatAutoSafePointLabel(record.safePoint)}): ${why}.`;
  }
  return `Switched from ${from} to ${to} (${formatAutoSafePointLabel(record.safePoint)}): ${why}.`;
}
