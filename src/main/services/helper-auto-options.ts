/** The CLIs and models Smart routing can choose between for one start. */
import {
  antigravityAutoQuota, antigravityGroupForModel, autoPolicySkip, BUILTIN_PRESETS, type HelperDifficulty, type HelperRouting, type HelperRoutingSkip,
  isAutoCandidateProvider, isPresetModel, poolQuota, type QuotaCooldownClearReason, type QuotaDecisionView, quotaPools, type QuotaView,
} from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { getAllProviders, getProvider, type OrchestratorId } from '../orchestrators';
import { autoCandidateProviders, autoQuotaRefusal, collectAutoRoutingCandidate, probeAutoAvailability } from './auto-routing-candidates';
import { noCandidate } from './helper-decision-record';
import { peekHelperRoutingModel } from './helper-model-catalog';
import { CLI_DEFAULT_MODEL, errorType, resolveCell, type ResolvedCell } from './helper-routing-cells';
import type { AutoOption, PoolSkip, StartPlanRequest, StartPlanResult } from './helper-start-request';
import { appLog } from './log-service';
import { modelListFor } from './model-check';
import * as orchestrationSettings from './orchestration-settings';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { isProviderCoolingDown, readProviderQuota, recheckProviderQuotaCooldown } from './provider-quota';
import { triggerSharedPeerForecastRefresh } from './quota-burn-forecast';

export function decisionQuota(quota: QuotaView): QuotaDecisionView {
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
export function candidateKey(provider: string): string {
  return `${provider}:default`;
}

/** A pool other than the one the preset's model is in. The preset's own pool keeps candidateKey, so its rotation history carries on. */
function poolKey(provider: string, pool: string): string {
  return `${provider}:pool:${pool}`;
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
 * One option per plan-limit pool, for any provider whose reading reports two or
 * more pools (#5689). A preset set to an explicit model offers only that model's
 * own pool: another pool would mean running a model nobody configured.
 * Returns undefined to stay on the single-candidate path for:
 * - single-pool providers,
 * - explicit custom preset models whose home pool cannot be mapped (preserving
 *   the user's chosen model instead of replacing it with per-pool models), or
 * - unresolved default presets when no live model matches any pool AND every
 *   pool is healthy (none skipped for `cooling_down` or `quota_incomplete`).
 * Otherwise pools stay independent with per-pool cooldown and quota checks.
 */
async function poolOptions(
  base: Pick<AutoOption, 'provider' | 'configuredCell'> & { cell: ResolvedCell },
  raw: QuotaView,
  homeModel: string | undefined,
  now: number,
  poolSkips: PoolSkip[],
  cooldownCleared: Record<string, QuotaCooldownClearReason>,
): Promise<AutoOption[] | undefined> {
  const { provider } = base;
  const pools = quotaPools(provider, raw, now);
  if (pools.length < 2) return undefined;
  let currentRaw = raw;
  const buckets = currentRaw.buckets ?? [];
  let home = homeModel ? antigravityGroupForModel(homeModel, buckets) : undefined;
  let list: Awaited<ReturnType<typeof livePoolModelList>> | undefined;
  if (!home && homeModel) {
    list = await livePoolModelList(provider);
    const entry = list?.models.find((model) => model.id === homeModel);
    home = entry?.label ? antigravityGroupForModel(entry.label, buckets) : undefined;
  }
  const resolvedHome = home && pools.some((p) => p.id === home) ? home : undefined;
  const explicitModel = base.cell.cell.model !== CLI_DEFAULT_MODEL;
  // Preserve explicit custom preset models whose pool cannot be mapped instead of replacing them with per-pool models.
  if (resolvedHome === undefined && explicitModel) return undefined;
  const offered = explicitModel ? pools.filter((p) => p.id === resolvedHome) : pools;
  // The list is only needed to pick a model for a pool the preset's model isn't in.
  if (!explicitModel) list ??= await livePoolModelList(provider);
  const localSkips: PoolSkip[] = [];
  const out: AutoOption[] = [];
  for (const initialPool of offered) {
    let pool = initialPool;
    if (await isProviderCoolingDown(provider, { pool: pool.id })) {
      const rechecked = await recheckProviderQuotaCooldown(provider, { pool: pool.id });
      if (rechecked.coolingDown) {
        localSkips.push({ provider, pool: pool.id, code: 'cooling_down' });
        continue;
      }
      if (rechecked.clearedReason) cooldownCleared[provider] ??= rechecked.clearedReason;
      currentRaw = await readProviderQuota(provider, { model: base.cell.cell.model });
      pool = poolQuota(provider, currentRaw, pool.id, Date.now());
    }
    if (!pool.untried && (pool.quota.state === 'unknown' || !pool.quota.weekly)) { localSkips.push({ provider, pool: pool.id, code: 'quota_incomplete' }); continue; }
    const isHome = resolvedHome !== undefined && pool.id === resolvedHome;
    const activeBuckets = currentRaw.buckets ?? buckets;
    const model = isHome ? base.cell.cell.model : poolModel(list, pool.id, activeBuckets);
    if (!model) { localSkips.push({ provider, pool: pool.id, code: 'no_valid_mapping' }); continue; }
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
  // If no live model matched any pool (or no live list was available) and no pool was cooling down or incomplete, fall back cleanly to single-candidate default.
  if (resolvedHome === undefined && out.length === 0 && localSkips.every((s) => s.code === 'no_valid_mapping')) {
    return undefined;
  }
  poolSkips.push(...localSkips);
  return out;
}

/** The saved value of the provider's Auto allow setting (#3803); undefined when it has none. */
export function autoAllowed(provider: string): boolean | undefined {
  return providerDescriptor(provider)?.helperRouting.allowSetting === 'copilotAuto' ? orchestrationSettings.getCopilotAuto() : undefined;
}

/**
 * What Auto can choose from, read before the start lock, because a list or a
 * quota read can take a CLI handshake. The choice waits for the lock, so a burst
 * of starts sees each other's.
 */
export function antigravityRoutingModel(provider: string, model: string, now: number): string | undefined {
  if (!providerDescriptor(provider)?.helperRouting.allowsDefaultModelPreset) return undefined;
  if (model !== CLI_DEFAULT_MODEL) return model;
  return peekHelperRoutingModel(provider, model, now).model;
}

export async function prepareAuto(request: StartPlanRequest): Promise<StartPlanResult> {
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
        const raw = await readProviderQuota(provider, { model: resolved.cell.model });
        const readNow = Date.now();
        const modelForGroup = antigravityRoutingModel(provider, resolved.cell.model, readNow);
        const pooled = await poolOptions({ provider, cell: resolved, configuredCell }, raw, modelForGroup, readNow, poolSkips, cooldownCleared);
        if (pooled) {
          return { quota: raw, value: pooled, refusalReason: pooled.length === 0 ? poolSkips.find((p) => p.provider === provider)?.code ?? 'quota_incomplete' : null };
        }
        const quota = antigravityAutoQuota(provider, raw, readNow, modelForGroup ? { model: modelForGroup } : {});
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
