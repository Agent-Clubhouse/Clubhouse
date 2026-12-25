import { autoCandidateProviders, collectAutoRoutingCandidate, autoQuotaRefusal, probeAutoAvailability } from './auto-routing-candidates';
import { antigravityAutoQuota, antigravityBucketWindowName, antigravityGroupForModel, parseFiniteMs, poolLabel, poolQuota, quotaPools } from '../../shared/helper-routing';
export { antigravityAutoQuota };
import { AUTO_RESERVE_PROVIDERS, autoReserve } from '../../shared/helper-auto-budget';
import { quotaHistoryV2 } from './quota-history';
import {
  aggregateLocalAndPeerForecasts, computeBurnDecomposition, peekCachedPeerForecastsForProvider, peekLocalActivePoolCounts,
  triggerSharedPeerForecastRefresh,
} from './quota-burn-forecast';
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

import { createHash, randomUUID } from 'crypto';
import {
  AUTO_LEVEL_FOLLOWS, autoPolicySkip, AUTO_LEVELS, BUILTIN_PRESETS, HELPER_DIFFICULTIES, HELPER_ROUTING_POLICY_VERSION, QUOTA_LOW_PERCENT,
  QUOTA_NEAR_LIMIT_PERCENT, QUOTA_STALE_MS, routingLabel, isAutoBoundLevel, isAutoCandidateProvider, isAutoLevel, isHelperDifficulty, isPresetModel,
  isPresetProvider, type AutoCandidateProvider, type AutoLevel, type HelperDifficulty, type HelperAutoView, type HelperRouting,
  type HelperRoutingFallback, type HelperRoutingSkip, type QuotaCooldownClearReason, type QuotaDecisionView, type QuotaView, type QuotaWindowName,
  type QuotaWindowView, type HelperRoutingFieldSource, type PresetCell,
} from '../../shared/helper-routing';
import { bucketKey } from '../../shared/quota-pace';
import { getAllProviders, getProvider } from '../orchestrators';
import type { OrchestratorId } from '../orchestrators';
import { appLog } from './log-service';
import {
  isProviderCoolingDown, isProviderCoolingDownNow, peekProviderQuota, peekQuotaCalibrationPlan, readProviderQuota, recheckProviderQuotaCooldown,
} from './provider-quota';
import { modelListFor } from './model-check';
import { peekHelperRoutingModel } from './helper-model-catalog';
import * as orchestrationSettings from './orchestration-settings';
import { AUTO_TIERS, decideAutoProvider, type AutoCandidate, type AutoDecision } from './helper-auto-policy';
import { _resetQuotaPacingForTesting, hasUnusableAntigravityFiveHourBucket, peekQuotaPacingRatio, primaryPacingModelGroup } from './helper-quota-pacing';
import { _resetHelperAutoStateForTesting, commitAutoDecision, reserveAutoDecision, rotationCursors, settleAutoDecision } from './helper-auto-state';
import type { DecisionCandidate, DecisionQuota, DecisionQuotaWindow, HelperDecisionRecord, HelperTaskProfile } from '../../shared/telemetry/helper-usage-contract';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { DurableAgentConfig } from '../../shared/types';
import { getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { errorText } from '../../shared/error-text';
import { type AutoCell, CLI_DEFAULT_MODEL, errorType, normalizeRoutedModel, resolveAutoLevel, resolveCell, type ResolvedCell, sameCell } from './helper-routing-cells';
import { helperRoutingRevision, readHelperAuto, resetHelperRoutingRevisionForTesting } from './helper-routing-settings';
import { resetHelperRoutingWritesForTesting } from './helper-routing-writes';

export { resolveAutoLevel } from './helper-routing-cells';
export type { AutoLevelResolution } from './helper-routing-cells';
export { helperRoutingRevision, onHelperRoutingChanged, readHelperAuto, readHelperRouting } from './helper-routing-settings';
export { HelperRoutingError, _settleHelperRoutingForTesting, updateHelperPresets } from './helper-routing-writes';
export type { HelperRoutingErrorCode } from './helper-routing-writes';

// ── Checking a cell ──────────────────────────────────────────────────────

// ── An Auto level, for callers other than start_helper ───────────────────

// ── What a start decides ─────────────────────────────────────────────────

export const AUTO_CLI = 'auto';

export interface StartPlanRequest {
  /** Whether this orchestrator may use Auto, for `cli: "auto"`. */
  auto?: HelperAutoView;
  cli?: string;
  model?: string;
  effort?: string;
  difficulty?: string;
  taskProfile?: HelperTaskProfile;
  /** Unattended Actions must use a provider that supports headless starts. */
  requireHeadless?: boolean;
  /** The CLI the helper gets when nothing else names one. */
  orchestratorCli?: string;
  /** The project the helper is created in: Auto checks its CLIs there. */
  projectPath: string;
}

/** One provider Auto could still use, with what it would run. */
interface AutoOption {
  provider: AutoCandidateProvider;
  cell: AutoCell;
  configuredCell: PresetCell;
  quota: QuotaView;
  /** Provider: see candidateKey. A pool other than the preset's own has its own key (poolKey). */
  key: string;
  /** The plan-limit pool this option spends, for a provider that reports more than one (#5689). */
  pool?: string;
  /** That pool hasn't been used yet, so its room is unknown. */
  untried?: true;
}

/** A pool Auto couldn't offer, and why, for the decision record. */
interface PoolSkip {
  provider: string;
  pool: string;
  code: HelperRoutingSkip;
}

export interface StartPlan {
  /** Auto, waiting to be decided under the start lock: see decideAutoPlan. */
  pendingAuto?: { options: AutoOption[]; skipped: Record<string, HelperRoutingSkip>; poolSkips?: PoolSkip[]; cooldownCleared?: Record<string, QuotaCooldownClearReason>; difficulty: HelperDifficulty; taskProfile?: HelperTaskProfile; orchestratorCli?: string };
  /** An Auto decision's record, once made. Its id is the reservation's; the caller adds the helper id. */
  decision?: HelperDecisionRecord;
  provider?: string;
  model?: string;
  effort?: string;
  routing: HelperRouting;
  /** A preset that couldn't be fully checked. */
  warning?: string;
}

export type StartPlanResult =
  | { ok: true; plan: StartPlan | null }
  /** `message` is for the orchestrator. `userReason` follows "because" in what a person who approved the start reads. */
  | { ok: false; code: 'no_valid_mapping' | 'auto_not_supported' | 'auto_off' | 'no_candidate'; message: string; userReason: string; decision?: HelperDecisionRecord };

type StartRefusal = Extract<StartPlanResult, { ok: false }>;

const refusal = (code: StartRefusal['code'], message: string, userReason: string): StartRefusal => ({ ok: false, code, message, userReason });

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

function decisionQuota(quota: QuotaView): QuotaDecisionView {
  return {
    state: quota.state,
    asOf: quota.asOf,
    ...(quota.unknownReason && { unknownReason: quota.unknownReason }),
    ...(quota.limitingWindow && { limitingWindow: quota.limitingWindow }),
  };
}

async function providerUsable(provider: string): Promise<boolean> {
  return probeAutoAvailability(() => getProvider(provider as OrchestratorId), (err) => {
    // telemetry-exempt: logged; a provider that can't be checked isn't a candidate.
    appLog('core:mcp', 'warn', 'Auto: could not check a provider', { meta: { provider, error: err instanceof Error ? err.name : 'unknown' } });
  });
}

/**
 * What a candidate runs under: its provider, on the one login the local
 * environment has. A proxy for a subscription, never more. `:default` is the
 * suffix Auto's saved tie history used before profiles were removed (#2749).
 */
function candidateKey(provider: string): string {
  return `${provider}:default`;
}

/** A pool other than the one the preset's model is in. The preset's own pool keeps candidateKey, so its rotation history carries on. */
function poolKey(provider: string, pool: string): string {
  return `${provider}:pool:${pool}`;
}

/** A provider, or a provider's pool, as a person reads it in a refusal. */
function optionName(option: { provider: string; pool?: string }): string {
  return option.pool ? `${option.provider} (${poolLabel(option.pool)})` : option.provider;
}

/** The CLI's live model list, for picking a pool's model. Null when there's no fresh live list: no pool model is guessed from a fallback. */
async function livePoolModelList(provider: string): Promise<Awaited<ReturnType<typeof modelListFor>>> {
  const instance = getProvider(provider as OrchestratorId);
  if (!instance) return null;
  try {
    const list = await modelListFor(instance);
    return list && list.source === 'live' && !list.liveError ? list : null;
  } catch (err) {
    // telemetry-exempt: logged; a pool with no checked model isn't a candidate.
    appLog('core:mcp', 'warn', 'Auto: could not list models for a quota pool', { meta: { provider, error: errorType(err) } });
    return null;
  }
}

/**
 * The model Auto runs for a pool the preset's model isn't in: the first one in
 * the CLI's own list that certainly belongs to that pool. A model whose pool
 * can't be told is never picked.
 */
function poolModel(list: Awaited<ReturnType<typeof modelListFor>>, pool: string, buckets: NonNullable<QuotaView['buckets']>): string | undefined {
  return list?.models.find((m) => !m.hidden && m.id !== CLI_DEFAULT_MODEL && isPresetModel(m.id)
    && (antigravityGroupForModel(m.id, buckets) ?? (m.label ? antigravityGroupForModel(m.label, buckets) : undefined)) === pool)?.id;
}

/**
 * One option per plan-limit pool, for a provider whose reading reports more than
 * one (#5689). Undefined keeps the provider as one candidate, as before: a reading
 * with fewer than two pools, or a preset model whose pool can't be told.
 */
async function poolOptions(
  base: Pick<AutoOption, 'provider' | 'configuredCell'> & { cell: ResolvedCell },
  raw: QuotaView,
  homeModel: string | undefined,
  now: number,
  poolSkips: PoolSkip[],
): Promise<AutoOption[] | undefined> {
  const { provider } = base;
  const pools = quotaPools(provider, raw, now);
  if (pools.length < 2) return undefined;
  const buckets = raw.buckets ?? [];
  let home = homeModel ? antigravityGroupForModel(homeModel, buckets) : undefined;
  let list: Awaited<ReturnType<typeof livePoolModelList>> | undefined;
  if (!home && homeModel) {
    list = await livePoolModelList(provider);
    const entry = list?.models.find((model) => model.id === homeModel);
    home = entry?.label ? antigravityGroupForModel(entry.label, buckets) : undefined;
  }
  if (!home || !pools.some((p) => p.id === home)) return undefined;
  list ??= await livePoolModelList(provider);
  const out: AutoOption[] = [];
  for (const pool of pools) {
    const isHome = pool.id === home;
    const model = isHome ? base.cell.cell.model : poolModel(list, pool.id, buckets);
    if (!model) { poolSkips.push({ provider, pool: pool.id, code: 'no_valid_mapping' }); continue; }
    if (!pool.untried && (pool.quota.state === 'unknown' || !pool.quota.weekly)) { poolSkips.push({ provider, pool: pool.id, code: 'quota_incomplete' }); continue; }
    out.push({
      provider: base.provider,
      configuredCell: base.configuredCell,
      cell: isHome ? base.cell : { cell: { model, effort: null }, source: 'auto', fallback: 'none' },
      quota: pool.quota,
      key: isHome ? candidateKey(provider) : poolKey(provider, pool.id),
      pool: pool.id,
      ...(pool.untried && { untried: true as const }),
    });
  }
  return out;
}

/** When each untried pool last got a trial start, by key: at most one per stale window, until a reading shows its use. */
const untriedTrials = new Map<string, number>();

/** The saved value of the provider's Auto allow setting (#3803); undefined when it has none. */
function autoAllowed(provider: string): boolean | undefined {
  return providerDescriptor(provider)?.helperRouting.allowSetting === 'copilotAuto' ? orchestrationSettings.getCopilotAuto() : undefined;
}

/**
 * What Auto can choose from, read before the start lock, because a list or a
 * quota read can take a CLI handshake. The choice waits for the lock, so a burst
 * of starts sees each other's.
 */
function antigravityRoutingModel(provider: string, model: string, now: number): string | undefined {
  if (!providerDescriptor(provider)?.helperRouting.allowsDefaultModelPreset) return undefined;
  if (model !== CLI_DEFAULT_MODEL) return model;
  return peekHelperRoutingModel(provider, model, now).model;
}

async function prepareAuto(request: StartPlanRequest): Promise<StartPlanResult> {
  const { orchestratorCli } = request;
  const difficulty = request.difficulty as HelperDifficulty;
  const enabled = getOrchestratorSettings().enabled ?? [];
  const skipped: Record<string, HelperRoutingSkip> = {};
  for (const other of getAllProviders()) {
    if (!isAutoCandidateProvider(other.id) && (enabled.length === 0 || enabled.includes(other.id))) skipped[other.id] = 'auto_not_supported';
  }
  const options: AutoOption[] = [];
  const poolSkips: PoolSkip[] = [];
  const cooldownCleared: Record<string, QuotaCooldownClearReason> = {};
  // Never await remote peer forecast I/O on the local Auto start critical path:
  // kick off a single-flight background refresh via the host bridge (no static
  // annex-settings import) while Auto consumes the synchronous in-memory cache.
  triggerSharedPeerForecastRefresh();
  await Promise.all(autoCandidateProviders(getProvider).map(async (provider) => {
    const isEnabled = enabled.length === 0 || enabled.includes(provider);
    const policySkip = isEnabled ? autoPolicySkip(provider, autoAllowed(provider)) : undefined;
    const candidate = await collectAutoRoutingCandidate({
      provider, enabled: isEnabled, policySkip,
      availability: () => providerUsable(provider),
      inspect: async (available) => {
        if (!available) return { available, coolingDown: false };
        if (request.requireHeadless && !getProvider(provider)?.getCapabilities().headless) return { available: false, coolingDown: false };
        if (await isProviderCoolingDown(provider)) {
          const rechecked = await recheckProviderQuotaCooldown(provider);
          if (rechecked.coolingDown) return { available, coolingDown: true };
          if (rechecked.clearedReason) cooldownCleared[provider] = rechecked.clearedReason;
        }
        return { available, coolingDown: false };
      },
      eligibility: (context) => context,
      resolve: async () => {
        const configuredCell = { ...(orchestrationSettings.getPresets()[provider]?.[difficulty] ?? BUILTIN_PRESETS[provider][difficulty]) };
        const { resolved } = await resolveCell(provider, difficulty);
        return resolved ? { resolved, configuredCell } : null;
      },
      readQuota: async ({ resolved, configuredCell }) => {
        const now = Date.now();
        const modelForGroup = antigravityRoutingModel(provider, resolved.cell.model, now);
        const raw = await readProviderQuota(provider, { model: resolved.cell.model });
        const pooled = await poolOptions({ provider, cell: resolved, configuredCell }, raw, modelForGroup, now, poolSkips);
        if (pooled) {
          return { quota: raw, value: pooled, refusalReason: pooled.length === 0 ? poolSkips.find((p) => p.provider === provider)?.code ?? 'quota_incomplete' : null };
        }
        const quota = antigravityAutoQuota(provider, raw, now, modelForGroup ? { model: modelForGroup } : {});
        const incomplete = providerDescriptor(provider)?.helperRouting.requireKnownWeeklyQuota === true && (quota.state === 'unknown' || !quota.weekly);
        return { quota, value: incomplete ? [] : [{ provider, cell: resolved, configuredCell, quota, key: candidateKey(provider) }], refusalReason: incomplete ? 'quota_incomplete' as const : autoQuotaRefusal(quota) };
      },
    });
    // Quota exclusions remain options for the helper's budget/pacing policy.
    if (candidate.value) options.push(...candidate.value);
    if (candidate.refusalReason && (!candidate.value || candidate.value.length === 0)) {
      const reason = candidate.refusalReason;
      if (reason !== 'incompatible_access' && reason !== 'incompatible_runtime') skipped[provider] = reason;
    }
  }));
  // A stable order for what's shown. The choice doesn't depend on it.
  options.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const usable = options.filter((o) => o.quota.state !== 'exhausted' && o.quota.state !== 'near_limit');
  const cleared = Object.keys(cooldownCleared).length > 0 ? cooldownCleared : undefined;
  if (usable.length === 0 && !orchestrationSettings.getAutoBudgetRules()) return noCandidate(difficulty, skipped, options, orchestratorCli, { poolSkips, ...(cleared && { cooldownCleared: cleared }) });
  return {
    ok: true,
    plan: {
      pendingAuto: { options, skipped, ...(poolSkips.length > 0 && { poolSkips }), ...(cleared && { cooldownCleared: cleared }), difficulty, taskProfile: request.taskProfile, ...(orchestratorCli && { orchestratorCli }) },
      routing: {} as HelperRouting,
    },
  };
}

function isWindowSkip(code: HelperRoutingSkip | undefined): boolean {
  return code === 'quota_near_limit' || code === 'quota_exhausted' || code === 'auto_reserve';
}

function windowLabel(window: QuotaWindowName): string {
  return window.startsWith('model:') ? window : routingLabel('window', window);
}

function noCandidate(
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

const percentBp = (percent: number | null | undefined): number | undefined => (typeof percent === 'number' && Number.isFinite(percent) ? Math.round(percent * 100) : undefined);

function decisionWindow(name: DecisionQuotaWindow['name'], window: QuotaWindowView): DecisionQuotaWindow {
  const usedBp = percentBp(window.usedPercent);
  const resetsAtMs = parseFiniteMs(window.resetsAt);
  return { name, ...(usedBp !== undefined && { usedBp }), ...(resetsAtMs !== undefined && { resetsAtMs }), ...(window.limitReached && { limitReached: true }) };
}

/** A quota view as the decision record keeps it: basis points and epoch ms, with nothing unavailable filled in. */
function recordQuota(quota: QuotaView, model: string): DecisionQuota {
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
function autoDecisionRecord(args: {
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

/**
 * Controller-helper routing (#4749): replaces `dispatcher_locked` with an
 * explicit controller Auto policy supporting `provider: "auto"` + `difficulty`
 * (`easy`, `medium`, `hard`) and internal Clubhouse levels (`minimum`, `maximum`
 * via `resolveAutoLevel`).
 */
export interface ControllerHelperStartPlanRequest extends Omit<StartPlanRequest, 'auto' | 'projectPath'> {
  /** Internal Clubhouse Auto level (`minimum`, `easy`, `medium`, `hard`, `maximum`) for controller helpers (call summaries at `minimum`). */
  autoLevel?: AutoLevel;
  /** Optional registered target project path; omitted for non-project controller helpers. */
  projectPath?: string;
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

/** The refusal for `cli: "auto"` while it's off, saying why. */
export function autoOffRefusal(auto: HelperAutoView | undefined): StartRefusal {
  const why = routingLabel('autoOff', auto?.reason ?? 'not_enabled');
  return refusal('auto_off', `Smart routing is off for you: ${why}. Name a CLI, or ask the user to turn it on.`, `Smart routing is off: ${why}.`);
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
