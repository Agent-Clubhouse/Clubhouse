import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuotaSampler, QUOTA_SAMPLE_INTERVAL_MS, type QuotaSamplerSession } from './quota-sampler';
import type { PlanQuotaReading, QuotaWindow } from '../../shared/helper-routing';
import type { AgentRuntime, ChatEvent } from '../../shared/chat';
import type { QuotaActivity } from '../../shared/quota-pace';
import type { TerminalScreenActivity } from './pty-manager';
import type { AppEvent } from './app-event-bus';
import { watchSessionQuota, _resetProviderQuotaForTesting } from './provider-quota';
import { setQuotaPacingPersistence } from './helper-quota-pacing';

// Exercise the production provider-quota adapter; only its external session/probe sources are replaced.
const adapter = vi.hoisted(() => ({
  registrations: new Map<string, { projectPath: string; orchestrator: string; runtime: 'pty' | 'chat' | 'headless' }>(),
  runtimes: new Map<string, Partial<AgentRuntime>>(),
  screens: new Map<string, TerminalScreenActivity>(),
  hookTimes: new Map<string, number>(),
  headless: new Set<string>(),
  pids: new Set<string>(),
  controls: [] as ChatEvent[],
  screenListeners: new Set<(id: string) => void>(),
  appListeners: new Set<(event: AppEvent) => void>(),
  chatListeners: new Set<(event: ChatEvent) => void>(),
  authListeners: new Set<() => void>(),
  tags: [] as Array<Array<{ group: string | undefined; activity: QuotaActivity | undefined }>>,
  read: vi.fn(async (): Promise<PlanQuotaReading> => ({ kind: 'windows', windows: [] })),
  log: vi.fn(),
}));
vi.mock('../orchestrators', () => ({ getProvider: (id: string) => id === 'antigravity-cli' ? { readPlanQuota: () => adapter.read() } : undefined }));
vi.mock('./log-service', () => ({ appLog: (...args: unknown[]) => adapter.log(...args) }));
vi.mock('../telemetry/feature-events', () => ({ helperQuotaRead: () => {}, helperAutoCooldown: () => {} }));
vi.mock('../telemetry/helper-usage', () => ({ recordQuotaSample: () => {} }));
vi.mock('./agent-registry', () => ({ agentRegistry: {
  get: (id: string) => adapter.registrations.get(id),
  getAllRegistrations: () => new Map(adapter.registrations),
  onAuthChange: (listener: () => void) => { adapter.authListeners.add(listener); return () => { adapter.authListeners.delete(listener); }; },
} }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: (id: string) => adapter.runtimes.get(id) }));
vi.mock('./agent-runtime/chat-event-bus', () => ({ onChatEvent: (listener: (event: ChatEvent) => void) => {
  adapter.chatListeners.add(listener); return () => { adapter.chatListeners.delete(listener); };
} }));
vi.mock('./app-event-bus', () => ({
  onAppEvent: (listener: (event: AppEvent) => void) => { adapter.appListeners.add(listener); return () => { adapter.appListeners.delete(listener); }; },
  hookTurnActivity: (id: string) => adapter.hookTimes.get(id),
}));
vi.mock('./app-event-sources', () => ({ knownAgent: () => undefined }));
vi.mock('./agent-config', () => ({ peekCachedDurableConfig: () => ({ model: 'gemini-3-pro' }) }));
vi.mock('./orchestrator-settings', () => ({ getSettings: () => ({ enabled: ['antigravity-cli'] }) }));
vi.mock('./headless-manager', () => ({ isHeadless: (id: string) => adapter.headless.has(id), hasPid: (id: string) => adapter.pids.has(id) }));
vi.mock('./pty-manager', () => ({
  getTerminalScreenActivity: (id: string) => adapter.screens.get(id),
  onTerminalScreenActivity: (listener: (id: string) => void) => { adapter.screenListeners.add(listener); return () => { adapter.screenListeners.delete(listener); }; },
}));
vi.mock('./quota-history', () => ({
  readQuotaPacingCohorts: () => [], recordQuotaPacingCohorts: () => {},
  recordQuotaHistory: (_provider: string, windows: QuotaWindow[], _now: number, options: { activity?: (window: QuotaWindow) => QuotaActivity | undefined }) => {
    adapter.tags.push(windows.map((window) => ({ group: window.group, activity: options.activity?.(window) })));
  },
}));
vi.mock('electron', async (original) => {
  const real = await original<typeof import('electron')>();
  return { ...real, app: { ...real.app, once: () => {}, removeListener: () => {} } };
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => { vi.useRealTimers(); });

function fixture() {
  let sessions: QuotaSamplerSession[] = [];
  let readers = ['claude-code', 'codex-cli'];
  let notify: (() => void) | undefined;
  const off = vi.fn(() => { notify = undefined; });
  const readQuota = vi.fn(async (_provider: string): Promise<unknown> => undefined);
  const reportError = vi.fn();
  const sampler = new QuotaSampler({
    activeSessions: () => sessions,
    enabledReaders: () => readers,
    readQuota,
    onActivityChanged: (listener) => { notify = listener; return off; },
    reportError,
  });
  return { sampler, readQuota, reportError, off,
    activity: (next: QuotaSamplerSession[]) => { sessions = next; notify?.(); },
    readers: (next: string[]) => { readers = next; },
  };
}
const fixed: QuotaSamplerSession = { provider: 'claude-code', helper: false };

describe('activity-gated quota sampler', () => {
  it('has no probes or timers while idle, samples enabled readers while active, and removes its idle timer', async () => {
    const f = fixture();
    f.sampler.start();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).not.toHaveBeenCalled();
    f.activity([fixed]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota.mock.calls.map(([id]) => id)).toEqual(['claude-code', 'codex-cli']);
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_INTERVAL_MS - 1);
    expect(f.readQuota).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.readQuota).toHaveBeenCalledTimes(4);
    f.activity([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).toHaveBeenCalledTimes(4);
    f.sampler.dispose();
    expect(f.off).toHaveBeenCalledOnce();
  });

  it('does not burst reads when activity toggles and honors enabled-reader changes', async () => {
    const f = fixture();
    f.sampler.start();
    f.readers(['codex-cli']); // The lifecycle adapter filters disabled and quotaKind=unknown providers.
    f.activity([fixed]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota.mock.calls.map(([id]) => id)).toEqual(['codex-cli']);
    f.activity([]);
    f.activity([fixed]);
    f.activity([fixed]);
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_INTERVAL_MS - 1);
    expect(f.readQuota).toHaveBeenCalledOnce();
    f.readers([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.readQuota).toHaveBeenCalledOnce();
    f.sampler.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops admission during an in-flight read and never rearms after disposal', async () => {
    const f = fixture();
    let settle!: () => void;
    f.readQuota.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
    f.activity([fixed]);
    f.sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota).toHaveBeenCalledOnce();
    f.sampler.dispose();
    settle();
    await vi.advanceTimersByTimeAsync(3 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not admit the next provider after the last session goes idle during a slow read', async () => {
    const f = fixture();
    let settle!: () => void;
    f.readQuota.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
    f.activity([fixed]);
    f.sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    f.activity([]);
    settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    f.sampler.stop();
  });

  it('reports a failed reader and retries only on the next cadence through the normal cache/backoff reader', async () => {
    const f = fixture();
    const error = new Error('reader failed');
    f.readQuota.mockRejectedValueOnce(error);
    f.activity([fixed]);
    f.sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.reportError).toHaveBeenCalledWith(error);
    expect(f.readQuota).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).toHaveBeenCalledTimes(4);
    f.sampler.stop();
  });

  it('captures completion-time fixed/helper counts and scopes Antigravity activity to the model pool', () => {
    const f = fixture();
    f.activity([fixed, { ...fixed, helper: true }]);
    const week: QuotaWindow = { name: 'week', usedPercent: 4, asOf: Date.now() };
    expect(f.sampler.activityFor('claude-code', week, [week])).toEqual({ fixedActive: 1, helperActive: 1 });
    f.activity([]);
    expect(f.sampler.activityFor('claude-code', week, [week])).toEqual({ fixedActive: 0, helperActive: 0 });
    const buckets: QuotaWindow[] = ['Gemini Models', 'Claude Models'].map((group) => ({ name: 'agy_bucket', group, window: 'weekly', bucket: 'Weekly limit', usedPercent: 4, asOf: Date.now() }));
    f.activity([{ provider: 'antigravity-cli', helper: false, model: 'gemini-3-pro' }, { provider: 'antigravity-cli', helper: true, model: 'claude-sonnet-4-5' }]);
    expect(f.sampler.activityFor('antigravity-cli', buckets[0], buckets)).toEqual({ fixedActive: 1, helperActive: 0 });
    expect(f.sampler.activityFor('antigravity-cli', buckets[1], buckets)).toEqual({ fixedActive: 0, helperActive: 1 });
    buckets[0].models = ['Gemini Helium', 'Gemini Argon'];
    for (const model of ['gemini-helium-high', 'gemini-future-codename', 'helium', 'argon']) {
      f.activity([{ provider: 'antigravity-cli', helper: false, model }]);
      expect(f.sampler.activityFor('antigravity-cli', buckets[0], buckets)).toEqual({ fixedActive: 1, helperActive: 0 });
      expect(f.sampler.activityFor('antigravity-cli', buckets[1], buckets)).toEqual({ fixedActive: 0, helperActive: 0 });
    }
    f.activity([{ provider: 'antigravity-cli', helper: false }]);
    expect(f.sampler.activityFor('antigravity-cli', buckets[0], buckets)).toBeUndefined();
  });
});


describe('production quota sampler adapter', () => {
  let stop: (() => void) | undefined;
  beforeEach(() => {
    adapter.registrations.clear(); adapter.runtimes.clear(); adapter.screens.clear(); adapter.hookTimes.clear();
    adapter.headless.clear(); adapter.pids.clear(); adapter.controls = []; adapter.tags = [];
    adapter.read.mockReset().mockResolvedValue({ kind: 'windows', windows: [] });
    adapter.log.mockReset();
    _resetProviderQuotaForTesting();
  });
  afterEach(() => {
    stop?.(); stop = undefined;
    setQuotaPacingPersistence(undefined);
    expect(adapter.screenListeners.size).toBe(0);
    expect(adapter.appListeners.size).toBe(0);
    expect(adapter.chatListeners.size).toBe(0);
    expect(adapter.authListeners.size).toBe(0);
  });
  const register = (runtime: 'pty' | 'chat' | 'headless') => adapter.registrations.set('agent', { projectPath: '/project', orchestrator: 'antigravity-cli', runtime });
  const screen = (state: TerminalScreenActivity['state']) => {
    adapter.screens.set('agent', { state, timestamp: Date.now() });
    for (const listener of adapter.screenListeners) listener('agent');
  };
  const terminal = (state: 'running' | 'unknown') => adapter.runtimes.set('agent', {
    isRunning: () => true, getState: () => 'idle', getTurnState: () => state,
  });
  const boot = async () => {
    stop = watchSessionQuota({ backgroundSampling: true });
    await vi.dynamicImportSettled();
    expect(adapter.screenListeners.size).toBe(1);
    expect(adapter.log).not.toHaveBeenCalled();
  };

  it('never polls a hookless terminal idle at its prompt, or infers work from unknown turn state', async () => {
    register('pty'); terminal('unknown'); screen('idle');
    await boot();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(adapter.read).not.toHaveBeenCalled();
    adapter.screens.clear(); // Unknown screen plus unknown hooks is still not positive activity evidence.
    for (const listener of adapter.authListeners) listener();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not treat a missing chat or terminal runtime as active', async () => {
    register('chat');
    await boot();
    expect(vi.getTimerCount()).toBe(0);
    register('pty'); screen('working');
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_INTERVAL_MS);
    expect(adapter.read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['unknown', 'running'] as const)('disarms immediately on screen-idle even when the terminal turn state remains %s', async (state) => {
    register('pty'); terminal(state); screen('working');
    await boot();
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    screen('idle');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(adapter.read).toHaveBeenCalledOnce();
  });

  it('requires explicit headless process liveness when no runtime is present', async () => {
    register('headless');
    await boot();
    expect(vi.getTimerCount()).toBe(0);
    adapter.headless.add('agent');
    for (const listener of adapter.authListeners) listener();
    expect(vi.getTimerCount()).toBe(0);
    adapter.pids.add('agent');
    for (const listener of adapter.authListeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.read).toHaveBeenCalledOnce();
    adapter.headless.delete('agent');
    for (const listener of adapter.authListeners) listener();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['claude-sonnet-4-5', 'unrecognized-live-model', null])('uses the live model %s reported during an in-flight read instead of the saved Gemini model', async (model) => {
    register('chat');
    adapter.controls = [{ type: 'session_info', data: { model: 'gemini-3-pro' } } as ChatEvent];
    adapter.runtimes.set('agent', { isRunning: () => true, getState: () => 'running', getSessionControlEvents: () => adapter.controls });
    let finish!: (reading: PlanQuotaReading) => void;
    adapter.read.mockImplementationOnce(() => new Promise<PlanQuotaReading>((resolve) => { finish = resolve; }));
    await boot();
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.read).toHaveBeenCalledOnce();
    // The runtime retains these current-session reports; the saved config stays Gemini.
    adapter.controls.push(model === null ? { type: 'session_info', data: { model: null } } as ChatEvent
      : { type: 'model_changed', data: { modelId: model } } as ChatEvent);
    finish({ kind: 'windows', windows: ['Gemini Models', 'Claude Models'].map((group) => ({
      name: 'agy_bucket', group, bucket: 'Weekly limit', window: 'weekly', usedPercent: 10, asOf: Date.now(),
    })) });
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.tags).toEqual([[
      { group: 'Gemini Models', activity: model === 'claude-sonnet-4-5' ? { fixedActive: 0, helperActive: 0 } : undefined },
      { group: 'Claude Models', activity: model === 'claude-sonnet-4-5' ? { fixedActive: 1, helperActive: 0 } : undefined },
    ]]);
  });

  it('falls back to the saved model only before the live session has reported a model', async () => {
    register('chat');
    adapter.runtimes.set('agent', { isRunning: () => true, getState: () => 'running', getSessionControlEvents: () => [] });
    adapter.read.mockResolvedValue({ kind: 'windows', windows: [{ name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 10, asOf: Date.now() }] });
    await boot();
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.tags).toEqual([[{ group: 'Gemini Models', activity: { fixedActive: 1, helperActive: 0 } }]]);
  });
});
