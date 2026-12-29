import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessLevelsFor, savedAccess, type AccessLevel } from '../../shared/agent-access';
import { executionPolicyReason, hasExecutionPolicy, type ExecutionPolicy } from '../../shared/execution-policy';
import type { ChatRuntimeSettings } from '../../shared/chat';
import type { DurableAgentConfig, FreeAgentPermissionMode } from '../../shared/types';
import { classifyQuota, type QuotaView } from '../../shared/helper-routing';
import { CHAT_DRIVER_PREFERENCE_CASES, RUNTIME_PREFERENCE_CASES } from './dispatcher/__fixtures__/runtime-preference-cases';
import type { AutoLevelResolution } from './helper-routing';

const M = vi.hoisted(() => ({
  projectDefaults: {} as { helperAuto?: 'off' },
  enabledProviders: ['claude-code', 'codex-cli', 'copilot-cli'] as string[],
  copilotAuto: true,
  available: new Map<string, boolean>(),
  coolingDown: new Set<string>(),
  presets: new Map<string, AutoLevelResolution>(),
  quotas: new Map<string, QuotaView>(),
  access: 'auto' as 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access',
  chatEnabled: true,
  providerRuntime: {} as ChatRuntimeSettings,
  hasChatDriver: new Map<string, boolean>(),
  permissions: true,
  modelList: null as import('../orchestrators/types').ModelList | null,
}));

vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => M.projectDefaults),
}));

vi.mock('./orchestrator-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: M.enabledProviders })),
}));

vi.mock('./orchestration-settings', () => ({
  getCopilotAuto: vi.fn(() => M.copilotAuto),
}));

vi.mock('../orchestrators', () => ({
  getProvider: vi.fn((id: string) => {
    if (!M.available.has(id)) return undefined;
    return {
      id,
      checkAvailability: vi.fn(async () => ({ available: M.available.get(id) === true })),
      getCapabilities: () => ({ permissions: M.permissions }),
    };
  }),
}));

vi.mock('./provider-quota', () => ({
  isProviderCoolingDownNow: vi.fn((id: string) => M.coolingDown.has(id)),
  readProviderQuota: vi.fn(async (id: string) => M.quotas.get(id) ?? { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null }),
}));

vi.mock('./helper-model-catalog', () => ({
  peekHelperRoutingModel: vi.fn(() => ({ reason: 'missing_catalog' })),
}));

vi.mock('./model-check', () => ({
  modelListFor: vi.fn(async () => M.modelList),
}));

vi.mock('./helper-routing', () => ({
  resolveAutoLevel: vi.fn(async (provider: string, level: string) => M.presets.get(`${provider}:${level}`)
    ?? { ok: false, code: 'no_valid_mapping', message: `no ${level} preset for ${provider}` }),
  antigravityAutoQuota: vi.fn((_provider: string, quota: QuotaView) => quota),
}));

vi.mock('./free-agent-settings', () => ({
  agentAccess: vi.fn(() => M.access),
}));

vi.mock('./chat-runtime-settings', () => ({
  isChatEnabled: vi.fn(() => M.chatEnabled),
  getSettings: vi.fn(() => M.providerRuntime),
}));

vi.mock('./agent-runtime/chat-drivers', () => ({
  resolveChatDriver: vi.fn((providerId: string) => (M.hasChatDriver.get(providerId) === false ? undefined : {})),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import { getProvider } from '../orchestrators';
import { resolveChatDriver } from './agent-runtime/chat-drivers';
import { readProjectAgentDefaults } from './agent-settings-service';
import { getSettings as getChatRuntimeSettings } from './chat-runtime-settings';
import { agentAccess } from './free-agent-settings';
import { peekHelperRoutingModel } from './helper-model-catalog';
import { antigravityAutoQuota, resolveAutoLevel } from './helper-routing';
import { readProviderQuota } from './provider-quota';
import {
  _resetDurableAgentAutoRoutingForTesting,
  noteDurableAgentAutoSwitch,
  resolveDurableAgentWakeProvider,
} from './durable-agent-auto-routing';

function baseConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Lead',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    orchestrator: 'claude-code',
    model: 'opus',
    effort: 'high',
    ...overrides,
  };
}

describe('durable-agent-auto-routing service (#4766)', () => {
  beforeEach(() => {
    _resetDurableAgentAutoRoutingForTesting();
    vi.clearAllMocks();
    M.projectDefaults = {};
    M.enabledProviders = ['claude-code', 'codex-cli', 'copilot-cli'];
    M.copilotAuto = true;
    M.available = new Map([['claude-code', true], ['codex-cli', true], ['copilot-cli', true]]);
    M.coolingDown = new Set();
    M.access = 'auto';
    M.permissions = true;
    M.chatEnabled = true;
    M.providerRuntime = {};
    M.modelList = null;
    M.hasChatDriver = new Map([['claude-code', true], ['codex-cli', true], ['copilot-cli', true]]);
    M.presets = new Map<string, AutoLevelResolution>([
      ['claude-code:hard', { ok: true, provider: 'claude-code', level: 'hard', model: 'opus', effort: 'high', source: 'builtin_mapping', fallback: 'none' }],
      ['codex-cli:hard', { ok: true, provider: 'codex-cli', level: 'hard', model: 'gpt-6.1-sol', effort: 'high', source: 'custom_mapping', fallback: 'none' }],
      ['codex-cli:medium', { ok: true, provider: 'codex-cli', level: 'medium', model: 'gpt-6.1-terra', effort: 'medium', source: 'builtin_mapping', fallback: 'none' }],
      ['copilot-cli:hard', { ok: true, provider: 'copilot-cli', level: 'hard', model: 'claude-opus-5.5', effort: null, source: 'builtin_mapping', fallback: 'none' }],
    ]);
    M.quotas = new Map<string, QuotaView>([
      ['claude-code', { state: 'known', source: 'cli_query', asOf: '2026-12-05T12:00:00.000Z', weekly: { usedPercent: 30, resetsAt: null } }],
      ['codex-cli', { state: 'known', source: 'cli_query', asOf: '2026-12-05T12:00:00.000Z', weekly: { usedPercent: 20, resetsAt: null } }],
      ['copilot-cli', { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }],
    ]);
  });

  it('short-circuits with zero probes when autoRouting is absent, disabled, paused, or project Auto-off', async () => {
    const off = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1', projectPath: '/proj', config: baseConfig(), currentProvider: 'claude-code',
    });
    expect(off).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'auto_disabled' });
    expect(readProjectAgentDefaults).not.toHaveBeenCalled();
    expect(readProviderQuota).not.toHaveBeenCalled();

    M.projectDefaults = { helperAuto: 'off' };
    const projectOff = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({ autoRouting: { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' } }),
      currentProvider: 'claude-code',
    });
    expect(projectOff).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'project_off' });
    expect(readProviderQuota).not.toHaveBeenCalled();
    expect(resolveAutoLevel).not.toHaveBeenCalled();
  });

  it('reuses Smart routing resolveAutoLevel (including per-provider level overrides) when selecting a failover provider', async () => {
    M.quotas.set('claude-code', { state: 'exhausted', source: 'session_event', asOf: '2026-12-05T12:00:00.000Z', weekly: { usedPercent: 100, resetsAt: null } });

    const res = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({
        autoRouting: {
          enabled: true,
          providerOrder: ['claude-code', 'codex-cli'],
          level: 'hard',
          providerLevels: { 'codex-cli': 'medium' },
        },
      }),
      currentProvider: 'claude-code',
    });

    expect(resolveAutoLevel).toHaveBeenCalledWith('claude-code', 'hard');
    expect(resolveAutoLevel).toHaveBeenCalledWith('codex-cli', 'medium');
    expect(res).toMatchObject({
      action: 'switch',
      provider: 'codex-cli',
      model: 'gpt-6.1-terra',
      effort: 'medium',
      level: 'medium',
      reason: 'current_quota_exhausted',
    });
  });

  it('fails closed on Codex execution policies so a non-Codex provider is never selected', async () => {
    M.quotas.set('codex-cli', { state: 'exhausted', source: 'session_event', asOf: '2026-12-05T12:00:00.000Z', weekly: { usedPercent: 100, resetsAt: null } });

    const res = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({
        orchestrator: 'codex-cli',
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        autoRouting: { enabled: true, providerOrder: ['codex-cli', 'claude-code'], level: 'hard' },
      }),
      currentProvider: 'codex-cli',
    });

    expect(res).toMatchObject({ action: 'stay', provider: 'codex-cli', reason: 'no_eligible_candidate' });
    expect(res.evaluations.find((e) => e.provider === 'claude-code')?.excluded).toBe('incompatible_access');
  });

  it('respects provider cooldowns and tracks per-agent switch cooldown via noteDurableAgentAutoSwitch', async () => {
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    M.quotas.set('claude-code', { state: 'low', source: 'cli_query', asOf: '2026-12-05T12:00:00.000Z', weekly: { usedPercent: 85, resetsAt: null } });
    noteDurableAgentAutoSwitch('agent-1', now - 60_000);

    const held = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({ autoRouting: { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' } }),
      currentProvider: 'claude-code',
      now,
    });
    expect(held).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'switch_cooldown' });

    // If codex is also cooling down while claude is exhausted, no candidate is eligible.
    M.quotas.set('claude-code', { state: 'exhausted', source: 'session_event', asOf: '2026-12-05T12:00:00.000Z', weekly: { usedPercent: 100, resetsAt: null } });
    M.coolingDown.add('codex-cli');
    const cooling = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({ autoRouting: { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' } }),
      currentProvider: 'claude-code',
      now,
    });
    expect(cooling).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'no_eligible_candidate' });
    expect(cooling.evaluations.find((e) => e.provider === 'codex-cli')?.excluded).toBe('cooling_down');
  });

  it('scopes multi-pool quota and cooldown checks to the resolved preset model so a capped sibling pool does not block a healthy pool', async () => {
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    const future = new Date(now + 86_400_000).toISOString();
    M.enabledProviders = ['claude-code', 'antigravity-cli'];
    M.available.set('antigravity-cli', true);
    M.hasChatDriver.set('antigravity-cli', true);
    M.access = 'ask';
    M.presets.set('antigravity-cli:hard', {
      ok: true,
      provider: 'antigravity-cli',
      level: 'hard',
      model: 'gemini-3-pro',
      effort: null,
      source: 'custom_mapping',
      fallback: 'none',
    });
    M.quotas.set('claude-code', { state: 'exhausted', source: 'cli_query', asOf: new Date(now).toISOString(), weekly: { usedPercent: 100, resetsAt: future, limitReached: true } });
    const rawAgyQuota: QuotaView = {
      state: 'exhausted',
      source: 'cli_query',
      asOf: new Date(now).toISOString(),
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 5, resetsAt: future, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: future, limitReached: true, models: ['claude-sonnet-4-6'] },
      ],
    };
    M.quotas.set('antigravity-cli', rawAgyQuota);

    const { antigravityAutoQuota } = await import('./helper-routing');
    const actualShared = await vi.importActual<typeof import('../../shared/helper-routing')>('../../shared/helper-routing');
    vi.mocked(antigravityAutoQuota).mockImplementation((p, q, t, opts) => actualShared.antigravityAutoQuota(p, q, t, opts));

    const res = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({
        access: 'ask',
        autoRouting: { enabled: true, providerOrder: ['claude-code', 'antigravity-cli'], level: 'hard' },
      }),
      currentProvider: 'claude-code',
      now,
    });

    expect(antigravityAutoQuota).toHaveBeenCalledWith('antigravity-cli', rawAgyQuota, now, { model: 'gemini-3-pro' });
    expect(res).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      reason: 'current_quota_exhausted',
    });

    // A pool-scoped cooldown on Claude/GPT does not block a Gemini preset, while cooling down Gemini DOES block it.
    const { isProviderCoolingDownNow } = await import('./provider-quota');
    vi.mocked(isProviderCoolingDownNow).mockImplementation((id, _t, scope?: { model?: string }) =>
      id === 'antigravity-cli' && scope?.model === 'claude-sonnet-4-6');
    const stillAllowed = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({
        access: 'ask',
        autoRouting: { enabled: true, providerOrder: ['claude-code', 'antigravity-cli'], level: 'hard' },
      }),
      currentProvider: 'claude-code',
      now,
    });
    expect(stillAllowed).toMatchObject({ action: 'switch', provider: 'antigravity-cli', model: 'gemini-3-pro' });

    vi.mocked(isProviderCoolingDownNow).mockImplementation((id, _t, scope?: { model?: string }) =>
      id === 'antigravity-cli' && scope?.model === 'gemini-3-pro');
    const poolCooled = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({
        access: 'ask',
        autoRouting: { enabled: true, providerOrder: ['claude-code', 'antigravity-cli'], level: 'hard' },
      }),
      currentProvider: 'claude-code',
      now,
    });
    expect(poolCooled).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'no_eligible_candidate' });
    expect(poolCooled.evaluations.find((e) => e.provider === 'antigravity-cli')?.excluded).toBe('cooling_down');
  });

  it.each([
    { runningModel: 'claude-opus-5-5', cappedFamily: 'opus', reason: 'current_quota_exhausted' },
    { runningModel: 'claude-opus-5-5[1m]', cappedFamily: 'opus', reason: 'current_quota_exhausted' },
    { runningModel: 'claude-sonnet-4-6', cappedFamily: 'sonnet', reason: 'current_quota_exhausted' },
    { runningModel: 'claude-sonnet-4-6[1m]', cappedFamily: 'sonnet', reason: 'current_quota_exhausted' },
    { runningModel: 'default', cappedFamily: 'opus', reason: 'current_quota_exhausted' },
    { runningModel: null, cappedFamily: 'opus', reason: 'current_quota_exhausted' },
    { runningModel: 'unknown-model', cappedFamily: 'opus', reason: 'current_quota_exhausted' },
    { runningModel: 'haiku', cappedFamily: 'opus', reason: 'current_healthy' },
    { runningModel: 'claude-haiku-4-5-20251001', cappedFamily: 'opus', reason: 'current_healthy' },
    { runningModel: 'claude-haiku-4-5-20251001', cappedFamily: 'haiku', reason: 'current_quota_exhausted' },
    { runningModel: 'opusplan', cappedFamily: 'opus', reason: 'current_healthy' },
    {
      runningModel: 'custom-claude-model', cappedFamily: 'opus', reason: 'current_healthy',
      catalogModel: 'claude-custom-20261201',
    },
    { runningModel: 'claude-sonnet-4-6[1m]', cappedFamily: 'opus', reason: 'current_healthy' },
    { runningModel: 'claude-opus-5-5[1m]', cappedFamily: 'sonnet', reason: 'current_healthy' },
  ])('returns $reason for Claude model $runningModel with the $cappedFamily window exhausted', async ({
    runningModel, cappedFamily, reason, catalogModel,
  }) => {
    const now = Date.UTC(2026, 11, 5, 12);
    const asOf = now - 1_000;
    const resetsAt = now + 60 * 60_000;
    const windows = [
      { name: 'week', usedPercent: 30, asOf, resetsAt },
      ...['opus', 'sonnet', 'haiku'].map((family) => ({
        name: `week:${family}`,
        usedPercent: family === cappedFamily ? 100 : 10,
        limitReached: family === cappedFamily,
        asOf,
        resetsAt,
      })),
    ];
    vi.mocked(readProviderQuota).mockImplementation(async (provider, options) => provider === 'claude-code'
      ? { source: 'cli_query', ...classifyQuota(windows, now, options) }
      : M.quotas.get(provider)!);

    try {
      if (catalogModel) {
        vi.mocked(peekHelperRoutingModel).mockReturnValueOnce({ model: catalogModel, reason: 'cached_catalog' });
      }
      const result = await resolveDurableAgentWakeProvider({
        agentId: 'agent-1',
        projectPath: '/proj',
        config: baseConfig({
          model: 'sonnet',
          autoRouting: { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' },
        }),
        currentProvider: 'claude-code',
        runningModel,
        now,
      });
      expect(result).toMatchObject(reason === 'current_healthy'
        ? { action: 'stay', provider: 'claude-code', reason }
        : { action: 'switch', provider: 'codex-cli', reason });
    } finally {
      vi.mocked(readProviderQuota).mockReset();
    }
  });

  it('evaluates currentProvider quota and cooldown against runningModel rather than Auto preset model', async () => {
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    const future = new Date(now + 86_400_000).toISOString();
    M.enabledProviders = ['antigravity-cli', 'codex-cli'];
    M.available.set('antigravity-cli', true);
    M.available.set('codex-cli', true);
    M.hasChatDriver.set('antigravity-cli', true);
    M.hasChatDriver.set('codex-cli', true);
    M.access = 'ask';
    M.presets.set('antigravity-cli:hard', {
      ok: true,
      provider: 'antigravity-cli',
      level: 'hard',
      model: 'gemini-3-pro',
      effort: null,
      source: 'custom_mapping',
      fallback: 'none',
    });
    M.presets.set('codex-cli:hard', {
      ok: true,
      provider: 'codex-cli',
      level: 'hard',
      model: 'gpt-6.1-sol',
      effort: 'high',
      source: 'builtin_mapping',
      fallback: 'none',
    });

    const claudeExhaustedGeminiHealthy: QuotaView = {
      state: 'exhausted',
      source: 'cli_query',
      asOf: new Date(now).toISOString(),
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 5, resetsAt: future, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: future, limitReached: true, models: ['claude-sonnet-4-6'] },
      ],
    };
    M.quotas.set('antigravity-cli', claudeExhaustedGeminiHealthy);
    M.quotas.set('codex-cli', { state: 'known', source: 'cli_query', asOf: new Date(now).toISOString(), weekly: { usedPercent: 20, resetsAt: future } });

    const { antigravityAutoQuota } = await import('./helper-routing');
    const actualShared = await vi.importActual<typeof import('../../shared/helper-routing')>('../../shared/helper-routing');
    vi.mocked(antigravityAutoQuota).mockImplementation((p, q, t, opts) => actualShared.antigravityAutoQuota(p, q, t, opts));

    const agyConfig = baseConfig({
      orchestrator: 'antigravity-cli',
      model: 'gemini-3-pro',
      access: 'ask',
      autoRouting: { enabled: true, providerOrder: ['antigravity-cli', 'codex-cli'], level: 'hard' },
    });

    // 1. Agent is running claude-sonnet-4-6 (exhausted pool) while Auto preset is gemini-3-pro (healthy)
    // -> evaluates quota against runningModel (not staying healthy) and prefers the healthy same-CLI Gemini sibling pool first!
    const exhaustedSwitch = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig,
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now,
    });
    expect(exhaustedSwitch).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      pool: 'Gemini Models',
      reason: 'current_quota_exhausted',
    });
    expect(readProviderQuota).toHaveBeenCalledWith('antigravity-cli', { model: 'claude-sonnet-4-6' });

    // 2. Agent is running claude-sonnet-4-6 while Claude/GPT pool is cooling down (both pools healthy in quota)
    // -> prefers the healthy same-CLI Gemini sibling pool before leaving Antigravity!
    const bothHealthy: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(now).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 5, resetsAt: future, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: future, models: ['claude-sonnet-4-6'] },
      ],
    };
    M.quotas.set('antigravity-cli', bothHealthy);
    const { isProviderCoolingDownNow } = await import('./provider-quota');
    vi.mocked(isProviderCoolingDownNow).mockImplementation((id, _t, scope?: { model?: string }) =>
      id === 'antigravity-cli' && scope?.model === 'claude-sonnet-4-6');
    const cooldownSwitch = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig,
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now,
    });
    expect(cooldownSwitch).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      pool: 'Gemini Models',
      reason: 'current_cooling_down',
    });

    // 3. Agent is running gemini-3-pro (healthy) while Auto preset is claude-sonnet-4-6 (exhausted + cooling down) -> must STAY!
    M.presets.set('antigravity-cli:hard', {
      ok: true,
      provider: 'antigravity-cli',
      level: 'hard',
      model: 'claude-sonnet-4-6',
      effort: null,
      source: 'custom_mapping',
      fallback: 'none',
    });
    M.quotas.set('antigravity-cli', claudeExhaustedGeminiHealthy);
    const stayHealthy = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig,
      currentProvider: 'antigravity-cli',
      runningModel: 'gemini-3-pro',
      now,
    });
    expect(stayHealthy).toMatchObject({
      action: 'stay',
      provider: 'antigravity-cli',
      reason: 'current_healthy',
    });

    // 4. Explicit runningModel: null must NOT fall back to stale saved config.model ('claude-sonnet-4-6') or preset.model!
    vi.mocked(isProviderCoolingDownNow).mockImplementation((id, _t, scope?: { model?: string }) =>
      id === 'antigravity-cli' && scope?.model === 'claude-sonnet-4-6');
    M.quotas.set('antigravity-cli', bothHealthy);
    const staleSavedConfig = baseConfig({
      orchestrator: 'antigravity-cli',
      model: 'claude-sonnet-4-6',
      access: 'ask',
      autoRouting: { enabled: true, providerOrder: ['antigravity-cli', 'codex-cli'], level: 'hard' },
    });
    const explicitNullStay = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: staleSavedConfig,
      currentProvider: 'antigravity-cli',
      runningModel: null,
      now,
    });
    expect(explicitNullStay).toMatchObject({
      action: 'stay',
      provider: 'antigravity-cli',
      reason: 'current_healthy',
    });

    // 5. Omitted runningModel (undefined) DOES fall back to saved config.model when currentProvider === config.orchestrator
    const fallbackSavedSwitch = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: staleSavedConfig,
      currentProvider: 'antigravity-cli',
      now,
    });
    expect(fallbackSavedSwitch).toMatchObject({
      action: 'switch',
      provider: 'codex-cli',
      reason: 'current_cooling_down',
    });

    // 6. runningModel: 'default' resolves via peekHelperRoutingModel on Antigravity
    const { peekHelperRoutingModel } = await import('./helper-model-catalog');
    vi.mocked(peekHelperRoutingModel).mockReturnValue({ model: 'claude-sonnet-4-6', reason: 'cached_catalog' });
    const defaultCatalogSwitch = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig,
      currentProvider: 'antigravity-cli',
      runningModel: 'default',
      now,
    });
    expect(defaultCatalogSwitch).toMatchObject({
      action: 'switch',
      provider: 'codex-cli',
      reason: 'current_cooling_down',
    });
  });
});

describe('durable Auto compatibility through resolveLaunchPlan (#5462)', () => {
  const PROVIDERS = ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'] as const;
  type Provider = typeof PROVIDERS[number];
  type Exclusion = 'incompatible_access' | 'incompatible_runtime' | null;

  interface AccessCase {
    saved: Pick<DurableAgentConfig, 'access' | 'freeAgentMode'>;
    legacyMode: FreeAgentPermissionMode;
  }
  const ACCESS_CASES: AccessCase[] = [
    ...(['plan', 'ask', 'auto_edit', 'auto', 'full_access'] as AccessLevel[]).map((access): AccessCase => ({
      saved: { access, freeAgentMode: access === 'auto' || access === 'full_access' }, legacyMode: 'auto',
    })),
    { saved: {}, legacyMode: 'skip-all' },
    { saved: { freeAgentMode: true }, legacyMode: 'auto' },
    { saved: { freeAgentMode: true }, legacyMode: 'skip-all' },
    { saved: { freeAgentMode: false }, legacyMode: 'skip-all' },
    { saved: { access: 'plan', freeAgentMode: true }, legacyMode: 'skip-all' },
  ];
  const POLICIES: ExecutionPolicy[] = [
    {},
    { sandbox: 'workspace-write' },
    { sandbox: 'danger-full-access', approvalPolicy: 'never' },
    { approvalPolicy: 'on-request' },
    { approvalPolicy: 'untrusted' },
    // Saved values a start would refuse.
    { sandbox: 'bogus' as ExecutionPolicy['sandbox'] },
    { sandbox: 'bogus' as ExecutionPolicy['sandbox'], approvalPolicy: 'untrusted' },
    { sandbox: null as unknown as ExecutionPolicy['sandbox'] },
    { sandbox: null as unknown as ExecutionPolicy['sandbox'], approvalPolicy: 'never' },
    { approvalPolicy: '' as ExecutionPolicy['approvalPolicy'] },
  ];

  beforeEach(() => {
    _resetDurableAgentAutoRoutingForTesting();
    vi.clearAllMocks();
    M.projectDefaults = {};
    M.enabledProviders = [...PROVIDERS];
    M.copilotAuto = true;
    M.available = new Map(PROVIDERS.map((p) => [p, true]));
    M.coolingDown = new Set();
    M.permissions = true;
    M.chatEnabled = true;
    M.providerRuntime = {};
    M.modelList = null;
    M.hasChatDriver = new Map();
    M.presets = new Map(PROVIDERS.map((p): [string, AutoLevelResolution] => [
      `${p}:hard`, { ok: true, provider: p, level: 'hard', model: 'default', effort: null, source: 'builtin_mapping', fallback: 'none' },
    ]));
    M.quotas = new Map(PROVIDERS.map((p): [string, QuotaView] => [
      p, { state: 'known', source: 'cli_query', asOf: '2026-12-05T12:00:00.000Z', weekly: { usedPercent: 10, resetsAt: null } },
    ]));
  });

  async function exclusionFor(provider: Provider, config: DurableAgentConfig, legacyMode: FreeAgentPermissionMode = 'auto'): Promise<Exclusion> {
    vi.mocked(agentAccess).mockImplementationOnce((record) => savedAccess(record, legacyMode));
    const res = await resolveDurableAgentWakeProvider({ agentId: 'agent-1', projectPath: '/proj', config, currentProvider: null });
    expect(res.evaluations).toHaveLength(1);
    return (res.evaluations[0].excluded ?? null) as Exclusion;
  }

  function autoConfig(provider: Provider, overrides: Partial<DurableAgentConfig>): DurableAgentConfig {
    return Object.freeze(baseConfig({
      autoRouting: { enabled: true, providerOrder: [provider], level: 'hard' },
      ...overrides,
    }));
  }

  /** The derivation durable routing made itself before it used the launch plan. */
  function previous(provider: Provider, config: DurableAgentConfig, legacyMode: FreeAgentPermissionMode, driver: boolean): Exclusion {
    const mode = M.chatEnabled ? config.runtimeMode ?? 'chat' : 'terminal';
    const access = M.permissions && accessLevelsFor(provider, mode).includes(savedAccess(config, legacyMode));
    const policy = !hasExecutionPolicy(config) || executionPolicyReason(provider, mode, config, false) === undefined;
    if (!access || !policy) return 'incompatible_access';
    return mode === 'chat' && !driver ? 'incompatible_runtime' : null;
  }

  // Every Access case and every policy, without crossing the two in full:
  // neither check reads the other's input.
  const SAVED_CASES: Array<AccessCase & { policy: ExecutionPolicy; permissions: boolean }> = [
    ...ACCESS_CASES.flatMap((access) => [POLICIES[0], POLICIES[1]].map((policy) => ({ ...access, policy, permissions: true }))),
    // Ask first is offered everywhere; Auto is not.
    ...POLICIES.flatMap((policy) => [ACCESS_CASES[1], ACCESS_CASES[3]].map((access) => ({ ...access, policy, permissions: true }))),
    { ...ACCESS_CASES[1], policy: POLICIES[0], permissions: false },
    { ...ACCESS_CASES[1], policy: POLICIES[1], permissions: false },
  ];
  // With chat off, the driver is never consulted.
  const CHAT_STATES = [[true, true], [true, false], [false, true]];

  it.each(PROVIDERS)('matches the previous derivation across saved combinations on %s', async (provider) => {
    const actual: string[] = [];
    const expected: string[] = [];
    for (const runtimeMode of [undefined, 'chat', 'terminal'] as const) {
      for (const [chatEnabled, driver] of CHAT_STATES) {
        for (const { saved, legacyMode, policy, permissions } of SAVED_CASES) {
          M.chatEnabled = chatEnabled;
          M.hasChatDriver = new Map([[provider, driver]]);
          M.permissions = permissions;
          // The saved CLI is another one: the candidate is what gets judged.
          const config = autoConfig(provider, {
            orchestrator: provider === 'claude-code' ? 'codex-cli' : 'claude-code', runtimeMode, ...saved, ...policy,
          });
          const before = JSON.stringify(config);
          const name = JSON.stringify({ runtimeMode, chatEnabled, driver, saved, legacyMode, policy, permissions });
          actual.push(`${name} ${await exclusionFor(provider, config, legacyMode)}`);
          expected.push(`${name} ${previous(provider, config, legacyMode, driver)}`);
          expect(JSON.stringify(config)).toBe(before);
        }
      }
    }
    expect(actual).toEqual(expected);
  });

  const PINNED: Array<[string, Provider, Partial<DurableAgentConfig>, boolean, Exclusion]> = [
    ['chat without a driver is a runtime mismatch', 'claude-code', { access: 'ask' }, false, 'incompatible_runtime'],
    ['chat without a driver still judges chat levels', 'codex-cli', { access: 'plan' }, false, 'incompatible_runtime'],
    ['terminal Codex has no plan', 'codex-cli', { access: 'plan', runtimeMode: 'terminal' }, true, 'incompatible_access'],
    ['chat Copilot has no Auto', 'copilot-cli', { access: 'auto', freeAgentMode: true }, true, 'incompatible_access'],
    ['chat Antigravity has no Auto', 'antigravity-cli', { access: 'auto', freeAgentMode: true }, true, 'incompatible_access'],
    ['Codex policy on Codex', 'codex-cli', { access: 'ask', sandbox: 'workspace-write' }, true, null],
    ['Codex policy on Claude', 'claude-code', { access: 'ask', sandbox: 'workspace-write' }, true, 'incompatible_access'],
    ['a helper gets no ceiling', 'codex-cli',
      { parentAgentId: 'parent', access: 'full_access', freeAgentMode: true, sandbox: 'danger-full-access' }, true, null],
    ['a corrupt runtime mode judges an invalid policy as terminal', 'codex-cli',
      {
        runtimeMode: 'bogus' as DurableAgentConfig['runtimeMode'], access: 'ask',
        sandbox: 'bogus' as DurableAgentConfig['sandbox'], approvalPolicy: 'untrusted',
      }, true, 'incompatible_access'],
    ['managed fields are not weighed', 'codex-cli',
      { providerTransition: {} as DurableAgentConfig['providerTransition'], access: 'ask' }, true, null],
  ];
  it.each(PINNED)('%s', async (_name, provider, overrides, driver, expected) => {
    M.hasChatDriver = new Map([[provider, driver]]);
    expect(await exclusionFor(provider, autoConfig(provider, overrides))).toBe(expected);
  });

  it.each(PROVIDERS)('judges the saved mode and looks up the driver it names on %s', async (provider) => {
    const cases = [...RUNTIME_PREFERENCE_CASES, ...CHAT_DRIVER_PREFERENCE_CASES].filter((c) => c.provider === provider);
    expect(cases).toHaveLength(30);
    M.hasChatDriver = new Map([[provider, false]]); // Refuses exactly the chat preferences.
    for (const { name, runtimeMode, chatEnabled, providerRuntime, mode, driver } of cases) {
      M.chatEnabled = chatEnabled;
      M.providerRuntime = providerRuntime;
      vi.mocked(resolveChatDriver).mockClear();
      vi.mocked(getChatRuntimeSettings).mockClear();
      const config = autoConfig(provider, { access: 'ask', ...(runtimeMode && { runtimeMode }) });
      expect(await exclusionFor(provider, config), name).toBe(mode === 'chat' ? 'incompatible_runtime' : null);
      expect(vi.mocked(resolveChatDriver).mock.calls, name).toEqual(mode === 'chat' ? [[provider, driver]] : []);
      expect(getChatRuntimeSettings, name).toHaveBeenCalledTimes(chatEnabled ? 1 : 0);
    }
  });

  it.each<[string, DurableAgentConfig['autoRouting'], 'off' | undefined]>([
    ['off', { enabled: false, providerOrder: ['codex-cli'] }, undefined],
    ['paused', { enabled: true, paused: true, providerOrder: ['codex-cli'] }, undefined],
    ['off for the project', { enabled: true, providerOrder: ['codex-cli'] }, 'off'],
  ])('inspects and probes nothing when Auto is %s', async (_name, autoRouting, helperAuto) => {
    M.projectDefaults = { helperAuto };
    const config = Object.freeze(baseConfig({ autoRouting }));
    const before = JSON.stringify(config);
    await resolveDurableAgentWakeProvider({ agentId: 'agent-1', projectPath: '/proj', config, currentProvider: 'claude-code' });
    expect(getProvider).not.toHaveBeenCalled();
    expect(agentAccess).not.toHaveBeenCalled();
    expect(getChatRuntimeSettings).not.toHaveBeenCalled();
    expect(resolveChatDriver).not.toHaveBeenCalled();
    expect(resolveAutoLevel).not.toHaveBeenCalled();
    expect(readProviderQuota).not.toHaveBeenCalled();
    expect(JSON.stringify(config)).toBe(before);
  });
});

describe('durable Auto quota read timing', () => {
  const START = Date.UTC(2026, 11, 5, 12, 0, 0);
  const resetsAt = new Date(START + 24 * 60 * 60_000).toISOString();

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../shared/helper-routing')>('../../shared/helper-routing');
    _resetDurableAgentAutoRoutingForTesting();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(START);
    M.projectDefaults = {};
    M.enabledProviders = ['antigravity-cli'];
    M.available = new Map([['antigravity-cli', true]]);
    M.coolingDown = new Set();
    M.access = 'ask'; // Antigravity has no Auto access level.
    M.permissions = true;
    M.chatEnabled = false;
    M.presets = new Map<string, AutoLevelResolution>([
      ['antigravity-cli:hard', { ok: true, provider: 'antigravity-cli', level: 'hard', model: 'default', effort: null, source: 'builtin_mapping', fallback: 'none' }],
    ]);
    vi.mocked(antigravityAutoQuota).mockImplementation(actual.antigravityAutoQuota);
  });

  afterEach(() => {
    vi.mocked(antigravityAutoQuota).mockImplementation((_provider, quota) => quota);
    vi.useRealTimers();
  });

  const wakeWithSlowRead = (stampOffsetMs: number, now?: number) => {
    vi.mocked(readProviderQuota).mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 1_500);
      return {
        state: 'known',
        source: 'cli_query',
        asOf: new Date(Date.now() + stampOffsetMs).toISOString(),
        buckets: [
          { group: 'Gemini', bucket: 'g-week', window: 'weekly', usedPercent: 20, resetsAt },
          { group: 'Gemini', bucket: 'g-5h', window: '5h', usedPercent: 10, resetsAt },
        ],
      };
    });
    return resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: baseConfig({
        orchestrator: 'antigravity-cli',
        autoRouting: { enabled: true, providerOrder: ['antigravity-cli'], level: 'hard' },
      }),
      currentProvider: 'antigravity-cli',
      now,
    });
  };

  it('accepts a fresh reading when the caller passed its own earlier time', async () => {
    const res = await wakeWithSlowRead(0, START);
    expect(res).toMatchObject({ action: 'stay', provider: 'antigravity-cli', reason: 'current_healthy' });
  });

  it('accepts a reading stamped while the quota read was in flight', async () => {
    const res = await wakeWithSlowRead(0);
    expect(res).toMatchObject({ action: 'stay', provider: 'antigravity-cli', reason: 'current_healthy' });
  });

  it('still rejects a reading dated after the read finished', async () => {
    const res = await wakeWithSlowRead(60 * 60_000);
    expect(res).toMatchObject({ reason: 'no_eligible_candidate' });
  });
});

describe('durable Auto same-CLI sibling pool failover preference (#4766)', () => {
  const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
  const FUTURE = new Date(NOW + 86_400_000).toISOString();
  const AS_OF = new Date(NOW).toISOString();

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../shared/helper-routing')>('../../shared/helper-routing');
    _resetDurableAgentAutoRoutingForTesting();
    vi.clearAllMocks();
    M.projectDefaults = {};
    M.enabledProviders = ['antigravity-cli', 'codex-cli', 'claude-code'];
    M.available = new Map([['antigravity-cli', true], ['codex-cli', true], ['claude-code', true]]);
    M.coolingDown = new Set();
    M.access = 'ask';
    M.permissions = true;
    M.chatEnabled = true;
    M.providerRuntime = {};
    M.hasChatDriver = new Map([['antigravity-cli', true], ['codex-cli', true], ['claude-code', true]]);
    M.modelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: NOW,
      models: [
        { id: 'default', label: 'Default' },
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
        { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      ],
    };
    M.presets = new Map<string, AutoLevelResolution>([
      ['antigravity-cli:hard', { ok: true, provider: 'antigravity-cli', level: 'hard', model: 'default', effort: null, source: 'builtin_mapping', fallback: 'none' }],
      ['codex-cli:hard', { ok: true, provider: 'codex-cli', level: 'hard', model: 'gpt-6.1-sol', effort: 'high', source: 'builtin_mapping', fallback: 'none' }],
      ['claude-code:hard', { ok: true, provider: 'claude-code', level: 'hard', model: 'opus', effort: 'high', source: 'builtin_mapping', fallback: 'none' }],
    ]);
    M.quotas = new Map<string, QuotaView>([
      ['codex-cli', { state: 'known', source: 'cli_query', asOf: AS_OF, weekly: { usedPercent: 20, resetsAt: FUTURE } }],
      ['claude-code', { state: 'known', source: 'cli_query', asOf: AS_OF, weekly: { usedPercent: 25, resetsAt: FUTURE } }],
      ['antigravity-cli', {
        state: 'exhausted',
        source: 'cli_query',
        asOf: AS_OF,
        unscopedLimitReached: false,
        buckets: [
          { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 5, resetsAt: FUTURE, models: ['gemini-3-pro'] },
          { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: FUTURE, limitReached: true, models: ['claude-sonnet-4-6'] },
        ],
      }],
    ]);
    vi.mocked(antigravityAutoQuota).mockImplementation(actual.antigravityAutoQuota);
  });

  afterEach(async () => {
    vi.mocked(antigravityAutoQuota).mockImplementation((_provider, quota) => quota);
    const { isProviderCoolingDownNow } = await import('./provider-quota');
    vi.mocked(isProviderCoolingDownNow).mockImplementation((id: string) => M.coolingDown.has(id));
  });

  const agyConfig = (providerOrder: ('antigravity-cli' | 'codex-cli' | 'claude-code')[] = ['antigravity-cli', 'codex-cli']) => baseConfig({
    orchestrator: 'antigravity-cli',
    model: 'claude-sonnet-4-6',
    access: 'ask',
    autoRouting: { enabled: true, providerOrder, level: 'hard' },
  });

  it('prefers healthy same-CLI sibling pool via live model list before switching away to another CLI when current pool is exhausted', async () => {
    const res = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(res).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      effort: null,
      level: 'hard',
      pool: 'Gemini Models',
      reason: 'current_quota_exhausted',
    });
  });

  it('prefers healthy same-CLI sibling pool when current pool is near_limit or pool-cooling-down', async () => {
    // Near limit (96% used, no limitReached)
    M.quotas.set('antigravity-cli', {
      state: 'near_limit',
      source: 'cli_query',
      asOf: AS_OF,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: FUTURE, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 96, resetsAt: FUTURE, models: ['claude-sonnet-4-6'] },
      ],
    });
    const nearLimit = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(nearLimit).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      pool: 'Gemini Models',
      reason: 'current_quota_near_limit',
    });

    // Pool-scoped cooldown on Claude and GPT models (provider-wide cooldown is false)
    M.quotas.set('antigravity-cli', {
      state: 'known',
      source: 'cli_query',
      asOf: AS_OF,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: FUTURE, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 20, resetsAt: FUTURE, models: ['claude-sonnet-4-6'] },
      ],
    });
    const { isProviderCoolingDownNow } = await import('./provider-quota');
    vi.mocked(isProviderCoolingDownNow).mockImplementation((id, _t, scope?: { model?: string; pool?: string }) =>
      id === 'antigravity-cli' && (scope?.model === 'claude-sonnet-4-6' || scope?.pool === 'Claude and GPT models'));

    const poolCooldown = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(poolCooldown).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      pool: 'Gemini Models',
      reason: 'current_cooling_down',
    });
  });

  it('falls through to another CLI when Antigravity has provider-wide cooldown, no fresh live model list, or sibling pool is unhealthy/cooling', async () => {
    const { isProviderCoolingDownNow } = await import('./provider-quota');

    // 1. Provider-wide cooldown blocks same-CLI sibling switch
    vi.mocked(isProviderCoolingDownNow).mockImplementation((id) => id === 'antigravity-cli');
    const wideCooldown = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(wideCooldown).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_cooling_down' });

    // 2. Sibling pool cooling down blocks same-CLI sibling switch
    vi.mocked(isProviderCoolingDownNow).mockImplementation((id, _t, scope?: { model?: string; pool?: string }) =>
      id === 'antigravity-cli' && (scope?.pool === 'Gemini Models' || scope?.model === 'gemini-3-pro'));
    const siblingCooldown = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(siblingCooldown).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_quota_exhausted' });

    // 3. Fallback/stale model list is never used to guess a sibling model
    vi.mocked(isProviderCoolingDownNow).mockImplementation(() => false);
    M.modelList = {
      source: 'fallback',
      via: 'static',
      fetchedAt: NOW,
      liveError: 'handshake timed out',
      models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }],
    };
    const fallbackList = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(fallbackList).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_quota_exhausted' });

    // 4. Low (<20% headroom) sibling pool is not treated as healthy
    M.modelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: NOW,
      models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }],
    };
    M.quotas.set('antigravity-cli', {
      state: 'exhausted',
      source: 'cli_query',
      asOf: AS_OF,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 85, resetsAt: FUTURE, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: FUTURE, limitReached: true, models: ['claude-sonnet-4-6'] },
      ],
    });
    const lowSibling = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(lowSibling).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_quota_exhausted' });
  });

  it('picks the sibling pool with highest weekly headroom (deterministic tie-break) and works even when Antigravity is the only configured provider', async () => {
    M.modelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: NOW,
      models: [
        { id: 'hidden-gemini', label: 'Gemini Hidden', hidden: true },
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
        { id: 'alpha-ultra', label: 'Alpha Ultra' },
      ],
    };
    M.quotas.set('antigravity-cli', {
      state: 'exhausted',
      source: 'cli_query',
      asOf: AS_OF,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Alpha Models', bucket: 'Weekly', window: 'weekly', usedPercent: 15, resetsAt: FUTURE, models: ['alpha-ultra'] },
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 15, resetsAt: FUTURE, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: FUTURE, limitReached: true, models: ['claude-sonnet-4-6'] },
      ],
    });

    const tieBreak = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(['antigravity-cli']),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(tieBreak).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'alpha-ultra',
      pool: 'Alpha Models',
      reason: 'current_quota_exhausted',
    });

    // Higher headroom wins over alphabetical pool id
    M.quotas.set('antigravity-cli', {
      state: 'exhausted',
      source: 'cli_query',
      asOf: AS_OF,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Alpha Models', bucket: 'Weekly', window: 'weekly', usedPercent: 40, resetsAt: FUTURE, models: ['alpha-ultra'] },
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 5, resetsAt: FUTURE, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: FUTURE, limitReached: true, models: ['claude-sonnet-4-6'] },
      ],
    });
    const highestHeadroom = await resolveDurableAgentWakeProvider({
      agentId: 'agent-1',
      projectPath: '/proj',
      config: agyConfig(['antigravity-cli']),
      currentProvider: 'antigravity-cli',
      runningModel: 'claude-sonnet-4-6',
      now: NOW,
    });
    expect(highestHeadroom).toMatchObject({
      action: 'switch',
      provider: 'antigravity-cli',
      model: 'gemini-3-pro',
      pool: 'Gemini Models',
      reason: 'current_quota_exhausted',
    });
  });
});
