/** What is kept of a routing decision: the quota it saw, the options it weighed, and why none was left. */
import { createHash, randomUUID } from 'crypto';
import {
  HELPER_ROUTING_POLICY_VERSION, type HelperDifficulty, type HelperRouting, type HelperRoutingSkip, parseFiniteMs, poolLabel, QUOTA_LOW_PERCENT,
  QUOTA_NEAR_LIMIT_PERCENT, QUOTA_STALE_MS, type QuotaCooldownClearReason, type QuotaView, type QuotaWindowName, type QuotaWindowView, routingLabel,
} from '../../shared/helper-routing';
import type { DecisionCandidate, DecisionQuota, DecisionQuotaWindow, HelperDecisionRecord, HelperTaskProfile } from '../../shared/telemetry/helper-usage-contract';
import { getAllProviders } from '../orchestrators';
import { AUTO_TIERS, type AutoDecision } from './helper-auto-policy';
import { helperRoutingRevision } from './helper-routing-settings';
import { AUTO_CLI, type AutoOption, type PoolSkip, type StartRefusal } from './helper-start-request';
import * as orchestrationSettings from './orchestration-settings';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';

/** A provider, or a provider's pool, as a person reads it in a refusal. */
function optionName(option: { provider: string; pool?: string }): string {
  return option.pool ? `${option.provider} (${poolLabel(option.pool)})` : option.provider;
}

export function isWindowSkip(code: HelperRoutingSkip | undefined): boolean {
  return code === 'quota_near_limit' || code === 'quota_exhausted' || code === 'auto_reserve';
}

function windowLabel(window: QuotaWindowName): string {
  return window.startsWith('model:') ? window : routingLabel('window', window);
}

export function noCandidate(
  difficulty: HelperDifficulty,
  skipped: Record<string, HelperRoutingSkip>,
  options: readonly AutoOption[],
  orchestratorCli: string | undefined,
  context: { now?: number; load?: Readonly<Record<string, AutoLoad>>; decision?: AutoDecision; cooldownCleared?: Readonly<Record<string, QuotaCooldownClearReason>>; keySkipped?: Readonly<Record<string, HelperRoutingSkip>>; poolSkips?: readonly PoolSkip[] } = {},
): StartRefusal {
  // By provider for the record; by name (a provider, or a provider's pool) for the words.
  const all = { ...skipped };
  const named: Record<string, HelperRoutingSkip> = { ...skipped };
  const blockingWindows: Record<string, QuotaWindowName> = {};
  const nameOf = new Map(options.map((o) => [o.key, optionName(o)]));
  for (const e of context.decision?.evaluations ?? []) {
    const name = nameOf.get(e.key) ?? e.provider;
    if (e.excluded) { all[e.provider] = e.excluded; named[name] = e.excluded; }
    if (e.blockingWindow) blockingWindows[name] = e.blockingWindow;
  }
  for (const option of options) {
    const name = optionName(option);
    if (option.pool) delete named[option.provider];
    if (!named[name]) {
      const code = context.keySkipped?.[option.key]
        ?? (option.quota.state === 'exhausted' ? 'quota_exhausted' : option.quota.state === 'near_limit' ? 'quota_near_limit' : undefined);
      if (code) { named[name] = code; all[option.provider] ??= code; }
    }
    if (!blockingWindows[name] && isWindowSkip(named[name]) && option.quota.limitingWindow) {
      blockingWindows[name] = option.quota.limitingWindow;
    }
  }
  for (const p of context.poolSkips ?? []) named[optionName(p)] ??= p.code;
  const reasons = Object.entries(named).map(([name, code]) => {
    const window = blockingWindows[name];
    return `${name}: ${routingLabel('skipped', code)}${window ? ` (${windowLabel(window)})` : ''}`;
  }).join('; ');
  const mappingAdvice = Object.values(all).includes('mapping_changed') ? ' Read the current mappings and make one fresh Auto request.' : '';
  return {
    ok: false,
    code: 'no_candidate',
    message: `Auto has no provider for a ${difficulty} task right now (${reasons}). Tell the user, or name a CLI.${mappingAdvice} Don't retry in a loop.`,
    userReason: `no provider can take a ${difficulty} task right now (${reasons}).`,
    decision: autoDecisionRecord({ decisionId: randomUUID(), now: context.now ?? Date.now(), difficulty, orchestratorCli, options, skipped: all, load: context.load ?? {}, ...(context.decision && { decision: context.decision }), ...(context.cooldownCleared && { cooldownCleared: context.cooldownCleared }), ...(context.keySkipped && { keySkipped: context.keySkipped }), ...(context.poolSkips && { poolSkips: context.poolSkips }) }),
  };
}

/** Helpers on a provider: those running or starting, and reservations not yet seen live. */
export interface AutoLoad {
  live: number;
  reserved: number;
}

export const percentBp = (percent: number | null | undefined): number | undefined => (typeof percent === 'number' && Number.isFinite(percent) ? Math.round(percent * 100) : undefined);

function decisionWindow(name: DecisionQuotaWindow['name'], window: QuotaWindowView): DecisionQuotaWindow {
  const usedBp = percentBp(window.usedPercent);
  const resetsAtMs = parseFiniteMs(window.resetsAt);
  return { name, ...(usedBp !== undefined && { usedBp }), ...(resetsAtMs !== undefined && { resetsAtMs }), ...(window.limitReached && { limitReached: true }) };
}

/** A quota view as the decision record keeps it: basis points and epoch ms, with nothing unavailable filled in. */
export function recordQuota(quota: QuotaView, model: string): DecisionQuota {
  const asOfMs = parseFiniteMs(quota.asOf);
  const windows = [
    ...(quota.weekly ? [decisionWindow('weekly', quota.weekly)] : []),
    ...(quota.fiveHour ? [decisionWindow('fiveHour', quota.fiveHour)] : []),
    ...(quota.otherWindows ?? []).map((w) => decisionWindow('other', w)),
    ...(quota.modelWindows ?? []).filter((w) => w.name.toLowerCase() === model.toLowerCase()).map((w) => decisionWindow('model', w)),
  ];
  return {
    state: quota.state,
    source: quota.source,
    ...(asOfMs !== undefined && { asOfMs }),
    ...(quota.unknownReason && { unknownReason: quota.unknownReason }),
    quality: quota.state !== 'unknown' ? 'fresh' : quota.unknownReason === 'stale' ? 'stale' : 'unknown',
    ...(windows.length > 0 && { windows }),
  };
}

/** Which cells the options used, so two decisions on the same mapping compare equal. */
function mappingFingerprint(options: readonly AutoOption[]): string {
  const cells = options.map((o) => [o.provider, o.cell.cell.model, o.cell.cell.effort, o.cell.source]).sort();
  return createHash('sha256').update(JSON.stringify(cells)).digest('hex').slice(0, 16);
}

/**
 * The record of an Auto decision, for #2747's ledger: every registered provider,
 * what each was seen as, and how the choice was made. A refusal gets one too.
 */
export function autoDecisionRecord(args: {
  decisionId: string;
  now: number;
  difficulty: HelperDifficulty;
  orchestratorCli: string | undefined;
  options: readonly AutoOption[];
  skipped: Readonly<Record<string, HelperRoutingSkip>>;
  /** Why an option (a pool, for a provider with several) wasn't eligible, by key. */
  keySkipped?: Readonly<Record<string, HelperRoutingSkip>>;
  poolSkips?: readonly PoolSkip[];
  cooldownCleared?: Readonly<Record<string, QuotaCooldownClearReason>>;
  load: Readonly<Record<string, AutoLoad>>;
  decision?: AutoDecision;
  routing?: HelperRouting;
  taskProfile?: HelperTaskProfile;
}): HelperDecisionRecord {
  const { decisionId, now, difficulty, orchestratorCli, options, skipped, load, decision, routing } = args;
  const evaluations = new Map((decision?.evaluations ?? []).map((e) => [e.key, e]));
  const chosenKey = decision?.ok ? decision.key : undefined;
  const loadOf = (provider: string) => load[provider] ?? { live: 0, reserved: 0 };
  const candidateRecord = (option: AutoOption, providerSkip: HelperRoutingSkip | undefined): DecisionCandidate => {
    const id = option.provider;
    const evaluation = evaluations.get(option.key);
    const excluded = evaluation?.excluded ?? args.keySkipped?.[option.key] ?? providerSkip;
    const cooldownClearedReason = args.cooldownCleared?.[id];
    const effort = option.cell.cell.effort;
    const excludedWindow = evaluation?.blockingWindow ?? (isWindowSkip(excluded) ? option.quota.limitingWindow : undefined);
    return {
      provider: id,
      ...(option.pool && { pool: option.pool }),
      eligible: !excluded,
      ...(excluded && { excluded }),
      ...(excludedWindow && { excludedWindow }),
      ...(cooldownClearedReason && { cooldownClearedReason }),
      mapped: { model: option.cell.cell.model, effort, source: option.cell.source, verified: option.cell.fallback !== 'model_unverified' },
      load: loadOf(id),
      quota: recordQuota(option.quota, option.cell.cell.model),
      ...(evaluation?.budget && { autoBudget: evaluation.budget }),
      ...(evaluation?.pacing && { pacing: evaluation.pacing }),
      ...(evaluation?.burnPacing && { burnPacing: evaluation.burnPacing }),
      accountKnown: false,
      ...(evaluation?.tier && { tier: AUTO_TIERS.indexOf(evaluation.tier) }),
      ...(evaluation && {
        score: {
          ...evaluation.score,
          ...(evaluation.rank !== undefined && { rank: evaluation.rank }),
        },
      }),
      ...(option.key === chosenKey && { chosen: true }),
    };
  };
  // One candidate per provider, or per pool for a provider that reports several (#5689).
  const candidates: DecisionCandidate[] = getAllProviders().flatMap(({ id }): DecisionCandidate[] => {
    const own = options.filter((o) => o.provider === id);
    const cooldownClearedReason = args.cooldownCleared?.[id];
    const unoffered = (args.poolSkips ?? []).filter((p) => p.provider === id)
      .map((p): DecisionCandidate => ({ provider: id, pool: p.pool, eligible: false, excluded: p.code, load: loadOf(id) }));
    if (own.length === 0) {
      const excluded = skipped[id];
      return [...(unoffered.length > 0 ? [] : [{ provider: id, eligible: false, ...(excluded && { excluded }), ...(cooldownClearedReason && { cooldownClearedReason }), load: loadOf(id) }]), ...unoffered];
    }
    return [...own.map((option) => candidateRecord(option, own.length === 1 ? skipped[id] : undefined)), ...unoffered];
  });
  const sources = new Set(options.map((o) => o.cell.source));
  const tie = decision?.ok ? decision.tie : undefined;
  const enabled = getOrchestratorSettings().enabled ?? [];
  const budgetRules = orchestrationSettings.getAutoBudgetRules();
  return {
    decisionId,
    ...(decision?.ok && decision.burnPacing && { burnPacing: decision.burnPacing }),
    ...(args.taskProfile && { taskProfile: args.taskProfile }),
    decidedAtMs: now,
    policyVersion: HELPER_ROUTING_POLICY_VERSION,
    mode: 'auto',
    outcome: routing ? 'chosen' : 'refused',
    ...(!routing && { refusalCode: 'no_candidate' as const }),
    ...(orchestratorCli && { orchestratorProvider: orchestratorCli }),
    requested: { provider: AUTO_CLI, model: null, effort: null, difficulty },
    resolved: routing?.resolved ?? { provider: null, model: null, effort: null, difficulty },
    // A refusal chose nothing, so it has no sources and no reason of its own: its candidates say why.
    ...(routing && { source: routing.source, reason: routing.reason }),
    fallback: routing?.fallback ?? 'candidate_skipped',
    mappingRevision: helperRoutingRevision(),
    mappingFingerprint: mappingFingerprint(options),
    mappingKind: sources.size === 0 ? 'none' : sources.size > 1 ? 'mixed' : sources.has('custom_mapping') ? 'custom' : 'builtin',
    settings: { autoEnabled: true, enabledProviders: enabled.length > 0 ? enabled.length : getAllProviders().length,
      ...(budgetRules && { autoBudgetMode: budgetRules.mode }) },
    thresholds: budgetRules
      ? { quotaLowBp: QUOTA_LOW_PERCENT * 100, quotaStaleMs: QUOTA_STALE_MS } : AUTO_THRESHOLDS,
    candidates,
    ...(tie && {
      tie: {
        setSize: tie.set.length,
        bandBp: tie.bandBp,
        reason: tie.cursorKey ? 'rotation' as const : tie.byLoad ? 'lower_load' as const : 'none' as const,
        byLoad: tie.byLoad,
        ...(tie.cursorKey && { cursorKey: tie.cursorKey }),
        ...(tie.cursorBefore !== undefined && { cursorBefore: tie.set.indexOf(tie.cursorBefore) }),
        ...(tie.cursorAfter !== undefined && { cursorAfter: tie.set.indexOf(tie.cursorAfter) }),
      },
    }),
  };
}

/** The numbers this policy ran with, so a record can be replayed. It has no reservation expiry, sticky time or margin. */
const AUTO_THRESHOLDS = { quotaLowBp: QUOTA_LOW_PERCENT * 100, quotaNearLimitBp: QUOTA_NEAR_LIMIT_PERCENT * 100, quotaStaleMs: QUOTA_STALE_MS };

/**
 * The record of a start Auto didn't decide: an explicit or preset start, or one
 * that asked for nothing and runs on the orchestrator's CLI. Only what the start
 * itself resolved; no candidates were compared, so none are listed. Routing is
 * unchanged by it.
 */
export function startDecisionRecord(routing: HelperRouting | undefined, launched: { provider?: string; model?: string; effort?: string }, now = Date.now()): HelperDecisionRecord {
  return {
    decisionId: randomUUID(),
    decidedAtMs: now,
    policyVersion: routing?.policyVersion ?? HELPER_ROUTING_POLICY_VERSION,
    mode: routing?.mode ?? 'explicit',
    outcome: 'chosen',
    requested: routing?.requested ?? { provider: null, model: null, effort: null, difficulty: null },
    resolved: routing?.resolved ?? { provider: launched.provider ?? null, model: launched.model ?? null, effort: launched.effort ?? null, difficulty: null },
    ...(routing
      ? { source: routing.source, reason: routing.reason, fallback: routing.fallback }
      : launched.provider ? { source: { provider: 'orchestrator' as const } } : {}),
    candidates: [],
  };
}
