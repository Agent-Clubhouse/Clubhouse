import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanQuotaReading } from '../../shared/helper-routing';

const W = vi.hoisted(() => ({
  read: null as null | ((opts?: { env?: Record<string, string> }) => Promise<unknown>),
  invalidateModels: vi.fn(),
  chat: null as null | ((event: unknown) => void),
  telemetry: [] as unknown[][],
  samples: [] as unknown[][],
  cooldowns: [] as unknown[][],
  logs: [] as unknown[],
  history: [] as Array<[string, Array<{ name: string; usedPercent?: number }>]>,
  registrations: new Map<string, { projectPath: string; orchestrator: string }>(),
}));

vi.mock('../orchestrators', () => ({
  getProvider: (id: string) => {
    if (id === 'copilot-cli') return { id };
    if (id === 'claude-code' || id === 'antigravity-cli') {
      return {
        id,
        readPlanQuota: (opts: { env?: Record<string, string> }) => W.read!(opts),
        invalidateModelCache: () => W.invalidateModels(id),
      };
    }
    return undefined;
  },
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: (id: string) => W.registrations.get(id) } }));
vi.mock('./agent-runtime/chat-event-bus', () => ({ onChatEvent: (listener: (event: unknown) => void) => { W.chat = listener; return () => { W.chat = null; }; } }));
vi.mock('./log-service', () => ({ appLog: (...args: unknown[]) => { W.logs.push(args); } }));
vi.mock('./quota-history', () => ({ recordQuotaHistory: (provider: string, windows: Array<{ name: string; usedPercent?: number }>) => { W.history.push([provider, windows.map((w) => ({ ...w }))]); } }));
vi.mock('../telemetry/feature-events', () => ({
  helperQuotaRead: (...args: unknown[]) => { W.telemetry.push(args); },
  helperAutoCooldown: (...args: unknown[]) => { W.cooldowns.push(args); },
}));
vi.mock('../telemetry/helper-usage', () => ({
  recordQuotaSample: (...args: unknown[]) => { W.samples.push(args); },
}));

import {
  QUOTA_CACHE_MS, QUOTA_COOLDOWN_RECHECK_MS, QUOTA_FAILURE_BACKOFF_MS, QUOTA_FORCED_READ_BUDGET_MS, _resetProviderQuotaForTesting, classifyStartFailure, forceProviderQuota, isProviderCoolingDown, isProviderCoolingDownNow, isSyntheticQuotaReset, maskSyntheticQuotaView, noteProviderFailure, onProviderQuotaSignal, peekProviderQuota, peekQuotaCalibrationPlan, peekQuotaWindowTimes, peekQuotaWindows, providerStartWarning, readProviderQuota, recheckProviderQuotaCooldown, watchSessionQuota, type ProviderQuotaSignal,
} from './provider-quota';
import { AUTO_COOLDOWN_AUTH_MS, AUTO_COOLDOWN_AVAILABILITY_MS, AUTO_COOLDOWN_QUOTA_MS } from './helper-auto-policy';
import { antigravityAutoQuota, poolQuota, QUOTA_STALE_MS } from '../../shared/helper-routing';
import { evaluateQuotaForAgent } from '../../shared/quota-stall-alert';
import { AGY_GROUP_QUOTA_WINDOWS, AGY_QUOTA_AS_OF } from '../../shared/__fixtures__/antigravity-group-quota';

const NOW = 1_800_000_000_000;
const reading = (usedPercent: number, extra: object = {}): PlanQuotaReading => ({
  kind: 'windows', windows: [{ name: 'week', usedPercent, resetsAt: Date.now() + 86_400_000 * 3, asOf: Date.now(), ...extra }],
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  W.read = null;
  W.invalidateModels.mockReset();
  W.telemetry = [];
  W.samples = [];
  W.cooldowns = [];
  W.logs = [];
  W.history = [];
  W.registrations = new Map();
  _resetProviderQuotaForTesting();
});

afterEach(() => { vi.useRealTimers(); });

describe('readProviderQuota', () => {
  it('exposes detached exact quota windows without reading the CLI', async () => {
    const read = vi.fn(async () => ({ kind: 'windows', windows: AGY_GROUP_QUOTA_WINDOWS }));
    W.read = read;
    expect(peekQuotaWindows('antigravity-cli')).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    await readProviderQuota('antigravity-cli');
    const bars = peekQuotaWindows('antigravity-cli');
    expect(bars).toHaveLength(AGY_GROUP_QUOTA_WINDOWS.length);
    expect(new Set(bars.map((bar) => bar.group))).toEqual(new Set(['Gemini Models', 'Claude and GPT models']));
    bars[0].group = 'mutated';
    expect(peekQuotaWindows('antigravity-cli')[0].group).not.toBe('mutated');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the plan class local, follows a plan change, and forgets it once stale or unreadable', async () => {
    let plan = 'pro';
    W.read = async () => ({ ...reading(10), calibrationPlan: plan });
    await readProviderQuota('claude-code');
    expect(peekQuotaCalibrationPlan('claude-code')).toEqual({ plan: 'pro' });
    expect(peekProviderQuota('claude-code')).not.toHaveProperty('calibrationPlan');
    plan = 'plus'; await forceProviderQuota('claude-code');
    expect(peekQuotaCalibrationPlan('claude-code')).toEqual({ plan: 'plus' });
    expect(peekQuotaCalibrationPlan('claude-code', NOW + QUOTA_STALE_MS + 1)).toBeUndefined();
    W.read = async () => { throw new Error('offline'); };
    await forceProviderQuota('claude-code');
    expect(peekQuotaCalibrationPlan('claude-code')).toBeUndefined();
  });

  it('a provider that can\'t report is not_supported, and nothing is read', async () => {
    expect(await readProviderQuota('copilot-cli')).toEqual({ state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null });
    expect(await readProviderQuota('nobody')).toMatchObject({ unknownReason: 'not_supported' });
  });

  describe('lock-time quota snapshots', () => {
    it('does not probe, and keeps missing readings unknown rather than inventing capacity', () => {
      const read = vi.fn(async () => reading(0));
      W.read = read;
      expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null });
      expect(peekProviderQuota('copilot-cli')).toEqual({ state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null });
      expect(read).not.toHaveBeenCalled();
    });

    it('reclassifies stale and reset-crossing readings without a handshake, preserving source and sample time', async () => {
      const read = vi.fn(async () => reading(10));
      W.read = read;
      await readProviderQuota('claude-code');
      expect(peekProviderQuota('claude-code', { now: NOW + QUOTA_STALE_MS + 1 })).toMatchObject({
        state: 'unknown', unknownReason: 'stale', source: 'cli_query', asOf: new Date(NOW).toISOString(),
      });
      expect(peekProviderQuota('claude-code', { now: NOW + 3 * 86_400_000 })).toMatchObject({ state: 'unknown' });
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('sees newly reported cooldowns synchronously, including Copilot without a quota reader', async () => {
      expect(isProviderCoolingDownNow('copilot-cli', NOW)).toBe(false);
      await noteProviderFailure('copilot-cli', 'quota');
      expect(isProviderCoolingDownNow('copilot-cli', NOW)).toBe(true);
      expect(isProviderCoolingDownNow('copilot-cli', NOW + AUTO_COOLDOWN_QUOTA_MS)).toBe(false);
    });
  });

  it('reports the state, source and age', async () => {
    W.read = async () => reading(41);
    expect(await readProviderQuota('claude-code')).toMatchObject({
      state: 'known', source: 'cli_query', asOf: new Date(NOW).toISOString(), limitingWindow: 'weekly', weekly: { usedPercent: 41 },
      refreshAfterSeconds: QUOTA_CACHE_MS / 1000,
    });
    expect(W.telemetry).toEqual([['claude-code', 'known', true]]);
  });

  it('a login with no plan is unknown, for that reason', async () => {
    W.read = async () => ({ kind: 'not_applicable' });
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'unknown', unknownReason: 'not_applicable', source: 'cli_query', asOf: new Date(NOW).toISOString() });
  });

  it('asks once while cached, and again after', async () => {
    const read = vi.fn(async () => reading(41));
    W.read = read;
    await readProviderQuota('claude-code');
    vi.setSystemTime(NOW + QUOTA_CACHE_MS - 1);
    await readProviderQuota('claude-code');
    expect(read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + QUOTA_CACHE_MS);
    await readProviderQuota('claude-code');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a burst shares one read', async () => {
    const read = vi.fn(async () => reading(41));
    W.read = read;
    await Promise.all([readProviderQuota('claude-code'), readProviderQuota('claude-code'), readProviderQuota('claude-code')]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a slow read returns not_read within the budget, and the next look has the answer', async () => {
    let finish!: (r: PlanQuotaReading) => void;
    W.read = () => new Promise((resolve) => { finish = resolve; });
    const first = readProviderQuota('claude-code', { budgetMs: 3000 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await first).toMatchObject({ state: 'unknown', unknownReason: 'not_read', asOf: null, refreshAfterSeconds: 3 });
    finish(reading(41));
    await vi.advanceTimersByTimeAsync(0);
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'known' });
  });

  it('a failed read is read_failed, never throws, backs off, and logs no message from the CLI', async () => {
    const read = vi.fn(async () => { throw new Error('sk-secret-in-a-cli-error'); });
    W.read = read;
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'unknown', unknownReason: 'read_failed', asOf: null, refreshAfterSeconds: QUOTA_FAILURE_BACKOFF_MS / 1000 });
    expect(W.telemetry).toEqual([['claude-code', 'unknown', false]]);
    expect(JSON.stringify(W.logs)).not.toContain('secret');
    vi.setSystemTime(NOW + QUOTA_FAILURE_BACKOFF_MS - 1);
    await readProviderQuota('claude-code');
    expect(read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + QUOTA_FAILURE_BACKOFF_MS);
    await readProviderQuota('claude-code');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a read that fails after a good one keeps the last reading until it is stale, then says stale with its asOf', async () => {
    W.read = async () => reading(41);
    await readProviderQuota('claude-code');
    W.read = async () => { throw new Error('nope'); };
    vi.setSystemTime(NOW + QUOTA_CACHE_MS);
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'known', asOf: new Date(NOW).toISOString() });
    vi.setSystemTime(NOW + QUOTA_STALE_MS + 1);
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'unknown', unknownReason: 'stale', asOf: new Date(NOW).toISOString() });
  });

  it('a successful reply of an unknown shape is read_failed, through the same path', async () => {
    W.read = async () => { throw Object.assign(new Error('get_usage had no rate_limits_available'), { name: 'QuotaShapeError' }); };
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'unknown', unknownReason: 'read_failed' });
  });
});

describe('forceProviderQuota (#2786)', () => {
  it('reads inside the cache and the failure backoff', async () => {
    const read = vi.fn(async () => reading(41));
    W.read = read;
    await readProviderQuota('claude-code');
    read.mockImplementation(async () => reading(70));
    expect(await forceProviderQuota('claude-code')).toMatchObject({ outcome: 'ok', quota: { weekly: { usedPercent: 70 } } });
    expect(read).toHaveBeenCalledTimes(2);

    read.mockImplementation(async () => { throw new Error('no'); });
    expect((await forceProviderQuota('claude-code')).outcome).toBe('failed');
    read.mockImplementation(async () => reading(12));
    expect((await readProviderQuota('claude-code')).weekly?.usedPercent).toBe(70);
    expect((await forceProviderQuota('claude-code')).quota.weekly?.usedPercent).toBe(12);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('shares a read already going', async () => {
    let finish!: (value: PlanQuotaReading) => void;
    const read = vi.fn(() => new Promise<PlanQuotaReading>((resolve) => { finish = resolve; }));
    W.read = read;
    const plain = readProviderQuota('claude-code');
    const forced = [forceProviderQuota('claude-code'), forceProviderQuota('claude-code')];
    await vi.advanceTimersByTimeAsync(0);
    finish(reading(41));
    await Promise.all([plain, ...forced]);
    expect(read).toHaveBeenCalledTimes(1);
  });


  it('a provider that can\'t report is not_supported, and nothing is read', async () => {
    expect(await forceProviderQuota('copilot-cli')).toMatchObject({ outcome: 'not_supported', quota: { unknownReason: 'not_supported' } });
  });

  it('success ends an auth cooldown, and Auto and an explicit start see that', async () => {
    W.read = async () => reading(41);
    await noteProviderFailure('claude-code', 'auth');
    expect(await providerStartWarning('claude-code')).toMatchObject({ code: 'cooling_down' });
    await forceProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
    expect(await providerStartWarning('claude-code')).toBeUndefined();
  });

  it('success leaves an availability cooldown, even when started after it', async () => {
    W.read = async () => reading(41);
    await noteProviderFailure('claude-code', 'availability');
    vi.setSystemTime(NOW + 1000);
    await forceProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('a fresh read started after a quota cooldown clears it when below limit, and leaves it when still at or near limit', async () => {
    W.read = async () => reading(96);
    await noteProviderFailure('claude-code', 'quota');
    vi.setSystemTime(NOW + 1000);
    await forceProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);

    W.read = async () => reading(41);
    vi.setSystemTime(NOW + 2000);
    await forceProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('ends only the auth part when availability was noted too, and leaves quota when still near limit', async () => {
    W.read = async () => reading(41);
    await noteProviderFailure('claude-code', 'availability');
    await noteProviderFailure('claude-code', 'auth');
    vi.setSystemTime(NOW + 1000);
    await forceProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_AVAILABILITY_MS);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);

    _resetProviderQuotaForTesting();
    vi.setSystemTime(NOW);
    W.read = async () => reading(96);
    await noteProviderFailure('claude-code', 'quota');
    await noteProviderFailure('claude-code', 'auth');
    vi.setSystemTime(NOW + 1000);
    await forceProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('a warning left after the auth part ends says how old what remains is', async () => {
    W.read = async () => reading(41);
    await noteProviderFailure('claude-code', 'availability');
    vi.setSystemTime(NOW + 1000);
    await noteProviderFailure('claude-code', 'auth');
    await forceProviderQuota('claude-code');
    expect(await providerStartWarning('claude-code')).toMatchObject({ code: 'cooling_down', asOf: new Date(NOW).toISOString() });
  });

  it('a failed read clears nothing', async () => {
    W.read = async () => { throw new Error('still logged out'); };
    await noteProviderFailure('claude-code', 'auth');
    expect((await forceProviderQuota('claude-code')).outcome).toBe('failed');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('not_applicable doesn\'t prove a login, so it clears nothing', async () => {
    W.read = async () => ({ kind: 'not_applicable' });
    await noteProviderFailure('claude-code', 'auth');
    expect((await forceProviderQuota('claude-code')).outcome).toBe('ok');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('an ordinary read clears nothing', async () => {
    W.read = async () => reading(41);
    await noteProviderFailure('claude-code', 'auth');
    await readProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('a failure noted while the read was going isn\'t answered by it', async () => {
    let finish!: (value: PlanQuotaReading) => void;
    W.read = () => new Promise<PlanQuotaReading>((resolve) => { finish = resolve; });
    const forced = forceProviderQuota('claude-code');
    await vi.advanceTimersByTimeAsync(1000);
    await noteProviderFailure('claude-code', 'auth');
    finish(reading(41));
    await forced;
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('a read past the budget returns timed_out, and still ends the cooldown when it succeeds', async () => {
    let finish!: (value: PlanQuotaReading) => void;
    W.read = () => new Promise<PlanQuotaReading>((resolve) => { finish = resolve; });
    await noteProviderFailure('claude-code', 'auth');
    const forced = forceProviderQuota('claude-code');
    await vi.advanceTimersByTimeAsync(QUOTA_FORCED_READ_BUDGET_MS);
    expect((await forced).outcome).toBe('timed_out');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    finish(reading(41));
    await vi.advanceTimersByTimeAsync(0);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

});

describe('watchSessionQuota', () => {
  const usage = (limits: unknown[], agentId = 'a1') => W.chat!({ type: 'usage', agentId, data: { scope: 'session', limits } });
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    watchSessionQuota();
    W.registrations.set('a1', { projectPath: '/p', orchestrator: 'claude-code' });
  });

  it('fills in between reads, saying where it came from, and asks the CLI nothing until the cache ends', async () => {
    const read = vi.fn(async () => reading(10));
    W.read = read;
    await readProviderQuota('claude-code');
    usage([{ window: 'week', utilization: 0.97, resetsAt: NOW + 3 * 86_400_000 }]);
    await settle();
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'near_limit', source: 'session_event', weekly: { usedPercent: 97 } });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the provider\'s word is exhausted, and a later ok clears it', async () => {
    W.read = async () => reading(10);
    await readProviderQuota('claude-code');
    usage([{ window: 'week', status: 'exceeded' }]);
    await settle();
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'exhausted', weekly: { usedPercent: 10 } });
    usage([{ window: 'week', status: 'ok' }]);
    await settle();
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'known' });
  });

  it('leaves out what isn\'t a limit on work', async () => {
    W.read = async () => reading(10);
    await readProviderQuota('claude-code');
    usage([{ window: 'overage', utilization: 1 }, { window: 'week_oauth_apps', utilization: 1 }, { window: 'week_overage_included', utilization: 1 }]);
    await settle();
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'known', source: 'cli_query' });
  });

  it('ignores other events, and agents it doesn\'t know', async () => {
    W.read = async () => reading(10);
    W.chat!({ type: 'text', agentId: 'a1', data: {} });
    usage([], 'a1');
    usage([{ window: 'week', utilization: 1 }], 'nobody');
    await settle();
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'known', weekly: { usedPercent: 10 } });
  });
});

describe('session readings across a quota reset (#5294)', () => {
  const OLD_RESET = 1_797_180_003_000;
  const NEW_RESET = 1_797_390_523_000;
  const BEFORE = Date.parse('2026-12-09T02:31:38.184Z');
  const AFTER = Date.parse('2026-12-09T03:14:46.419Z');
  const usage = (limits: unknown[]) => W.chat!({ type: 'usage', agentId: 'a1', data: { scope: 'session', limits } });
  const week = (utilization: number | undefined, resetsAt: number | undefined, extra: object = {}) =>
    ({ window: 'week', ...(utilization !== undefined && { utilization }), ...(resetsAt !== undefined && { resetsAt }), ...extra });
  const readOld = async (usedPercent: number, extra: object = { limitReached: true }) => {
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent, resetsAt: OLD_RESET, asOf: Date.now(), ...extra }] });
    await readProviderQuota('claude-code');
  };

  beforeEach(() => {
    vi.setSystemTime(BEFORE);
    watchSessionQuota();
    W.registrations.set('a1', { projectPath: '/p', orchestrator: 'claude-code' });
  });

  it('does not carry the old window\'s reached limit onto a new window at 0%', async () => {
    await readOld(100);
    vi.setSystemTime(AFTER);
    usage([week(0, NEW_RESET)]);
    const view = peekProviderQuota('claude-code');
    expect(view).toMatchObject({ state: 'known', source: 'session_event', limitingWindow: 'weekly', weekly: { usedPercent: 0, resetsAt: new Date(NEW_RESET).toISOString() } });
    expect(view.weekly).not.toHaveProperty('limitReached');
  });

  it('ignores a session still reporting the window from before the reset', async () => {
    await readOld(100);
    vi.setSystemTime(AFTER);
    usage([week(0, NEW_RESET)]);
    const signals: ProviderQuotaSignal[] = [];
    const off = onProviderQuotaSignal((signal) => signals.push(signal));
    usage([week(1, OLD_RESET, { status: 'exceeded' })]);
    off();
    expect(signals).toEqual([]);
    expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'known', weekly: { usedPercent: 0, resetsAt: new Date(NEW_RESET).toISOString() } });
  });

  it('ignores a reached limit whose own reset has passed, and takes a later real one (#6830)', async () => {
    vi.setSystemTime(OLD_RESET + 1);
    usage([week(0.2, OLD_RESET, { status: 'exceeded' })]);
    expect(peekProviderQuota('claude-code').state).not.toBe('exhausted');
    usage([week(0.2, NEW_RESET)]);
    usage([week(0.2, OLD_RESET, { status: 'exceeded' })]);
    expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'known', weekly: { usedPercent: 20 } });
    expect(peekProviderQuota('claude-code').weekly).not.toHaveProperty('limitReached');
    usage([week(0.3, NEW_RESET, { status: 'exceeded' })]);
    expect(peekProviderQuota('claude-code').state).toBe('exhausted');
  });

  it('carries no percent or flag into a new window the session gives no percent for', async () => {
    await readOld(100);
    vi.setSystemTime(AFTER);
    usage([week(undefined, NEW_RESET)]);
    expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'unknown', weekly: { usedPercent: null } });
  });

  it('drops the flag when the same window\'s percent falls well below the threshold', async () => {
    await readOld(100);
    usage([week(0, OLD_RESET)]);
    expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'known' });
  });

  it('keeps the flag within a window that is still full', async () => {
    await readOld(100);
    usage([week(1, OLD_RESET + 1000)]);
    expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'exhausted' });
  });

  it('keeps a flag the provider set while the percent already showed room', async () => {
    await readOld(10);
    usage([week(0.1, OLD_RESET)]);
    expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'exhausted' });
  });

  it('lets Auto recheck and clear a quota cooldown once a session shows the new window', async () => {
    await readOld(100);
    vi.setSystemTime(BEFORE + 1);
    await noteProviderFailure('claude-code', 'quota');
    vi.setSystemTime(BEFORE + QUOTA_COOLDOWN_RECHECK_MS);
    await recheckProviderQuotaCooldown('claude-code');
    vi.setSystemTime(BEFORE + QUOTA_COOLDOWN_RECHECK_MS + 1);
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 0, resetsAt: NEW_RESET, asOf: Date.now() }] });
    usage([week(0, NEW_RESET)]);
    vi.setSystemTime(BEFORE + 2 * QUOTA_COOLDOWN_RECHECK_MS + 1);
    expect(await recheckProviderQuotaCooldown('claude-code')).toMatchObject({ coolingDown: false });
  });
});

describe('failures and cooldowns', () => {
  it.each<[unknown, string]>([
    [Object.assign(new Error('x'), { code: 'auth_required' }), 'auth'],
    [Object.assign(new Error('x'), { code: 'account_issue' }), 'auth'],
    [new Error('You are not logged in'), 'auth'],
    [Object.assign(new Error('x'), { code: 'rate_limited' }), 'quota'],
    [new Error('Usage limit reached for the week'), 'quota'],
    [new Error('spawn ENOENT'), 'availability'],
    ['anything else', 'availability'],
  ])('classifies %s as %s', (err, kind) => {
    expect(classifyStartFailure(err)).toBe(kind);
  });

  it.each([
    ['auth', AUTO_COOLDOWN_AUTH_MS],
    ['availability', AUTO_COOLDOWN_AVAILABILITY_MS],
  ] as const)('%s cools down for a fixed while, and nothing about quota changes', async (kind, ms) => {
    await noteProviderFailure('claude-code', kind);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    expect(W.cooldowns).toEqual([['claude-code', kind]]);
    vi.setSystemTime(NOW + ms - 1);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    vi.setSystemTime(NOW + ms);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('a quota failure without usage cools down without declaring exhaustion', async () => {
    await noteProviderFailure('claude-code', 'quota');
    W.read = async () => { throw new Error('no read'); };
    expect(await readProviderQuota('claude-code')).toMatchObject({ state: 'unknown' });
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
    expect((await readProviderQuota('claude-code')).state).not.toBe('exhausted');
  });

  it('a quota failure with a known reset waits until then', async () => {
    await noteProviderFailure('claude-code', 'quota', NOW + 1000);
    vi.setSystemTime(NOW + 1000);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('a quota failure with no reset of its own uses a known limit\'s', async () => {
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 90, limitReached: true, resetsAt: NOW + AUTO_COOLDOWN_QUOTA_MS * 3, asOf: NOW }] });
    await readProviderQuota('claude-code');
    await noteProviderFailure('claude-code', 'quota');
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS * 2);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS * 3);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('warns an explicit start from what is known, asking the CLI nothing', async () => {
    const read = vi.fn(async () => reading(96));
    W.read = read;
    expect(await providerStartWarning('claude-code')).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await readProviderQuota('claude-code');
    expect(await providerStartWarning('claude-code')).toMatchObject({ code: 'quota_near_limit', asOf: new Date(NOW).toISOString(), message: expect.stringContaining('close to its plan limit') });
    await noteProviderFailure('claude-code', 'auth');
    expect(await providerStartWarning('claude-code')).toMatchObject({ code: 'cooling_down', asOf: new Date(NOW).toISOString() });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a shorter failure of any kind doesn\'t shorten what is already running', async () => {
    await noteProviderFailure('claude-code', 'quota', NOW + AUTO_COOLDOWN_QUOTA_MS * 3);
    await noteProviderFailure('claude-code', 'quota', NOW + 1000);
    await noteProviderFailure('claude-code', 'availability');
    await noteProviderFailure('claude-code', 'auth');
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS * 3 - 1);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS * 3);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('a session finding a limit or a logged-out CLI tells Auto; a task\'s own error doesn\'t', async () => {
    watchSessionQuota();
    W.registrations.set('a1', { projectPath: '/p', orchestrator: 'claude-code' });
    W.chat!({ type: 'error', agentId: 'a1', data: { code: 'tool_failed', message: 'x' } });
    W.chat!({ type: 'error', agentId: 'a1', data: { code: 'context_overflow', message: 'x' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
    W.chat!({ type: 'error', agentId: 'a1', data: { code: 'rate_limited', message: 'x' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    expect(W.cooldowns).toEqual([['claude-code', 'quota']]);
  });

  it.each([
    ['auth_required', 'auth', AUTO_COOLDOWN_AUTH_MS],
    ['rate_limited', 'quota', AUTO_COOLDOWN_QUOTA_MS],
  ] as const)('Copilot %s session errors cool down future Auto starts even without readable quota', async (code, kind, duration) => {
    watchSessionQuota();
    W.registrations.set('copilot', { projectPath: '/p', orchestrator: 'copilot-cli' });
    W.chat!({ type: 'error', agentId: 'copilot', data: { code, message: 'x' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await isProviderCoolingDown('copilot-cli')).toBe(true);
    expect(W.cooldowns).toEqual([['copilot-cli', kind]]);
    expect(await readProviderQuota('copilot-cli')).toMatchObject({ state: 'unknown', unknownReason: 'not_supported' });
    vi.setSystemTime(NOW + duration);
    expect(await isProviderCoolingDown('copilot-cli')).toBe(false);
  });
});

it.each(['unknown command', 'malformed JSON', 'timeout'])('Antigravity unavailable usage ends in unknown: %s', async () => {
  W.read = async () => { throw new Error('agy usage unavailable'); };
  expect(await readProviderQuota('antigravity-cli')).toMatchObject({ state: 'unknown', unknownReason: 'read_failed' });
});

describe('model cache invalidation on quota-observed plan/account changes (#4706)', () => {
  it('invalidates the model cache when Antigravity recovers from an unreadable/empty state or changes buckets', async () => {
    W.read = async () => { throw new Error('agy usage unavailable'); };
    await readProviderQuota('antigravity-cli');
    expect(W.invalidateModels).not.toHaveBeenCalled();

    const reset = NOW + 86_400_000;
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 4, resetsAt: reset, asOf: Date.now() },
      ],
    });
    await forceProviderQuota('antigravity-cli');
    expect(W.invalidateModels).toHaveBeenCalledTimes(1);
    expect(W.invalidateModels).toHaveBeenLastCalledWith('antigravity-cli');

    // Same bucket schema with updated utilization does not spuriously invalidate.
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 12, resetsAt: reset + 1000, asOf: Date.now() },
      ],
    });
    await forceProviderQuota('antigravity-cli');
    expect(W.invalidateModels).toHaveBeenCalledTimes(1);

    // Adding a new bucket (plan/tier change) invalidates immediately.
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 1, resetsAt: reset, asOf: Date.now() },
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Five Hour Limit Remaining', window: '5h', usedPercent: 2, resetsAt: reset, asOf: Date.now() },
      ],
    });
    await forceProviderQuota('antigravity-cli');
    expect(W.invalidateModels).toHaveBeenCalledTimes(2);
  });

  it('invalidates the model cache when a provider changes plan class or applicability', async () => {
    W.read = async () => ({ kind: 'not_applicable' });
    await readProviderQuota('claude-code');
    expect(W.invalidateModels).not.toHaveBeenCalled();

    W.read = async () => ({ ...reading(10), calibrationPlan: 'pro' });
    await forceProviderQuota('claude-code');
    expect(W.invalidateModels).toHaveBeenCalledTimes(1);

    W.read = async () => ({ ...reading(15), calibrationPlan: 'pro' });
    await forceProviderQuota('claude-code');
    expect(W.invalidateModels).toHaveBeenCalledTimes(1);

    W.read = async () => ({ ...reading(5), calibrationPlan: 'max' });
    await forceProviderQuota('claude-code');
    expect(W.invalidateModels).toHaveBeenCalledTimes(2);
  });
});

it('watchSessionQuota preserves Antigravity bucket readings when a chat session emits flattened limits (#4705)', async () => {
  watchSessionQuota();
  W.registrations.set('agy-1', { projectPath: '/p', orchestrator: 'antigravity-cli' });
  const reset = NOW + 86_400_000;
  W.read = async () => ({
    kind: 'windows',
    windows: [
      { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 4, resetsAt: reset, asOf: NOW },
      { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Five Hour Limit Remaining', window: '5h', usedPercent: 2, resetsAt: reset, asOf: NOW },
    ],
  });
  await readProviderQuota('antigravity-cli');
  W.chat!({ type: 'usage', agentId: 'agy-1', data: { scope: 'session', limits: [{ window: 'week', utilization: 0.5 }, { window: '5h', utilization: 0.3 }] } });
  await vi.advanceTimersByTimeAsync(0);
  const view = peekProviderQuota('antigravity-cli');
  expect(view.source).toBe('cli_query');
  expect(view.buckets).toHaveLength(2);
  expect(view.weekly).toBeNull();
  expect(view.fiveHour).toBeNull();
});

describe('Antigravity quota failures and samples (#4769)', () => {
  it('names the limited group and reset on explicit starts without declaring the provider exhausted', async () => {
    vi.setSystemTime(AGY_QUOTA_AS_OF);
    W.read = async () => ({ kind: 'windows', windows: AGY_GROUP_QUOTA_WINDOWS });
    await readProviderQuota('antigravity-cli');
    const warning = await providerStartWarning('antigravity-cli');
    expect(warning?.message).toMatch(/Limit reached for Claude and GPT models\. Resets .+Other models/);
    expect(warning?.message).not.toContain('antigravity-cli reports its plan limit reached');
  });

  it('scopes providerStartWarning to the requested model pool (#5906)', async () => {
    vi.setSystemTime(AGY_QUOTA_AS_OF);
    W.read = async () => ({ kind: 'windows', windows: AGY_GROUP_QUOTA_WINDOWS });
    await readProviderQuota('antigravity-cli');

    // Gemini Neon uses the healthy Gemini Models pool -> no false exhaustion warning.
    expect(await providerStartWarning('antigravity-cli', 'gemini-4-neon-high')).toBeUndefined();
    expect(await providerStartWarning('antigravity-cli', 'neon')).toBeUndefined();
    expect(await providerStartWarning('antigravity-cli', 'gemini-helium-high')).toBeUndefined();
    expect(await providerStartWarning('antigravity-cli', 'helium')).toBeUndefined();

    // Claude / GPT models use the exhausted Claude and GPT models pool -> warns.
    const claudeWarn = await providerStartWarning('antigravity-cli', 'claude-sonnet-4-6');
    expect(claudeWarn).toMatchObject({ code: 'quota_exhausted' });
    expect(claudeWarn?.message).toMatch(/Limit reached for Claude and GPT models/);

    const gptWarn = await providerStartWarning('antigravity-cli', 'gpt-5');
    expect(gptWarn).toMatchObject({ code: 'quota_exhausted' });
    expect(gptWarn?.message).toMatch(/Limit reached for Claude and GPT models/);

    // Unknown or default model falls back to provider-wide mixed-pool warning.
    const unknownWarn = await providerStartWarning('antigravity-cli', 'unknown-model');
    expect(unknownWarn?.message).toMatch(/Limit reached for Claude and GPT models\. Resets .+Other models/);

    // Near-limit on Gemini Models warns for Gemini model, not for healthy Claude/GPT model.
    const reset = AGY_QUOTA_AS_OF + 86_400_000;
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 96, resetsAt: reset, asOf: AGY_QUOTA_AS_OF },
        { name: 'agy_bucket', group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: reset, asOf: AGY_QUOTA_AS_OF },
      ],
    });
    await forceProviderQuota('antigravity-cli');
    expect(await providerStartWarning('antigravity-cli', 'gemini-4-neon-high')).toMatchObject({
      code: 'quota_near_limit',
      message: expect.stringContaining('Gemini Models'),
    });
    expect(await providerStartWarning('antigravity-cli', 'claude-sonnet-4-6')).toBeUndefined();
  });

  it.each<[unknown, string]>([
    [new Error('RESOURCE_EXHAUSTED: quota exceeded for 5-hour window'), 'quota'],
    [new Error('HTTP 429 Too Many Requests'), 'quota'],
    [new Error('429 Too Many Requests'), 'quota'],
    [new Error('status: 429'), 'quota'],
    [new Error('You have hit your 5-hour limit'), 'quota'],
    [new Error('Usage limit reached'), 'quota'],
    [Object.assign(new Error('failed'), { code: 'resource_exhausted' }), 'quota'],
    [Object.assign(new Error('failed'), { code: 'quota_exceeded' }), 'quota'],
    [Object.assign(new Error('failed'), { code: 429 }), 'quota'],
  ])('classifies Antigravity quota failure %s as %s', (err, kind) => {
    expect(classifyStartFailure(err)).toBe(kind);
  });

  it.each([
    'Context limit reached',
    'Max turns limit reached',
    'Parse error at line 429',
    'Tool call limit reached',
    'Token limit reached',
  ])('does not misclassify non-quota failure %s as quota', (message) => {
    expect(classifyStartFailure(new Error(message))).toBe('availability');
  });

  it('cools down Antigravity on rate_limited and unclassified quota/resource_exhausted session errors', async () => {
    watchSessionQuota();
    W.registrations.set('agy-1', { projectPath: '/p', orchestrator: 'antigravity-cli' });
    W.chat!({ type: 'error', agentId: 'agy-1', data: { code: 'unknown', message: 'RESOURCE_EXHAUSTED: 5-hour quota exceeded' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(true);
    expect(isProviderCoolingDownNow('antigravity-cli', NOW)).toBe(true);
    expect(W.cooldowns).toEqual([['antigravity-cli', 'quota']]);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS);
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(false);
  });

  it.each(['claude-code', 'codex-cli', 'copilot-cli'] as const)('does not treat code=unknown session messages as quota errors for %s', async (orchestrator) => {
    watchSessionQuota();
    W.registrations.set('a-known', { projectPath: '/p', orchestrator });
    W.chat!({ type: 'error', agentId: 'a-known', data: { code: 'unknown', message: 'RESOURCE_EXHAUSTED: quota exceeded' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await isProviderCoolingDown(orchestrator)).toBe(false);
    expect(W.cooldowns).toEqual([]);
  });

  it('uses an exhausted Antigravity bucket real reset time for cooldown and keeps fiveHour as limitingWindow', async () => {
    const fiveReset = NOW + AUTO_COOLDOWN_QUOTA_MS * 3;
    const weekReset = NOW + 5 * 86_400_000;
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 12, resetsAt: weekReset, asOf: NOW },
        { name: 'agy_bucket', group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 100, limitReached: true, resetsAt: fiveReset, asOf: NOW },
      ],
    });
    await readProviderQuota('antigravity-cli');
    await noteProviderFailure('antigravity-cli', 'quota');
    const projected = antigravityAutoQuota('antigravity-cli', peekProviderQuota('antigravity-cli', { now: NOW }), NOW);
    expect(projected).toMatchObject({ state: 'exhausted', limitingWindow: 'fiveHour', resetsAt: new Date(fiveReset).toISOString() });
    // Cooldown lasts until the real bucket reset time (longer than fixed 30m).
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS * 2);
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(true);
    vi.setSystemTime(fiveReset);
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(false);
  });

  it.each(['noteProviderFailure', 'rate_limited', 'RESOURCE_EXHAUSTED'])('preserves scoped provider limits through %s without exhausting other pools (#5760)', async (producer) => {
    const now = AGY_QUOTA_AS_OF;
    vi.setSystemTime(now);
    W.read = async () => ({ kind: 'windows', windows: AGY_GROUP_QUOTA_WINDOWS });
    await readProviderQuota('antigravity-cli');
    const before = peekProviderQuota('antigravity-cli');
    expect(before.unscopedLimitReached).toBe(false);
    expect(poolQuota('antigravity-cli', before, 'Gemini Models', now).quota.state).toBe('known');
    expect(evaluateQuotaForAgent('antigravity-cli', before, now, { model: 'gemini-3-pro' }).kind).toBe('healthy');

    if (producer === 'noteProviderFailure') {
      await noteProviderFailure('antigravity-cli', 'quota');
    } else {
      const unsubscribe = watchSessionQuota();
      try {
        W.registrations.set('gemini-session', { projectPath: '/p', orchestrator: 'antigravity-cli' });
        W.chat!({ type: 'error', agentId: 'gemini-session', data: producer === 'rate_limited'
          ? { code: 'rate_limited' }
          : { code: 'unknown', message: 'RESOURCE_EXHAUSTED: quota exceeded' } });
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        unsubscribe();
      }
    }

    const quota = peekProviderQuota('antigravity-cli');
    expect(quota).toMatchObject({ state: 'exhausted', unscopedLimitReached: false });
    // The existing partner bucket still anchors the reset; no artificial window was inserted.
    expect(quota.buckets).toHaveLength(4);
    expect(quota.resetsAt).toBe('2026-12-18T19:29:00.000Z');
    expect(quota.otherWindows).toHaveLength(4);
    const remote = JSON.parse(JSON.stringify(maskSyntheticQuotaView('antigravity-cli', quota))) as typeof quota;
    expect(remote.unscopedLimitReached).toBe(false);
    expect(poolQuota('antigravity-cli', remote, 'Gemini Models', now).quota.state).toBe('known');
    expect(evaluateQuotaForAgent('antigravity-cli', remote, now, { model: 'gemini-3-pro' }).kind).toBe('healthy');

    // A new authoritative reading preserves the same scoped provider limit.
    vi.setSystemTime(now + 1);
    const refreshed = (await forceProviderQuota('antigravity-cli')).quota;
    expect(refreshed.unscopedLimitReached).toBe(false);
    expect(poolQuota('antigravity-cli', refreshed, 'Gemini Models', now + 1).quota.state).toBe('known');
  });

  it('preserves the real window name on noteProviderFailure instead of reporting limitingWindow=other', async () => {
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'week', usedPercent: 20, resetsAt: NOW + 5 * 86_400_000, asOf: NOW },
        { name: '5h', usedPercent: 94, resetsAt: NOW + 2 * 3_600_000, asOf: NOW },
      ],
    });
    await readProviderQuota('claude-code');
    await noteProviderFailure('claude-code', 'quota');
    expect(peekProviderQuota('claude-code', { now: NOW })).toMatchObject({
      state: 'low',
      limitingWindow: 'fiveHour',
    });
  });

  it('clears cooldowns.quota when a fresh authoritative read started strictly after the cooldown shows the limiting window below limit', async () => {
    const weekReset = NOW + 5 * 86_400_000;
    const fiveReset = NOW + 3 * 3_600_000;
    await noteProviderFailure('antigravity-cli', 'quota', NOW + AUTO_COOLDOWN_QUOTA_MS * 3);
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(true);

    // Still near limit -> cooldown stays.
    vi.setSystemTime(NOW + 1_000);
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 12, resetsAt: weekReset, asOf: NOW + 1_000 },
        { name: 'agy_bucket', group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 96, resetsAt: fiveReset, asOf: NOW + 1_000 },
      ],
    });
    await forceProviderQuota('antigravity-cli');
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(true);

    // Fresh read started strictly after cooldown.at shows windows below limit -> clears cooldowns.quota.
    vi.setSystemTime(NOW + 2_000);
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 12, resetsAt: weekReset, asOf: NOW + 2_000 },
        { name: 'agy_bucket', group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 0, resetsAt: fiveReset, asOf: NOW + 2_000 },
      ],
    });
    await forceProviderQuota('antigravity-cli');
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(false);
    // Logs the same projected state that was recorded in the sample (LOW-1).
    expect(W.telemetry.at(-1)).toEqual(['antigravity-cli', 'known', true]);
  });

  it('records Antigravity weekly and fiveHour windows (plus buckets by model group) in quota samples', async () => {
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 11, resetsAt: NOW + 86_400_000 * 5, asOf: NOW },
        { name: 'agy_bucket', group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 42, resetsAt: NOW + 3_600_000 * 4, asOf: NOW },
      ],
    });
    await readProviderQuota('antigravity-cli');
    expect(W.samples).toHaveLength(1);
    expect(W.samples[0][0]).toBe('antigravity-cli');
    expect(W.samples[0][1]).toMatchObject({
      state: 'known',
      limitingWindow: 'fiveHour',
      weekly: { usedPercent: 11 },
      fiveHour: { usedPercent: 42 },
      buckets: [
        expect.objectContaining({ group: 'Gemini Models', window: 'weekly', usedPercent: 11 }),
        expect.objectContaining({ group: 'Gemini Models', window: '5h', usedPercent: 42 }),
      ],
    });
    expect(W.telemetry.at(-1)).toEqual(['antigravity-cli', 'known', true]);
  });
});

it('keeps each read and each session report for the burn-rate projection (#4788)', async () => {
  watchSessionQuota();
  W.registrations.set('c-1', { projectPath: '/p', orchestrator: 'claude-code' });
  W.read = async () => reading(10);
  await readProviderQuota('claude-code');
  W.chat!({ type: 'usage', agentId: 'c-1', data: { scope: 'session', limits: [{ window: 'week', utilization: 0.12 }] } });
  expect(W.history.map(([provider, windows]) => [provider, windows.map((w) => w.usedPercent)])).toEqual([['claude-code', [10]], ['claude-code', [12]]]);
  W.history = [];
  W.read = async () => { throw new Error('offline'); };
  await forceProviderQuota('claude-code');
  expect(W.history).toEqual([]);
});

it('says when each cached window was read, by window key, without reading (#4788)', async () => {
  watchSessionQuota();
  W.registrations.set('c-1', { projectPath: '/p', orchestrator: 'claude-code' });
  W.read = async () => ({ kind: 'windows', windows: [
    { name: 'week', usedPercent: 10, resetsAt: NOW + 86_400_000, asOf: NOW },
    { name: '5h', usedPercent: 3, resetsAt: NOW + 3_600_000, asOf: NOW },
  ] });
  expect(peekQuotaWindowTimes('claude-code')).toEqual({});
  await readProviderQuota('claude-code');
  await vi.advanceTimersByTimeAsync(60_000);
  W.chat!({ type: 'usage', agentId: 'c-1', data: { scope: 'session', limits: [{ window: '5h', utilization: 0.2 }] } });
  expect(peekQuotaWindowTimes('claude-code')).toEqual({ weekly: NOW, fiveHour: NOW + 60_000 });
});

it('emits quota signals on reads, session usage, and non-retrying rate_limited errors without exporting cooldowns as plan windows (#4764, #5870)', async () => {
  const signals: ProviderQuotaSignal[] = [];
  const unsub = onProviderQuotaSignal((signal) => signals.push(signal));
  try {
    watchSessionQuota();
    W.registrations.set('a1', { projectPath: '/p', orchestrator: 'claude-code' });
    W.read = async () => reading(95);
    await readProviderQuota('claude-code');
    expect(signals.at(-1)).toEqual({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: NOW });

    W.chat!({ type: 'usage', agentId: 'a1', data: { scope: 'session', limits: [{ window: '5h', utilization: 0.97 }] } });
    expect(signals.at(-1)).toEqual({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: NOW });

    // Transient retrying rate_limited errors do not emit runtime_rate_limited.
    const countBefore = signals.length;
    W.chat!({ type: 'error', agentId: 'a1', data: { code: 'rate_limited', message: 'retry', willRetry: true } });
    expect(signals).toHaveLength(countBefore);

    // Non-retrying rate_limited emits the affected-session signal only.
    _resetProviderQuotaForTesting();
    W.chat!({ type: 'error', agentId: 'a1', data: { code: 'rate_limited', message: 'stopped', willRetry: false } });
    expect(signals.at(-1)).toEqual({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'a1', now: NOW });
    expect(isSyntheticQuotaReset('claude-code', NOW + AUTO_COOLDOWN_QUOTA_MS)).toBe(false);

    // Remote export retains the real reading and contains no cooldown window.
    const realFiveHourReset = NOW + 2 * 60 * 60_000;
    W.chat!({ type: 'usage', agentId: 'a1', data: { scope: 'session', limits: [{ window: '5h', utilization: 0.2, resetsAt: realFiveHourReset }] } });
    const masked = maskSyntheticQuotaView('claude-code', peekProviderQuota('claude-code'));
    expect(masked.resetsAt).toBe(new Date(realFiveHourReset).toISOString());
    expect(masked.fiveHour?.resetsAt).toBe(new Date(realFiveHourReset).toISOString());
    expect(masked.otherWindows ?? []).toHaveLength(0);
  } finally {
    unsub();
  }
});

describe('recheckProviderQuotaCooldown (#4086)', () => {
  it('clears a quota cooldown on later reset, below ceiling, or lower usage than at cooldown time', async () => {
    const oldReset = NOW + 4 * 86_400_000;
    const newReset = NOW + 7 * 86_400_000;

    // 1) Later reset clears even inside QUOTA_CACHE_MS.
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 100, limitReached: true, resetsAt: oldReset, asOf: Date.now() }] });
    await readProviderQuota('claude-code');
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota');
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 0, resetsAt: newReset, asOf: Date.now() }] });
    vi.setSystemTime(NOW + 20_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: false, clearedReason: 'later_reset' });
    expect(await isProviderCoolingDown('claude-code')).toBe(false);

    // 2) Lower usage than at cooldown time clears even when still in near_limit (e.g. 100% -> 96%).
    _resetProviderQuotaForTesting();
    vi.setSystemTime(NOW);
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 100, limitReached: true, resetsAt: oldReset, asOf: Date.now() }] });
    await readProviderQuota('claude-code');
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota');
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 96, resetsAt: oldReset, asOf: Date.now() }] });
    vi.setSystemTime(NOW + 20_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: false, clearedReason: 'lower_usage' });

    // 3) Below ceiling clears when no prior reading existed.
    _resetProviderQuotaForTesting();
    vi.setSystemTime(NOW);
    await noteProviderFailure('claude-code', 'quota');
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 15, resetsAt: newReset, asOf: Date.now() }] });
    vi.setSystemTime(NOW + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: false, clearedReason: 'below_ceiling' });
  });

  it('keeps cooldown when fresh read still shows 100%, limitReached, not_applicable, or failure', async () => {
    const oldReset = NOW + 4 * 86_400_000;
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 100, resetsAt: oldReset, asOf: Date.now() }] });
    await noteProviderFailure('claude-code', 'quota', oldReset);
    vi.setSystemTime(NOW + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(await isProviderCoolingDown('claude-code')).toBe(true);

    // not_applicable keeps cooldown.
    _resetProviderQuotaForTesting();
    vi.setSystemTime(NOW);
    await noteProviderFailure('claude-code', 'quota');
    W.read = async () => ({ kind: 'not_applicable' });
    vi.setSystemTime(NOW + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(await isProviderCoolingDown('claude-code')).toBe(true);

    // Read failure keeps cooldown and preserves 30-minute fallback.
    _resetProviderQuotaForTesting();
    vi.setSystemTime(NOW);
    await noteProviderFailure('claude-code', 'quota');
    W.read = async () => { throw new Error('offline'); };
    vi.setSystemTime(NOW + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS - 1);
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
  });

  it('leaves auth, availability, and unsupported-provider cooldowns untouched without probing', async () => {
    const read = vi.fn(async () => reading(0));
    W.read = read;

    await noteProviderFailure('claude-code', 'auth');
    vi.setSystemTime(NOW + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(read).not.toHaveBeenCalled();

    _resetProviderQuotaForTesting();
    vi.setSystemTime(NOW);
    await noteProviderFailure('claude-code', 'availability');
    vi.setSystemTime(NOW + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(read).not.toHaveBeenCalled();

    vi.setSystemTime(NOW);
    await noteProviderFailure('copilot-cli', 'quota');
    vi.setSystemTime(NOW + 5_000);
    expect(await recheckProviderQuotaCooldown('copilot-cli')).toEqual({ coolingDown: true });
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS - 1);
    expect(await isProviderCoolingDown('copilot-cli')).toBe(true);
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS);
    expect(await isProviderCoolingDown('copilot-cli')).toBe(false);
  });

  it('rate-limits forced rechecks, shares in-flight reads, and rechecks when a newer session event shows room', async () => {
    const unsub = watchSessionQuota();
    try {
      W.registrations.set('a1', { projectPath: '/p', orchestrator: 'claude-code' });
      const oldReset = NOW + 4 * 86_400_000;
      const newReset = NOW + 7 * 86_400_000;

      // In-flight sharing across concurrent rechecks.
      let finish!: (value: PlanQuotaReading) => void;
      const read = vi.fn(() => new Promise<PlanQuotaReading>((resolve) => { finish = resolve; }));
      W.read = read;
      await noteProviderFailure('claude-code', 'quota', oldReset);
      vi.setSystemTime(NOW + 5_000);
      const concurrent = Promise.all([
        recheckProviderQuotaCooldown('claude-code'),
        recheckProviderQuotaCooldown('claude-code'),
        recheckProviderQuotaCooldown('claude-code'),
      ]);
      await vi.advanceTimersByTimeAsync(0);
      finish({ kind: 'windows', windows: [{ name: 'week', usedPercent: 100, limitReached: true, resetsAt: oldReset, asOf: Date.now() }] });
      const results = await concurrent;
      expect(results).toEqual([{ coolingDown: true }, { coolingDown: true }, { coolingDown: true }]);
      expect(read).toHaveBeenCalledTimes(1);

      // Repeated failures and calls inside QUOTA_COOLDOWN_RECHECK_MS do not force extra reads.
      vi.setSystemTime(NOW + 10_000);
      await noteProviderFailure('claude-code', 'quota', oldReset);
      vi.setSystemTime(NOW + 15_000);
      expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
      expect(read).toHaveBeenCalledTimes(1);

      // A newer session usage event showing room triggers a fresh CLI read once QUOTA_COOLDOWN_RECHECK_MS has passed.
      vi.setSystemTime(NOW + 5_000 + QUOTA_COOLDOWN_RECHECK_MS);
      W.chat!({ type: 'usage', agentId: 'a1', data: { scope: 'session', limits: [{ window: 'week', utilization: 0, resetsAt: newReset, status: 'ok' }] } });
      read.mockImplementation(async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 0, resetsAt: newReset, asOf: Date.now() }] }));
      expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: false, clearedReason: 'later_reset' });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      unsub();
    }
  });

  it('does not inherit an expired cooldown anchor on a new failure and keeps a near_limit recheck cooling down', async () => {
    const oldReset = NOW + AUTO_COOLDOWN_QUOTA_MS * 2;
    W.read = async () => ({
      kind: 'windows',
      windows: [{ name: 'week', usedPercent: 100, limitReached: true, resetsAt: oldReset, asOf: Date.now() }],
    });
    await readProviderQuota('claude-code');
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota');

    // Cooldown expires past oldReset.
    const afterExpiry = oldReset + 60_000;
    vi.setSystemTime(afterExpiry);
    expect(await isProviderCoolingDown('claude-code')).toBe(false);

    // New failure starts fresh without inheriting expired anchoredReset / limitingWindow / usedPercent.
    await noteProviderFailure('claude-code', 'quota');
    expect(await isProviderCoolingDown('claude-code')).toBe(true);

    // Near-limit recheck with a later reset and <100% usage must NOT falsely clear.
    W.read = async () => ({
      kind: 'windows',
      windows: [{ name: 'week', usedPercent: 96, resetsAt: afterExpiry + 7 * 86_400_000, asOf: Date.now() }],
    });
    vi.setSystemTime(afterExpiry + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('does not mix anchor fields across different windows without an explicit reset', async () => {
    const unsub = watchSessionQuota();
    try {
      W.registrations.set('a1', { projectPath: '/p', orchestrator: 'claude-code' });
      const fiveReset = NOW + 2 * 3_600_000;
      const weekReset = NOW + 5 * 86_400_000;
      // Active cooldown anchored to 5h (95%, fiveReset).
      W.read = async () => ({
        kind: 'windows',
        windows: [{ name: '5h', usedPercent: 95, limitReached: true, resetsAt: fiveReset, asOf: Date.now() }],
      });
      await readProviderQuota('claude-code');
      vi.setSystemTime(NOW + 10_000);
      await noteProviderFailure('claude-code', 'quota');

      // Session later reports week exceeded (96%, no reset) while 5h is still active;
      // new failure without explicit resetsAt must NOT pair target='weekly' with 5h's fiveReset.
      vi.setSystemTime(NOW + 20_000);
      W.chat!({ type: 'usage', agentId: 'a1', data: { scope: 'session', limits: [{ window: 'week', status: 'exceeded', utilization: 0.96 }] } });
      await noteProviderFailure('claude-code', 'quota');

      // Fresh read still reports week at 96% (near_limit) with weekReset (> fiveReset):
      // must NOT falsely clear as later_reset via 5h's fiveReset.
      W.read = async () => ({
        kind: 'windows',
        windows: [
          { name: 'week', usedPercent: 96, resetsAt: weekReset, asOf: Date.now() },
          { name: '5h', usedPercent: 10, resetsAt: fiveReset, asOf: Date.now() },
        ],
      });
      vi.setSystemTime(NOW + 30_000);
      expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
      expect(await isProviderCoolingDown('claude-code')).toBe(true);
    } finally {
      unsub();
    }
  });

  it('does not inherit an elapsed prev anchor when a second failure arrives during a 30-minute fallback cooldown', async () => {
    const firstReset = NOW + 10 * 60_000;
    const secondReset = NOW + 25 * 60_000;
    W.read = async () => ({
      kind: 'windows',
      windows: [{ name: '5h', usedPercent: 96, resetsAt: firstReset, asOf: Date.now() }],
    });
    await readProviderQuota('claude-code');

    // First failure at T+10s uses 30m fallback (until T+30m10s) and anchors to T+10m.
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota');

    // Second failure at T+15m (after T+10m has elapsed) with explicit 5h reset at T+25m
    // keeps until=T+30m10s but must NOT inherit the elapsed T+10m anchor.
    vi.setSystemTime(NOW + 15 * 60_000);
    await noteProviderFailure('claude-code', 'quota', secondReset);

    // Next near_limit recheck must NOT falsely clear as later_reset.
    W.read = async () => ({
      kind: 'windows',
      windows: [{ name: '5h', usedPercent: 96, resetsAt: secondReset, asOf: Date.now() }],
    });
    vi.setSystemTime(NOW + 15 * 60_000 + 5_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('does not attach target window or usage when noteProviderFailure receives a mismatched explicit resetsAt', async () => {
    const weekReset = NOW + 5 * 86_400_000;
    const fiveReset = NOW + 2 * 3_600_000;
    W.read = async () => ({
      kind: 'windows',
      windows: [{ name: 'week', usedPercent: 100, limitReached: true, resetsAt: weekReset, asOf: Date.now() }],
    });
    await readProviderQuota('claude-code');

    // Mismatched explicit resetsAt (fiveReset !== weekReset) leaves anchor unset.
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota', fiveReset);

    // Near-limit recheck with lower usage (96 < 100) and later reset (> weekReset) must NOT clear.
    W.read = async () => ({
      kind: 'windows',
      windows: [{ name: 'week', usedPercent: 96, resetsAt: weekReset + 86_400_000, asOf: Date.now() }],
    });
    vi.setSystemTime(NOW + 20_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('does not clear a quota cooldown from an in-flight read started before noteProviderFailure that completes at 0%', async () => {
    let finish!: (value: PlanQuotaReading) => void;
    W.read = () => new Promise<PlanQuotaReading>((resolve) => { finish = resolve; });
    const inFlight = readProviderQuota('claude-code');
    await vi.advanceTimersByTimeAsync(1_000);
    await noteProviderFailure('claude-code', 'quota');
    await vi.advanceTimersByTimeAsync(1_000);
    finish(reading(0));
    await inFlight;
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('does not clear a quota cooldown when returned windows are older than QUOTA_STALE_MS', async () => {
    const futureReset = NOW + 7 * 86_400_000;
    await noteProviderFailure('claude-code', 'quota');
    vi.setSystemTime(NOW + 5_000);
    W.read = async () => ({
      kind: 'windows',
      windows: [{ name: 'week', usedPercent: 0, resetsAt: futureReset, asOf: Date.now() - QUOTA_STALE_MS - 1 }],
    });
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual({ coolingDown: true });
    expect(await isProviderCoolingDown('claude-code')).toBe(true);
  });

  it('prunes an already-expired quota cooldown in startRead without logging a false clear', async () => {
    await noteProviderFailure('claude-code', 'quota');
    vi.setSystemTime(NOW + AUTO_COOLDOWN_QUOTA_MS);
    W.logs = [];
    W.read = async () => reading(0);
    await readProviderQuota('claude-code');
    expect(await isProviderCoolingDown('claude-code')).toBe(false);
    expect(W.logs.some((entry) => JSON.stringify(entry).includes('Cleared provider quota cooldown'))).toBe(false);
  });
});

describe('reset tolerances', () => {
  const reset = NOW + 4 * 86_400_000;

  it.each([
    [0, true], [1_000, true], [-1_000, true], [1_001, false], [-1_001, false],
  ])('masks a synthetic reset restated %i ms away: %s', async (offsetMs, masked) => {
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 50, resetsAt: reset, syntheticReset: true, asOf: Date.now() }] });
    await readProviderQuota('claude-code');
    expect(isSyntheticQuotaReset('claude-code', reset + offsetMs)).toBe(masked);
  });

  it.each([
    [0, { coolingDown: false, clearedReason: 'later_reset' }],
    [1, { coolingDown: true }],
    [-1, { coolingDown: true }],
  ])('anchors a failure to a window only at its exact reset: %i ms off', async (offsetMs, expected) => {
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 100, limitReached: true, resetsAt: reset, asOf: Date.now() }] });
    await readProviderQuota('claude-code');
    vi.setSystemTime(NOW + 10_000);
    await noteProviderFailure('claude-code', 'quota', reset + offsetMs);
    // Still near the limit, so only an anchored window's later reset can clear the cooldown.
    W.read = async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 96, resetsAt: reset + 86_400_000, asOf: Date.now() }] });
    vi.setSystemTime(NOW + 20_000);
    expect(await recheckProviderQuotaCooldown('claude-code')).toEqual(expected);
  });
});

describe('pool-scoped quota cooldowns', () => {
  it('isolates a quota cooldown on one pool from sibling pools and clears against that pool reading', async () => {
    const now = AGY_QUOTA_AS_OF;
    vi.setSystemTime(now);
    const weekReset = now + 5 * 86_400_000;
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 1, resetsAt: weekReset, asOf: Date.now(), models: ['gemini-3-pro'] },
        { name: 'agy_bucket', group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt: weekReset, asOf: Date.now(), models: ['claude-sonnet-4-6'] },
      ],
    });
    await readProviderQuota('antigravity-cli');
    vi.setSystemTime(now + 1_000);

    // Session rate limit on Claude/GPT model cools down ONLY Claude and GPT models.
    const unsub = watchSessionQuota();
    try {
      W.registrations.set('agy-claude', { projectPath: '/p', orchestrator: 'antigravity-cli', model: 'claude-sonnet-4-6' } as never);
      W.chat!({ type: 'error', agentId: 'agy-claude', data: { code: 'rate_limited', message: '429 Too Many Requests' } });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      unsub();
    }

    // Provider-wide cooldown is NOT active and Gemini Models is NOT cooling down.
    expect(await isProviderCoolingDown('antigravity-cli')).toBe(false);
    expect(isProviderCoolingDownNow('antigravity-cli', Date.now(), { pool: 'Gemini Models' })).toBe(false);
    expect(isProviderCoolingDownNow('antigravity-cli', Date.now(), { model: 'gemini-3-pro' })).toBe(false);
    // Conservative unscoped check with anyPool: true DOES see the pool-only cooldown.
    expect(isProviderCoolingDownNow('antigravity-cli', Date.now(), { anyPool: true })).toBe(true);
    // Claude and GPT models IS cooling down.
    expect(isProviderCoolingDownNow('antigravity-cli', Date.now(), { pool: 'Claude and GPT models' })).toBe(true);
    expect(isProviderCoolingDownNow('antigravity-cli', Date.now(), { model: 'claude-sonnet-4-6' })).toBe(true);

    // Fresh reading where Claude/GPT recovers clears ONLY that pool's cooldown even if Gemini is high.
    vi.setSystemTime(now + 10_000);
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 98, resetsAt: weekReset, asOf: Date.now(), models: ['gemini-3-pro'] },
        { name: 'agy_bucket', group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: weekReset + 86_400_000, asOf: Date.now(), models: ['claude-sonnet-4-6'] },
      ],
    });
    const rechecked = await recheckProviderQuotaCooldown('antigravity-cli', { pool: 'Claude and GPT models' });
    expect(rechecked).toEqual({ coolingDown: false, clearedReason: 'later_reset' });
    expect(isProviderCoolingDownNow('antigravity-cli', Date.now(), { pool: 'Claude and GPT models' })).toBe(false);
    expect(isProviderCoolingDownNow('antigravity-cli', Date.now(), { anyPool: true })).toBe(false);
  });

  it('scopes providerStartWarning to quota_near_limit for mixed near-limit readings without marking healthy pools limited', async () => {
    const now = AGY_QUOTA_AS_OF;
    vi.setSystemTime(now);
    const weekReset = now + 5 * 86_400_000;
    W.read = async () => ({
      kind: 'windows',
      windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 1, resetsAt: weekReset, asOf: now, models: ['gemini-3-pro'] },
        { name: 'agy_bucket', group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: weekReset, asOf: now, models: ['claude-sonnet-4-6'] },
      ],
    });
    await readProviderQuota('antigravity-cli');

    expect(await providerStartWarning('antigravity-cli', 'gemini-3-pro')).toBeUndefined();
    expect(await providerStartWarning('antigravity-cli', 'claude-sonnet-4-6')).toMatchObject({
      code: 'quota_near_limit',
      message: expect.stringContaining('Claude and GPT models'),
    });
    expect(await providerStartWarning('antigravity-cli')).toMatchObject({
      code: 'quota_near_limit',
      message: expect.stringMatching(/Claude and GPT models is close to its plan limit\..+Other models on antigravity-cli still have quota/),
    });
  });
});
