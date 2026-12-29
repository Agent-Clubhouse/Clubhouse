/** Smart routing's choice among the options, with their quota read again right before it is made. */
import { randomUUID } from 'crypto';
import { AUTO_RESERVE_PROVIDERS, autoReserve } from '../../shared/helper-auto-budget';
import {
  antigravityAutoQuota, antigravityBucketWindowName, autoPolicySkip, BUILTIN_PRESETS, HELPER_ROUTING_POLICY_VERSION, type HelperRouting,
  type HelperRoutingSkip, parseFiniteMs, poolQuota, QUOTA_NEAR_LIMIT_PERCENT, QUOTA_STALE_MS, type QuotaWindowName,
} from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { bucketKey } from '../../shared/quota-pace';
import { antigravityRoutingModel, autoAllowed, candidateKey, decisionQuota } from './helper-auto-options';
import { type AutoCandidate, decideAutoProvider } from './helper-auto-policy';
import * as autoState from './helper-auto-state';
import { autoDecisionRecord, type AutoLoad, isWindowSkip, noCandidate, percentBp, recordQuota } from './helper-decision-record';
import { hasUnusableAntigravityFiveHourBucket, peekQuotaPacingRatio, primaryPacingModelGroup } from './helper-quota-pacing';
import { CLI_DEFAULT_MODEL, sameCell } from './helper-routing-cells';
import { AUTO_CLI, type AutoOption, type StartPlan, type StartPlanResult } from './helper-start-request';
import * as orchestrationSettings from './orchestration-settings';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { isProviderCoolingDownNow, peekProviderQuota, peekQuotaCalibrationPlan } from './provider-quota';
import { aggregateLocalAndPeerForecasts, computeBurnDecomposition, peekCachedPeerForecastsForProvider, peekLocalActivePoolCounts } from './quota-burn-forecast';
import { quotaHistoryV2 } from './quota-history';

/** When each untried pool last got a trial start, by key: at most one per stale window, until a reading shows its use. */
export const untriedTrials = new Map<string, number>();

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
    const coolingDown = option.pool
      ? isProviderCoolingDownNow(option.provider, now, { pool: option.pool })
      : option.cell.cell.model === CLI_DEFAULT_MODEL
        && providerDescriptor(option.provider)?.helperRouting.quotaPools
        && !antigravityRoutingModel(option.provider, option.cell.cell.model, now)
        ? isProviderCoolingDownNow(option.provider, now, { anyPool: true })
        : isProviderCoolingDownNow(option.provider, now);
    const code: HelperRoutingSkip | undefined = cliDisabled ? 'cli_disabled'
      : policySkip ? policySkip
        : coolingDown ? 'cooling_down'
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
  const reservedByKey = 'peekReservedLoadByKey' in autoState && typeof autoState.peekReservedLoadByKey === 'function'
    ? autoState.peekReservedLoadByKey()
    : {};
  const loadByKey = new Map<string, number>();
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
    let localCountsCache: { fixedActive: number; helperActive: number } | undefined;
    const localCounts = () => (localCountsCache ??= peekLocalActivePoolCounts(o.provider, modelGroup, o.quota));
    const candidateLoad = o.pool
      ? localCounts().helperActive + (reservedByKey[o.key] ?? 0)
      : total(o.provider);
    loadByKey.set(o.key, candidateLoad);
    const burnForecast = !o.untried && weeklyUsedBp !== undefined && o.quota.state !== 'unknown'
      ? (() => {
        const windowKey = weeklyHistoryKeyFor(o, modelGroup);
        const samples = quotaHistoryV2(o.provider)[windowKey] ?? [];
        const counts = localCounts();
        const localBurn = computeBurnDecomposition({
          provider: o.provider,
          pool: modelGroup,
          windowKey,
          now,
          usedBp: weeklyUsedBp,
          ceilingBp: reserveCeilingBp,
          resetsAtMs: weeklyResetsAtMs,
          samples,
          activeFixedCount: counts.fixedActive,
          activeHelperCount: o.pool ? candidateLoad : Math.max(counts.helperActive, total(o.provider)),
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
      load: candidateLoad,
      ...(o.untried && { untried: true as const }),
    };
  });
  const decision = decideAutoProvider({ now, candidates, cursors: autoState.rotationCursors(), options: { usePacing: true, budget: budgetRules, providerRules: orchestrationSettings.getHelperAutoRules() } });
  const poolContext = { keySkipped, ...(poolSkips && { poolSkips }) };
  if (decision.ok === false) return noCandidate(difficulty, skipped, options, orchestratorCli, { now, load, decision, ...poolContext, ...(cooldownCleared && { cooldownCleared }) });
  const chosen = options.find((o) => o.key === decision.key)!;
  if (chosen.untried) untriedTrials.set(chosen.key, now);
  const allSkipped: Record<string, HelperRoutingSkip> = { ...skipped };
  const skippedWindow: Record<string, QuotaWindowName> = {};
  const admittedKeys = new Set(decision.evaluations.filter((e) => !e.excluded).map((e) => e.key));
  const admittedProviders = new Set(decision.evaluations.filter((e) => !e.excluded).map((e) => e.provider));
  for (const e of decision.evaluations) {
    // A pool left out doesn't mark its provider skipped while another pool of that provider is admitted or chosen.
    if (!e.excluded || e.provider === chosen.provider || admittedProviders.has(e.provider)) continue;
    allSkipped[e.provider] ??= e.excluded;
    const window = e.blockingWindow ?? (isWindowSkip(e.excluded) ? options.find((o) => o.key === e.key)?.quota.limitingWindow : undefined);
    if (window) skippedWindow[e.provider] ??= window;
  }
  // One option per provider for the per-provider fields: the chosen one, else an admitted one (preferring the preset's own pool), else the preset's own pool, else the first.
  const shown = new Map<string, AutoOption>();
  for (const o of options) {
    const current = shown.get(o.provider);
    if (!current || o.key === chosen.key) {
      shown.set(o.provider, o);
    } else if (current.key !== chosen.key) {
      const oAdmitted = admittedKeys.has(o.key);
      const curAdmitted = admittedKeys.has(current.key);
      if ((oAdmitted && !curAdmitted) || (oAdmitted === curAdmitted && o.key === candidateKey(o.provider))) {
        shown.set(o.provider, o);
      }
    }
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
    load: Object.fromEntries([...shown.values()].map((o) => [o.provider, o.pool ? (loadByKey.get(o.key) ?? total(o.provider)) : total(o.provider)])),
    quota: Object.fromEntries([...shown.values()].map((o) => [o.provider, decisionQuota(o.quota)])),
    ...(chosen.pool && { pool: chosen.pool }),
    quotaBasis: decision.tier === 'unmeasured' || decision.tier === 'last_resort' ? 'unknown_fallback' : 'known',
    ...(Object.keys(allSkipped).length > 0 && { skipped: allSkipped }),
    ...(Object.keys(skippedWindow).length > 0 && { skippedWindow }),
    ...(cooldownCleared && Object.keys(cooldownCleared).length > 0 && { cooldownCleared }),
  };
  const { cursorKey, cursorAfter } = decision.tie;
  autoState.reserveAutoDecision(decisionId, { provider: decision.provider, key: decision.key, ...(cursorKey && cursorAfter && { rotation: { cursorKey, key: cursorAfter } }) }, now);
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
