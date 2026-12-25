/** The presets and Smart routing settings as a page shows them, and the revision that moves when they change. */
import {
  antigravityAutoQuota, AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, type AutoLevel, BUILTIN_PRESETS, HELPER_ROUTING_LABELS, type HelperAutoView,
  type HelperRoutingSettings, isAutoBoundLevel, isAutoCandidateProvider, isPresetProvider, PRESET_PROVIDERS, type PresetCellView, type PresetChoice,
  type PresetProvider, type ProviderRoutingView, quotaPools,
} from '../../shared/helper-routing';
import { decideControllerHelperAuto, decideHelperAuto, type ResolvedOrchestrationPolicy } from '../../shared/orchestration-policy';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { DurableAgentConfig } from '../../shared/types';
import { getAllProviders, getProvider, type OrchestratorId } from '../orchestrators';
import { listenerSet } from '../util/listener-set';
import { readProjectAgentDefaults } from './agent-settings-service';
import { checkCell, errorType, leavesModelToCli, resolveCell } from './helper-routing-cells';
import { appLog } from './log-service';
import { modelListFor } from './model-check';
import * as orchestrationSettings from './orchestration-settings';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { providerAvailabilityForDisplay } from './provider-availability-display';
import { forceProviderQuota, readProviderQuota } from './provider-quota';
import { mixedPoolSummary } from './provider-quota-summary';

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
  if (dispatcher && !dispatcherController) {
    // The Dispatcher chat doesn't start helpers, and nothing here is its to change.
    return { effective: false, source: 'dispatcher_locked', reason: 'dispatcher_locked', scopes: { app: { value: app, editable: false }, agent: { value: null, editable: false } } };
  }
  const projectOff = projectPath ? (await readProjectAgentDefaults(projectPath)).helperAuto === 'off' : false;
  const appAndProject = {
    app: { value: app, editable: true },
    ...(projectPath && { project: { value: projectOff ? 'off' as const : null, choices: ['off', null] as ['off', null], editable: true } }),
  };
  if (dispatcherController) {
    return { ...decideControllerHelperAuto({ app, projectOff }), scopes: { ...appAndProject, agent: { value: null, editable: false } } };
  }
  const policy = agent?.policy;
  // Its own switch, MCP or not. A saved value comes back with MCP, and clearing or turning it off still works without.
  const stored = agent?.config.orchestration?.autoHelpers ?? null;
  return {
    ...decideHelperAuto({ app, projectOff, ...(policy && { policy }) }),
    scopes: {
      ...appAndProject,
      ...(agent && {
        // Personas were retired (#2901): always null, kept for clients that read it.
        persona: { value: null, editable: false as const },
        agent: { value: stored, editable: true },
      }),
    },
  };
}

/** Moves when a cell's state changes without a write. In memory: a restart is a new revision anyway. */
let stateEpoch = 0;
let lastStateSignature: string | null = null;

const listeners = listenerSet<[revision: string]>((err) => {
  appLog('core:mcp', 'warn', 'A helper routing listener failed', { meta: { error: errorType(err) } });
});

export const onHelperRoutingChanged = listeners.on;

let lastEmitted: string | null = null;

export function emitChanged(): void {
  const revision = helperRoutingRevision();
  if (revision === lastEmitted) return;
  lastEmitted = revision;
  listeners.emit(revision);
}

/** For the snapshot: a saved value or a cell's state changed since a client last looked. Reads nothing from a CLI. */
export function helperRoutingRevision(): string {
  return `r${orchestrationSettings.getPresetsRevision()}.${stateEpoch}`;
}

/** The saved part of a revision. A stale write is about saved values, not a list that changed. */
export function savedPartOf(revision: string): number | null {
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

/** For testing. */
export function resetHelperRoutingRevisionForTesting(): void {
  stateEpoch = 0;
  lastStateSignature = null;
  lastEmitted = null;
  listeners.clear();
}
