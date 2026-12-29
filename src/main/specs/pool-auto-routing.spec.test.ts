import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from '../../../specs/fixtures/antigravity-routing-and-quota.json';
import {
  antigravityAutoQuota,
  BUILTIN_PRESETS,
  classifyQuota,
  poolQuota,
  quotaPools,
  type HelperRouting,
  type PlanQuotaReading,
  type QuotaView,
  type QuotaWindow,
} from '../../shared/helper-routing';
import type { DurableAgentConfig } from '../../shared/types';
import type { ModelList, OrchestratorProvider } from '../orchestrators/types';
import type { AutoLevelResolution } from '../services/helper-routing-cells';
import type { AutoOption, StartPlan } from '../services/helper-start-request';

const state = vi.hoisted(() => ({
  providers: new Map<string, OrchestratorProvider>(),
  enabled: ['antigravity-cli', 'claude-code', 'codex-cli'] as string[],
  modelList: null as ModelList | null,
  quotaReading: null as PlanQuotaReading | null,
  durableQuotas: new Map<string, QuotaView>(),
  durablePresets: new Map<string, AutoLevelResolution>(),
  chatListener: null as ((event: unknown) => void) | null,
  registrations: new Map<string, { projectPath: string; orchestrator: string; runtime?: string; model?: string | null }>(),
  runtimes: new Map<string, { isRunning(): boolean; getSessionControlEvents?: () => unknown[] }>(),
  knownAgents: new Map<string, { parentAgentId?: string }>(),
  savedConfigs: new Map<string, { orchestrator?: string; model?: string }>(),
  customPresets: {} as Record<string, Record<string, { model: string; effort: string | null }>>,
  poolCounts: new Map<string, { fixedActive: number; helperActive: number }>(),
}));

vi.mock('../orchestrators', () => ({
  getAllProviders: () => [...state.providers.values()],
  getProvider: (id: string) => state.providers.get(id),
}));

vi.mock('../services/orchestrator-settings', () => ({
  getSettings: () => ({ enabled: state.enabled }),
}));

vi.mock('../services/orchestration-settings', () => ({
  getPresets: () => state.customPresets,
  getPresetsRevision: () => 1,
  getCopilotAuto: () => true,
  getAutoBudgetRules: () => undefined,
  getHelperAutoRules: () => [],
}));

vi.mock('../services/helper-routing-settings', () => ({
  helperRoutingRevision: () => 'r1.0',
}));

vi.mock('../services/helper-model-catalog', () => ({
  peekHelperRoutingModel: () => ({ reason: 'missing_catalog' }),
}));

vi.mock('../services/model-check', () => ({
  modelListFor: async () => state.modelList,
  checkHelperModel: async () => ({ ok: true }),
  checkHelperEffort: async () => ({ ok: true }),
}));

vi.mock('../services/agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => state.registrations.get(id),
    getAllRegistrations: () => state.registrations,
  },
}));

vi.mock('../services/agent-runtime', () => ({
  getAgentRuntime: (id: string) => state.runtimes.get(id),
}));

vi.mock('../services/agent-config', () => ({
  peekCachedDurableConfig: (_p: string, id: string) => state.savedConfigs.get(id) ?? null,
}));

vi.mock('../services/app-event-sources', () => ({
  knownAgent: (id: string) => state.knownAgents.get(id),
}));

vi.mock('../services/headless-manager', () => ({
  isHeadless: () => false,
}));

vi.mock('../services/agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: unknown) => void) => {
    state.chatListener = listener;
    return () => { state.chatListener = null; };
  },
}));

vi.mock('../services/agent-settings-service', () => ({
  readProjectAgentDefaults: async () => ({}),
}));

vi.mock('../services/free-agent-settings', () => ({
  agentAccess: () => 'ask',
}));

vi.mock('../services/chat-runtime-settings', () => ({
  isChatEnabled: () => true,
  getSettings: () => ({}),
}));

vi.mock('../services/agent-runtime/chat-drivers', () => ({
  resolveChatDriver: () => ({ id: 'chat' }),
}));

vi.mock('../services/helper-routing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/helper-routing')>();
  return {
    ...actual,
    resolveAutoLevel: async (provider: string, level: string) =>
      state.durablePresets.get(`${provider}:${level}`)
      ?? { ok: false, code: 'no_valid_mapping', message: `no ${level} preset for ${provider}` },
  };
});

vi.mock('../services/quota-history', () => ({
  recordQuotaHistory: () => undefined,
  quotaHistoryV2: () => ({}),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../telemetry/feature-events', () => ({
  helperQuotaRead: () => undefined,
  helperAutoCooldown: () => undefined,
}));

vi.mock('../telemetry/helper-usage', () => ({
  recordQuotaSample: () => undefined,
}));

import { _resetDurableAgentAutoRoutingForTesting, resolveDurableAgentWakeProvider } from '../services/durable-agent-auto-routing';
import { decideAutoPlan, untriedTrials } from '../services/helper-auto-decision';
import { prepareAuto } from '../services/helper-auto-options';
import { decideAutoProvider, type AutoCandidate } from '../services/helper-auto-policy';
import { _resetHelperAutoStateForTesting, reserveAutoDecision, reservedLoadByKey } from '../services/helper-auto-state';
import {
  _resetProviderQuotaForTesting,
  isProviderCoolingDown,
  isProviderCoolingDownNow,
  readProviderQuota,
  recheckProviderQuotaCooldown,
  watchSessionQuota,
} from '../services/provider-quota';
import { exhaustedPoolText, mixedPoolSummary } from '../services/provider-quota-summary';
import * as burnForecast from '../services/quota-burn-forecast';
import { localActivePoolCounts } from '../services/quota-forecast-host';

function registerMockProvider(id: string, withQuota = true): void {
  const provider = {
    id,
    displayName: id,
    shortName: id,
    checkAvailability: async () => ({ available: true }),
    getCapabilities: () => ({
      headless: true,
      structuredOutput: false,
      hooks: false,
      sessionResume: false,
      permissions: true,
      structuredMode: false,
    }),
    ...(withQuota && {
      readPlanQuota: async (): Promise<PlanQuotaReading> => {
        if (state.quotaReading) return state.quotaReading;
        const durable = state.durableQuotas.get(id);
        if (durable?.buckets?.length) {
          return {
            kind: 'windows',
            windows: durable.buckets.map((b) => ({
              name: 'agy_bucket',
              group: b.group,
              bucket: b.bucket,
              window: b.window,
              ...(b.models && { models: b.models }),
              ...(b.usedPercent !== null && { usedPercent: b.usedPercent }),
              ...(b.resetsAt && { resetsAt: Date.parse(b.resetsAt) }),
              ...(b.limitReached && { limitReached: true }),
              asOf: Date.now(),
            })),
          };
        }
        if (durable?.weekly) {
          return {
            kind: 'windows',
            windows: [{
              name: 'week',
              ...(durable.weekly.usedPercent !== null && { usedPercent: durable.weekly.usedPercent }),
              ...(durable.weekly.resetsAt && { resetsAt: Date.parse(durable.weekly.resetsAt) }),
              ...(durable.weekly.limitReached && { limitReached: true }),
              asOf: Date.now(),
            }],
          };
        }
        return { kind: 'windows', windows: [{ name: 'week', usedPercent: 20, resetsAt: Date.now() + 86_400_000, asOf: Date.now() }] };
      },
    }),
  } as unknown as OrchestratorProvider;
  state.providers.set(id, provider);
}

function scenarioTitles(file: string): string[] {
  return Array.from(readFileSync(file, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title);
}

beforeEach(() => {
  vi.useFakeTimers();
  state.providers.clear();
  state.enabled = ['antigravity-cli', 'claude-code', 'codex-cli'];
  state.modelList = null;
  state.quotaReading = null;
  state.durableQuotas.clear();
  state.durablePresets.clear();
  state.registrations.clear();
  state.runtimes.clear();
  state.knownAgents.clear();
  state.savedConfigs.clear();
  state.customPresets = {};
  state.poolCounts.clear();
  _resetProviderQuotaForTesting();
  _resetHelperAutoStateForTesting();
  _resetDurableAgentAutoRoutingForTesting();
  untriedTrials.clear();
  burnForecast.setQuotaForecastHostBridge(undefined);
});

afterEach(() => {
  burnForecast.setQuotaForecastHostBridge(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Antigravity quota and Smart routing specs', () => {
  it('binds every Antigravity quota and Smart routing scenario to a named fixture', () => {
    expect(fixture.schemaVersion).toBe(1);
    expect([
      ...fixture.quotaIsolation,
      ...fixture.mixedNearLimit,
      ...fixture.poolCooldown,
      ...fixture.priorEpochReset,
      ...fixture.anyPoolCooldown,
    ].map((c) => c.scenario).sort()).toEqual(scenarioTitles('specs/antigravity-quota.feature').sort());

    expect([
      ...fixture.poolPreparation,
      ...fixture.poolLoadIsolation,
      ...fixture.unknownModelPoolCounts,
      ...fixture.burnProjection,
      ...fixture.durableWake,
    ].map((c) => c.scenario).sort()).toEqual(scenarioTitles('specs/antigravity-smart-selection.feature').sort());
  });

  it.each(fixture.quotaIsolation)('$scenario', ({ inputs, expected }) => {
    const raw: QuotaView = { ...classifyQuota(inputs.windows as QuotaWindow[], inputs.nowMs), source: 'cli_query' };
    const pools = quotaPools(inputs.provider, raw, inputs.nowMs);
    expect(pools.map((p) => ({
      id: p.id,
      state: p.quota.state,
      weeklyUsedPercent: p.quota.weekly?.usedPercent ?? null,
      fiveHourUsedPercent: p.quota.fiveHour?.usedPercent ?? null,
    }))).toEqual(expected.pools);
    expect(poolQuota(inputs.provider, raw, 'Gemini Models', inputs.nowMs).quota.state).toBe('known');
  });

  it.each(fixture.mixedNearLimit)('$scenario', ({ inputs, expected }) => {
    const raw: QuotaView = { ...classifyQuota(inputs.windows as QuotaWindow[], inputs.nowMs), source: 'cli_query' };
    const summary = mixedPoolSummary(inputs.provider, raw, inputs.nowMs);
    expect(summary).toBeDefined();
    const projected: QuotaView = summary!.quota;
    expect(projected.state).toBe(expected.summaryState);
    if (expected.omitsResetsAt) expect(projected.resetsAt).toBeUndefined();
    expect(summary?.exhausted.map((p) => p.id)).toEqual(expected.limitedPools);
    expect(exhaustedPoolText(summary!.exhausted)).toContain(expected.textContains);
  });

  it.each(fixture.poolCooldown)('$scenario', async ({ inputs, expected }) => {
    vi.setSystemTime(inputs.nowMs);
    registerMockProvider(inputs.provider);
    state.quotaReading = { kind: 'windows', windows: inputs.windows as QuotaWindow[] };
    await readProviderQuota(inputs.provider);

    vi.setSystemTime(inputs.nowMs + 1_000);
    const unsub = watchSessionQuota();
    try {
      state.registrations.set('agy-session', { projectPath: '/p', orchestrator: inputs.provider, model: inputs.failingModel });
      state.chatListener!({ type: 'error', agentId: 'agy-session', data: { code: 'rate_limited', message: '429 Too Many Requests' } });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      unsub();
    }

    expect(await isProviderCoolingDown(inputs.provider)).toBe(expected.providerWideCoolingDown);
    expect(isProviderCoolingDownNow(inputs.provider, Date.now(), { pool: inputs.failingPool })).toBe(expected.failingPoolCoolingDown);
    expect(isProviderCoolingDownNow(inputs.provider, Date.now(), { pool: inputs.healthyPool })).toBe(expected.healthyPoolCoolingDown);
    expect(isProviderCoolingDownNow(inputs.provider, Date.now(), { model: inputs.healthyModel })).toBe(expected.healthyPoolCoolingDown);

    if (inputs.recoveryWindows) {
      vi.setSystemTime(inputs.nowMs + 10_000);
      state.quotaReading = { kind: 'windows', windows: inputs.recoveryWindows as QuotaWindow[] };
      const rechecked = await recheckProviderQuotaCooldown(inputs.provider, { pool: inputs.failingPool });
      expect(rechecked.coolingDown).toBe(expected.recheckCoolingDown);
      expect(rechecked.clearedReason ?? null).toBe(expected.clearedReason);
    }
  });

  it.each(fixture.priorEpochReset)('$scenario', ({ inputs, expected }) => {
    const result = burnForecast.computeBurnDecomposition({
      provider: inputs.provider,
      pool: inputs.pool,
      windowKey: inputs.windowKey,
      now: inputs.nowMs,
      usedBp: inputs.usedBp,
      ceilingBp: inputs.ceilingBp,
      resetsAtMs: inputs.resetsAtMs,
      activeFixedCount: inputs.activeFixedCount,
      activeHelperCount: inputs.activeHelperCount,
      samples: inputs.samples.map((s) => ({
        at: s.at,
        usedPercent: s.usedPercent,
        resetsAt: s.resetsAt,
        activity: { fixedActive: s.fixedActive, helperActive: s.helperActive },
      })),
    });
    expect(result.confidence).toBe(expected.confidence);
    expect(result.fixedRateBpPerHr).toBe(expected.fixedRateBpPerHr);
    expect(result.totalRateBpPerHr).toBe(expected.totalRateBpPerHr);
  });

  it.each(fixture.anyPoolCooldown)('$scenario', async ({ inputs, expected }) => {
    vi.setSystemTime(inputs.nowMs);
    registerMockProvider(inputs.provider);
    state.quotaReading = { kind: 'windows', windows: inputs.windows as QuotaWindow[] };
    await readProviderQuota(inputs.provider);

    vi.setSystemTime(inputs.nowMs + 1_000);
    const unsub = watchSessionQuota();
    try {
      state.registrations.set('agy-session', { projectPath: '/p', orchestrator: inputs.provider, model: inputs.failingModel });
      state.chatListener!({ type: 'error', agentId: 'agy-session', data: { code: 'rate_limited', message: '429 Too Many Requests' } });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      unsub();
    }

    expect(isProviderCoolingDownNow(inputs.provider, Date.now())).toBe(expected.providerWideCoolingDown);
    expect(isProviderCoolingDownNow(inputs.provider, Date.now(), { anyPool: true })).toBe(expected.anyPoolCoolingDownBefore);
    expect(isProviderCoolingDownNow(inputs.provider, Date.now(), { pool: inputs.healthyPool })).toBe(expected.healthyPoolCoolingDown);

    vi.setSystemTime(inputs.nowMs + 10_000);
    state.quotaReading = { kind: 'windows', windows: inputs.recoveryWindows as QuotaWindow[] };
    await recheckProviderQuotaCooldown(inputs.provider, { pool: inputs.failingPool });
    expect(isProviderCoolingDownNow(inputs.provider, Date.now(), { anyPool: true })).toBe(expected.anyPoolCoolingDownAfterClear);
  });

  it.each(fixture.poolPreparation)('$scenario', async ({ inputs, expected }) => {
    vi.setSystemTime(inputs.nowMs);
    registerMockProvider('antigravity-cli');
    state.enabled = ['antigravity-cli'];
    if (inputs.presetModel && inputs.presetModel !== 'default') {
      state.customPresets = { 'antigravity-cli': { medium: { model: inputs.presetModel, effort: null } } };
    }
    state.quotaReading = {
      kind: 'windows',
      windows: inputs.buckets.map((b) => ({
        name: 'agy_bucket',
        group: b.group,
        bucket: b.bucket,
        window: b.window,
        models: b.models,
        usedPercent: b.usedPercent,
        resetsAt: Date.parse(b.resetsAt),
        ...(b.limitReached && { limitReached: true }),
        asOf: inputs.nowMs,
      })),
    };
    state.modelList = inputs.hasLiveModelList
      ? { source: 'live', via: 'handshake', fetchedAt: inputs.nowMs, models: inputs.models }
      : null;

    if (inputs.coolingPool) {
      await readProviderQuota('antigravity-cli');
      vi.setSystemTime(inputs.nowMs + 1_000);
      const unsub = watchSessionQuota();
      try {
        state.registrations.set('agy-cool', { projectPath: '/p', orchestrator: 'antigravity-cli', model: 'claude-sonnet-4-6' });
        state.chatListener!({ type: 'error', agentId: 'agy-cool', data: { code: 'rate_limited', message: '429 Too Many Requests' } });
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        unsub();
      }
    }

    const prepared = await prepareAuto({ difficulty: 'medium', projectPath: '/proj' });
    expect(prepared.ok).toBe(expected.ok);
    if (!expected.ok) {
      if (prepared.ok === true) throw new Error('expected refusal');
      expect(prepared.decision?.candidates).toEqual(expect.arrayContaining(
        expected.skippedPools.map((s) => expect.objectContaining({ provider: 'antigravity-cli', pool: s.pool, excluded: s.code })),
      ));
      return;
    }
    if (!prepared.ok || !prepared.plan?.pendingAuto) throw new Error('expected pendingAuto');
    expect(prepared.plan.pendingAuto.options.map((o) => o.pool).filter(Boolean)).toEqual(expected.preparedPools);
    expect((prepared.plan.pendingAuto.poolSkips ?? []).map(({ pool, code }) => ({ pool, code }))).toEqual(expected.skippedPools);

    const decided = decideAutoPlan(prepared.plan, {}, Date.now());
    expect(decided.ok).toBe(true);
    if (!decided.ok || !decided.plan) throw new Error('expected chosen plan');
    expect(decided.plan.routing.pool ?? null).toBe(expected.chosenPool);
    expect(decided.plan.model ?? null).toBe(expected.chosenModel);
  });

  it.each(fixture.poolLoadIsolation)('$scenario', async ({ inputs, expected }) => {
    vi.setSystemTime(inputs.nowMs);
    registerMockProvider('antigravity-cli');
    registerMockProvider('codex-cli');
    state.enabled = ['antigravity-cli', 'codex-cli'];
    const asOf = new Date(inputs.nowMs).toISOString();
    const agyQuota: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: inputs.weeklyUsedPercent, resetsAt: inputs.resetsAt },
        { group: 'Claude and GPT models', bucket: 'Weekly limit', window: 'weekly', usedPercent: inputs.weeklyUsedPercent, resetsAt: inputs.resetsAt },
      ],
    };
    const codexQuota: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf,
      weekly: { usedPercent: inputs.weeklyUsedPercent, resetsAt: inputs.resetsAt },
    };
    state.durableQuotas.set('antigravity-cli', agyQuota);
    state.durableQuotas.set('codex-cli', codexQuota);
    await readProviderQuota('antigravity-cli');
    await readProviderQuota('codex-cli');

    for (let i = 0; i < inputs.partnerReservedHelpers; i++) {
      reserveAutoDecision(`partner-${i}`, { provider: 'antigravity-cli', key: 'antigravity-cli:pool:Claude and GPT models' }, inputs.nowMs);
    }
    expect(reservedLoadByKey({ live: new Set(), notRunning: new Set() })).toEqual({
      'antigravity-cli:pool:Claude and GPT models': inputs.partnerReservedHelpers,
    });

    burnForecast.setQuotaForecastHostBridge({
      readCachedPeerForecastsForProvider: () => [],
      localActivePoolCounts: (provider, pool) => {
        if (provider === 'antigravity-cli' && pool === 'Claude and GPT models') {
          return { fixedActive: 0, helperActive: inputs.partnerLiveHelpers };
        }
        return { fixedActive: 0, helperActive: inputs.geminiLiveHelpers };
      },
    });
    const burnSpy = vi.spyOn(burnForecast, 'computeBurnDecomposition');

    const geminiOpt: AutoOption = {
      provider: 'antigravity-cli',
      pool: 'Gemini Models',
      key: 'antigravity-cli:pool:Gemini Models',
      configuredCell: BUILTIN_PRESETS['antigravity-cli'].medium,
      cell: { cell: { model: 'gemini-3-pro', effort: null }, source: 'auto', fallback: 'none' },
      quota: antigravityAutoQuota('antigravity-cli', agyQuota, inputs.nowMs, { group: 'Gemini Models' }),
    };
    const partnerOpt: AutoOption = {
      provider: 'antigravity-cli',
      pool: 'Claude and GPT models',
      key: 'antigravity-cli:pool:Claude and GPT models',
      configuredCell: BUILTIN_PRESETS['antigravity-cli'].medium,
      cell: { cell: { model: 'claude-sonnet-4-6', effort: null }, source: 'auto', fallback: 'none' },
      quota: antigravityAutoQuota('antigravity-cli', agyQuota, inputs.nowMs, { group: 'Claude and GPT models' }),
    };
    const codexOpt: AutoOption = {
      provider: 'codex-cli',
      key: 'codex-cli:default',
      configuredCell: BUILTIN_PRESETS['codex-cli'].medium,
      cell: { cell: BUILTIN_PRESETS['codex-cli'].medium, source: 'builtin_mapping', fallback: 'none' },
      quota: codexQuota,
    };
    const plan: StartPlan = {
      routing: {} as HelperRouting,
      pendingAuto: { difficulty: 'medium', options: [geminiOpt, partnerOpt, codexOpt], skipped: {} },
    };

    const result = decideAutoPlan(plan, {
      'antigravity-cli': { live: inputs.partnerLiveHelpers, reserved: inputs.partnerReservedHelpers },
      'codex-cli': { live: inputs.codexLiveHelpers, reserved: 0 },
    }, inputs.nowMs);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan) throw new Error('expected chosen plan');
    expect(result.plan.provider).toBe(expected.provider);
    expect(result.plan.routing.pool).toBe(expected.pool);
    expect(result.plan.routing.reason).toBe(expected.reason);
    expect(burnSpy).toHaveBeenCalledWith(expect.objectContaining({
      pool: 'Gemini Models',
      activeHelperCount: expected.geminiActiveHelperCount,
    }));
  });

  it.each(fixture.unknownModelPoolCounts)('$scenario', ({ inputs, expected }) => {
    const agyQuota: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(inputs.nowMs).toISOString(),
      buckets: inputs.buckets,
    };
    for (const agent of inputs.agents) {
      state.registrations.set(agent.id, {
        projectPath: '/proj',
        orchestrator: inputs.provider,
        runtime: agent.runtime,
        model: agent.registeredModel,
      });
      state.runtimes.set(agent.id, { isRunning: () => true });
      if (agent.isHelper) state.knownAgents.set(agent.id, { parentAgentId: 'orch-1' });
      if (agent.savedModel) state.savedConfigs.set(agent.id, { orchestrator: inputs.provider, model: agent.savedModel });
    }
    expect(localActivePoolCounts(inputs.provider, 'Gemini Models', agyQuota)).toEqual({
      fixedActive: expected.geminiFixedActive,
      helperActive: expected.geminiHelperActive,
    });
    expect(localActivePoolCounts(inputs.provider, 'Claude and GPT models', agyQuota)).toEqual({
      fixedActive: expected.partnerFixedActive,
      helperActive: expected.partnerHelperActive,
    });
  });

  it.each(fixture.burnProjection)('$scenario', ({ inputs, expected }) => {
    const resetMs = inputs.nowMs + inputs.hoursLeft * 3_600_000;
    const candidates: AutoCandidate[] = [
      {
        provider: 'antigravity-cli',
        key: 'antigravity-cli:pool:Gemini Models',
        verified: true,
        load: 0,
        quotaState: 'known',
        weekly: { usedPercent: inputs.geminiUsedPercent, resetsAtMs: resetMs },
        budgetQuota: {
          complete: true,
          asOfMs: inputs.nowMs,
          windows: [{ name: 'weekly', usedBp: inputs.geminiUsedPercent * 100, resetsAtMs: resetMs }],
        },
        burnForecast: {
          pool: 'Gemini Models',
          confidence: 'qualified',
          effectiveUsedBp: inputs.geminiUsedPercent * 100,
          activeFixedCount: 1,
          localFixedRateBpPerHr: inputs.geminiFixedRateBpPerHr,
          localHelperRateBpPerHr: 0,
          localResidualRateBpPerHr: null,
          localTotalRateBpPerHr: inputs.geminiTotalRateBpPerHr,
          combinedFixedRateBpPerHr: inputs.geminiFixedRateBpPerHr,
          combinedTotalRateBpPerHr: inputs.geminiTotalRateBpPerHr,
          combinedActiveHelperLoad: 0,
          peerCoverage: 'local_only',
          matchedPeerCount: 0,
        },
      },
      {
        provider: 'codex-cli',
        key: 'codex-cli:default',
        verified: true,
        load: 0,
        quotaState: 'known',
        weekly: { usedPercent: inputs.codexUsedPercent, resetsAtMs: resetMs },
        budgetQuota: {
          complete: true,
          asOfMs: inputs.nowMs,
          windows: [{ name: 'weekly', usedBp: inputs.codexUsedPercent * 100, resetsAtMs: resetMs }],
        },
        burnForecast: {
          pool: 'default',
          confidence: 'qualified',
          effectiveUsedBp: inputs.codexUsedPercent * 100,
          activeFixedCount: 0,
          localFixedRateBpPerHr: 0,
          localHelperRateBpPerHr: inputs.codexTotalRateBpPerHr,
          localResidualRateBpPerHr: null,
          localTotalRateBpPerHr: inputs.codexTotalRateBpPerHr,
          combinedFixedRateBpPerHr: 0,
          combinedTotalRateBpPerHr: inputs.codexTotalRateBpPerHr,
          combinedActiveHelperLoad: 0,
          peerCoverage: 'local_only',
          matchedPeerCount: 0,
        },
      },
    ];
    const decision = decideAutoProvider({
      now: inputs.nowMs,
      candidates,
      cursors: {},
      options: {
        usePacing: true,
        budget: {
          mode: 'reset_aware',
          reserves: {
            'claude-code': inputs.reservePercent,
            'codex-cli': inputs.reservePercent,
            'antigravity-cli': inputs.reservePercent,
          },
        },
      },
    });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.provider).toBe(expected.provider);
    expect(decision.key).toBe(expected.key);
    const geminiEval = decision.evaluations.find((e) => e.key === expected.key);
    expect(Boolean(geminiEval?.burnPacing?.demotedNoSteerableHeadroom)).toBe(expected.demotedNoSteerableHeadroom);
    expect(geminiEval?.burnPacing?.steerableHeadroomBp).toBeGreaterThanOrEqual(expected.minSteerableHeadroomBp);
  });

  it.each(fixture.durableWake)('$scenario', async ({ inputs, expected }) => {
    vi.setSystemTime(inputs.nowMs);
    registerMockProvider('claude-code');
    registerMockProvider('codex-cli');
    registerMockProvider('antigravity-cli');
    state.enabled = ['claude-code', 'codex-cli', 'antigravity-cli'];
    const futureIso = new Date(inputs.nowMs + 86_400_000).toISOString();
    const asOfIso = new Date(inputs.nowMs).toISOString();
    state.durablePresets.set('claude-code:hard', {
      ok: true,
      provider: 'claude-code',
      level: 'hard',
      model: 'opus',
      effort: 'high',
      source: 'builtin_mapping',
      fallback: 'none',
    });
    state.durablePresets.set('codex-cli:hard', {
      ok: true,
      provider: 'codex-cli',
      level: 'hard',
      model: 'gpt-6.1-sol',
      effort: 'high',
      source: 'builtin_mapping',
      fallback: 'none',
    });
    state.durablePresets.set('antigravity-cli:hard', {
      ok: true,
      provider: 'antigravity-cli',
      level: 'hard',
      model: inputs.antigravityModel,
      effort: null,
      source: 'custom_mapping',
      fallback: 'none',
    });
    state.durableQuotas.set('claude-code', inputs.claudeCodeExhausted
      ? {
        state: 'exhausted',
        source: 'cli_query',
        asOf: asOfIso,
        weekly: { usedPercent: 100, resetsAt: futureIso, limitReached: true },
      }
      : {
        state: 'known',
        source: 'cli_query',
        asOf: asOfIso,
        weekly: { usedPercent: 20, resetsAt: futureIso },
      });
    state.durableQuotas.set('codex-cli', {
      state: 'known',
      source: 'cli_query',
      asOf: asOfIso,
      weekly: { usedPercent: inputs.codexUsedPercent, resetsAt: futureIso },
    });
    state.durableQuotas.set('antigravity-cli', {
      state: 'exhausted',
      source: 'cli_query',
      asOf: asOfIso,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: inputs.geminiUsedPercent, resetsAt: futureIso, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly limit', window: 'weekly', usedPercent: inputs.partnerUsedPercent, resetsAt: futureIso, limitReached: inputs.partnerUsedPercent >= 100, models: ['claude-sonnet-4-6'] },
      ],
    });

    if (inputs.coolingModel) {
      await readProviderQuota('antigravity-cli');
      vi.setSystemTime(inputs.nowMs + 1_000);
      const unsub = watchSessionQuota();
      try {
        state.registrations.set('agy-cool-wake', { projectPath: '/proj', orchestrator: 'antigravity-cli', model: inputs.coolingModel });
        state.chatListener!({ type: 'error', agentId: 'agy-cool-wake', data: { code: 'rate_limited', message: '429 Too Many Requests' } });
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        unsub();
      }
    }

    const config: DurableAgentConfig = {
      id: 'durable-1',
      name: 'Lead',
      color: 'indigo',
      createdAt: asOfIso,
      orchestrator: inputs.savedProvider as 'claude-code' | 'antigravity-cli',
      model: inputs.savedModel,
      access: 'ask',
      autoRouting: { enabled: true, providerOrder: inputs.providerOrder as ('claude-code' | 'codex-cli' | 'antigravity-cli')[], level: 'hard' },
    };
    const res = await resolveDurableAgentWakeProvider({
      agentId: 'durable-1',
      projectPath: '/proj',
      config,
      currentProvider: inputs.currentProvider as 'claude-code' | 'antigravity-cli',
      ...(inputs.runningModel !== null && { runningModel: inputs.runningModel }),
      now: Date.now(),
    });
    expect(res).toMatchObject({
      action: expected.action,
      provider: expected.provider,
      reason: expected.reason,
      ...(expected.model !== null && { model: expected.model }),
    });
  });
});
