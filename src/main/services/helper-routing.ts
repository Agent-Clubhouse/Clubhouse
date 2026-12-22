import { autoCandidateProviders, collectAutoCandidates, collectAutoRoutingCandidate, autoQuotaRefusal, probeAutoAvailability } from './auto-routing-candidates';
import { providerAvailabilityForDisplay } from './provider-availability-display';
import { antigravityAutoQuota, antigravityBucketWindowName, antigravityGroupForModel, poolLabel, poolQuota, quotaPools } from '../../shared/helper-routing';
export { antigravityAutoQuota };
import { isHelperAutoRuleChange } from '../../shared/helper-auto-rules';
import { preparePressure } from './helper-burn-pressure';
import { AUTO_RESERVE_PROVIDERS, autoReserve, isAutoBudgetPolicy } from '../../shared/helper-auto-budget';
import { forecastHistory } from '../telemetry/helper-decision-ledger';
import type { PressureDecision } from '../../shared/helper-burn-pressure';
import { quotaHistoryV2 } from './quota-history';
import {
  aggregateLocalAndPeerForecasts,
  computeBurnDecomposition,
  peekCachedPeerForecastsForProvider,
  peekLocalActivePoolCounts,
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
  AUTO_LEVEL_FOLLOWS,
  autoPolicySkip,
  AUTO_LEVELS,
  BUILTIN_PRESETS,
  HELPER_DIFFICULTIES,
  HELPER_ROUTING_LABELS,
  HELPER_ROUTING_POLICY_VERSION,
  QUOTA_LOW_PERCENT,
  QUOTA_NEAR_LIMIT_PERCENT,
  QUOTA_STALE_MS,
  PRESET_PROVIDERS,
  routingLabel,
  isAutoBoundLevel,
  isAutoCandidateProvider,
  isAutoLevel,
  isHelperDifficulty,
  isPresetModel,
  isPresetProvider,
  type AutoCandidateProvider,
  type AutoLevel,
  type HelperDifficulty,
  type HelperAutoView,
  type HelperRouting,
  type HelperRoutingFallback,
  type HelperRoutingSkip,
  type QuotaCooldownClearReason,
  type QuotaDecisionView,
  type QuotaView,
  type QuotaWindowName,
  type QuotaWindowView,
  type HelperRoutingFieldSource,
  type HelperRoutingSettings,
  type HelperRoutingUpdate,
  type PresetCell,
  type PresetCellState,
  type PresetCellView,
  type PresetChoice,
  type PresetProvider,
  type PresetStaleReason,
  type ProviderRoutingView,
  type SavedPresets,
} from '../../shared/helper-routing';
import { isEffortValue } from '../../shared/agent-helpers';
import { getAllProviders, getProvider } from '../orchestrators';
import type { OrchestratorId } from '../orchestrators';
import { helperPresetsChanged } from '../telemetry/feature-events';
import { appLog } from './log-service';
import { forceProviderQuota, isProviderCoolingDown, isProviderCoolingDownNow, peekProviderQuota, peekQuotaCalibrationPlan, readProviderQuota, recheckProviderQuotaCooldown } from './provider-quota';
import { setRoutingPolicyListener } from './helper-routing-changes';
import { mixedPoolSummary } from './provider-quota-summary';
import { checkHelperEffort, checkHelperModel, modelListFor } from './model-check';
import { peekHelperCalibrationModel, peekHelperRoutingModel } from './helper-model-catalog';
import * as orchestrationSettings from './orchestration-settings';
import { appendSettingsAudit, type SettingsAuditSurface } from './settings-audit';
import { AUTO_TIERS, decideAutoProvider, type AutoCandidate, type AutoDecision } from './helper-auto-policy';
import { _resetQuotaPacingForTesting, hasUnusableAntigravityFiveHourBucket, peekQuotaPacingRatio, primaryPacingModelGroup } from './helper-quota-pacing';
import { _resetHelperAutoStateForTesting, commitAutoDecision, reserveAutoDecision, rotationCursors, settleAutoDecision } from './helper-auto-state';
import type { DecisionCandidate, DecisionQuota, DecisionQuotaWindow, HelperDecisionRecord, HelperTaskProfile } from '../../shared/telemetry/helper-usage-contract';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { readProjectAgentDefaults, updateProjectAgentDefaults } from './agent-settings-service';
import type { DurableAgentConfig } from '../../shared/types';
import { decideControllerHelperAuto, decideHelperAuto, type ResolvedOrchestrationPolicy } from '../../shared/orchestration-policy';
import { getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';

function errorType(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

// ── Checking a cell ──────────────────────────────────────────────────────

/** The id that means "pass no --model". */
const CLI_DEFAULT_MODEL = 'default';

/**
 * Ids that leave the model to the CLI, so a preset can't name them: Clubhouse's
 * `default`, and Copilot's own `auto`, where Copilot picks (#3085).
 */
function leavesModelToCli(provider: string, model: string): boolean {
  const routing = providerDescriptor(provider)?.helperRouting;
  return (model === CLI_DEFAULT_MODEL && !routing?.allowsDefaultModelPreset) || model === routing?.cliAutoModelAlias;
}

interface CellCheck {
  state: PresetCellState;
  staleReason?: PresetStaleReason;
  /** Why it is stale, or what couldn't be checked: a sentence for a person. */
  message?: string;
}

/** Check a model and effort against the CLI's list. Never throws. */
async function checkCell(provider: string, cell: PresetCell): Promise<CellCheck> {
  // Antigravity's shipped mapping deliberately follows its CLI default (#4629).
  if (leavesModelToCli(provider, cell.model)) {
    return { state: 'stale', staleReason: 'model_unavailable', message: 'A preset has to name a model, not leave it to the CLI.' };
  }
  const model = await checkHelperModel(provider, cell.model);
  if (model.ok === false) return { state: 'stale', staleReason: 'model_unavailable', message: model.message };
  if (!cell.effort) return model.warning ? { state: 'unverified', message: model.warning } : { state: 'valid' };
  const effort = await checkHelperEffort(provider, cell.model, cell.effort);
  if (effort.ok === false) return { state: 'stale', staleReason: 'effort_unavailable', message: effort.message };
  const warning = model.warning ?? effort.warning;
  return warning ? { state: 'unverified', message: warning } : { state: 'valid' };
}

interface ResolvedCell {
  cell: PresetCell;
  source: 'custom_mapping' | 'builtin_mapping';
  fallback: HelperRoutingFallback;
  warning?: string;
  /** A minimum or maximum that used its difficulty's cell instead of its own. */
  follows?: HelperDifficulty;
}

/** An Auto option's cell. `auto`: a model Auto picked for a plan-limit pool the preset's model isn't in, with no effort (#5689). A preset cell never has it. */
type AutoCell = Omit<ResolvedCell, 'source'> & { source: ResolvedCell['source'] | 'auto' };

/**
 * The cell a start uses: the saved one, else the built-in if the saved one is
 * stale, with a fallback code saying so. Null when neither is valid.
 *
 * A minimum or maximum (#3044) has no built-in. Unset, it uses its difficulty's
 * cell (AUTO_LEVEL_FOLLOWS), resolved the same way. Saved but no longer
 * offered, it does the same, with `builtin_preset` saying the saved choice
 * wasn't used.
 */
async function resolveCell(
  provider: PresetProvider,
  level: AutoLevel,
): Promise<{ resolved: ResolvedCell | null; problems: string[] }> {
  if (isAutoBoundLevel(level)) return resolveBoundCell(provider, level);
  const difficulty = level;
  const custom = orchestrationSettings.getPresets()[provider]?.[difficulty];
  const builtin = BUILTIN_PRESETS[provider][difficulty];
  const problems: string[] = [];
  if (custom) {
    const check = await checkCell(provider, custom);
    if (check.state !== 'stale') {
      return {
        resolved: {
          cell: custom, source: 'custom_mapping',
          fallback: check.state === 'unverified' ? 'model_unverified' : 'none',
          ...(check.message && { warning: check.message }),
        },
        problems,
      };
    }
    problems.push(`your saved choice (${check.message})`);
  }
  const check = await checkCell(provider, builtin);
  if (check.state === 'stale') {
    problems.push(`the default (${check.message})`);
    return { resolved: null, problems };
  }
  return {
    resolved: {
      cell: builtin, source: 'builtin_mapping',
      // A stale saved choice is the bigger thing to say; the warning still carries an unverified one.
      fallback: custom ? 'builtin_preset' : check.state === 'unverified' ? 'model_unverified' : 'none',
      ...(check.message && { warning: check.message }),
    },
    problems,
  };
}

async function resolveBoundCell(
  provider: PresetProvider,
  level: 'minimum' | 'maximum',
): Promise<{ resolved: ResolvedCell | null; problems: string[] }> {
  const custom = orchestrationSettings.getPresets()[provider]?.[level];
  const problems: string[] = [];
  if (custom) {
    const check = await checkCell(provider, custom);
    if (check.state !== 'stale') {
      return {
        resolved: {
          cell: custom, source: 'custom_mapping',
          fallback: check.state === 'unverified' ? 'model_unverified' : 'none',
          ...(check.message && { warning: check.message }),
        },
        problems,
      };
    }
    problems.push(`your saved ${level} (${check.message})`);
  }
  const follows = AUTO_LEVEL_FOLLOWS[level];
  const followed = await resolveCell(provider, follows);
  problems.push(...followed.problems.map((p) => `${follows}: ${p}`));
  if (!followed.resolved) return { resolved: null, problems };
  return {
    resolved: { ...followed.resolved, follows, ...(custom && { fallback: 'builtin_preset' as const }) },
    problems,
  };
}

// ── An Auto level, for callers other than start_helper ───────────────────

export type AutoLevelResolution =
  | {
    ok: true;
    provider: PresetProvider;
    level: AutoLevel;
    model: string;
    /** Null passes no level, so the CLI picks. */
    effort: string | null;
    source: 'custom_mapping' | 'builtin_mapping';
    fallback: HelperRoutingFallback;
    /** Set when a minimum or maximum used this difficulty's cell instead of its own. */
    follows?: HelperDifficulty;
    /** The list may be out of date, so the choice couldn't be fully checked. */
    warning?: string;
  }
  | { ok: false; code: 'auto_not_supported' | 'no_valid_mapping'; message: string };

/**
 * The model and effort a provider runs an Auto level on (#3044), checked
 * against its CLI's list like a helper start. For callers that pick a model
 * themselves at a fixed level, such as the minimum. It
 * doesn't depend on the Auto provider switch, which only governs choosing
 * between providers, and it never falls back to a CLI's default model.
 *
 * Copilot has a mapping too (#3085), independent of its Auto opt-out. A
 * provider without presets returns `auto_not_supported`, so the caller picks
 * its own fallback. Never throws for a bad provider or level.
 */
export async function resolveAutoLevel(provider: string, level: AutoLevel): Promise<AutoLevelResolution> {
  if (!isAutoLevel(level)) {
    return { ok: false, code: 'no_valid_mapping', message: `${String(level)} isn't an Auto level. Use one of ${AUTO_LEVELS.join(', ')}.` };
  }
  if (!isPresetProvider(provider)) {
    return { ok: false, code: 'auto_not_supported', message: `${provider} has no Auto mapping.` };
  }
  const { resolved, problems } = await resolveCell(provider, level);
  if (!resolved) {
    return { ok: false, code: 'no_valid_mapping', message: `No ${level} level for ${provider} is offered now: ${problems.join('; ')}` };
  }
  return {
    ok: true,
    provider,
    level,
    model: resolved.cell.model,
    effort: resolved.cell.effort,
    source: resolved.source,
    fallback: resolved.fallback,
    ...(resolved.follows && { follows: resolved.follows }),
    ...(resolved.warning && { warning: resolved.warning }),
  };
}

/** The provider's minimum level: its cheapest mapped model, for small background steps. */
export function resolveProviderMinimum(provider: string): Promise<AutoLevelResolution> {
  return resolveAutoLevel(provider, 'minimum');
}

/** The provider's maximum level: its strongest mapped model. */
export function resolveProviderMaximum(provider: string): Promise<AutoLevelResolution> {
  return resolveAutoLevel(provider, 'maximum');
}

// ── What a start decides ─────────────────────────────────────────────────

export const AUTO_CLI = 'auto';

export interface StartPlanRequest {
  /** Whether this orchestrator may use Auto, for `cli: "auto"`. */
  auto?: HelperAutoView;
  /** Who is asking. Auto doesn't use it: no orchestrator's choice is favored. */
  orchestratorId?: string;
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
  configuredGeneration?: string;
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
      return {
        ok: false,
        code: 'no_valid_mapping',
        message: `provider "auto" needs a difficulty: ${HELPER_DIFFICULTIES.join(', ')}.`,
        userReason: 'it named no difficulty Auto can use.',
      };
    }
    return prepareAuto(request);
  }
  const namedCli = cli;
  const provider = namedCli ?? orchestratorCli;
  const providerSource: HelperRoutingFieldSource = namedCli ? 'request' : 'orchestrator';
  let resolvedModel = model;
  let modelSource: HelperRoutingFieldSource = model ? 'request' : 'cli_default';
  let resolvedEffort = effort;
  let effortSource: HelperRoutingFieldSource = effort ? 'request' : 'cli_default';
  let fallback: HelperRoutingFallback = 'none';
  let warning: string | undefined;
  const validDifficulty = isHelperDifficulty(difficulty) ? difficulty : null;

  if (validDifficulty) {
    if (!isPresetProvider(provider)) {
      return {
        ok: false,
        code: 'auto_not_supported',
        message: `${provider ?? 'This CLI'} has no presets, so difficulty can't pick for it. Name a model with list_models instead.`,
        userReason: `${provider ?? 'its CLI'} has no presets.`,
      };
    }
    if (!resolvedModel) {
      const { resolved, problems } = await resolveCell(provider, validDifficulty);
      if (!resolved) {
        return {
          ok: false,
          code: 'no_valid_mapping',
          message: `No ${validDifficulty} preset for ${provider} is offered now: ${problems.join('; ')} ` +
            'Name a model with list_models, or ask the user to update Settings > Smart routing.',
          userReason: `no ${validDifficulty} preset for ${provider} is offered now. Change it in Settings > Smart routing.`,
        };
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

  const usedPreset = modelSource === 'custom_mapping' || modelSource === 'builtin_mapping';
  // 'default' passes no --model, and is saved as no model.
  const passedModel = resolvedModel && resolvedModel !== 'default' ? resolvedModel : undefined;
  return {
    ok: true,
    plan: {
      ...(provider && { provider }),
      ...(passedModel && { model: passedModel }),
      ...(resolvedEffort && { effort: resolvedEffort }),
      ...(warning && { warning }),
      routing: {
        mode: validDifficulty ? 'preset' : 'explicit',
        balanced: false,
        decidedAt: new Date().toISOString(),
        policyVersion: HELPER_ROUTING_POLICY_VERSION,
        requested: { provider: cli ?? null, model: model ?? null, effort: effort ?? null, difficulty: validDifficulty },
        resolved: { provider: provider ?? null, model: passedModel ?? null, effort: resolvedEffort ?? null, difficulty: validDifficulty },
        source: { provider: providerSource, model: modelSource, effort: effortSource },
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
  base: Pick<AutoOption, 'provider' | 'configuredCell' | 'configuredGeneration'> & { cell: ResolvedCell },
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
      ...(base.configuredGeneration !== undefined && { configuredGeneration: base.configuredGeneration }),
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
  try {
    await orchestrationSettings.ensurePresetCellGenerations({
      antigravityEnabled: !!getProvider('antigravity-cli') && (getOrchestratorSettings().enabled ?? []).includes('antigravity-cli'),
    });
  } catch (err) {
    // telemetry-exempt: missing metadata leaves shadow calibration cold, not routing unavailable.
    appLog('core:mcp', 'warn', 'Could not initialize helper calibration generations', { meta: { error: errorType(err) } });
  }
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
  await collectAutoCandidates(autoCandidateProviders(getProvider), async (provider) => {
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
        const configuredGeneration = orchestrationSettings.getPresetCellGeneration(provider, difficulty);
        const { resolved } = await resolveCell(provider, difficulty);
        return resolved ? { resolved, configuredCell, configuredGeneration } : null;
      },
      readQuota: async ({ resolved, configuredCell, configuredGeneration }) => {
        const now = Date.now();
        const modelForGroup = antigravityRoutingModel(provider, resolved.cell.model, now);
        const raw = await readProviderQuota(provider, { model: resolved.cell.model });
        const pooled = await poolOptions({ provider, cell: resolved, configuredCell, configuredGeneration }, raw, modelForGroup, now, poolSkips);
        if (pooled) {
          return { quota: raw, value: pooled, refusalReason: pooled.length === 0 ? poolSkips.find((p) => p.provider === provider)?.code ?? 'quota_incomplete' : null };
        }
        const quota = antigravityAutoQuota(provider, raw, now, modelForGroup ? { model: modelForGroup } : {});
        const incomplete = providerDescriptor(provider)?.helperRouting.requireKnownWeeklyQuota === true && (quota.state === 'unknown' || !quota.weekly);
        return { quota, value: incomplete ? [] : [{ provider, cell: resolved, configuredCell, configuredGeneration, quota, key: candidateKey(provider) }], refusalReason: incomplete ? 'quota_incomplete' as const : autoQuotaRefusal(quota) };
      },
    });
    // Quota exclusions remain options for the helper's budget/pacing policy.
    if (candidate.value) options.push(...candidate.value);
    if (candidate.refusalReason && (!candidate.value || candidate.value.length === 0)) {
      const reason = candidate.refusalReason;
      if (reason !== 'incompatible_access' && reason !== 'incompatible_runtime') skipped[provider] = reason;
    }
  });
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
): Extract<StartPlanResult, { ok: false }> {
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
const epochOf = (iso: string | null | undefined): number | undefined => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
};

function decisionWindow(name: DecisionQuotaWindow['name'], window: QuotaWindowView): DecisionQuotaWindow {
  const usedBp = percentBp(window.usedPercent);
  const resetsAtMs = epochOf(window.resetsAt);
  return { name, ...(usedBp !== undefined && { usedBp }), ...(resetsAtMs !== undefined && { resetsAtMs }), ...(window.limitReached && { limitReached: true }) };
}

/** A quota view as the decision record keeps it: basis points and epoch ms, with nothing unavailable filled in. */
function recordQuota(quota: QuotaView, model: string): DecisionQuota {
  const asOfMs = epochOf(quota.asOf);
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
  pressure?: PressureDecision;
  taskProfile?: HelperTaskProfile;
}): HelperDecisionRecord {
  const { decisionId, now, difficulty, orchestratorCli, options, skipped, load, decision, routing } = args;
  const evaluations = new Map((decision?.evaluations ?? []).map((e) => [e.key, e]));
  const chosenKey = decision?.ok ? decision.key : undefined;
  const chosenOption = options.find((option) => option.key === chosenKey);
  const currentGeneration = chosenOption ? orchestrationSettings.getPresetCellGeneration(chosenOption.provider, difficulty) : undefined;
  const confirmedGeneration = chosenOption?.configuredGeneration === currentGeneration ? currentGeneration : undefined;
  const identity = chosenOption ? peekHelperCalibrationModel(chosenOption.provider, chosenOption.cell.cell.model, now) : undefined;
  const identityReason = !chosenOption ? undefined : chosenOption.cell.fallback !== 'none' ? 'unverified_mapping'
    : !confirmedGeneration ? 'missing_generation' : identity?.reason;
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
          basis: evaluation.score.basis,
          ...(evaluation.score.weeklyUsedBp !== undefined && { weeklyUsedBp: evaluation.score.weeklyUsedBp }),
          ...(evaluation.score.cyclePhaseBp !== undefined && { cyclePhaseBp: evaluation.score.cyclePhaseBp }),
          ...(evaluation.score.targetBp !== undefined && { targetBp: evaluation.score.targetBp }),
          ...(evaluation.score.pressureBp !== undefined && { pressureBp: evaluation.score.pressureBp }),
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
    ...(args.pressure && { pressure: args.pressure }),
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
    ...(routing && chosenOption && {
      calibrationIdentityReason: identityReason,
      ...(identityReason === 'cached_catalog' && identity?.model && confirmedGeneration && {
        calibration: { revision: confirmedGeneration, model: identity.model },
      }),
    }),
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
    const currentGeneration = orchestrationSettings.getPresetCellGeneration(option.provider, difficulty);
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
            : !sameCell(option.configuredCell, orchestrationSettings.getPresets()[option.provider]?.[difficulty] ?? BUILTIN_PRESETS[option.provider][difficulty])
              || (option.configuredGeneration !== undefined && currentGeneration !== undefined
                && option.configuredGeneration !== currentGeneration) ? 'mapping_changed' : undefined;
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
  const history = forecastHistory();
  const budgetRules = orchestrationSettings.getAutoBudgetRules();
  const pressures = new Map<string, PressureDecision>();
  const weeklyHistoryKeyFor = (o: AutoOption, pool: string): string => {
    if (providerDescriptor(o.provider)?.helperRouting.quotaPools && o.quota.buckets?.length) {
      const weeklyBucket = o.quota.buckets.find((b) => b.group === pool && antigravityBucketWindowName(b.window) === 'week');
      if (weeklyBucket) return `bucket:${weeklyBucket.group}|${weeklyBucket.window}|${weeklyBucket.bucket}`;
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
    const identity = peekHelperCalibrationModel(o.provider, o.cell.cell.model, now);
    const generation = orchestrationSettings.getPresetCellGeneration(o.provider, difficulty);
    const planIdentity = peekQuotaCalibrationPlan(o.provider, now);
    const pressure = o.cell.fallback === 'none' && generation && generation === o.configuredGeneration && identity.model
      ? preparePressure({ decisionId, decidedAtMs: now, provider: o.provider, model: o.cell.cell.model,
        effort: o.cell.cell.effort ?? null, difficulty, taskProfile, calibration: { model: identity.model, revision: generation } },
      history, total(o.provider), observed, now, planIdentity) : undefined;
    if (pressure) pressures.set(o.key, pressure);
    const qualified = pressure && pressure.windows.every((w) => w.band)
      && !o.quota.unreadableWindows?.length && !o.quota.otherWindows?.length && !o.quota.modelWindows?.length;
    const modelGroup = o.pool ?? primaryPacingModelGroup(o.provider, o.quota, modelForGroup);
    const pacingRatio = fiveHour ? peekQuotaPacingRatio(o.provider, planIdentity?.plan, modelGroup, now) : undefined;
    const weeklyUsedBp = percentBp(weekly?.usedPercent);
    const weeklyResetsAtMs = epochOf(weekly?.resetsAt) ?? null;
    const fiveHourUsedBp = percentBp(fiveHour?.usedPercent);
    const fiveHourResetsAtMs = epochOf(fiveHour?.resetsAt) ?? null;
    const reserveProvider = AUTO_RESERVE_PROVIDERS.find((p) => p === o.provider);
    const reserveCeilingBp = budgetRules && budgetRules.mode !== 'invalid' && reserveProvider
      ? 10_000 - autoReserve(budgetRules.reserves, reserveProvider) * 100
      : QUOTA_NEAR_LIMIT_PERCENT * 100;
    const burnForecast = !o.untried && weeklyUsedBp !== undefined && o.quota.state !== 'unknown'
      ? (() => {
        const windowKey = weeklyHistoryKeyFor(o, modelGroup);
        const samples = typeof quotaHistoryV2 === 'function' ? quotaHistoryV2(o.provider)[windowKey] ?? [] : [];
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
        const aggregated = aggregateLocalAndPeerForecasts({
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
        return {
          pool: aggregated.pool,
          confidence: aggregated.confidence,
          effectiveUsedBp: aggregated.effectiveUsedBp,
          ...(aggregated.effectiveFiveHourUsedBp !== undefined && { effectiveFiveHourUsedBp: aggregated.effectiveFiveHourUsedBp }),
          ...(aggregated.peerLimitReached && { peerLimitReached: true }),
          activeFixedCount: aggregated.activeFixedCount,
          ...(aggregated.unknownFixedBaseline && { unknownFixedBaseline: true }),
          localFixedRateBpPerHr: aggregated.localFixedRateBpPerHr,
          localHelperRateBpPerHr: aggregated.localHelperRateBpPerHr,
          localResidualRateBpPerHr: aggregated.localResidualRateBpPerHr,
          localTotalRateBpPerHr: aggregated.localTotalRateBpPerHr,
          combinedFixedRateBpPerHr: aggregated.combinedFixedRateBpPerHr,
          combinedTotalRateBpPerHr: aggregated.combinedTotalRateBpPerHr,
          combinedActiveHelperLoad: aggregated.combinedActiveHelperLoad,
          peerCoverage: aggregated.peerCoverage,
          matchedPeerCount: aggregated.matchedPeerCount,
          ...(aggregated.mismatchedPeerCount > 0 && { mismatchedPeerCount: aggregated.mismatchedPeerCount }),
        };
      })()
      : undefined;
    return {
      ...(qualified && { expectedBurnBp: pressure.windows.find((w) => w.name === 'weekly')?.band?.meanBp,
        remainingPressure: pressure.windows.map((w) => ({ name: w.name, resetsAtMs: w.resetsAtMs, usedBp: w.usedBp, upperBp: w.band!.upperBp })) }),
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
  const decision = decideAutoProvider({ now, candidates, cursors: rotationCursors(), options: { useBurnForecasts: true, usePacing: true, budget: budgetRules, providerRules: orchestrationSettings.getHelperAutoRules() } });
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
      decision: autoDecisionRecord({ decisionId, now, difficulty, orchestratorCli, options, skipped, ...poolContext, ...(cooldownCleared && { cooldownCleared }), load, decision, routing, pressure: pressures.get(chosen.key), taskProfile }),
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
  | {
    action: 'rerouted';
    provider: OrchestratorId;
    model?: string;
    effort?: string;
    cliChanged: boolean;
    routing: HelperRouting;
    decision?: HelperDecisionRecord;
  }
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
  orchestratorId?: string;
  orchestratorCli?: string;
  /** Runs inside the lock before committing the reservation; returning ok:false or throwing falls back cleanly. */
  beforeCommit?: (next: AutoHelperWakeBeforeCommit) => Promise<AutoHelperWakeBeforeCommitResult>;
  now?: number;
}

function normalizeRoutedModel(model: string | null | undefined): string | undefined {
  return model && model !== CLI_DEFAULT_MODEL ? model : undefined;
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

  try {
    const difficulty = helper.routing?.requested?.difficulty ?? helper.routing?.resolved?.difficulty;
    if (!isHelperDifficulty(difficulty)) {
      return { action: 'fallback', reason: 'missing_difficulty', detail: 'Saved Auto routing has no valid difficulty.' };
    }
    const taskProfile = helper.routing?.taskProfile;
    const auto = await request.readAuto();
    const planned = await planHelperStart({
      cli: AUTO_CLI,
      difficulty,
      ...(taskProfile && { taskProfile }),
      projectPath: request.projectPath,
      orchestratorId: request.orchestratorId,
      orchestratorCli: request.orchestratorCli,
      auto,
    });
    if (planned.ok === false) {
      return { action: 'fallback', reason: planned.code, detail: planned.message };
    }
    if (!planned.plan?.pendingAuto) {
      return { action: 'fallback', reason: 'no_pending_auto', detail: 'Auto planning produced no pending candidates.' };
    }
    const pendingPlan = planned.plan;

    return await request.withLock(async (): Promise<AutoHelperWakeResult> => {
      const still = await request.readAuto();
      if (!still.effective) {
        const off = autoOffRefusal(still);
        return { action: 'fallback', reason: off.code, detail: off.message };
      }
      const load = await request.getLoad();
      const decisionNow = request.now ?? Date.now();
      const decided = decideAutoPlan(pendingPlan, load, decisionNow);
      if (decided.ok === false) {
        return { action: 'fallback', reason: decided.code, detail: decided.message };
      }
      if (!decided.plan?.provider) {
        return { action: 'fallback', reason: 'no_candidate', detail: 'Auto chose no provider.' };
      }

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

      const reroutedRouting: HelperRouting = { ...decided.plan.routing, reason: 'rerouted_on_wake' };
      const reroutedDecision: HelperDecisionRecord | undefined = decided.plan.decision
        ? { ...decided.plan.decision, reason: 'rerouted_on_wake' }
        : undefined;

      if (request.beforeCommit) {
        let checked: AutoHelperWakeBeforeCommitResult;
        try {
          checked = await request.beforeCommit({
            provider: nextProvider,
            ...(nextModel && { model: nextModel }),
            ...(nextEffort && { effort: nextEffort }),
            cliChanged,
            routing: reroutedRouting,
          });
        } catch (err) {
          // telemetry-exempt: returned as fallback reason and logged by caller; wake continues on saved choice
          if (decisionId) settleAutoDecision(decisionId, 'creation_refused');
          return { action: 'fallback', reason: 'commit_failed', detail: err instanceof Error ? err.message : String(err) };
        }
        if (checked.ok === false) {
          if (decisionId) settleAutoDecision(decisionId, 'creation_refused');
          return { action: 'fallback', reason: checked.reason, detail: checked.detail };
        }
      }

      if (decisionId) commitAutoDecision(decisionId, helper.id, decisionNow);
      return {
        action: 'rerouted',
        provider: nextProvider,
        ...(nextModel && { model: nextModel }),
        ...(nextEffort && { effort: nextEffort }),
        cliChanged,
        routing: reroutedRouting,
        ...(reroutedDecision && { decision: reroutedDecision }),
      };
    });
  } catch (err) {
    // telemetry-exempt: returned as fallback reason and logged by caller; wake continues on saved choice
    return { action: 'fallback', reason: 'routing_error', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Controller-helper routing (#4749): replaces `dispatcher_locked` with an
 * explicit controller Auto policy supporting `provider: "auto"` + `difficulty`
 * (`easy`, `medium`, `hard`) and internal Clubhouse levels (`minimum`, `maximum`
 * via `resolveAutoLevel`).
 */
export interface ControllerHelperStartPlanRequest {
  orchestratorId?: string;
  cli?: string;
  model?: string;
  effort?: string;
  difficulty?: string;
  /** Internal Clubhouse Auto level (`minimum`, `easy`, `medium`, `hard`, `maximum`) for controller helpers (e.g. scribes at `minimum`, judges at `maximum`). */
  autoLevel?: AutoLevel;
  taskProfile?: HelperTaskProfile;
  requireHeadless?: boolean;
  orchestratorCli?: string;
  /** Optional registered target project path; omitted for non-project controller helpers. */
  projectPath?: string;
}

export async function planControllerHelperStart(request: ControllerHelperStartPlanRequest): Promise<StartPlanResult> {
  const { cli, model, effort, difficulty, autoLevel, orchestratorCli, orchestratorId, taskProfile, requireHeadless, projectPath } = request;
  const effectiveProjectPath = projectPath ?? getDispatcherHelpersPath();

  if (autoLevel !== undefined) {
    if (!isAutoLevel(autoLevel)) {
      return {
        ok: false,
        code: 'no_valid_mapping',
        message: `${String(autoLevel)} isn't an Auto level. Use one of ${AUTO_LEVELS.join(', ')}.`,
        userReason: 'it named no Auto level Clubhouse can use.',
      };
    }
    if (cli === AUTO_CLI) {
      const auto = await readHelperAuto({ dispatcherController: true, ...(projectPath && { projectPath }) });
      const baseDifficulty: HelperDifficulty = isAutoBoundLevel(autoLevel) ? AUTO_LEVEL_FOLLOWS[autoLevel] : autoLevel;
      const planned = await planHelperStart({
        cli: AUTO_CLI,
        difficulty: baseDifficulty,
        auto,
        projectPath: effectiveProjectPath,
        orchestratorId,
        orchestratorCli,
        taskProfile,
        requireHeadless,
      });
      if (!planned.ok || !planned.plan?.pendingAuto || !isAutoBoundLevel(autoLevel)) return planned;
      const resolvedOptions: AutoOption[] = [];
      const skipped = { ...planned.plan.pendingAuto.skipped };
      for (const option of planned.plan.pendingAuto.options) {
        const bound = await resolveAutoLevel(option.provider, autoLevel);
        if (bound.ok === false) {
          skipped[option.provider] = bound.code;
          continue;
        }
        resolvedOptions.push({
          ...option,
          cell: {
            cell: { model: bound.model, effort: bound.effort },
            source: bound.source,
            fallback: bound.fallback,
            ...(bound.follows && { follows: bound.follows }),
            ...(bound.warning && { warning: bound.warning }),
          },
        });
      }
      if (resolvedOptions.length === 0) {
        return noCandidate(baseDifficulty, skipped, [], orchestratorCli, {
          ...(planned.plan.pendingAuto.cooldownCleared && { cooldownCleared: planned.plan.pendingAuto.cooldownCleared }),
        });
      }
      return {
        ok: true,
        plan: {
          ...planned.plan,
          pendingAuto: {
            ...planned.plan.pendingAuto,
            options: resolvedOptions,
            skipped,
          },
        },
      };
    }

    const provider = cli ?? orchestratorCli;
    const providerSource: HelperRoutingFieldSource = cli ? 'request' : 'orchestrator';
    if (!provider) {
      return {
        ok: false,
        code: 'auto_not_supported',
        message: 'No CLI was named for this controller helper Auto level.',
        userReason: 'no CLI was named.',
      };
    }
    const resolved = await resolveAutoLevel(provider, autoLevel);
    if (resolved.ok === false) {
      return {
        ok: false,
        code: resolved.code,
        message: resolved.message,
        userReason: resolved.message,
      };
    }
    const resolvedDifficulty: HelperDifficulty = isAutoBoundLevel(autoLevel) ? AUTO_LEVEL_FOLLOWS[autoLevel] : autoLevel;
    const passedModel = resolved.model !== 'default' ? resolved.model : undefined;
    const resolvedEffort = effort ?? resolved.effort ?? undefined;
    const effortSource: HelperRoutingFieldSource = effort ? 'request' : resolved.effort ? resolved.source : 'cli_default';
    return {
      ok: true,
      plan: {
        provider: resolved.provider,
        ...(passedModel && { model: passedModel }),
        ...(resolvedEffort && { effort: resolvedEffort }),
        ...(resolved.warning && { warning: resolved.warning }),
        routing: {
          mode: 'preset',
          balanced: false,
          decidedAt: new Date().toISOString(),
          policyVersion: HELPER_ROUTING_POLICY_VERSION,
          requested: { provider: cli ?? null, model: model ?? null, effort: effort ?? null, difficulty: resolvedDifficulty },
          resolved: { provider: resolved.provider, model: passedModel ?? null, effort: resolvedEffort ?? null, difficulty: resolvedDifficulty },
          source: { provider: providerSource, model: resolved.source, effort: effortSource },
          reason: 'preset_on_cli',
          fallback: resolved.fallback,
          context: { status: 'none' },
        },
      },
    };
  }

  const auto = cli === AUTO_CLI ? await readHelperAuto({ dispatcherController: true, ...(projectPath && { projectPath }) }) : undefined;
  return planHelperStart({
    cli,
    model,
    effort,
    difficulty,
    taskProfile,
    requireHeadless,
    orchestratorId,
    orchestratorCli,
    projectPath: effectiveProjectPath,
    ...(auto && { auto }),
  });
}

/**
 * Whether `cli: "auto"` is allowed, at the scope asked about. A project can
 * turn it off and never on, so a cloned repository can't spend another
 * provider's quota. Then the orchestrator's own choice, then the app's.
 */
export async function readHelperAuto(context: {
  projectPath?: string;
  agent?: { config: DurableAgentConfig; policy: ResolvedOrchestrationPolicy };
  dispatcher?: boolean;
  /** Dispatcher controller helpers (#4749): explicit controller Auto policy instead of dispatcher_locked. */
  dispatcherController?: boolean;
} = {}): Promise<HelperAutoView> {
  const app = orchestrationSettings.getAutoHelpers();
  const { projectPath, agent, dispatcher, dispatcherController } = context;
  if (dispatcherController) {
    const projectOff = projectPath ? (await readProjectAgentDefaults(projectPath)).helperAuto === 'off' : false;
    return {
      ...decideControllerHelperAuto({ app, projectOff }),
      scopes: {
        app: { value: app, editable: true },
        ...(projectPath && { project: { value: projectOff ? 'off' as const : null, choices: ['off', null] as ['off', null], editable: true } }),
        agent: { value: null, editable: false },
      },
    };
  }
  if (dispatcher) {
    // The Dispatcher chat doesn't start helpers, and nothing here is its to change.
    return { effective: false, source: 'dispatcher_locked', reason: 'dispatcher_locked', scopes: { app: { value: app, editable: false }, agent: { value: null, editable: false } } };
  }
  const projectOff = projectPath ? (await readProjectAgentDefaults(projectPath)).helperAuto === 'off' : false;
  const policy = agent?.policy;
  // Its own switch, MCP or not. A saved value comes back with MCP, and clearing or turning it off still works without.
  const stored = agent?.config.orchestration?.autoHelpers ?? null;
  return {
    ...decideHelperAuto({ app, projectOff, ...(policy && { policy }) }),
    scopes: {
      app: { value: app, editable: true },
      ...(projectPath && { project: { value: projectOff ? 'off' as const : null, choices: ['off', null] as ['off', null], editable: true } }),
      ...(agent && {
        // Personas were retired (#2901): always null, kept for clients that read it.
        persona: { value: null, editable: false as const },
        agent: { value: stored, editable: true },
      }),
    },
  };
}

/** The refusal for `cli: "auto"` while it's off, saying why. */
export function autoOffRefusal(auto: HelperAutoView | undefined): Extract<StartPlanResult, { ok: false }> {
  const why = routingLabel('autoOff', auto?.reason ?? 'not_enabled');
  return { ok: false, code: 'auto_off', message: `Smart routing is off for you: ${why}. Name a CLI, or ask the user to turn it on.`, userReason: `Smart routing is off: ${why}.` };
}

// ── The settings ─────────────────────────────────────────────────────────

/** Moves when a cell's state changes without a write. In memory: a restart is a new revision anyway. */
let stateEpoch = 0;
let lastStateSignature: string | null = null;

type ChangeListener = (revision: string) => void;
const listeners = new Set<ChangeListener>();

export function onHelperRoutingChanged(listener: ChangeListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let lastEmitted: string | null = null;

function emitChanged(): void {
  const revision = helperRoutingRevision();
  if (revision === lastEmitted) return;
  lastEmitted = revision;
  for (const listener of listeners) {
    try {
      listener(revision);
    } catch (err) {
      // telemetry-exempt: logged; one listener doesn't stop the others
      appLog('core:mcp', 'warn', 'A helper routing listener failed', { meta: { error: errorType(err) } });
    }
  }
}

/** For the snapshot: a saved value or a cell's state changed since a client last looked. Reads nothing from a CLI. */
export function helperRoutingRevision(): string {
  return `r${orchestrationSettings.getPresetsRevision()}.${stateEpoch}`;
}

/** The saved part of a revision. A stale write is about saved values, not a list that changed. */
function savedPartOf(revision: string): number | null {
  const match = /^r(\d+)\.\d+$/.exec(revision);
  return match ? Number(match[1]) : null;
}

async function viewCell(provider: PresetProvider, level: AutoLevel): Promise<PresetCellView> {
  if (isAutoBoundLevel(level)) return viewBoundCell(provider, level);
  const difficulty = level;
  const custom = orchestrationSettings.getPresets()[provider]?.[difficulty] ?? null;
  const builtin = BUILTIN_PRESETS[provider][difficulty];
  const shown = await checkCell(provider, custom ?? builtin);
  const { resolved } = await resolveCell(provider, difficulty);
  const fallback = resolved?.fallback;
  return {
    effective: resolved?.cell ?? null,
    source: resolved?.source === 'custom_mapping' || (!resolved && custom) ? 'custom' : 'builtin',
    state: shown.state,
    ...(shown.staleReason && { staleReason: shown.staleReason }),
    ...(fallback && fallback !== 'none' && { fallback }),
    custom,
    builtin,
    editable: true,
  };
}

/**
 * A minimum or maximum. Without a usable choice of its own it shows its
 * difficulty's cell, with `follows` naming it; a stale saved one keeps its own
 * state, so Settings can say so and offer Reset.
 */
async function viewBoundCell(provider: PresetProvider, level: 'minimum' | 'maximum'): Promise<PresetCellView> {
  const follows = AUTO_LEVEL_FOLLOWS[level];
  const custom = orchestrationSettings.getPresets()[provider]?.[level] ?? null;
  const followed = await viewCell(provider, follows);
  if (!custom) return { ...followed, custom: null, follows };
  const shown = await checkCell(provider, custom);
  if (shown.state !== 'stale') {
    return {
      effective: custom,
      source: 'custom',
      state: shown.state,
      ...(shown.state === 'unverified' && { fallback: 'model_unverified' as const }),
      custom,
      builtin: followed.builtin,
      editable: true,
    };
  }
  return {
    effective: followed.effective,
    source: 'custom',
    state: 'stale',
    ...(shown.staleReason && { staleReason: shown.staleReason }),
    ...(followed.effective && { fallback: 'builtin_preset' as const }),
    custom,
    builtin: followed.builtin,
    editable: true,
    follows,
  };
}

async function viewProvider(provider: PresetProvider, refresh: boolean): Promise<ProviderRoutingView> {
  const instance = getProvider(provider as OrchestratorId);
  let choices: Extract<ProviderRoutingView, { autoEligible: true }>['choices'] = { source: 'fallback', asOf: null, models: [] };
  const forcedQuota = refresh ? forceProviderQuota(provider) : null;
  // The availability probe may refresh a login shell and run --version.
  // Start it alongside catalog/quota reads instead of after the model handshake.
  const availability = instance ? providerAvailabilityForDisplay(instance, { refresh, revision: helperRoutingRevision() }).then(result => result.available).catch((err: unknown) => {
    // telemetry-exempt: logged; an unreadable CLI is shown as unavailable.
    appLog('core:mcp', 'warn', 'Helper presets: could not check a provider', { meta: { provider, error: errorType(err) } });
    return false;
  }) : Promise.resolve(false);
  let listSource = 'none';
  let modelCount = 0;
  let listFailed = false;
  if (instance) {
    try {
      // App-wide: presets are app-wide, so this is what a write takes.
      // Forced first, so the cells below read the new list from the cache.
      const list = await modelListFor(instance, refresh);
      if (list) {
        listSource = list.source;
        modelCount = list.models.length;
        const models: PresetChoice[] = list.models.filter((m) => !m.hidden && !leavesModelToCli(provider, m.id)).map((m) => ({
          id: m.id, label: m.label, efforts: m.efforts ?? [], ...(m.resolvedId && { resolvedId: m.resolvedId }),
        }));
        choices = { source: list.source, asOf: new Date(list.fetchedAt).toISOString(), models };
      }
    } catch (err) {
      // telemetry-exempt: logged; the page shows the saved choices as unverified
      listFailed = true;
      appLog('core:mcp', 'warn', 'Helper presets: could not list models', { meta: { provider, error: errorType(err) } });
    }
  }
  // Reported only: the same two checks `prepareAuto` makes, which this read does not change.
  const enabledList = getOrchestratorSettings().enabled ?? [];
  const [cells, quota, available] = await Promise.all([
    Promise.all(AUTO_LEVELS.map((level) => viewCell(provider, level))),
    forcedQuota ? forcedQuota.then((forced) => forced.quota) : readProviderQuota(provider),
    availability,
  ]);
  if (forcedQuota) {
    const quotaOutcome = (await forcedQuota).outcome;
    const quotaProblem = quotaOutcome === 'failed' || quotaOutcome === 'timed_out' ? `quota_${quotaOutcome}` : null;
    const outcome = [...(listFailed ? ['list_failed'] : []), ...(quotaProblem ? [quotaProblem] : [])].join('+') || 'ok';
    appLog('core:mcp', 'info', 'Helper presets: asked a CLI again', { meta: { provider, source: listSource, models: modelCount, outcome } });
  }
  const now = Date.now();
  const pools = quotaPools(provider, quota, now);
  return {
    autoEligible: true,
    autoCandidate: isAutoCandidateProvider(provider),
    enabled: enabledList.length === 0 || enabledList.includes(provider),
    available,
    quota: mixedPoolSummary(provider, quota, now, pools)?.quota ?? antigravityAutoQuota(provider, quota, now),
    ...(pools.length > 0 && { pools }),
    choices,
    cells: Object.fromEntries(AUTO_LEVELS.map((level, i) => [level, cells[i]])) as Record<AutoLevel, PresetCellView>,
  };
}

/**
 * The page's data. A CLI's list can take a handshake, cached for about ten
 * minutes. Cells and `choices` are app-wide, since a write is; `projectPath`
 * adds that project's Auto setting. Reads made without one also notice a cell whose state changed, and move the
 * revision. `refresh` asks each preset CLI again first, for its app-wide list and
 * its limits, for someone who just signed in. A project's own list isn't forced.
 */
export async function readHelperRouting(options: { projectPath?: string; autoContext?: Parameters<typeof readHelperAuto>[0]; refresh?: boolean } = {}): Promise<HelperRoutingSettings> {
  // Keys go in in PRESET_PROVIDERS order, not the order the reads finish, so the page's sections don't move (#3186).
  const visibleProviders = PRESET_PROVIDERS.filter((p) => !providerDescriptor(p)?.experimental || !!getProvider(p));
  const views = await Promise.all(visibleProviders.map((p) => viewProvider(p, options.refresh === true)));
  const providers: Record<string, ProviderRoutingView> = {};
  visibleProviders.forEach((p, i) => { providers[p] = views[i]; });
  for (const other of getAllProviders()) {
    if (!isPresetProvider(other.id)) {
      const raw = await readProviderQuota(other.id);
      const quota = mixedPoolSummary(other.id, raw, Date.now())?.quota ?? raw;
      providers[other.id] = { autoEligible: false, reason: 'auto_not_supported', quota, cells: null };
    }
  }
  if (!options.projectPath) {
    const signature = JSON.stringify(visibleProviders.map((p) => {
      const view = providers[p];
      return view.autoEligible ? AUTO_LEVELS.map((level) => view.cells[level].state) : null;
    }));
    const changed = lastStateSignature !== null && lastStateSignature !== signature;
    lastStateSignature = signature;
    if (changed) {
      stateEpoch++;
      emitChanged();
    }
  }
  const auto = await readHelperAuto(options.autoContext ?? (options.projectPath ? { projectPath: options.projectPath } : {}));
  const budget = orchestrationSettings.getAutoBudgetSetting();
  return { autoRules: { rules: orchestrationSettings.getHelperAutoRules(), editable: !options.projectPath }, autoBudget: { policy: budget === 'invalid' ? null : budget ?? null, invalid: budget === 'invalid', editable: !options.projectPath },
    revision: helperRoutingRevision(), serverTime: new Date(Date.now()).toISOString(), labels: HELPER_ROUTING_LABELS, providers, auto, copilotAuto: orchestrationSettings.getCopilotAuto() };
}

// ── Changing them ────────────────────────────────────────────────────────

export type HelperRoutingErrorCode = 'invalid_helper_routing' | 'helper_routing_stale' | 'model_unavailable' | 'effort_unavailable';

export class HelperRoutingError extends Error {
  constructor(
    readonly code: HelperRoutingErrorCode,
    message: string,
    /** Fresh values, for a stale write. */
    readonly settings?: HelperRoutingSettings,
  ) {
    super(message);
  }
}

function sameCell(a: PresetCell | undefined, b: PresetCell | undefined): boolean {
  return !!a && !!b && a.model === b.model && (a.effort ?? null) === (b.effort ?? null);
}

function cellText(cell: PresetCell | undefined): string | null {
  return cell ? `${cell.model}/${cell.effort ?? 'none'}` : null;
}

/** Writes run one at a time, so two can't both pass the revision check. */
let writeChain: Promise<unknown> = Promise.resolve();
/** A project write made here, which moves the revision itself. */
let ownProjectWrites = 0;

interface PresetWriteOrigin {
  surface: SettingsAuditSurface;
  /** For a write at project scope: only `auto`. */
  projectPath?: string;
}

function checkShape(update: HelperRoutingUpdate): void {
  const invalid = (message: string) => new HelperRoutingError('invalid_helper_routing', message);
  if (typeof update?.revision !== 'string' || savedPartOf(update.revision) === null) throw invalid('Send the revision this change was made from.');
  if (!update.cells?.length && !update.reset && update.auto === undefined && update.copilotAuto === undefined && update.autoBudgetPolicy === undefined && update.autoRule === undefined) throw invalid('Send cells to change, a reset, auto, copilotAuto, autoBudgetPolicy, or autoRule.');
  if (update.copilotAuto !== undefined && typeof update.copilotAuto !== 'boolean') throw invalid('copilotAuto must be true or false.');
  if (update.autoBudgetPolicy !== undefined && !isAutoBudgetPolicy(update.autoBudgetPolicy)) throw invalid('autoBudgetPolicy needs version 1, enabled, and whole retained percentages from 0 to 100 for Claude Code and Codex.');
  if (update.autoRule !== undefined && !isHelperAutoRuleChange(update.autoRule)) throw invalid('autoRule needs an operation and valid provider, UTC window and IANA display zone; no model override is supported.');
  for (const cell of update.cells ?? []) {
    if (!isPresetProvider(cell?.provider)) throw invalid(`${String(cell?.provider)} has no presets.`);
    if (!isAutoLevel(cell.difficulty)) throw invalid(`difficulty must be one of ${AUTO_LEVELS.join(', ')}.`);
    if (!isPresetModel(cell.model)) throw invalid('That isn\'t a model id.');
    if (leavesModelToCli(cell.provider, cell.model)) throw invalid('A preset has to name a model, not leave it to the CLI.');
    if (cell.effort !== null && !isEffortValue(cell.effort)) throw invalid('effort must be a level or null.');
  }
  const { reset } = update;
  if (reset) {
    if (reset.provider !== undefined && !isPresetProvider(reset.provider)) throw invalid(`${String(reset.provider)} has no presets.`);
    if (reset.difficulty !== undefined && !isAutoLevel(reset.difficulty)) throw invalid(`difficulty must be one of ${AUTO_LEVELS.join(', ')}.`);
    if (reset.difficulty !== undefined && reset.provider === undefined) throw invalid('Resetting one difficulty needs its provider.');
  }
}

function afterReset(saved: SavedPresets, reset: HelperRoutingUpdate['reset']): SavedPresets {
  if (!reset) return saved;
  if (!reset.provider) return {};
  const provider = reset.provider as PresetProvider;
  if (!reset.difficulty) {
    const { [provider]: _dropped, ...rest } = saved;
    return rest;
  }
  const { [reset.difficulty as AutoLevel]: _cell, ...cells } = saved[provider] ?? {};
  const { [provider]: _old, ...rest } = saved;
  return Object.keys(cells).length > 0 ? { ...rest, [provider]: cells } : rest;
}

async function auditPresetChanges(before: SavedPresets, after: SavedPresets, surface: SettingsAuditSurface): Promise<void> {
  for (const provider of PRESET_PROVIDERS) {
    for (const level of AUTO_LEVELS) {
      const was = before[provider]?.[level];
      const now = after[provider]?.[level];
      if (cellText(was) === cellText(now)) continue;
      await appendSettingsAudit({ surface, scope: 'app', key: `helper_presets.${provider}.${level}`, before: cellText(was), after: cellText(now), outcome: 'ok' });
    }
  }
}

/**
 * Change or reset presets, app-wide. A value is checked against the CLI's list
 * first: a live list refuses, and a fallback list accepts it, shown as unverified.
 * A write made from an older revision changes nothing and returns fresh values,
 * so a person sees them and decides. Nothing retries it. Throws HelperRoutingError.
 */
export function updateHelperPresets(update: HelperRoutingUpdate, origin: PresetWriteOrigin): Promise<HelperRoutingSettings> {
  const release: () => void = !origin.projectPath && isAutoBudgetPolicy(update?.autoBudgetPolicy)
    && savedPartOf(update.revision) === orchestrationSettings.getPresetsRevision()
    ? orchestrationSettings.stageAutoBudgetRestriction(update.autoBudgetPolicy) : () => undefined;
  const run = writeChain.catch((): undefined => undefined).then(() => writePresets(update, origin)).finally(release);
  writeChain = run.catch((): undefined => undefined);
  return run;
}

async function writePresets(update: HelperRoutingUpdate, { surface, projectPath }: PresetWriteOrigin): Promise<HelperRoutingSettings> {
  const action = (update?.auto !== undefined || update?.copilotAuto !== undefined || update?.autoBudgetPolicy !== undefined) && !update.cells?.length && !update.reset ? 'toggle'
    : update?.reset && !update.cells?.length
    ? update.reset.difficulty ? 'reset_cell' : update.reset.provider ? 'reset_provider' : 'reset_all'
    : 'set';
  const refuse = async (err: HelperRoutingError): Promise<never> => {
    await appendSettingsAudit({ surface, scope: 'app', key: 'helper_presets', outcome: 'refused', code: err.code });
    helperPresetsChanged(action, surface, false);
    throw err;
  };

  try {
    checkShape(update);
    const invalid = (message: string) => new HelperRoutingError('invalid_helper_routing', message);
    if (projectPath) {
      if (update.cells?.length || update.reset || update.copilotAuto !== undefined || update.autoBudgetPolicy !== undefined || update.autoRule !== undefined) throw invalid('A project can only turn Auto off.');
      if (update.auto !== 'off' && update.auto !== null) throw invalid('A project can only set auto to off or null.');
    } else if (update.auto !== undefined && typeof update.auto !== 'boolean') {
      throw invalid('App-wide, auto is true or false.');
    }
  } catch (err) {
    // telemetry-exempt: validated input refusals are returned through refuse; unexpected errors propagate.
    if (err instanceof HelperRoutingError) return refuse(err);
    throw err;
  }
  const stale = async () => refuse(new HelperRoutingError(
    'helper_routing_stale',
    'These presets changed since this page loaded. Check the new values and make your change again.',
    // Fresh values for what the page was showing: at a project's scope, that project's.
    await readHelperRouting(projectPath ? { projectPath } : {}),
  ));
  if (savedPartOf(update.revision) !== orchestrationSettings.getPresetsRevision()) return stale();

  for (const { provider, model, effort } of update.cells ?? []) {
    const check = await checkCell(provider, { model, effort });
    if (check.state === 'stale') {
      return refuse(new HelperRoutingError(check.staleReason as HelperRoutingErrorCode, check.message ?? 'That choice isn\'t offered.'));
    }
  }

  if (update.autoRule !== undefined) {
    const change = update.autoRule;
    const before = orchestrationSettings.getHelperAutoRules();
    const existing = 'id' in change ? before.find((r) => r.id === change.id) : undefined;
    if (change.operation !== 'create' && !existing) return refuse(new HelperRoutingError('invalid_helper_routing', 'That provider rule no longer exists. Refresh before editing.'));
    const next = before.filter((r) => r.id !== existing?.id);
    if (change.operation !== 'delete') next.push({ id: existing?.id ?? randomUUID(), createdAtMs: existing?.createdAtMs ?? Date.now(),
      provider: change.provider, startMs: change.startMs, endMs: change.endMs, zone: change.zone });
    await orchestrationSettings.saveHelperAutoRules(next);
    await appendSettingsAudit({ surface, scope: 'app', key: 'helper_auto.rules',
      before: JSON.stringify(before), after: JSON.stringify(next), outcome: 'ok' });
  }
  if (update.auto !== undefined) {
    if (projectPath) {
      let before: 'off' | null = null;
      // This write moves the revision itself, so what it returns is current.
      ownProjectWrites++;
      try {
        // Only helperAuto changes, on the defaults as they are then (#3262).
        await updateProjectAgentDefaults(projectPath, (defaults) => {
          before = defaults.helperAuto ?? null;
          const { helperAuto: _old, ...rest } = defaults;
          return { ...rest, ...(update.auto === 'off' && { helperAuto: 'off' as const }) };
        });
      } finally {
        ownProjectWrites--;
      }
      await orchestrationSettings.bumpPresetsRevision();
      await appendSettingsAudit({ surface, scope: 'project', key: 'helper_auto', before, after: update.auto === 'off' ? 'off' : null, outcome: 'ok' });
    } else {
      const before = orchestrationSettings.getAutoHelpers();
      await orchestrationSettings.saveAutoHelpers(update.auto === true);
      await appendSettingsAudit({ surface, scope: 'app', key: 'helper_auto', before, after: update.auto === true, outcome: 'ok' });
    }
  }
  if (update.copilotAuto !== undefined) {
    const before = orchestrationSettings.getCopilotAuto();
    await orchestrationSettings.saveCopilotAuto(update.copilotAuto);
    await appendSettingsAudit({ surface, scope: 'app', key: 'helper_auto.copilot-cli', before, after: update.copilotAuto, outcome: 'ok' });
  }
  if (update.autoBudgetPolicy !== undefined) {
    const before = orchestrationSettings.getAutoBudgetSetting();
    await orchestrationSettings.saveAutoBudgetPolicy(update.autoBudgetPolicy);
    await appendSettingsAudit({ surface, scope: 'app', key: 'helper_auto.budget.enabled',
      before: before && before !== 'invalid' ? before.enabled : null, after: update.autoBudgetPolicy.enabled, outcome: 'ok' });
    for (const provider of AUTO_RESERVE_PROVIDERS) {
      await appendSettingsAudit({ surface, scope: 'app', key: `helper_auto.budget.${provider}`,
        before: before && before !== 'invalid' ? before.reserves[provider] : null, after: update.autoBudgetPolicy.reserves[provider], outcome: 'ok' });
    }
  }
  if (projectPath || (!update.cells?.length && !update.reset)) {
    helperPresetsChanged(action, surface, true);
    appLog('core:orchestration', 'info', 'Helper Auto setting changed', { meta: { action, surface, scope: projectPath ? 'project' : 'app' } });
    emitChanged();
    return readHelperRouting(projectPath ? { projectPath } : {});
  }

  const before = orchestrationSettings.getPresets();
  const next = afterReset(before, update.reset);
  const result: SavedPresets = Object.fromEntries(Object.entries(next).map(([p, cells]) => [p, { ...cells }]));
  for (const { provider, difficulty, model, effort } of update.cells ?? []) {
    const p = provider as PresetProvider;
    const d = difficulty as AutoLevel;
    // Only what differs from a built-in is kept, so a built-in that moves on is followed.
    // Minimum and maximum have none, so a choice there is kept as made.
    if (isHelperDifficulty(d) && sameCell({ model, effort }, BUILTIN_PRESETS[p][d])) {
      if (result[p]) delete result[p]![d];
      if (result[p] && Object.keys(result[p]!).length === 0) delete result[p];
    } else {
      (result[p] ??= {})[d] = { model, effort };
    }
  }
  await orchestrationSettings.savePresets(result);
  await auditPresetChanges(before, result, surface);
  helperPresetsChanged(action, surface, true);
  appLog('core:orchestration', 'info', 'Helper presets changed', { meta: { action, surface } });
  emitChanged();
  return readHelperRouting();
}

/**
 * A change elsewhere decided something about Auto: move the revision, in turn with
 * writes, so a page holding the old one is refused with fresh values.
 */
setRoutingPolicyListener(() => {
  if (ownProjectWrites > 0) return;
  writeChain = writeChain.catch((): undefined => undefined).then(async () => {
    await orchestrationSettings.bumpPresetsRevision();
    emitChanged();
  }).catch((err: unknown) => {
    // telemetry-exempt: logged; the next read still shows what is true now.
    appLog('core:orchestration', 'warn', 'Could not move the helper routing revision', { meta: { error: errorType(err) } });
  });
});

/** For testing: wait for writes and revision moves to settle. */
export function _settleHelperRoutingForTesting(): Promise<unknown> {
  return writeChain;
}

/** For testing. */
export function _resetHelperRoutingForTesting(): void {
  stateEpoch = 0;
  lastStateSignature = null;
  lastEmitted = null;
  _resetHelperAutoStateForTesting();
  _resetQuotaPacingForTesting();
  untriedTrials.clear();
  writeChain = Promise.resolve();
  listeners.clear();
}
