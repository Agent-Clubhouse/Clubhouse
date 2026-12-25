import { antigravityAutoQuota, antigravityBucketWindowName, parseFiniteMs, poolQuota } from '../../shared/helper-routing';
export { antigravityAutoQuota };
import { AUTO_RESERVE_PROVIDERS, autoReserve } from '../../shared/helper-auto-budget';
import { quotaHistoryV2 } from './quota-history';
import { aggregateLocalAndPeerForecasts, computeBurnDecomposition, peekCachedPeerForecastsForProvider, peekLocalActivePoolCounts } from './quota-burn-forecast';
/**
 * Helper presets and what a start decides from them (#2671,
 * docs/helper-auto-routing.md). Stage 2: `difficulty` picks a model and effort on
 * one CLI. Explicit arguments win over a preset.
 *
 * Presets are checked against the CLI's own list when written and again when
 * used. A saved value is never rewritten: one no longer offered shows as stale,
 * the built-in is used if it's valid and says so, and otherwise the start is
 * refused. Only Antigravity deliberately maps to its CLI default.
 */

import { randomUUID } from 'crypto';
import {
  AUTO_LEVEL_FOLLOWS, autoPolicySkip, AUTO_LEVELS, BUILTIN_PRESETS, HELPER_DIFFICULTIES, HELPER_ROUTING_POLICY_VERSION, QUOTA_NEAR_LIMIT_PERCENT,
  QUOTA_STALE_MS, isAutoBoundLevel, isAutoLevel, isHelperDifficulty, isPresetProvider, type HelperDifficulty, type HelperAutoView, type HelperRouting,
  type HelperRoutingFallback, type HelperRoutingSkip, type QuotaWindowName, type HelperRoutingFieldSource,
} from '../../shared/helper-routing';
import { bucketKey } from '../../shared/quota-pace';
import type { OrchestratorId } from '../orchestrators';
import { isProviderCoolingDownNow, peekProviderQuota, peekQuotaCalibrationPlan } from './provider-quota';
import * as orchestrationSettings from './orchestration-settings';
import { decideAutoProvider, type AutoCandidate } from './helper-auto-policy';
import { _resetQuotaPacingForTesting, hasUnusableAntigravityFiveHourBucket, peekQuotaPacingRatio, primaryPacingModelGroup } from './helper-quota-pacing';
import { _resetHelperAutoStateForTesting, commitAutoDecision, reserveAutoDecision, rotationCursors, settleAutoDecision } from './helper-auto-state';
import type { HelperDecisionRecord } from '../../shared/telemetry/helper-usage-contract';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { DurableAgentConfig } from '../../shared/types';
import { getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { errorText } from '../../shared/error-text';
import { normalizeRoutedModel, resolveAutoLevel, resolveCell, sameCell } from './helper-routing-cells';
import { readHelperAuto, resetHelperRoutingRevisionForTesting } from './helper-routing-settings';
import { resetHelperRoutingWritesForTesting } from './helper-routing-writes';
import {
  AUTO_CLI, autoOffRefusal, type AutoOption, type ControllerHelperStartPlanRequest, refusal, type StartPlan, type StartPlanRequest,
  type StartPlanResult,
} from './helper-start-request';
import { autoDecisionRecord, type AutoLoad, isWindowSkip, noCandidate, percentBp, recordQuota } from './helper-decision-record';
import { antigravityRoutingModel, autoAllowed, candidateKey, decisionQuota, prepareAuto } from './helper-auto-options';

export { AUTO_CLI, autoOffRefusal } from './helper-start-request';
export type { ControllerHelperStartPlanRequest, StartPlan, StartPlanRequest, StartPlanResult } from './helper-start-request';
export { startDecisionRecord } from './helper-decision-record';
export type { AutoLoad } from './helper-decision-record';

export { resolveAutoLevel } from './helper-routing-cells';
export type { AutoLevelResolution } from './helper-routing-cells';
export { helperRoutingRevision, onHelperRoutingChanged, readHelperAuto, readHelperRouting } from './helper-routing-settings';
export { HelperRoutingError, _settleHelperRoutingForTesting, updateHelperPresets } from './helper-routing-writes';
export type { HelperRoutingErrorCode } from './helper-routing-writes';

// ── Checking a cell ──────────────────────────────────────────────────────
// ── An Auto level, for callers other than start_helper ───────────────────
// ── What a start decides ─────────────────────────────────────────────────

/**
 * The order is: the request, then a preset (with `difficulty`), then nothing
 * passed, so the CLI's own default. A preset's effort
 * belongs to its model, so it isn't used when the model came from elsewhere.
 * Returns no plan for a start that asked for nothing: that is today's path, and
 * it records nothing.
 */
export async function planHelperStart(request: StartPlanRequest): Promise<StartPlanResult> {
  const { cli, model, effort, difficulty, orchestratorCli } = request;
  if (!cli && !model && !effort && !difficulty) return { ok: true, plan: null };

  if (cli === AUTO_CLI) {
    if (!request.auto?.effective) return autoOffRefusal(request.auto);
    // Only a difficulty: minimum and maximum (#3044) are mapping levels, not something a start asks for.
    if (!isHelperDifficulty(difficulty)) {
      return refusal('no_valid_mapping', `provider "auto" needs a difficulty: ${HELPER_DIFFICULTIES.join(', ')}.`, 'it named no difficulty Auto can use.');
    }
    return prepareAuto(request);
  }
  const provider = cli ?? orchestratorCli;
  const providerSource: HelperRoutingFieldSource = cli ? 'request' : 'orchestrator';
  let resolvedModel = model;
  let modelSource: HelperRoutingFieldSource = model ? 'request' : 'cli_default';
  let resolvedEffort = effort;
  let effortSource: HelperRoutingFieldSource = effort ? 'request' : 'cli_default';
  let fallback: HelperRoutingFallback = 'none';
  let warning: string | undefined;
  const validDifficulty = isHelperDifficulty(difficulty) ? difficulty : null;

  if (validDifficulty) {
    if (!isPresetProvider(provider)) {
      return refusal('auto_not_supported', `${provider ?? 'This CLI'} has no presets, so difficulty can't pick for it. Name a model with list_models instead.`,
        `${provider ?? 'its CLI'} has no presets.`);
    }
    if (!resolvedModel) {
      const { resolved, problems } = await resolveCell(provider, validDifficulty);
      if (!resolved) {
        return refusal('no_valid_mapping',
          `No ${validDifficulty} preset for ${provider} is offered now: ${problems.join('; ')} ` +
            'Name a model with list_models, or ask the user to update Settings > Smart routing.',
          `no ${validDifficulty} preset for ${provider} is offered now. Change it in Settings > Smart routing.`);
      }
      resolvedModel = resolved.cell.model;
      modelSource = resolved.source;
      fallback = resolved.fallback;
      warning = resolved.warning;
      if (!effort && resolved.cell.effort) {
        resolvedEffort = resolved.cell.effort;
        effortSource = resolved.source;
      }
    }
  }

  return namedPlan(request, validDifficulty, {
    provider,
    model: resolvedModel,
    effort: resolvedEffort,
    source: { provider: providerSource, model: modelSource, effort: effortSource },
    fallback,
    warning,
  });
}

/** The plan for a CLI the request or its orchestrator named, with or without a preset. */
function namedPlan(
  request: Pick<StartPlanRequest, 'cli' | 'model' | 'effort'>,
  difficulty: HelperDifficulty | null,
  chosen: Pick<StartPlan, 'provider' | 'model' | 'effort' | 'warning'> & Pick<HelperRouting, 'source' | 'fallback'>,
): StartPlanResult {
  const { provider, effort, warning, source, fallback } = chosen;
  const usedPreset = source.model === 'custom_mapping' || source.model === 'builtin_mapping';
  // 'default' passes no --model, and is saved as no model.
  const model = normalizeRoutedModel(chosen.model);
  return {
    ok: true,
    plan: {
      ...(provider && { provider }),
      ...(model && { model }),
      ...(effort && { effort }),
      ...(warning && { warning }),
      routing: {
        mode: difficulty ? 'preset' : 'explicit',
        balanced: false,
        decidedAt: new Date().toISOString(),
        policyVersion: HELPER_ROUTING_POLICY_VERSION,
        requested: { provider: request.cli ?? null, model: request.model ?? null, effort: request.effort ?? null, difficulty },
        resolved: { provider: provider ?? null, model: model ?? null, effort: effort ?? null, difficulty },
        source,
        reason: usedPreset ? 'preset_on_cli' : 'explicit_request',
        fallback,
        context: { status: 'none' },
      },
    },
  };
}

// ── Auto ─────────────────────────────────────────────────────────────────

/** When each untried pool last got a trial start, by key: at most one per stale window, until a reading shows its use. */
const untriedTrials = new Map<string, number>();

/**
 * Make Auto's choice, under the start lock, from what prepareAuto read and the
 * load right now, and hold the provider for it. Used at start and re-evaluated
 * on wake for Auto helpers (see evaluateAutoHelperWake). The caller commits the
 * reservation once the helper exists or updates and settles it when the launch
 * ends: see helper-auto-state.
 */
export function decideAutoPlan(plan: StartPlan, load: Readonly<Record<string, AutoLoad>>, now = Date.now()): StartPlanResult {
  const pending = plan.pendingAuto;
  if (!pending) return { ok: true, plan };
  const { difficulty, orchestratorCli, taskProfile, cooldownCleared, poolSkips } = pending;
  const skipped = { ...pending.skipped };
  const enabled = getOrchestratorSettings().enabled ?? [];
  // Reads happened outside the lock. Recheck mutable eligibility and cached evidence synchronously with load and reservations.
  const options: AutoOption[] = pending.options.map((option) => {
    const peeked = peekProviderQuota(option.provider, { model: option.cell.cell.model, now });
    if (option.pool) {
      // A pool's reading is rechecked too: it may have been used since, and so no longer be untried.
      const { quota, untried } = poolQuota(option.provider, peeked, option.pool, now);
      const { untried: _was, ...rest } = option;
      return { ...rest, quota, ...(untried && { untried }) };
    }
    const modelForGroup = antigravityRoutingModel(option.provider, option.cell.cell.model, now);
    return { ...option, quota: antigravityAutoQuota(option.provider, peeked, now, modelForGroup ? { model: modelForGroup } : {}) };
  });
  const keySkipped: Record<string, HelperRoutingSkip> = {};
  const eligible = options.filter((option) => {
    const cliDisabled = enabled.length > 0 && !enabled.includes(option.provider);
    const policySkip = cliDisabled ? undefined : autoPolicySkip(option.provider, autoAllowed(option.provider));
    const incomplete = option.pool
      ? !option.untried && (option.quota.state === 'unknown' || !option.quota.weekly)
      : providerDescriptor(option.provider)?.helperRouting.requireKnownWeeklyQuota === true && (option.quota.state === 'unknown' || !option.quota.weekly);
    // An untried pool gets one trial start per stale window; its next reading then shows real use.
    const trialTaken = option.untried && (untriedTrials.get(option.key) ?? -Infinity) > now - QUOTA_STALE_MS;
    const code: HelperRoutingSkip | undefined = cliDisabled ? 'cli_disabled'
      : policySkip ? policySkip
        : isProviderCoolingDownNow(option.provider, now) ? 'cooling_down'
          : incomplete || trialTaken ? 'quota_incomplete'
            : !sameCell(option.configuredCell, orchestrationSettings.getPresets()[option.provider]?.[difficulty] ?? BUILTIN_PRESETS[option.provider][difficulty]) ? 'mapping_changed' : undefined;
    if (!code) return true;
    keySkipped[option.key] = code;
    return false;
  });
  // A provider is skipped only when none of its options is left: the first one's reason says why.
  for (const option of options) {
    if (keySkipped[option.key] && !eligible.some((e) => e.provider === option.provider)) skipped[option.provider] ??= keySkipped[option.key];
  }
  const total = (provider: string) => (load[provider]?.live ?? 0) + (load[provider]?.reserved ?? 0);
  const decisionId = randomUUID();
  const budgetRules = orchestrationSettings.getAutoBudgetRules();
  const weeklyHistoryKeyFor = (o: AutoOption, pool: string): string => {
    if (providerDescriptor(o.provider)?.helperRouting.quotaPools && o.quota.buckets?.length) {
      const weeklyBucket = o.quota.buckets.find((b) => b.group === pool && antigravityBucketWindowName(b.window) === 'week');
      if (weeklyBucket) return bucketKey(weeklyBucket.group, weeklyBucket.window, weeklyBucket.bucket);
    }
    return 'weekly';
  };
  const candidates: AutoCandidate[] = eligible.map((o) => {
    const weekly = o.quota.weekly;
    const fiveHour = o.quota.fiveHour;
    const modelForGroup = antigravityRoutingModel(o.provider, o.cell.cell.model, now);
    const fiveHourUnreadable = o.quota.unreadableWindows?.includes('fiveHour')
      || o.quota.incompleteWindows?.includes('fiveHour')
      || hasUnusableAntigravityFiveHourBucket(o.provider, o.quota, modelForGroup);
    const observed = recordQuota(o.quota, o.cell.cell.model);
    const planIdentity = peekQuotaCalibrationPlan(o.provider, now);
    const modelGroup = o.pool ?? primaryPacingModelGroup(o.provider, o.quota, modelForGroup);
    const pacingRatio = fiveHour ? peekQuotaPacingRatio(o.provider, planIdentity?.plan, modelGroup, now) : undefined;
    const weeklyUsedBp = percentBp(weekly?.usedPercent);
    const weeklyResetsAtMs = parseFiniteMs(weekly?.resetsAt) ?? null;
    const fiveHourUsedBp = percentBp(fiveHour?.usedPercent);
    const fiveHourResetsAtMs = parseFiniteMs(fiveHour?.resetsAt) ?? null;
    const reserveProvider = AUTO_RESERVE_PROVIDERS.find((p) => p === o.provider);
    const reserveCeilingBp = budgetRules && budgetRules.mode !== 'invalid' && reserveProvider
      ? 10_000 - autoReserve(budgetRules.reserves, reserveProvider) * 100
      : QUOTA_NEAR_LIMIT_PERCENT * 100;
    const burnForecast = !o.untried && weeklyUsedBp !== undefined && o.quota.state !== 'unknown'
      ? (() => {
        const windowKey = weeklyHistoryKeyFor(o, modelGroup);
        const samples = quotaHistoryV2(o.provider)[windowKey] ?? [];
        const localCounts = peekLocalActivePoolCounts(o.provider, modelGroup, o.quota);
        const localBurn = computeBurnDecomposition({
          provider: o.provider,
          pool: modelGroup,
          windowKey,
          now,
          usedBp: weeklyUsedBp,
          ceilingBp: reserveCeilingBp,
          resetsAtMs: weeklyResetsAtMs,
          samples,
          activeFixedCount: localCounts.fixedActive,
          activeHelperCount: Math.max(localCounts.helperActive, total(o.provider)),
        });
        const configuredPeers = peekCachedPeerForecastsForProvider(o.provider, now);
        return aggregateLocalAndPeerForecasts({
          local: localBurn,
          localCalibrationPlan: planIdentity?.plan ?? null,
          ...(fiveHourUsedBp !== undefined && {
            localFiveHour: {
              usedBp: fiveHourUsedBp,
              resetsAtMs: fiveHourResetsAtMs,
              ...(fiveHour?.limitReached && { limitReached: true }),
            },
          }),
          configuredPeers,
          now,
        });
      })()
      : undefined;
    return {
      budgetQuota: { ...observed, windows: observed.windows ?? [],
        complete: !o.quota.unreadableWindows?.length && !o.quota.incompleteWindows?.length },
      ...(burnForecast && { burnForecast }),
      key: o.key,
      provider: o.provider,
      quotaState: o.quota.state,
      ...(o.quota.unknownReason && { quotaUnknownReason: o.quota.unknownReason }),
      ...(o.quota.limitingWindow && { quotaLimitingWindow: o.quota.limitingWindow }),
      ...(weekly && { weekly: { usedPercent: weekly.usedPercent, resetsAtMs: weeklyResetsAtMs } }),
      ...((fiveHour || fiveHourUnreadable) && {
        fiveHour: {
          usedPercent: fiveHour?.usedPercent ?? null,
          resetsAtMs: fiveHourResetsAtMs,
          ...(fiveHourUnreadable && { unreadable: true }),
        },
      }),
      ...(pacingRatio && { pacingRatio }),
      verified: o.cell.fallback !== 'model_unverified',
      load: total(o.provider),
      ...(o.untried && { untried: true as const }),
    };
  });
  const decision = decideAutoProvider({ now, candidates, cursors: rotationCursors(), options: { usePacing: true, budget: budgetRules, providerRules: orchestrationSettings.getHelperAutoRules() } });
  const poolContext = { keySkipped, ...(poolSkips && { poolSkips }) };
  if (decision.ok === false) return noCandidate(difficulty, skipped, options, orchestratorCli, { now, load, decision, ...poolContext, ...(cooldownCleared && { cooldownCleared }) });
  const chosen = options.find((o) => o.key === decision.key)!;
  if (chosen.untried) untriedTrials.set(chosen.key, now);
  const allSkipped: Record<string, HelperRoutingSkip> = { ...skipped };
  const skippedWindow: Record<string, QuotaWindowName> = {};
  for (const e of decision.evaluations) {
    // A pool left out doesn't mark its provider skipped while the provider's chosen pool runs.
    if (!e.excluded || e.provider === chosen.provider) continue;
    allSkipped[e.provider] = e.excluded;
    const window = e.blockingWindow ?? (isWindowSkip(e.excluded) ? options.find((o) => o.key === e.key)?.quota.limitingWindow : undefined);
    if (window) skippedWindow[e.provider] = window;
  }
  // One option per provider for the per-provider fields: the chosen one, else the preset's own pool, else the first.
  const shown = new Map<string, AutoOption>();
  for (const o of options) {
    const current = shown.get(o.provider);
    if (!current || o.key === chosen.key || (current.key !== chosen.key && o.key === candidateKey(o.provider))) shown.set(o.provider, o);
  }
  const { cell } = chosen;
  const effort = cell.cell.effort ?? undefined;
  const routing: HelperRouting = {
    mode: 'auto',
    balanced: true,
    decidedAt: new Date(now).toISOString(),
    policyVersion: HELPER_ROUTING_POLICY_VERSION,
    decisionId,
    ...(taskProfile && { taskProfile }),
    requested: { provider: AUTO_CLI, model: null, effort: null, difficulty },
    resolved: { provider: decision.provider, model: cell.cell.model, effort: effort ?? null, difficulty },
    source: { provider: 'auto', model: cell.source, effort: effort ? cell.source : 'cli_default' },
    reason: decision.reason,
    ...(decision.appliedRule && { appliedRule: decision.appliedRule }),
    ...(decision.evaluations.find((e) => e.key === decision.key)?.budget && {
      autoBudget: decision.evaluations.find((e) => e.key === decision.key)!.budget,
    }),
    ...(decision.pacing && { pacing: decision.pacing }),
    ...(decision.burnPacing && { burnPacing: decision.burnPacing }),
    fallback: cell.fallback !== 'none' ? cell.fallback : Object.values(allSkipped).some((code) => code !== 'auto_not_supported') ? 'candidate_skipped' : 'none',
    context: { status: 'none' },
    load: Object.fromEntries([...shown.values()].map((o) => [o.provider, total(o.provider)])),
    quota: Object.fromEntries([...shown.values()].map((o) => [o.provider, decisionQuota(o.quota)])),
    ...(chosen.pool && { pool: chosen.pool }),
    quotaBasis: decision.tier === 'unmeasured' || decision.tier === 'last_resort' ? 'unknown_fallback' : 'known',
    ...(Object.keys(allSkipped).length > 0 && { skipped: allSkipped }),
    ...(Object.keys(skippedWindow).length > 0 && { skippedWindow }),
    ...(cooldownCleared && Object.keys(cooldownCleared).length > 0 && { cooldownCleared }),
  };
  const { cursorKey, cursorAfter } = decision.tie;
  reserveAutoDecision(decisionId, { provider: decision.provider, key: decision.key, ...(cursorKey && cursorAfter && { rotation: { cursorKey, key: cursorAfter } }) }, now);
  return {
    ok: true,
    plan: {
      provider: decision.provider,
      // The CLI default is a routing sentinel, never an ACP model id.
      ...(!providerDescriptor(decision.provider)?.helperRouting.allowsDefaultModelPreset || cell.cell.model !== 'default' ? { model: cell.cell.model } : {}),
      ...(effort && { effort }),
      routing,
      decision: autoDecisionRecord({ decisionId, now, difficulty, orchestratorCli, options, skipped, ...poolContext, ...(cooldownCleared && { cooldownCleared }), load, decision, routing, taskProfile }),
      ...(cell.warning && { warning: cell.warning }),
    },
  };
}

export interface AutoHelperWakeBeforeCommit {
  provider: OrchestratorId;
  model?: string;
  effort?: string;
  cliChanged: boolean;
  routing: HelperRouting;
}

export type AutoHelperWakeBeforeCommitResult = { ok: true } | { ok: false; reason: string; detail?: string };

export type AutoHelperWakeResult =
  | { action: 'skip' }
  | { action: 'stay' }
  | ({ action: 'rerouted'; decision?: HelperDecisionRecord } & AutoHelperWakeBeforeCommit)
  | { action: 'fallback'; reason: string; detail?: string };

export interface AutoHelperWakeRequest {
  helper: DurableAgentConfig;
  /** Project path where Auto checks CLIs (target project for cross-project / project-targeted helpers). */
  projectPath: string;
  /** Reads whether Auto is currently enabled for this helper's orchestrator and project. */
  readAuto: () => Promise<HelperAutoView>;
  /** Reads current helper load (excluding the waking helper itself). */
  getLoad: () => Promise<Record<string, AutoLoad>>;
  /** Serializes the decision under the same start lock used by start_helper. */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  orchestratorCli?: string;
  /** Runs inside the lock before committing the reservation; returning ok:false or throwing falls back cleanly. */
  beforeCommit?: (next: AutoHelperWakeBeforeCommit) => Promise<AutoHelperWakeBeforeCommitResult>;
  now?: number;
}

/**
 * Re-run Smart routing ("auto") when waking a sleeping Auto-routed helper,
 * reusing the exact same planHelperStart + decideAutoPlan policy as start.
 *
 * Non-auto helpers (explicit, preset, or unrouted) short-circuit immediately
 * with `{ action: 'skip' }`. Any routing refusal or failure returns
 * `{ action: 'fallback' }` so the caller keeps the saved choice and never
 * fails the wake because re-routing failed. Never throws.
 */
export async function evaluateAutoHelperWake(request: AutoHelperWakeRequest): Promise<AutoHelperWakeResult> {
  const { helper } = request;
  if (helper.routing?.mode !== 'auto') return { action: 'skip' };
  const fallback = (reason: string, detail?: string): AutoHelperWakeResult => ({ action: 'fallback', reason, detail });

  try {
    const difficulty = helper.routing?.requested?.difficulty ?? helper.routing?.resolved?.difficulty;
    if (!isHelperDifficulty(difficulty)) return fallback('missing_difficulty', 'Saved Auto routing has no valid difficulty.');
    const taskProfile = helper.routing?.taskProfile;
    const auto = await request.readAuto();
    const planned = await planHelperStart({
      cli: AUTO_CLI,
      difficulty,
      ...(taskProfile && { taskProfile }),
      projectPath: request.projectPath,
      orchestratorCli: request.orchestratorCli,
      auto,
    });
    if (planned.ok === false) return fallback(planned.code, planned.message);
    if (!planned.plan?.pendingAuto) return fallback('no_pending_auto', 'Auto planning produced no pending candidates.');
    const pendingPlan = planned.plan;

    return await request.withLock(async (): Promise<AutoHelperWakeResult> => {
      const still = await request.readAuto();
      if (!still.effective) {
        const off = autoOffRefusal(still);
        return fallback(off.code, off.message);
      }
      const load = await request.getLoad();
      const decisionNow = request.now ?? Date.now();
      const decided = decideAutoPlan(pendingPlan, load, decisionNow);
      if (decided.ok === false) return fallback(decided.code, decided.message);
      if (!decided.plan?.provider) return fallback('no_candidate', 'Auto chose no provider.');

      const decisionId = decided.plan.decision?.decisionId;
      const nextProvider = decided.plan.provider as OrchestratorId;
      const nextModel = normalizeRoutedModel(decided.plan.model);
      const nextEffort = decided.plan.effort || undefined;
      const currentProvider = helper.orchestrator ?? helper.routing?.resolved?.provider ?? undefined;
      const cliChanged = nextProvider !== currentProvider;
      const modelChanged = nextModel !== normalizeRoutedModel(helper.model);
      const effortChanged = nextEffort !== (helper.effort || undefined);

      if (!cliChanged && !modelChanged && !effortChanged) {
        if (decisionId) settleAutoDecision(decisionId, 'cancelled');
        return { action: 'stay' };
      }

      const reroutedDecision: HelperDecisionRecord | undefined = decided.plan.decision
        ? { ...decided.plan.decision, reason: 'rerouted_on_wake' }
        : undefined;

      const next: AutoHelperWakeBeforeCommit = {
        provider: nextProvider,
        ...(nextModel && { model: nextModel }),
        ...(nextEffort && { effort: nextEffort }),
        cliChanged,
        routing: { ...decided.plan.routing, reason: 'rerouted_on_wake' },
      };

      if (request.beforeCommit) {
        let checked: AutoHelperWakeBeforeCommitResult;
        try {
          checked = await request.beforeCommit(next);
        } catch (err) {
          // telemetry-exempt: returned as fallback reason and logged by caller; wake continues on saved choice
          checked = { ok: false, reason: 'commit_failed', detail: errorText(err) };
        }
        if (checked.ok === false) {
          if (decisionId) settleAutoDecision(decisionId, 'creation_refused');
          return fallback(checked.reason, checked.detail);
        }
      }

      if (decisionId) commitAutoDecision(decisionId, helper.id, decisionNow);
      return { action: 'rerouted', ...next, ...(reroutedDecision && { decision: reroutedDecision }) };
    });
  } catch (err) {
    // telemetry-exempt: returned as fallback reason and logged by caller; wake continues on saved choice
    return fallback('routing_error', errorText(err));
  }
}

export async function planControllerHelperStart(request: ControllerHelperStartPlanRequest): Promise<StartPlanResult> {
  const { cli, model, effort, difficulty, autoLevel, orchestratorCli, taskProfile, requireHeadless, projectPath } = request;
  const effectiveProjectPath = projectPath ?? getDispatcherHelpersPath();

  if (autoLevel !== undefined) {
    if (!isAutoLevel(autoLevel)) {
      return refusal('no_valid_mapping', `${String(autoLevel)} isn't an Auto level. Use one of ${AUTO_LEVELS.join(', ')}.`, 'it named no Auto level Clubhouse can use.');
    }
    const baseDifficulty: HelperDifficulty = isAutoBoundLevel(autoLevel) ? AUTO_LEVEL_FOLLOWS[autoLevel] : autoLevel;
    if (cli === AUTO_CLI) {
      const auto = await readHelperAuto({ dispatcherController: true, ...(projectPath && { projectPath }) });
      const planned = await planHelperStart({
        cli: AUTO_CLI, difficulty: baseDifficulty, auto, projectPath: effectiveProjectPath, orchestratorCli, taskProfile, requireHeadless,
      });
      if (!planned.ok || !planned.plan?.pendingAuto || !isAutoBoundLevel(autoLevel)) return planned;
      const pending = planned.plan.pendingAuto;
      const options: AutoOption[] = [];
      const skipped = { ...pending.skipped };
      for (const option of pending.options) {
        const { resolved } = await resolveCell(option.provider, autoLevel);
        if (resolved) options.push({ ...option, cell: resolved });
        else skipped[option.provider] = 'no_valid_mapping';
      }
      if (options.length === 0) {
        return noCandidate(baseDifficulty, skipped, [], orchestratorCli, { ...(pending.cooldownCleared && { cooldownCleared: pending.cooldownCleared }) });
      }
      return { ok: true, plan: { ...planned.plan, pendingAuto: { ...pending, options, skipped } } };
    }

    const provider = cli ?? orchestratorCli;
    const providerSource: HelperRoutingFieldSource = cli ? 'request' : 'orchestrator';
    if (!provider) return refusal('auto_not_supported', 'No CLI was named for this controller helper Auto level.', 'no CLI was named.');
    const resolved = await resolveAutoLevel(provider, autoLevel);
    if (resolved.ok === false) return refusal(resolved.code, resolved.message, resolved.message);
    return namedPlan(request, baseDifficulty, {
      provider: resolved.provider,
      model: resolved.model,
      effort: effort ?? resolved.effort ?? undefined,
      source: { provider: providerSource, model: resolved.source, effort: effort ? 'request' : resolved.effort ? resolved.source : 'cli_default' },
      fallback: resolved.fallback,
      warning: resolved.warning,
    });
  }

  const auto = cli === AUTO_CLI ? await readHelperAuto({ dispatcherController: true, ...(projectPath && { projectPath }) }) : undefined;
  return planHelperStart({
    cli, model, effort, difficulty, taskProfile, requireHeadless, orchestratorCli, projectPath: effectiveProjectPath, ...(auto && { auto }),
  });
}

// ── The settings ─────────────────────────────────────────────────────────

// ── Changing them ────────────────────────────────────────────────────────

/** For testing. */
export function _resetHelperRoutingForTesting(): void {
  resetHelperRoutingRevisionForTesting();
  _resetHelperAutoStateForTesting();
  _resetQuotaPacingForTesting();
  untriedTrials.clear();
  resetHelperRoutingWritesForTesting();
}
