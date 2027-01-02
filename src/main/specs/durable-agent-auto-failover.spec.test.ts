import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from '../../../specs/fixtures/durable-agent-auto-failover.json';
import {
  evaluateAutoFailoverSafePoint,
  selectDurableAgentProvider,
} from '../../shared/agent-auto-routing';
import type { ChatEvent, PreservedQueuedMessage, RuntimePendingSnapshot } from '../../shared/chat';
import type { PlanQuotaReading, QuotaView } from '../../shared/helper-routing';
import type { DurableAgentConfig } from '../../shared/types';
import type { ModelList, OrchestratorProvider } from '../orchestrators/types';
import type { AutoLevelResolution } from '../services/helper-routing-cells';

const state = vi.hoisted(() => ({
  userDataDir: '',
  nowMs: 1798480800000,
  providers: new Map<string, OrchestratorProvider>(),
  enabled: ['antigravity-cli', 'claude-code', 'codex-cli'] as string[],
  modelList: null as ModelList | null,
  durableQuotas: new Map<string, QuotaView>(),
  durablePresets: new Map<string, AutoLevelResolution>(),
  chatListeners: new Set<(event: ChatEvent) => void>(),
  runtimes: new Map<string, object>(),
  registrations: new Map<string, { projectPath: string; cwd: string; orchestrator: string; runtime: 'chat' | 'pty'; model?: string | null }>(),
  configs: new Map<string, DurableAgentConfig>(),
  runtimeState: 'idle' as string,
  pendingSnapshot: {
    pendingPermissionIds: [] as string[],
    pendingQuestionIds: [] as string[],
    queuedMessages: [] as PreservedQueuedMessage[],
    hasActiveTurn: false,
    inFlightToolCount: 0,
  } as RuntimePendingSnapshot,
  spawnBehavior: 'succeed' as 'succeed' | 'throw',
  spawnCalls: [] as Array<Record<string, unknown>>,
  killCalls: [] as Array<unknown[]>,
  notices: new Map<string, Array<{ level: string; code: string; message: string }>>(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? state.userDataDir : os.tmpdir()),
  },
}));

vi.mock('../orchestrators', () => ({
  getAllProviders: () => [...state.providers.values()],
  getProvider: (id: string) => state.providers.get(id),
}));

vi.mock('../services/orchestrator-settings', () => ({
  getSettings: () => ({ enabled: state.enabled }),
}));

vi.mock('../services/orchestration-settings', () => ({
  getCopilotAuto: () => true,
}));

vi.mock('../services/helper-model-catalog', () => ({
  peekHelperRoutingModel: () => ({ reason: 'missing_catalog' }),
}));

vi.mock('../services/model-check', () => ({
  modelListFor: async () => state.modelList,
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

vi.mock('../services/agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => state.registrations.get(id),
    getAllRegistrations: () => [...state.registrations.entries()],
  },
}));

vi.mock('../services/agent-runtime', () => ({
  getAgentRuntime: (id: string) => {
    const reg = state.registrations.get(id);
    if (!reg) return undefined;
    const previous = state.runtimes.get(id);
    if (previous) return previous;
    const runtime = {
      kind: reg.runtime,
      agentId: id,
      isRunning: () => true,
      getState: () => state.runtimeState,
      getSessionId: () => 'chat_sess_spec_1',
      getSessionControlEvents: () => [],
      getPendingSnapshot: () => ({ ...state.pendingSnapshot }),
      freezeQueueForStop: () => ({
        retainsQueue: () => true,
        snapshot: () => ({ ...state.pendingSnapshot }),
        release: () => undefined,
      }),
    };
    state.runtimes.set(id, runtime);
    return runtime;
  },
}));

vi.mock('../services/agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: ChatEvent) => void) => {
    state.chatListeners.add(listener);
    return () => { state.chatListeners.delete(listener); };
  },
}));

vi.mock('../services/agent-config', () => ({
  flushAgentConfig: async () => undefined,
  getDurableConfig: async (_projectPath: string, agentId: string) => state.configs.get(agentId) ?? null,
  peekCachedDurableConfig: (_projectPath: string, agentId: string) => state.configs.get(agentId) ?? null,
  updateDurableConfig: async (_projectPath: string, agentId: string, patch: Partial<DurableAgentConfig>) => {
    const existing = state.configs.get(agentId);
    if (existing) state.configs.set(agentId, { ...existing, ...patch });
  },
}));

vi.mock('../services/agent-system', () => ({
  killAgent: async (...args: unknown[]) => { state.killCalls.push(args); },
  waitForAgentStopped: async () => true,
  spawnAgent: async (params: Record<string, unknown>) => {
    state.spawnCalls.push(params);
    if (state.spawnBehavior === 'throw') throw new Error('replacement session failed to start');
    const onOutcome = params.onOutcome as ((outcome: { runtime: string; resumed: boolean }) => void) | undefined;
    onOutcome?.({ runtime: 'chat', resumed: false });
  },
}));

vi.mock('../services/agent-runtime/stale-session', () => ({
  noteNextStartNotice: (agentId: string, notice: { level: string; code: string; message: string }) => {
    const list = state.notices.get(agentId) ?? [];
    list.push(notice);
    state.notices.set(agentId, list);
  },
  takeNextStartNotices: (agentId: string) => {
    const list = state.notices.get(agentId) ?? [];
    state.notices.set(agentId, []);
    return list;
  },
}));

vi.mock('../services/dispatcher/dispatcher-paths', () => ({
  isDispatcherPath: (p: string) => p.includes('dispatcher'),
}));

vi.mock('../services/dispatcher/dispatcher-service', () => ({
  isDispatcherIdentityAgentId: (id: string) => id === 'dispatcher',
}));

vi.mock('../services/quota-history', () => ({
  recordQuotaHistory: () => undefined,
  quotaHistoryV2: () => ({}),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../telemetry/feature-events', () => ({
  durableAgentAutoSwitched: () => undefined,
  helperQuotaRead: () => undefined,
  helperAutoCooldown: () => undefined,
}));

vi.mock('../telemetry/helper-usage', () => ({
  recordQuotaSample: () => undefined,
}));

import {
  _resetDurableAgentAutoFailoverForTesting,
  _waitForDurableAgentAutoFailoverIdleForTesting,
  startDurableAgentAutoFailover,
  stopDurableAgentAutoFailover,
} from '../services/durable-agent-auto-failover';
import {
  _resetDurableAgentAutoRoutingForTesting,
  noteDurableAgentAutoSwitch,
  resolveDurableAgentWakeProvider,
} from '../services/durable-agent-auto-routing';
import {
  _resetProviderQuotaForTesting,
  isProviderCoolingDownNow,
  readProviderQuota,
  watchSessionQuota,
} from '../services/provider-quota';
import {
  readPreservedQueue,
} from '../services/provider-move-bootstrap';

function registerMockProvider(id: string): void {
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
    readPlanQuota: async (): Promise<PlanQuotaReading> => {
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
            asOf: state.nowMs,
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
            asOf: state.nowMs,
          }],
        };
      }
      return { kind: 'windows', windows: [{ name: 'week', usedPercent: 20, resetsAt: state.nowMs + 86_400_000, asOf: state.nowMs }] };
    },
  } as unknown as OrchestratorProvider;
  state.providers.set(id, provider);
}

function scenarioTitles(file: string): string[] {
  return Array.from(readFileSync(file, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  state.userDataDir = mkdtempSync(path.join(os.tmpdir(), 'clubhouse-failover-spec-'));
  state.nowMs = 1798480800000;
  vi.setSystemTime(state.nowMs);
  state.providers.clear();
  state.enabled = ['antigravity-cli', 'claude-code', 'codex-cli'];
  state.modelList = null;
  state.durableQuotas.clear();
  state.durablePresets.clear();
  state.chatListeners.clear();
  state.runtimes.clear();
  state.registrations.clear();
  state.configs.clear();
  state.runtimeState = 'idle';
  state.pendingSnapshot = {
    pendingPermissionIds: [],
    pendingQuestionIds: [],
    queuedMessages: [],
    hasActiveTurn: false,
    inFlightToolCount: 0,
  };
  state.spawnBehavior = 'succeed';
  state.spawnCalls = [];
  state.killCalls = [];
  state.notices.clear();
  _resetProviderQuotaForTesting();
  _resetDurableAgentAutoRoutingForTesting();
  _resetDurableAgentAutoFailoverForTesting();

  registerMockProvider('claude-code');
  registerMockProvider('codex-cli');
  registerMockProvider('antigravity-cli');
  state.durablePresets.set('claude-code:hard', {
    ok: true, provider: 'claude-code', level: 'hard', model: 'opus', effort: 'high', source: 'builtin_mapping', fallback: 'none',
  });
  state.durablePresets.set('codex-cli:hard', {
    ok: true, provider: 'codex-cli', level: 'hard', model: 'gpt-6.1-sol', effort: 'high', source: 'builtin_mapping', fallback: 'none',
  });
  state.durablePresets.set('antigravity-cli:hard', {
    ok: true, provider: 'antigravity-cli', level: 'hard', model: 'default', effort: null, source: 'builtin_mapping', fallback: 'none',
  });
});

// Windows CI temp-dir atomic writes for preserved queues can exceed Vitest's 1 s waitFor default (#6972).
const FAILOVER_WAIT_OPTS = { timeout: 5_000 };

afterEach(async () => {
  stopDurableAgentAutoFailover();
  await _waitForDurableAgentAutoFailoverIdleForTesting();
  _resetDurableAgentAutoFailoverForTesting();
  _resetDurableAgentAutoRoutingForTesting();
  _resetProviderQuotaForTesting();
  vi.useRealTimers();
  if (state.userDataDir) {
    rmSync(state.userDataDir, { recursive: true, force: true });
    state.userDataDir = '';
  }
  vi.restoreAllMocks();
});

describe('Durable agent automatic failover specs (#4766)', () => {
  it('binds every durable Auto failover scenario 1:1 to a named fixture', () => {
    expect(fixture.schemaVersion).toBe(1);
    const fixtureTitles = [
      ...fixture.safePointDeferral,
      ...fixture.preservedQueueAndBootstrap,
      ...fixture.postStopFailureRecovery,
      ...fixture.sameProviderSiblingPool,
      ...fixture.crossProviderFallback,
      ...fixture.cooldownAndAntiPingPong,
    ].map((c) => c.scenario);
    const featureTitles = scenarioTitles('specs/durable-agent-auto-failover.feature');
    expect(new Set(fixtureTitles).size).toBe(fixtureTitles.length);
    expect([...fixtureTitles].sort()).toEqual([...featureTitles].sort());
  });

  it.each(fixture.safePointDeferral)('$scenario', async ({ inputs, expected }) => {
    state.nowMs = inputs.nowMs;
    vi.setSystemTime(inputs.nowMs);
    const asOfIso = new Date(inputs.nowMs).toISOString();
    const futureIso = new Date(inputs.nowMs + 86_400_000).toISOString();

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'pty',
      runtimeState: 'idle',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
      atTurnBoundary: true,
    })).toEqual({ safe: false, reason: expected.terminalUnsafeReason });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'waiting_permission',
      pendingPermissionsCount: inputs.pendingPermissionIds.length,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
      stalledOnQuota: true,
    })).toEqual({ safe: false, reason: expected.approvalUnsafeReason });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'working',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: true,
      inFlightToolsCount: 0,
    })).toEqual({ safe: false, reason: expected.activeTurnUnsafeReason });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'idle',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
      atTurnBoundary: true,
    })).toEqual({ safe: true, safePoint: expected.turnBoundarySafePoint });

    state.durableQuotas.set('claude-code', {
      state: 'exhausted', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: 100, resetsAt: futureIso, limitReached: true },
    });
    state.durableQuotas.set('codex-cli', {
      state: 'known', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: 15, resetsAt: futureIso },
    });

    state.registrations.set('chat-agent', {
      projectPath: '/proj', cwd: '/proj/wt', orchestrator: inputs.fromProvider, runtime: 'chat', model: 'opus',
    });
    state.registrations.set('pty-agent', {
      projectPath: '/proj', cwd: '/proj/wt-pty', orchestrator: inputs.fromProvider, runtime: 'pty', model: 'opus',
    });
    const baseCfg: DurableAgentConfig = {
      id: 'chat-agent', name: 'Chat', color: 'indigo', createdAt: asOfIso,
      orchestrator: inputs.fromProvider as 'claude-code', model: 'opus', access: 'ask',
      autoRouting: { enabled: true, providerOrder: inputs.providerOrder as ('claude-code' | 'codex-cli')[], level: 'hard' },
    };
    state.configs.set('chat-agent', baseCfg);
    state.configs.set('pty-agent', { ...baseCfg, id: 'pty-agent', name: 'Terminal' });

    state.runtimeState = 'waiting_permission';
    state.pendingSnapshot = {
      pendingPermissionIds: [...inputs.pendingPermissionIds],
      pendingQuestionIds: [],
      queuedMessages: [],
      hasActiveTurn: false,
      inFlightToolCount: 0,
    };

    const stopWatch = watchSessionQuota();
    const stopFailover = startDurableAgentAutoFailover({ now: () => state.nowMs });
    try {
      await readProviderQuota('claude-code');
      await Promise.resolve();
      expect(state.killCalls).toHaveLength(0);
      expect(state.spawnCalls).toHaveLength(0);

      // Approval settles and turn finishes cleanly
      state.runtimeState = 'idle';
      state.pendingSnapshot = {
        pendingPermissionIds: [],
        pendingQuestionIds: [],
        queuedMessages: [],
        hasActiveTurn: false,
        inFlightToolCount: 0,
      };
      for (const l of state.chatListeners) {
        l({ type: 'turn_ended', agentId: 'chat-agent', sessionId: 'chat_sess_spec_1', seq: 2, ts: state.nowMs, data: { turnId: 't1', reason: 'completed' } } as unknown as ChatEvent);
      }
      await vi.waitFor(() => {
        expect(state.configs.get('chat-agent')?.lastAutoSwitch).toBeDefined();
      }, FAILOVER_WAIT_OPTS);

      expect(state.killCalls).toHaveLength(1);
      expect(state.killCalls[0][0]).toBe('chat-agent');
      expect(state.spawnCalls).toHaveLength(1);
      expect(state.spawnCalls[0]).toMatchObject({
        agentId: 'chat-agent',
        orchestrator: expected.switchedProviderAfterTurnEnd,
        model: expected.switchedModelAfterTurnEnd,
        resume: false,
        autoFailoverSwitch: true,
      });
    } finally {
      stopFailover();
      stopWatch();
    }
  });

  it.each(fixture.preservedQueueAndBootstrap)('$scenario', async ({ inputs, expected }) => {
    state.nowMs = inputs.nowMs;
    vi.setSystemTime(inputs.nowMs);
    const asOfIso = new Date(inputs.nowMs).toISOString();
    const futureIso = new Date(inputs.nowMs + 86_400_000).toISOString();

    state.durableQuotas.set('claude-code', {
      state: 'exhausted', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: 100, resetsAt: futureIso, limitReached: true },
    });
    state.durableQuotas.set('codex-cli', {
      state: 'known', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: 20, resetsAt: futureIso },
    });

    state.registrations.set(inputs.agentId, {
      projectPath: '/proj', cwd: '/proj/wt', orchestrator: inputs.savedProvider, runtime: 'chat', model: inputs.savedModel,
    });
    state.configs.set(inputs.agentId, {
      id: inputs.agentId, name: 'Lead', color: 'indigo', createdAt: asOfIso,
      orchestrator: inputs.savedProvider as 'claude-code', model: inputs.savedModel, effort: inputs.savedEffort, access: 'ask',
      autoRouting: { enabled: true, providerOrder: inputs.providerOrder as ('claude-code' | 'codex-cli')[], level: 'hard' },
    });
    state.runtimeState = 'error';
    state.pendingSnapshot = {
      pendingPermissionIds: [],
      pendingQuestionIds: [],
      queuedMessages: inputs.queuedMessages.map((q) => ({
        messageId: q.messageId,
        source: q.source as PreservedQueuedMessage['source'],
        queuedAt: inputs.nowMs,
        text: q.text,
      })),
      hasActiveTurn: true,
      inFlightToolCount: 0,
      activeModel: inputs.savedModel,
    };

    const stopWatch = watchSessionQuota();
    const stopFailover = startDurableAgentAutoFailover({ now: () => state.nowMs });
    try {
      for (const l of state.chatListeners) {
        l({ type: 'error', agentId: inputs.agentId, sessionId: 'chat_sess_spec_1', seq: 1, ts: state.nowMs, data: { code: 'rate_limited', message: '429 Too Many Requests' } } as unknown as ChatEvent);
      }
      await vi.waitFor(async () => {
        expect(state.configs.get(inputs.agentId)?.lastAutoSwitch).toBeDefined();
        expect(await readPreservedQueue(inputs.agentId)).toHaveLength(expected.remainingQueuedAfterSuccess);
      }, FAILOVER_WAIT_OPTS);

      expect(state.spawnCalls).toHaveLength(1);
      const spawned = state.spawnCalls[0];
      expect(spawned).toMatchObject({
        agentId: inputs.agentId,
        orchestrator: expected.switchedProvider,
        model: expected.switchedModel,
        resume: false,
        autoFailoverSwitch: true,
      });
      for (const msg of inputs.queuedMessages) {
        expect(String(spawned.mission ?? '')).toContain(msg.text);
      }
      expect(inputs.queuedMessages.map((q) => q.messageId)).toEqual(expected.deliveredQueuedIds);
      expect(await readPreservedQueue(inputs.agentId)).toHaveLength(expected.remainingQueuedAfterSuccess);
      const cfg = state.configs.get(inputs.agentId)!;
      expect(cfg.providerMove?.bootstrapPending).toBe(expected.bootstrapPendingAfterSuccess);
      expect(cfg.orchestrator).toBe(expected.savedProviderUnchanged);
      expect(cfg.model).toBe(expected.savedModelUnchanged);
      expect(cfg.effort).toBe(expected.savedEffortUnchanged);
    } finally {
      stopFailover();
      stopWatch();
    }
  });

  it.each(fixture.postStopFailureRecovery)('$scenario', async ({ inputs, expected }) => {
    state.nowMs = inputs.nowMs;
    vi.setSystemTime(inputs.nowMs);
    state.spawnBehavior = 'throw';
    const asOfIso = new Date(inputs.nowMs).toISOString();
    const futureIso = new Date(inputs.nowMs + 86_400_000).toISOString();

    state.durableQuotas.set('claude-code', {
      state: 'exhausted', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: 100, resetsAt: futureIso, limitReached: true },
    });
    state.durableQuotas.set('codex-cli', {
      state: 'known', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: 20, resetsAt: futureIso },
    });

    state.registrations.set(inputs.agentId, {
      projectPath: '/proj', cwd: '/proj/wt', orchestrator: inputs.savedProvider, runtime: 'chat', model: inputs.savedModel,
    });
    state.configs.set(inputs.agentId, {
      id: inputs.agentId, name: 'Lead', color: 'indigo', createdAt: asOfIso,
      orchestrator: inputs.savedProvider as 'claude-code', model: inputs.savedModel, effort: inputs.savedEffort, access: 'ask',
      autoRouting: { enabled: true, providerOrder: inputs.providerOrder as ('claude-code' | 'codex-cli')[], level: 'hard' },
    });
    state.runtimeState = 'error';
    state.pendingSnapshot = {
      pendingPermissionIds: [],
      pendingQuestionIds: [],
      queuedMessages: inputs.queuedMessages.map((q) => ({
        messageId: q.messageId,
        source: q.source as PreservedQueuedMessage['source'],
        queuedAt: inputs.nowMs,
        text: q.text,
      })),
      hasActiveTurn: true,
      inFlightToolCount: 0,
      activeModel: inputs.savedModel,
    };

    const stopWatch = watchSessionQuota();
    const stopFailover = startDurableAgentAutoFailover({ now: () => state.nowMs });
    try {
      for (const l of state.chatListeners) {
        l({ type: 'error', agentId: inputs.agentId, sessionId: 'chat_sess_spec_1', seq: 1, ts: state.nowMs, data: { code: 'rate_limited', message: '429 Too Many Requests' } } as unknown as ChatEvent);
      }
      await vi.waitFor(() => {
        const notices = state.notices.get(inputs.agentId) ?? [];
        expect(notices.some((n) => n.code === expected.warningNoticeCode && n.level === 'warn')).toBe(true);
      }, FAILOVER_WAIT_OPTS);

      expect(state.killCalls).toHaveLength(1);
      const remaining = await readPreservedQueue(inputs.agentId);
      expect(remaining).toHaveLength(expected.remainingQueuedAfterFailure);
      expect(remaining[0]?.messageId).toBe(expected.preservedMessageId);
      const cfg = state.configs.get(inputs.agentId)!;
      expect(cfg.providerMove?.bootstrapPending).toBe(expected.bootstrapPendingAfterFailure);
      expect(cfg.orchestrator).toBe(expected.savedProviderUnchanged);
      expect(cfg.model).toBe(expected.savedModelUnchanged);
      expect(cfg.effort).toBe(expected.savedEffortUnchanged);
      const notices = state.notices.get(inputs.agentId) ?? [];
      expect(notices.some((n) => n.code === expected.warningNoticeCode && n.level === 'warn')).toBe(true);
    } finally {
      stopFailover();
      stopWatch();
    }
  });

  it.each(fixture.sameProviderSiblingPool)('$scenario', async ({ inputs, expected }) => {
    state.nowMs = inputs.nowMs;
    vi.setSystemTime(inputs.nowMs);
    const asOfIso = new Date(inputs.nowMs).toISOString();
    const futureIso = new Date(inputs.nowMs + 86_400_000).toISOString();

    state.modelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: inputs.nowMs,
      models: inputs.liveModels,
    };
    state.durablePresets.set('antigravity-cli:hard', {
      ok: true, provider: 'antigravity-cli', level: 'hard', model: inputs.antigravityPresetModel, effort: null, source: 'builtin_mapping', fallback: 'none',
    });
    state.durableQuotas.set('codex-cli', {
      state: 'known', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: inputs.codexUsedPercent, resetsAt: futureIso },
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

    const cfg: DurableAgentConfig = {
      id: inputs.agentId, name: 'Lead', color: 'indigo', createdAt: asOfIso,
      orchestrator: inputs.savedProvider as 'antigravity-cli', model: inputs.savedModel, access: 'ask',
      autoRouting: { enabled: true, providerOrder: inputs.providerOrder as ('antigravity-cli' | 'codex-cli')[], level: 'hard' },
    };
    state.registrations.set(inputs.agentId, {
      projectPath: '/proj', cwd: '/proj/wt', orchestrator: inputs.savedProvider, runtime: 'chat', model: inputs.runningModel,
    });
    state.configs.set(inputs.agentId, cfg);
    state.runtimeState = 'error';
    state.pendingSnapshot = {
      pendingPermissionIds: [],
      pendingQuestionIds: [],
      queuedMessages: [],
      hasActiveTurn: true,
      inFlightToolCount: 0,
      activeModel: inputs.runningModel,
    };

    // Fresh wake check at 100% exhaustion (before rate-limit cooldown) prefers healthy sibling Gemini Models
    const wakeDecision = await resolveDurableAgentWakeProvider({
      agentId: inputs.agentId,
      projectPath: '/proj',
      config: cfg,
      currentProvider: 'antigravity-cli',
      runningModel: inputs.runningModel,
      now: inputs.nowMs,
    });
    expect(wakeDecision).toMatchObject({
      action: expected.action,
      provider: expected.provider,
      model: expected.model,
      pool: expected.pool,
      reason: expected.reason,
    });

    const stopWatch = watchSessionQuota();
    const stopFailover = startDurableAgentAutoFailover({ now: () => state.nowMs });
    try {
      for (const l of state.chatListeners) {
        l({ type: 'error', agentId: inputs.agentId, sessionId: 'chat_sess_spec_1', seq: 1, ts: state.nowMs, data: { code: 'rate_limited', message: '429 Too Many Requests' } } as unknown as ChatEvent);
      }
      await vi.waitFor(() => {
        expect(state.configs.get(inputs.agentId)?.lastAutoSwitch).toBeDefined();
      }, FAILOVER_WAIT_OPTS);

      expect(state.spawnCalls).toHaveLength(1);
      expect(state.spawnCalls[0]).toMatchObject({
        agentId: inputs.agentId,
        orchestrator: expected.provider,
        model: expected.model,
        resume: false,
        autoFailoverSwitch: true,
      });
      const updated = state.configs.get(inputs.agentId)!;
      expect(updated.providerMove?.previousModel).toBe(expected.previousModelRecorded);
      expect(updated.lastAutoSwitch?.toPool).toBe(expected.pool);
      expect(updated.lastAutoSwitch?.reason).toBe('current_cooling_down');
      expect(updated.orchestrator).toBe(expected.savedProviderUnchanged);
      expect(updated.model).toBe(expected.savedModelUnchanged);
      const notices = state.notices.get(inputs.agentId) ?? [];
      expect(notices.some((n) => n.code === 'auto_provider_switched' && /within Antigravity CLI to Gemini Models/i.test(n.message))).toBe(true);
    } finally {
      stopFailover();
      stopWatch();
    }
  });

  it.each(fixture.crossProviderFallback)('$scenario', async ({ inputs, expected }) => {
    state.nowMs = inputs.nowMs;
    vi.setSystemTime(inputs.nowMs);
    const asOfIso = new Date(inputs.nowMs).toISOString();
    const futureIso = new Date(inputs.nowMs + 86_400_000).toISOString();

    state.modelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: inputs.nowMs,
      models: inputs.liveModels,
    };
    state.durableQuotas.set('codex-cli', {
      state: 'known', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: inputs.codexUsedPercent, resetsAt: futureIso },
    });
    state.durableQuotas.set('antigravity-cli', {
      state: 'exhausted',
      source: 'cli_query',
      asOf: asOfIso,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: inputs.geminiUsedPercent, resetsAt: futureIso, limitReached: inputs.geminiUsedPercent >= 100, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly limit', window: 'weekly', usedPercent: inputs.partnerUsedPercent, resetsAt: futureIso, limitReached: inputs.partnerUsedPercent >= 100, models: ['claude-sonnet-4-6'] },
      ],
    });

    const cfg: DurableAgentConfig = {
      id: inputs.agentId, name: 'Lead', color: 'indigo', createdAt: asOfIso,
      orchestrator: inputs.savedProvider as 'antigravity-cli', model: inputs.savedModel, access: 'ask',
      autoRouting: { enabled: true, providerOrder: inputs.providerOrder as ('antigravity-cli' | 'codex-cli')[], level: 'hard' },
    };

    const decision = await resolveDurableAgentWakeProvider({
      agentId: inputs.agentId,
      projectPath: '/proj',
      config: cfg,
      currentProvider: 'antigravity-cli',
      runningModel: inputs.runningModel,
      now: inputs.nowMs,
    });
    expect(decision).toMatchObject({
      action: expected.action,
      provider: expected.provider,
      model: expected.model,
      reason: expected.reason,
    });
    expect(cfg.orchestrator).toBe(expected.savedProviderUnchanged);
    expect(cfg.model).toBe(expected.savedModelUnchanged);
  });

  it.each(fixture.cooldownAndAntiPingPong)('$scenario', async ({ inputs, expected }) => {
    state.nowMs = inputs.nowMs;
    vi.setSystemTime(inputs.nowMs);
    const asOfIso = new Date(inputs.nowMs).toISOString();
    const futureIso = new Date(inputs.nowMs + 86_400_000).toISOString();

    state.modelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: inputs.nowMs,
      models: inputs.liveModels,
    };
    state.durableQuotas.set('codex-cli', {
      state: 'known', source: 'cli_query', asOf: asOfIso, weekly: { usedPercent: inputs.codexUsedPercent, resetsAt: futureIso },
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

    await readProviderQuota('antigravity-cli');
    const stopWatch = watchSessionQuota();
    try {
      state.registrations.set('agy-gemini-cool', {
        projectPath: '/proj', cwd: '/proj/wt-cool', orchestrator: 'antigravity-cli', runtime: 'chat', model: inputs.coolingSiblingModel,
      });
      for (const l of state.chatListeners) {
        l({ type: 'error', agentId: 'agy-gemini-cool', sessionId: 'sess-cool', seq: 1, ts: inputs.nowMs, data: { code: 'rate_limited', message: '429 Too Many Requests' } } as unknown as ChatEvent);
      }
      await vi.waitFor(() => {
        expect(isProviderCoolingDownNow('antigravity-cli', state.nowMs, { pool: 'Gemini Models' })).toBe(true);
      }, FAILOVER_WAIT_OPTS);
    } finally {
      stopWatch();
    }

    const cfg: DurableAgentConfig = {
      id: inputs.agentId, name: 'Lead', color: 'indigo', createdAt: asOfIso,
      orchestrator: inputs.savedProvider as 'antigravity-cli', model: inputs.savedModel, access: 'ask',
      autoRouting: { enabled: true, providerOrder: inputs.providerOrder as ('antigravity-cli' | 'codex-cli')[], level: 'hard' },
    };

    const initial = await resolveDurableAgentWakeProvider({
      agentId: inputs.agentId,
      projectPath: '/proj',
      config: cfg,
      currentProvider: 'antigravity-cli',
      runningModel: inputs.runningModel,
      now: inputs.nowMs,
    });
    expect(initial).toMatchObject({
      action: expected.initialAction,
      provider: expected.initialProvider,
      model: expected.initialModel,
      reason: expected.initialReason,
    });

    noteDurableAgentAutoSwitch(inputs.agentId, inputs.nowMs);
    const followUp = selectDurableAgentProvider({
      now: inputs.nowMs + inputs.followUpOffsetMs,
      config: cfg.autoRouting,
      projectAutoOff: false,
      currentProvider: 'codex-cli',
      lastSwitchAtMs: inputs.nowMs,
      candidates: [
        {
          provider: 'antigravity-cli',
          enabled: true,
          available: true,
          coolingDown: false,
          preset: { level: 'hard', model: 'gemini-3-pro', effort: null, source: 'builtin_mapping', verified: true },
          quota: { state: 'known', usedPercent: inputs.followUpAlternateUsedPercent, weeklyUsedPercent: inputs.followUpAlternateUsedPercent },
        },
        {
          provider: 'codex-cli',
          enabled: true,
          available: true,
          coolingDown: false,
          preset: { level: 'hard', model: 'gpt-6.1-sol', effort: 'high', source: 'builtin_mapping', verified: true },
          quota: { state: 'low', usedPercent: inputs.followUpCurrentUsedPercent, weeklyUsedPercent: inputs.followUpCurrentUsedPercent },
        },
      ],
    });
    expect(followUp).toMatchObject({
      action: expected.followUpAction,
      provider: expected.followUpProvider,
      reason: expected.followUpReason,
    });
  });
});
