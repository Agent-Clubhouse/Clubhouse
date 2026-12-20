import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanQuotaReading } from '../../shared/helper-routing';

const W = vi.hoisted(() => ({
  reads: new Map<string, () => Promise<PlanQuotaReading>>(),
  readCalls: [] as string[],
  enabled: ['claude-code', 'codex-cli', 'copilot-cli'] as string[],
  copilotAuto: true,
  chatListener: null as null | ((event: unknown) => void),
  registrations: new Map<string, { projectPath: string; orchestrator: string }>(),
  logs: [] as Array<[string, string, string, unknown?]>,
  quotaTelemetry: [] as unknown[][],
  cooldownTelemetry: [] as unknown[][],
}));

vi.mock('../orchestrators', () => {
  const makeProvider = (id: string, withQuota: boolean) => ({
    id,
    checkAvailability: async () => ({ available: true }),
    getCapabilities: () => ({ headless: true }),
    ...(withQuota && {
      readPlanQuota: async () => {
        W.readCalls.push(id);
        const fn = W.reads.get(id);
        if (!fn) throw new Error(`no quota mock for ${id}`);
        return fn();
      },
    }),
  });
  const providers = [
    makeProvider('claude-code', true),
    makeProvider('codex-cli', true),
    makeProvider('copilot-cli', false),
  ];
  return {
    getProvider: (id: string) => providers.find((p) => p.id === id),
    getAllProviders: () => providers,
  };
});

vi.mock('./orchestrator-settings', () => ({
  getSettings: () => ({ enabled: W.enabled }),
}));

vi.mock('./orchestration-settings', () => ({
  ensurePresetCellGenerations: async () => undefined,
  getPresets: () => ({}),
  getPresetCellGeneration: () => '11111111-1111-4111-8111-111111111111',
  getPresetsRevision: () => 1,
  getAutoHelpers: () => true,
  getCopilotAuto: () => W.copilotAuto,
  getAutoBudgetRules: () => undefined,
  getAutoBudgetSetting: () => undefined,
  getHelperAutoRules: () => [],
}));

vi.mock('./model-check', () => ({
  checkHelperModel: async () => ({ ok: true }),
  checkHelperEffort: async () => ({ ok: true }),
  modelListFor: async () => null,
}));

vi.mock('./helper-model-catalog', () => ({
  peekHelperCalibrationModel: (_provider: string, model: string) => ({ model, reason: 'cached_catalog' }),
  peekHelperRoutingModel: (_provider: string, model: string) => ({ model, reason: 'cached_catalog' }),
}));

vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: async () => ({}),
  updateProjectAgentDefaults: async () => ({}),
}));

vi.mock('./settings-audit', () => ({
  appendSettingsAudit: async () => true,
}));

vi.mock('./dispatcher/dispatcher-paths', () => ({
  getDispatcherHelpersPath: () => '/tmp/dispatcher-helpers',
}));

vi.mock('./agent-registry', () => ({
  agentRegistry: { get: (id: string) => W.registrations.get(id) },
}));

vi.mock('./agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: unknown) => void) => {
    W.chatListener = listener;
    return () => { W.chatListener = null; };
  },
}));

vi.mock('./log-service', () => ({
  appLog: (...args: [string, string, string, unknown?]) => { W.logs.push(args); },
}));

vi.mock('./quota-history', () => ({
  recordQuotaHistory: () => undefined,
  quotaHistoryV2: () => ({}),
}));

vi.mock('../telemetry/feature-events', () => ({
  helperPresetsChanged: () => undefined,
  helperAutoRefused: () => undefined,
  helperQuotaRead: (...args: unknown[]) => { W.quotaTelemetry.push(args); },
  helperAutoCooldown: (...args: unknown[]) => { W.cooldownTelemetry.push(args); },
}));

vi.mock('../telemetry/helper-usage', () => ({
  recordQuotaSample: () => undefined,
}));

vi.mock('../telemetry/helper-decision-ledger', () => ({
  forecastHistory: () => [],
}));

import { _resetHelperRoutingForTesting, decideAutoPlan, planHelperStart } from './helper-routing';
import {
  _resetProviderQuotaForTesting,
  isProviderCoolingDown,
  noteProviderFailure,
  QUOTA_CACHE_MS,
  QUOTA_FAILURE_BACKOFF_MS,
  readProviderQuota,
  watchSessionQuota,
} from './provider-quota';
import { AUTO_COOLDOWN_AUTH_MS, AUTO_COOLDOWN_QUOTA_MS } from './helper-auto-policy';

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;

function weekReading(usedPercent: number, resetsAt: number, extra: { limitReached?: boolean } = {}): PlanQuotaReading {
  return {
    kind: 'windows',
    windows: [{ name: 'week', usedPercent, resetsAt, asOf: Date.now(), ...extra }],
  };
}

async function runAuto() {
  const prepared = await planHelperStart({
    cli: 'auto',
    difficulty: 'medium',
    projectPath: '/tmp/project',
    auto: { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } },
  });
  if (!prepared.ok) return prepared;
  return decideAutoPlan(prepared.plan!, {}, Date.now());
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  W.reads.clear();
  W.readCalls = [];
  W.enabled = ['claude-code', 'codex-cli', 'copilot-cli'];
  W.copilotAuto = true;
  W.chatListener = null;
  W.registrations.clear();
  W.logs = [];
  W.quotaTelemetry = [];
  W.cooldownTelemetry = [];
  _resetProviderQuotaForTesting();
  _resetHelperRoutingForTesting();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Auto quota cooldown recheck and clearing', () => {
  it('rechecks a quota-cooling provider and includes it once a fresh read shows 0% with a new reset', async () => {
    const oldReset = NOW + 4 * DAY_MS;
    const newReset = NOW + 7 * DAY_MS;
    W.reads.set('claude-code', async () => weekReading(100, oldReset, { limitReached: true }));
    W.reads.set('codex-cli', async () => weekReading(50, oldReset));

    // Initial read caches weekly limitReached until oldReset.
    await readProviderQuota('claude-code');
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);

    // User resets weekly limit within QUOTA_CACHE_MS (well before oldReset).
    W.reads.set('claude-code', async () => weekReading(0, newReset));
    vi.setSystemTime(NOW + 30_000);

    const result = await runAuto();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan?.provider).toBe('claude-code');
    expect(result.plan?.routing.skipped?.['claude-code']).toBeUndefined();
    expect(result.plan?.routing.cooldownCleared?.['claude-code']).toBe('later_reset');
    expect(result.plan?.decision?.candidates.find((c) => c.provider === 'claude-code')).toMatchObject({
      eligible: true,
      chosen: true,
      cooldownClearedReason: 'later_reset',
    });
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
    expect(W.logs.some(([, level, msg]) => level === 'info' && msg.includes('quota cooldown'))).toBe(true);
  });

  it('rechecks and clears a quota cooldown after a session usage-limit error with no prior reading', async () => {
    const unsub = watchSessionQuota();
    try {
      const newReset = NOW + 7 * DAY_MS;
      W.registrations.set('a1', { projectPath: '/tmp/project', orchestrator: 'claude-code' });
      W.reads.set('claude-code', async () => weekReading(0, newReset));
      W.reads.set('codex-cli', async () => weekReading(40, newReset));

      W.chatListener!({ type: 'error', agentId: 'a1', data: { code: 'rate_limited', message: 'Usage limit reached' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(await isProviderCoolingDown('claude-code')).toBe(true);

      vi.setSystemTime(NOW + 5_000);
      const result = await runAuto();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.plan?.provider).toBe('claude-code');
      expect(result.plan?.routing.cooldownCleared?.['claude-code']).toBe('below_ceiling');
      expect(await isProviderCoolingDown('claude-code')).toBe(false);
    } finally {
      unsub();
    }
  });

  it('keeps a quota-cooling provider skipped when a fresh read still shows 100%', async () => {
    const oldReset = NOW + 4 * DAY_MS;
    W.reads.set('claude-code', async () => weekReading(100, oldReset, { limitReached: true }));
    W.reads.set('codex-cli', async () => weekReading(25, oldReset));

    await readProviderQuota('claude-code');
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota');

    // Fresh read still reports 100% (even without limitReached flag).
    W.reads.set('claude-code', async () => weekReading(100, oldReset));
    vi.setSystemTime(NOW + 20_000);

    const result = await runAuto();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan?.provider).toBe('codex-cli');
    expect(result.plan?.routing.skipped?.['claude-code']).toBe('cooling_down');
    expect(result.plan?.routing.cooldownCleared).toBeUndefined();
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('keeps the cooldown and 30-minute fallback when the fresh read fails', async () => {
    const reset = NOW + 4 * DAY_MS;
    W.reads.set('claude-code', async () => { throw new Error('cli handshake timeout'); });
    W.reads.set('codex-cli', async () => weekReading(20, reset));

    await noteProviderFailure('claude-code', 'quota');
    vi.setSystemTime(NOW + 10_000);

    const result = await runAuto();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan?.provider).toBe('codex-cli');
    expect(result.plan?.routing.skipped?.['claude-code']).toBe('cooling_down');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);

    // 30-minute fallback still holds until AUTO_COOLDOWN_QUOTA_MS, then expires.
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS - 1);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('keeps login (auth) cooldowns completely unaffected without probing quota', async () => {
    const reset = NOW + 7 * DAY_MS;
    W.reads.set('claude-code', async () => weekReading(0, reset));
    W.reads.set('codex-cli', async () => weekReading(30, reset));

    await noteProviderFailure('claude-code', 'auth');
    vi.setSystemTime(NOW + 10_000);

    const result = await runAuto();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan?.provider).toBe('codex-cli');
    expect(result.plan?.routing.skipped?.['claude-code']).toBe('cooling_down');
    expect(W.readCalls.filter((id) => id === 'claude-code')).toHaveLength(0);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);

    // Login cooldown also blocks clearing even when a quota cooldown exists alongside it.
    await noteProviderFailure('claude-code', 'quota');
    vi.setSystemTime(NOW + 20_000);
    const second = await runAuto();
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.plan?.routing.skipped?.['claude-code']).toBe('cooling_down');
    expect(W.readCalls.filter((id) => id === 'claude-code')).toHaveLength(0);

    // Still active until AUTO_COOLDOWN_AUTH_MS.
    vi.setSystemTime(NOW + AUTO_COOLDOWN_AUTH_MS - 1);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('rate-limits forced cooldown recheck reads so many spawns do not cause a read storm', async () => {
    const oldReset = NOW + 4 * DAY_MS;
    const newReset = NOW + 7 * DAY_MS;
    W.reads.set('claude-code', async () => weekReading(100, oldReset, { limitReached: true }));
    W.reads.set('codex-cli', async () => weekReading(20, oldReset));

    // Initial read + failure.
    await readProviderQuota('claude-code');
    expect(W.readCalls.filter((id) => id === 'claude-code')).toHaveLength(1);

    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota');

    // Burst of 10 Auto spawns while still at 100%, including repeated rate-limit errors.
    for (let i = 0; i < 10; i++) {
      vi.setSystemTime(NOW + 20_000 + i * 2_000);
      if (i === 3) await noteProviderFailure('claude-code', 'quota');
      const res = await runAuto();
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.plan?.routing.skipped?.['claude-code']).toBe('cooling_down');
    }
    // Only 1 forced recheck read happened across all 10 spawns (total 2 including initial read).
    expect(W.readCalls.filter((id) => id === 'claude-code')).toHaveLength(2);

    // After QUOTA_CACHE_MS elapses and the user resets quota, the next Auto spawn refreshes and clears.
    W.reads.set('claude-code', async () => weekReading(0, newReset));
    vi.setSystemTime(NOW + 20_000 + QUOTA_CACHE_MS);
    const recovered = await runAuto();
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.plan?.provider).toBe('claude-code');
    expect(recovered.plan?.routing.cooldownCleared?.['claude-code']).toBe('later_reset');
    expect(W.readCalls.filter((id) => id === 'claude-code')).toHaveLength(3);
  });

  it('backs off repeated rechecks after a failed read until QUOTA_FAILURE_BACKOFF_MS', async () => {
    const reset = NOW + 7 * DAY_MS;
    W.reads.set('claude-code', async () => { throw new Error('network error'); });
    W.reads.set('codex-cli', async () => weekReading(20, reset));

    await noteProviderFailure('claude-code', 'quota');

    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(NOW + 5_000 + i * 5_000);
      await runAuto();
    }
    expect(W.readCalls.filter((id) => id === 'claude-code')).toHaveLength(1);

    // After backoff expires and CLI recovers with 0%, next Auto spawn clears the cooldown.
    W.reads.set('claude-code', async () => weekReading(0, reset));
    vi.setSystemTime(NOW + 5_000 + QUOTA_FAILURE_BACKOFF_MS);
    const recovered = await runAuto();
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.plan?.provider).toBe('claude-code');
    expect(W.readCalls.filter((id) => id === 'claude-code')).toHaveLength(2);
  });
});
