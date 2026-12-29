import { autoCandidateProviders, collectAutoRoutingCandidate, autoQuotaRefusal, probeAutoAvailability } from './auto-routing-candidates';
/**
 * Main-process bridge for durable-agent opt-in Auto provider routing (#4766, Part of #4763).
 *
 * Collects project Auto-off overrides, CLI enablement/availability, cooldowns,
 * access/runtime/execution-policy compatibility, Smart routing preset cells
 * (`resolveAutoLevel`), and token-free plan quota (`readProviderQuota`), then
 * delegates the choice to the pure `selectDurableAgentProvider` policy.
 *
 * Never mutates saved agent config, never makes a model call, and short-circuits
 * with zero probes when Auto is not enabled on the agent or is off for the project.
 */

import {
  DURABLE_AUTO_POLICY_VERSION,
  DURABLE_AUTO_TARGET_HEADROOM_MIN_PERCENT,
  effectiveAutoLevelForProvider,
  normalizeDurableAgentAutoRouting,
  selectDurableAgentProvider,
  type DurableAgentAutoRouting,
  type DurableAgentAutoSelectionResult,
  type DurableAgentAutoSwitchResult,
  type DurableAutoCandidateEvaluation,
  type DurableAutoCandidateInput,
  type DurableAutoStayReason,
  type DurableAutoSwitchReason,
} from '../../shared/agent-auto-routing';
import { resolveLaunchPlan } from '../../shared/agent-launch-plan';
import { executionPolicyReason, hasExecutionPolicy } from '../../shared/execution-policy';
import {
  antigravityGroupForModel,
  autoPolicySkip,
  claudeQuotaModelFamily,
  isLastResortProvider,
  isPresetModel,
  quotaPools,
  type QuotaView,
} from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { DurableAgentConfig, OrchestratorId } from '../../shared/types';
import { getProvider } from '../orchestrators';
import { isClaudeModelAlias } from '../orchestrators/claude-model-aliases';
import { resolveChatDriver } from './agent-runtime/chat-drivers';
import { readProjectAgentDefaults } from './agent-settings-service';
import { getSettings as getChatRuntimeSettings, isChatEnabled } from './chat-runtime-settings';
import { agentAccess } from './free-agent-settings';
import { peekHelperRoutingModel } from './helper-model-catalog';
import { antigravityAutoQuota, resolveAutoLevel } from './helper-routing';
import { appLog } from './log-service';
import { modelListFor } from './model-check';
import * as orchestrationSettings from './orchestration-settings';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { isProviderCoolingDownNow, readProviderQuota } from './provider-quota';

/** Per-agent timestamp (epoch ms) of the last completed Auto provider switch (in memory). */
const lastAutoSwitchAt = new Map<string, number>();

export function noteDurableAgentAutoSwitch(agentId: string, now = Date.now()): void {
  lastAutoSwitchAt.set(agentId, now);
}

export function _resetDurableAgentAutoRoutingForTesting(): void {
  lastAutoSwitchAt.clear();
}

function autoAllowed(provider: string): boolean | undefined {
  return providerDescriptor(provider)?.helperRouting.allowSetting === 'copilotAuto'
    ? orchestrationSettings.getCopilotAuto()
    : undefined;
}

function finitePercent(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function knownClaudeQuotaModel(provider: string, model: string | undefined, now: number): string | undefined {
  const base = model?.replace(/\[1m\]$/i, '');
  if (!base || base.toLowerCase() === 'default') return undefined;
  const family = claudeQuotaModelFamily(base);
  if (family || isClaudeModelAlias(base)) return family ?? base;
  const canonical = peekHelperRoutingModel(provider, base, now).model;
  return claudeQuotaModelFamily(canonical) ?? canonical;
}

function quotaSnapshotForSelection(
  quota: QuotaView,
  model: string,
): DurableAutoCandidateInput['quota'] {
  const weeklyUsed = finitePercent(quota.weekly?.usedPercent);
  const fiveHourUsed = finitePercent(quota.fiveHour?.usedPercent);
  const modelWindow = (name: string) => (quota.modelWindows ?? []).filter((w) => w.name.toLowerCase() === name.toLowerCase());
  const allReadable = [quota.weekly, quota.fiveHour, ...modelWindow(model), ...(quota.otherWindows ?? [])]
    .map((w) => finitePercent(w?.usedPercent))
    .filter((v): v is number => v !== null);

  let usedPercent: number | null = null;
  if (quota.state !== 'unknown') {
    const limiting = quota.limitingWindow === 'weekly' ? weeklyUsed
      : quota.limitingWindow === 'fiveHour' ? fiveHourUsed
        : quota.limitingWindow?.startsWith('model:') ? finitePercent(modelWindow(quota.limitingWindow.slice('model:'.length))[0]?.usedPercent) : null;
    usedPercent = limiting ?? (allReadable.length > 0 ? Math.max(...allReadable) : null);
  }

  return {
    state: quota.state,
    ...(quota.unknownReason && { unknownReason: quota.unknownReason }),
    usedPercent,
    weeklyUsedPercent: weeklyUsed,
    fiveHourUsedPercent: fiveHourUsed,
  };
}

async function checkProviderAvailable(provider: string): Promise<boolean> {
  return probeAutoAvailability(() => getProvider(provider as OrchestratorId));
}

async function livePoolModelList(provider: OrchestratorId): Promise<Awaited<ReturnType<typeof modelListFor>>> {
  const instance = getProvider(provider);
  if (!instance) return null;
  try {
    const list = await modelListFor(instance);
    return list && list.source === 'live' && !list.liveError ? list : null;
  } catch (err) {
    // telemetry-exempt: logged without secrets; a sibling pool with no checked model is skipped.
    appLog('core:agent', 'warn', 'Durable Auto: could not list models for a sibling quota pool', {
      meta: { provider, error: err instanceof Error ? err.name : 'unknown' },
    });
    return null;
  }
}

function modelGroupFromList(
  list: Awaited<ReturnType<typeof modelListFor>>,
  modelId: string,
  buckets: NonNullable<QuotaView['buckets']>,
): string | undefined {
  const entry = list?.models.find((m) => m.id === modelId);
  return entry?.label ? antigravityGroupForModel(entry.label, buckets) : undefined;
}

function siblingPoolModel(
  list: Awaited<ReturnType<typeof modelListFor>>,
  poolId: string,
  buckets: NonNullable<QuotaView['buckets']>,
  stayModelLower: string,
): string | undefined {
  return list?.models.find((m) =>
    !m.hidden
    && m.id !== 'default'
    && m.id.trim().toLowerCase() !== stayModelLower
    && isPresetModel(m.id)
    && (antigravityGroupForModel(m.id, buckets) ?? (m.label ? antigravityGroupForModel(m.label, buckets) : undefined)) === poolId,
  )?.id;
}

function headroomFromSnapshot(snapshot: DurableAutoCandidateInput['quota']): number | null {
  if (snapshot.state === 'unknown') return null;
  const direct = finitePercent(snapshot.usedPercent);
  const readings = (direct !== null ? [direct] : [finitePercent(snapshot.weeklyUsedPercent), finitePercent(snapshot.fiveHourUsedPercent)])
    .filter((v): v is number => v !== null);
  if (readings.length === 0) return null;
  return Math.max(0, Math.min(100, 100 - Math.max(...readings)));
}

async function resolveSameCliSiblingPoolSwitch(args: {
  currentProvider: OrchestratorId;
  currentCandidate: DurableAutoCandidateInput;
  currentEval: DurableAutoCandidateEvaluation;
  autoConfig: DurableAgentAutoRouting;
  stayModel: string | undefined;
  now: number;
  evaluations: DurableAutoCandidateEvaluation[];
  capturedCurrentQuota: { rawQuota: QuotaView; readNow: number } | null;
}): Promise<DurableAgentAutoSwitchResult | null> {
  const { currentProvider, currentCandidate, currentEval, autoConfig, stayModel, now, evaluations, capturedCurrentQuota } = args;
  if (
    currentEval.excluded !== 'quota_exhausted'
    && currentEval.excluded !== 'quota_near_limit'
    && currentEval.excluded !== 'cooling_down'
  ) {
    return null;
  }
  if (
    !currentCandidate.enabled
    || !currentCandidate.available
    || currentCandidate.policySkip
    || currentCandidate.compatibleAccess === false
    || currentCandidate.compatibleRuntime === false
  ) {
    return null;
  }
  // Never stay on the provider if a provider-wide (unscoped/login/availability) cooldown is active.
  if (isProviderCoolingDownNow(currentProvider, now)) return null;

  const trimmedStay = typeof stayModel === 'string' ? stayModel.trim() : '';
  if (!trimmedStay || trimmedStay.toLowerCase() === 'default') return null;
  const stayModelLower = trimmedStay.toLowerCase();

  let rawQuota: QuotaView;
  let readNow: number;
  if (capturedCurrentQuota) {
    ({ rawQuota, readNow } = capturedCurrentQuota);
  } else {
    rawQuota = await readProviderQuota(currentProvider, { model: trimmedStay });
    readNow = Date.parse(rawQuota.asOf ?? '') > now ? Date.now() : now;
  }
  if (rawQuota.unscopedLimitReached === true) return null;

  const pools = quotaPools(currentProvider, rawQuota, readNow);
  if (pools.length < 2) return null;
  const buckets = rawQuota.buckets ?? [];

  let liveListLoaded = false;
  let liveList: Awaited<ReturnType<typeof modelListFor>> = null;
  const ensureLiveList = async () => {
    if (!liveListLoaded) {
      liveListLoaded = true;
      liveList = await livePoolModelList(currentProvider);
    }
    return liveList;
  };

  let currentPool = antigravityGroupForModel(trimmedStay, buckets);
  if (!currentPool) {
    currentPool = modelGroupFromList(await ensureLiveList(), trimmedStay, buckets);
  }
  if (!currentPool || !pools.some((p) => p.id === currentPool)) return null;

  let preset = currentCandidate.preset;
  const effectiveLevel = effectiveAutoLevelForProvider(autoConfig, currentProvider);
  if (!preset) {
    const resolved = await resolveAutoLevel(currentProvider, effectiveLevel);
    preset = resolved.ok ? {
      level: resolved.level,
      model: resolved.model,
      effort: resolved.effort,
      source: resolved.source,
      verified: resolved.fallback !== 'model_unverified',
    } : null;
  }

  let presetGroup: string | undefined;
  if (preset && preset.model && preset.model !== 'default' && isPresetModel(preset.model)) {
    presetGroup = antigravityGroupForModel(preset.model, buckets);
    if (!presetGroup) {
      presetGroup = modelGroupFromList(await ensureLiveList(), preset.model, buckets);
    }
  }

  interface SiblingChoice {
    poolId: string;
    weeklyHeadroom: number;
    model: string;
    effort: string | null;
    level: DurableAgentAutoSwitchResult['level'];
    presetSource: DurableAgentAutoSwitchResult['presetSource'];
    verified: boolean;
  }

  const qualified: SiblingChoice[] = [];
  for (const pool of pools) {
    if (pool.id === currentPool || pool.untried) continue;
    if (isProviderCoolingDownNow(currentProvider, now, { pool: pool.id })) continue;
    if (pool.quota.state !== 'known') continue;

    let choice: Omit<SiblingChoice, 'poolId' | 'weeklyHeadroom'> | null = null;
    if (
      preset
      && presetGroup === pool.id
      && preset.model !== 'default'
      && preset.model.trim().toLowerCase() !== stayModelLower
      && isPresetModel(preset.model)
    ) {
      choice = {
        model: preset.model,
        effort: preset.effort,
        level: preset.level,
        presetSource: preset.source,
        verified: preset.verified,
      };
    } else {
      const liveModel = siblingPoolModel(await ensureLiveList(), pool.id, buckets, stayModelLower);
      if (liveModel) {
        choice = {
          model: liveModel,
          effort: null,
          level: preset?.level ?? effectiveLevel,
          presetSource: preset?.source ?? 'builtin_mapping',
          verified: true,
        };
      }
    }
    if (!choice) continue;
    if (isProviderCoolingDownNow(currentProvider, now, { model: choice.model })) continue;

    const snapshot = quotaSnapshotForSelection(pool.quota, choice.model);
    const weeklyUsed = finitePercent(snapshot.weeklyUsedPercent);
    if (weeklyUsed === null) continue;
    const headroomPercent = headroomFromSnapshot(snapshot);
    if (headroomPercent === null || headroomPercent < DURABLE_AUTO_TARGET_HEADROOM_MIN_PERCENT) continue;

    qualified.push({
      poolId: pool.id,
      weeklyHeadroom: Math.max(0, Math.min(100, 100 - weeklyUsed)),
      ...choice,
    });
  }

  if (qualified.length === 0) return null;
  qualified.sort((a, b) => b.weeklyHeadroom - a.weeklyHeadroom || (a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : 0));
  const chosen = qualified[0];
  const reason: DurableAutoSwitchReason = currentEval.excluded === 'cooling_down'
    ? 'current_cooling_down'
    : currentEval.excluded === 'quota_near_limit'
      ? 'current_quota_near_limit'
      : 'current_quota_exhausted';

  return {
    action: 'switch',
    provider: currentProvider,
    model: chosen.model,
    effort: chosen.effort,
    level: chosen.level,
    presetSource: chosen.presetSource,
    verified: chosen.verified,
    reason,
    pool: chosen.poolId,
    policyVersion: DURABLE_AUTO_POLICY_VERSION,
    evaluations,
  };
}

export interface ResolveDurableWakeRequest {
  agentId: string;
  projectPath: string;
  config: DurableAgentConfig;
  currentProvider: OrchestratorId | null;
  /** Live running model (or explicit wake model override) on `currentProvider`; `null` explicitly means unknown/default without falling back to saved `config.model`. */
  runningModel?: string | null;
  now?: number;
}

/**
 * Resolve which provider a durable agent should use on a fresh-session wake.
 * Short-circuits with zero probes if Auto is off, paused, or disabled by project override.
 * Never throws; falls back to `stay` on unexpected errors.
 */
export async function resolveDurableAgentWakeProvider(
  request: ResolveDurableWakeRequest,
): Promise<DurableAgentAutoSelectionResult> {
  const { agentId, projectPath, config, currentProvider } = request;
  const now = request.now ?? Date.now();
  const autoConfig = normalizeDurableAgentAutoRouting(config.autoRouting);

  const stay = (reason: DurableAutoStayReason): DurableAgentAutoSelectionResult => ({
    action: 'stay',
    provider: currentProvider,
    reason,
    policyVersion: DURABLE_AUTO_POLICY_VERSION,
    evaluations: [],
  });

  if (!autoConfig || autoConfig.enabled !== true) return stay('auto_disabled');
  if (autoConfig.paused === true) return stay('paused');

  try {
    const projectDefaults = await readProjectAgentDefaults(projectPath);
    const projectAutoOff = projectDefaults?.helperAuto === 'off';
    if (projectAutoOff) {
      return selectDurableAgentProvider({
        now,
        config: autoConfig,
        projectAutoOff: true,
        currentProvider,
        candidates: [],
      });
    }

    const enabledList = getOrchestratorSettings().enabled ?? [];
    const hasExplicitOrder = Array.isArray(autoConfig.providerOrder) && autoConfig.providerOrder.length > 0;
    const providerIds: OrchestratorId[] = hasExplicitOrder
      ? [...autoConfig.providerOrder!]
      : autoCandidateProviders(getProvider);

    if (!hasExplicitOrder && currentProvider && !providerIds.includes(currentProvider)) {
      providerIds.push(currentProvider);
    }

    const access = agentAccess(config, projectPath);
    const stayModelRaw = request.runningModel !== undefined
      ? request.runningModel
      : (currentProvider === config.orchestrator ? config.model : undefined);
    const resolveStayModel = (provider: OrchestratorId): string | undefined => {
      if (provider !== currentProvider) return undefined;
      const trimmed = typeof stayModelRaw === 'string' ? stayModelRaw.trim() : '';
      if (trimmed && trimmed.toLowerCase() !== 'default') return trimmed;
      if ((stayModelRaw === undefined || trimmed.toLowerCase() === 'default')
        && providerDescriptor(provider)?.helperRouting.allowsDefaultModelPreset) {
        return peekHelperRoutingModel(provider, 'default', now).model;
      }
      return undefined;
    };

    let capturedCurrentQuota: { rawQuota: QuotaView; readNow: number } | null = null;
    const candidates: DurableAutoCandidateInput[] = await Promise.all(
      providerIds.map(async (provider): Promise<DurableAutoCandidateInput> => {
        const enabled = enabledList.length === 0 || enabledList.includes(provider);
        const policySkip = autoPolicySkip(provider, autoAllowed(provider));
        const instance = getProvider(provider as OrchestratorId);
        const isCurrent = provider === currentProvider;
        const stayModel = resolveStayModel(provider);
        const candidate = await collectAutoRoutingCandidate({
          provider, enabled, policySkip,
          availability: () => checkProviderAvailable(provider),
          inspect: () => {
            const chatEnabled = isChatEnabled();
            const preference = resolveLaunchPlan({ runtimeMode: config.runtimeMode }, {
              request: { kind: 'durable', orchestrator: provider },
              chatEnabled,
              providerRuntime: chatEnabled ? getChatRuntimeSettings() : {}, // Not read with Chat off.
              legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
            }).runtime;
            // Pass only what durable routing weighs. The id, parent and managed
            // fields would add helper ceilings and managed-lane rules it never
            // applied. The mode and Access are already resolved, so the flag and
            // legacy mode here are inert.
            const plan = resolveLaunchPlan(
              {
                orchestrator: provider,
                runtimeMode: preference.mode,
                sandbox: config.sandbox,
                approvalPolicy: config.approvalPolicy,
              },
              { request: { kind: 'durable', access }, chatEnabled: true, providerRuntime: {}, legacyPermissionMode: 'auto' },
            );
            // No driver facts above: a chat preference is judged at chat's levels
            // even when chat can't run, which is refused here as a runtime mismatch.
            const compatibleRuntime = plan.runtime.mode !== 'chat'
              || (chatEnabled && !!resolveChatDriver(provider, preference.driver));

            const permissionsSupported = instance?.getCapabilities().permissions ?? true;
            // A level the runtime would lower is not supported by it.
            const accessSupported = permissionsSupported && plan.access.effective === plan.access.requested;
            // A start refuses an invalid saved policy outright. Routing has only
            // ever checked whether the CLI can apply it, so keep that answer.
            const executionPolicySupported = plan.refusal === 'saved_execution_policy_invalid'
              ? !hasExecutionPolicy(config) || executionPolicyReason(provider, plan.runtime.mode === 'chat' ? 'chat' : 'terminal', config) === undefined
              : plan.refusal !== 'execution_policy';
            const compatibleAccess = accessSupported && executionPolicySupported;

            const coolingDown = isProviderCoolingDownNow(provider, now, stayModel ? { model: stayModel } : undefined);

            return { compatibleAccess, compatibleRuntime, coolingDown };
          },
          eligibility: (context) => context,
          resolve: async () => {
            const level = effectiveAutoLevelForProvider(autoConfig, provider);
            const resolved = await resolveAutoLevel(provider, level);
            return resolved.ok ? {
              level: resolved.level, model: resolved.model, effort: resolved.effort,
              source: resolved.source, verified: resolved.fallback !== 'model_unverified',
            } : null;
          },
          readQuota: async (preset) => {
            const routedModel = isCurrent
              ? stayModel
              : providerDescriptor(provider)?.helperRouting.allowsDefaultModelPreset && preset.model === 'default'
                ? peekHelperRoutingModel(provider, preset.model, now).model
                : preset.model;
            const quotaQueryModel = providerDescriptor(provider)?.acceptsModelFamilyAliases
              ? knownClaudeQuotaModel(provider, routedModel, now) ?? claudeQuotaModelFamily(preset.model) ?? preset.model
              : routedModel ?? (isCurrent ? undefined : preset.model);
            const rawQuota = await readProviderQuota(provider, quotaQueryModel ? { model: quotaQueryModel } : {});
            // A reading fetched during this call is stamped after `now`, which would reject it as future-dated.
            // Classify it against a time taken after the read instead.
            const readNow = Date.parse(rawQuota.asOf ?? '') > now ? Date.now() : now;
            if (isCurrent) capturedCurrentQuota = { rawQuota, readNow };
            const quota = antigravityAutoQuota(provider, rawQuota, readNow, routedModel ? { model: routedModel } : {});
            const value = quotaSnapshotForSelection(quota, quotaQueryModel ?? '');
            const poolCoolingDown = routedModel ? isProviderCoolingDownNow(provider, now, { model: routedModel }) : false;
            const weekly = value.weeklyUsedPercent;
            const incomplete = Boolean(providerDescriptor(provider)?.helperRouting.requireKnownWeeklyQuota) && (quota.state === 'unknown' || typeof weekly !== 'number' || !Number.isFinite(weekly));
            return {
              quota,
              value,
              refusalReason: poolCoolingDown ? 'cooling_down' as const : autoQuotaRefusal(quota) ?? (incomplete ? 'quota_incomplete' as const : null),
            };
          },
        });
        const { available } = candidate;
        const { compatibleAccess, compatibleRuntime } = candidate.context;
        const coolingDown = candidate.context.coolingDown || candidate.refusalReason === 'cooling_down';
        const preset = candidate.mapping;
        const quota: DurableAutoCandidateInput['quota'] = candidate.value ?? { state: 'unknown', unknownReason: 'not_read' };

        return {
          provider,
          enabled,
          available,
          ...(policySkip && { policySkip }),
          coolingDown,
          preset,
          quota,
          compatibleAccess,
          compatibleRuntime,
          lastResort: isLastResortProvider(provider),
        };
      }),
    );

    const baseDecision = selectDurableAgentProvider({
      now,
      config: autoConfig,
      projectAutoOff: false,
      currentProvider,
      candidates,
      lastSwitchAtMs: lastAutoSwitchAt.get(agentId) ?? null,
    });

    if (currentProvider) {
      const currentEval = baseDecision.evaluations.find((e) => e.provider === currentProvider);
      const currentCandidate = candidates.find((c) => c.provider === currentProvider);
      if (currentEval && currentCandidate) {
        const siblingSwitch = await resolveSameCliSiblingPoolSwitch({
          currentProvider,
          currentCandidate,
          currentEval,
          autoConfig,
          stayModel: resolveStayModel(currentProvider),
          now,
          evaluations: baseDecision.evaluations,
          capturedCurrentQuota,
        });
        if (siblingSwitch) return siblingSwitch;
      }
    }

    return baseDecision;
  } catch (err) {
    // telemetry-exempt: logged without secrets; fall back to staying on current provider.
    appLog('core:agent', 'warn', 'Durable agent Auto wake routing failed; staying on current provider', {
      meta: { agentId, error: err instanceof Error ? err.name : 'unknown' },
    });
    return stay('no_eligible_candidate');
  }
}
