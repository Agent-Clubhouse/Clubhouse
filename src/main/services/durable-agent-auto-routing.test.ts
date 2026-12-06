import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import type { QuotaView } from '../../shared/helper-routing';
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
  runtimeMode: { mode: 'chat' as 'chat' | 'terminal', driver: 'sdk' },
  hasChatDriver: new Map<string, boolean>(),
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
      getCapabilities: () => ({ permissions: true }),
    };
  }),
}));

vi.mock('./provider-quota', () => ({
  isProviderCoolingDownNow: vi.fn((id: string) => M.coolingDown.has(id)),
  readProviderQuota: vi.fn(async (id: string) => M.quotas.get(id) ?? { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null }),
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
  resolveRuntimeMode: vi.fn(() => M.runtimeMode),
}));

vi.mock('./agent-runtime/chat-drivers', () => ({
  resolveChatDriver: vi.fn((providerId: string) => (M.hasChatDriver.get(providerId) === false ? undefined : {})),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import { readProjectAgentDefaults } from './agent-settings-service';
import { resolveAutoLevel } from './helper-routing';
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
    M.chatEnabled = true;
    M.runtimeMode = { mode: 'chat', driver: 'sdk' };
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
});
