import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Action, FailoverProviderStep } from '../../../shared/actions';
import type { PreservedQueuedMessage, RuntimePendingSnapshot } from '../../../shared/chat';
import { classifyQuota, type QuotaView, type QuotaWindow } from '../../../shared/helper-routing';
import type { DurableAgentConfig, DurableConfigUpdates, OrchestratorId } from '../../../shared/types';
import type { SpawnAgentParams } from '../agent-spawn-request';
import type { KillAgentOptions } from '../agent-stop';
import type { StepContext } from './engine-ports';

interface CommitOptions { commit?: (apply: () => void) => void }
interface FakeAgent {
  config: DurableAgentConfig;
  running: boolean;
  registeredOrchestrator?: OrchestratorId;
  registeredModel?: string | null;
  pending: RuntimePendingSnapshot;
  runtime: object;
  release: (discard?: boolean) => void;
}

const h = vi.hoisted(() => ({
  agents: new Map<string, FakeAgent>(),
  queues: new Map<string, PreservedQueuedMessage[]>(),
  quota: {} as Record<string, Partial<QuotaView>>,
  windows: {} as Record<string, QuotaWindow[]>,
  coolingDown: vi.fn<(provider: string, now?: number, opts?: { pool?: string; model?: string; anyPool?: boolean }) => boolean>(),
  getConfig: vi.fn<(path: string, id: string) => Promise<DurableAgentConfig | null>>(),
  stop: vi.fn<(id: string, path: string, provider: OrchestratorId, trigger: string, options: KillAgentOptions) => Promise<void>>(),
  spawn: vi.fn<(params: SpawnAgentParams) => Promise<void>>(),
  saveQueue: vi.fn<(id: string, messages: PreservedQueuedMessage[], options?: CommitOptions) => Promise<number>>(),
  removeQueue: vi.fn<(id: string, ids: string[]) => Promise<void>>(),
  update: vi.fn<(path: string, id: string, updates: DurableConfigUpdates, beforeCommit?: () => void) => Promise<void>>(),
  build: vi.fn(),
  notice: vi.fn(),
  toast: vi.fn(),
  audit: vi.fn(),
  record: vi.fn<(key: string, provider: string, now: number) => Promise<void>>(),
  logFailure: vi.fn(),
  byHand: false,
}));

const durableId = 'agent-1';
const work = 'dispatcher-work';
const chat = 'dispatcher-chat';
vi.mock('../agent-config', () => ({
  getDurableConfig: (path: string, id: string) => h.getConfig(path, id),
  updateDurableConfig: h.update,
}));
vi.mock('../agent-registry', () => ({
  DEFAULT_ORCHESTRATOR: 'claude-code',
  agentRegistry: {
    get: (id: string) => {
      const entry = h.agents.get(id);
      if (!entry?.running) return undefined;
      return {
        orchestrator: entry.registeredOrchestrator ?? entry.config.orchestrator ?? 'claude-code',
        ...(entry.registeredModel !== undefined && { model: entry.registeredModel }),
      };
    },
  },
  readProjectOrchestrator: async (): Promise<undefined> => undefined,
}));
vi.mock('../agent-system', () => ({
  isAgentRunning: (id: string) => !!h.agents.get(id)?.running, isAgentStarting: () => false, isAgentStopping: () => false,
  checkAvailability: async () => ({ available: true }),
  killAgent: h.stop, waitForAgentStopped: async (id: string) => !h.agents.get(id)?.running, spawnAgent: h.spawn,
}));
vi.mock('../app-event-sources', () => ({ knownAgent: (id: string) => id === durableId ? { projectPath: '/project' } : undefined }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: (id: string) => h.agents.get(id)?.running ? h.agents.get(id)!.runtime : undefined }));
vi.mock('../agent-runtime/chat-drivers', () => ({ resolveChatDriver: () => ({ id: 'chat' }) }));
vi.mock('../agent-runtime/launch-runtime-preference', () => ({ resolveLaunchRuntimePreference: () => ({ mode: 'chat' }) }));
vi.mock('../agent-runtime/stale-session', () => ({ noteNextStartNotice: h.notice }));
vi.mock('../annex-permission-queue', () => ({ listPendingForAgent: (): [] => [] }));
vi.mock('../dispatcher/dispatcher-models', () => ({ getDispatcherModels: () => ({ byHand: h.byHand }) }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  isDispatcherEnabled: () => true, isDispatcherIdentityAgentId: () => false, getDispatcherPath: () => '/dispatcher',
  getDispatcherChatPath: () => '/chat', dispatcherDisplayName: () => 'Dispatcher',
  getDispatcherRoleAgent: (role: string) => ({ agentId: `dispatcher-${role}`, savedProvider: 'claude-code' }),
  withDispatcherQuotaProviderMove: async (_role: unknown, _provider: unknown, _ids: unknown, move: () => Promise<void>) => move(),
}));
vi.mock('../free-agent-settings', () => ({ agentAccess: () => 'ask' }));
vi.mock('../log-failure', () => ({ logFailure: h.logFailure }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../notification-service', () => ({ getSettings: () => ({ enabled: true }), sendNotification: h.toast }));
vi.mock('../provider-move-bootstrap', () => ({
  MAX_PRESERVED_FILE_BYTES: 32 * 1024,
  validatePreservedQueue: (messages: PreservedQueuedMessage[]) => {
    if (new Set(messages.map(m => m.messageId)).size !== messages.length) throw new Error('Conflicting message IDs.');
  },
  buildProviderMoveBootstrap: h.build, readPreservedQueue: async (id: string) => h.queues.get(id) ?? [], savePreservedQueue: h.saveQueue,
  removePreservedQueueMessages: h.removeQueue, clearPreservedQueue: async (id: string, options?: CommitOptions) => {
    if (options?.commit) options.commit(() => h.queues.delete(id));
    else h.queues.delete(id);
  },
  formatPreservedQueueChunk: (messages: PreservedQueuedMessage[]) => ({ text: messages.map((m) => m.text).join('\n'), deliveredIds: messages.map((m) => m.messageId) }),
}));
vi.mock('../provider-quota', () => ({
  isProviderCoolingDownNow: (provider: string, now?: number, opts?: { pool?: string; model?: string; anyPool?: boolean }) => h.coolingDown(provider, now, opts),
  peekProviderQuota: (provider: string, options: { model?: string; now?: number }) => h.windows[provider]
    ? classifyQuota(h.windows[provider], options.now ?? Date.now(), options)
    : h.quota[provider] ?? { state: 'known', weekly: { usedPercent: 20 } },
}));
vi.mock('../settings-audit', () => ({
  appendSettingsAudit: h.audit, withSettingsSurface: (_surface: unknown, _actor: unknown, run: () => unknown) => run(),
}));
vi.mock('./helper-auto-step', () => ({ actionAuditActor: () => ({ surface: 'system' }) }));

import { quotaFailoverStep } from './quota-failover-host';

const input: FailoverProviderStep = {
  kind: 'failover_provider', target: { kind: 'agent', agentId: durableId }, fallbackProviders: ['codex-cli'], allowLossyHandoff: true,
};
const both: FailoverProviderStep = { ...input, target: { kind: 'dispatcher', role: 'both' } };
const ctx: StepContext = { action: { id: 'action', owner: { kind: 'user' } } as Action, chain: [], runId: 'run',
  failoverLedger: { get: () => undefined, record: h.record } };
const idle: RuntimePendingSnapshot = { pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [], hasActiveTurn: false, inFlightToolCount: 0 };
const message = (messageId: string, text: string): PreservedQueuedMessage => ({ messageId, source: 'user', queuedAt: 10, text });
const unconfirmed = new Set<string>();
const agent = (id: string) => h.agents.get(id)!;
const spawns = (id: string) => h.spawn.mock.calls.map(([params]) => params).filter((params) => params.agentId === id);

function addAgent(id: string, name: string): void {
  const release = vi.fn<(discard?: boolean) => void>();
  h.agents.set(id, {
    running: false, pending: idle, release,
    config: { id, name, color: 'blue', createdAt: '2026-12-12T00:00:00.000Z', orchestrator: 'claude-code', access: 'ask', freeAgentMode: false, lastSessionId: `${id}-session` },
    runtime: { kind: 'chat', isRunning: () => agent(id).running, getPendingSnapshot: () => agent(id).pending,
      freezeQueueForStop: () => ({ snapshot: () => agent(id).pending, retainsQueue: () => agent(id).running && !unconfirmed.has(id), release }), getSessionId: () => 'session-1' },
  });
}

function runDispatcher(): void {
  for (const [id, text] of [[work, 'plan the release'], [chat, 'answer the user']]) {
    agent(id).running = true;
    agent(id).pending = { ...idle, queuedMessages: [message(`${id}-q`, text)] };
  }
}

beforeEach(() => {
  unconfirmed.clear();
  h.agents.clear();
  h.queues.clear();
  h.quota = {};
  h.windows = {};
  h.coolingDown.mockReset();
  h.coolingDown.mockReturnValue(false);
  h.byHand = false;
  addAgent(durableId, 'Release lead');
  addAgent(work, 'Dispatcher');
  addAgent(chat, 'Dispatcher chat');
  h.getConfig.mockImplementation(async (_path, id) => structuredClone(h.agents.get(id)?.config ?? null));
  h.stop.mockImplementation(async (id, _path, _provider, _trigger, options) => { options.beforeStop?.(); agent(id).running = false; });
  h.spawn.mockImplementation(async (params) => {
    params.beforeCreate?.();
    agent(params.agentId).running = true;
    params.onOutcome?.({ runtime: 'chat', resumed: !!params.resume });
  });
  h.update.mockImplementation(async (_path, id, updates, beforeCommit) => {
    beforeCommit?.();
    Object.assign(agent(id).config, updates);
  });
  h.build.mockImplementation(async (id: string, _move: unknown, queue: PreservedQueuedMessage[]) => (
    { text: `A lossy handoff for ${id}`, routedSummary: 'Summary handoff', deliveredQueuedIds: queue.map((m) => m.messageId) }));
  h.saveQueue.mockImplementation(async (id, messages, options) => {
    if (options?.commit) options.commit(() => h.queues.set(id, messages));
    else h.queues.set(id, messages);
    return messages.length;
  });
  h.removeQueue.mockImplementation(async (id, ids) => { h.queues.set(id, (h.queues.get(id) ?? []).filter((m) => !ids.includes(m.messageId))); });
});

describe('quota failover host integration', () => {
  it('keeps sleeping agents asleep and records a pending summary bootstrap and notice', async () => {
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'done', detail: expect.stringContaining('lossy summary handoff') });
    expect(agent(durableId).config).toMatchObject({ orchestrator: 'codex-cli', access: 'ask', freeAgentMode: false,
      providerMove: { reason: 'quota_failover_action', targetProvider: 'codex-cli', bootstrapPending: true } });
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.notice).toHaveBeenCalledExactlyOnceWith(durableId, expect.objectContaining({ message: expect.stringContaining('lossy summary handoff') }));
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ key: 'orchestrator', before: 'claude-code', after: 'codex-cli', outcome: 'ok' }));
  });

  it('rejects conflicting prior work before writing or stopping either role', async () => {
    runDispatcher();
    const prior = [message(chat + '-q', 'different work')];
    h.queues.set(chat, prior);
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'failed' });
    expect(h.saveQueue).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.queues.get(chat)).toEqual(prior);
  });

  it('restores earlier saved work on a refused close with proven live custody', async () => {
    const prior = [message('prior', 'still saved')];
    h.queues.set(durableId, prior);
    const live = agent(durableId);
    live.running = true;
    live.pending = { ...idle, queuedMessages: [message('later', 'still live')] };
    Object.assign(live.runtime, { freezeQueueForStop: () => ({ snapshot: () => live.pending, release: live.release, retainsQueue: () => true }) });
    h.stop.mockImplementationOnce(async (_id, _path, _provider, _trigger, options) => {
      options.beforeStop?.();
      throw new Error('close refused');
    });
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'failed' });
    expect(h.queues.get(durableId)).toEqual(prior);
    expect(h.saveQueue).toHaveBeenCalledTimes(2);
    expect(live.release).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('preserves queued work before stopping, launches with a fresh session and clears delivered messages after success', async () => {
    const queued = message('queued-1', 'finish deployment review');
    agent(durableId).running = true;
    agent(durableId).pending = { ...idle, queuedMessages: [queued], hasActiveTurn: true };
    h.quota['claude-code'] = { state: 'exhausted' };
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'done' });
    expect(h.saveQueue).toHaveBeenCalledExactlyOnceWith(durableId, [queued], { strictCount: true });
    expect(h.saveQueue.mock.invocationCallOrder[0]).toBeLessThan(h.stop.mock.invocationCallOrder[0]);
    expect(h.stop.mock.invocationCallOrder[0]).toBeLessThan(h.spawn.mock.invocationCallOrder[0]);
    expect(h.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      orchestrator: 'codex-cli', resume: false, unattended: true, mission: `A lossy handoff for ${durableId}`, providerMoveBootstrapHandled: true,
      missionRouted: [{ text: 'Summary handoff', fromClubhouse: true }],
    }));
    expect(h.removeQueue).toHaveBeenCalledExactlyOnceWith(durableId, ['queued-1']);
    expect(agent(durableId).config.providerMove?.bootstrapPending).toBe(false);
  });

  it('refuses an interaction that arrived during preparation without stopping or changing configuration', async () => {
    agent(durableId).running = true;
    agent(durableId).pending = { ...idle, queuedMessages: [message('queued-1', 'follow up')] };
    h.saveQueue.mockImplementationOnce(async () => {
      agent(durableId).pending = { ...agent(durableId).pending, pendingQuestionIds: ['question'], hasActiveTurn: true };
      return 1;
    });
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('pending permission or question') });
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(agent(durableId).release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('uses the same shared-model single role refusal with and without dry run', async () => {
    const singleRole: FailoverProviderStep = { ...input, target: { kind: 'dispatcher', role: 'work' } };
    const preview = await quotaFailoverStep(singleRole, ctx, true);
    expect(preview).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('Choose models yourself') });
    expect(h.audit).not.toHaveBeenCalled();
    expect(await quotaFailoverStep(singleRole, ctx, false)).toEqual({ kind: preview.kind, detail: preview.detail, outcome: preview.outcome });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'refused', code: 'shared_dispatcher_provider' }));
  });

  it.each([
    ['unknown', { state: 'unknown', unknownReason: 'stale' }, true],
    ['partly stale', { state: 'known', weekly: null, incompleteWindows: ['weekly'] }, true],
    ['known', { state: 'known' }, false],
  ] as Array<[string, Partial<QuotaView>, boolean]>)('previews whether the fallback headroom was verified when its quota is %s', async (_name, quota, unverified) => {
    h.quota['codex-cli'] = quota;
    const result = await quotaFailoverStep(input, ctx, true);
    expect(result.outcome).toBe('done');
    expect(result.detail.includes('codex-cli: headroom unverified (quota unknown).')).toBe(unverified);
  });

  it('refuses a fallback candidate provider with an active pool-only cooldown via anyPool: true', async () => {
    const agyFallback: FailoverProviderStep = { ...input, fallbackProviders: ['antigravity-cli'] };
    h.coolingDown.mockImplementation((provider, _now, opts) => provider === 'antigravity-cli' && opts?.anyPool === true);

    const preview = await quotaFailoverStep(agyFallback, ctx, true);
    expect(preview).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('in provider cooldown') });
    expect(h.coolingDown).toHaveBeenCalledWith('antigravity-cli', expect.any(Number), { anyPool: true });
  });
});

describe('when a running agent may be stopped', () => {
  const run = async (pending: Partial<RuntimePendingSnapshot>, dryRun: boolean) => {
    agent(durableId).running = true;
    agent(durableId).pending = { ...idle, ...pending };
    return quotaFailoverStep(input, ctx, dryRun);
  };

  it.each([true, false])('never during a tool call, even at the limit (dry run: %s)', async (dryRun) => {
    h.quota['claude-code'] = { state: 'exhausted' };
    expect(await run({ hasActiveTurn: true, inFlightToolCount: 1 }, dryRun)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('tool call is still running') });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it.each([true, false])('not mid-turn while its provider still has quota (dry run: %s)', async (dryRun) => {
    h.quota['claude-code'] = { state: 'near_limit' };
    expect(await run({ hasActiveTurn: true }, dryRun)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('claude-code has not reached its limit') });
    expect(h.stop).not.toHaveBeenCalled();
  });

  const reached = (name: string): QuotaWindow => ({ name, usedPercent: 100, limitReached: true, asOf: Date.now() });

  it.each([
    ['claude-opus-5-5', 'week_opus', 'opus'],
    ['claude-opus-5-5[1m]', 'week_opus', undefined],
    ['opus[1m]', 'week_opus', 'opus[1m]'],
    ['claude-sonnet-5-5', 'week_sonnet', 'sonnet'],
    ['claude-3-5-sonnet-20241022', 'week_sonnet', 'default'],
    ['claude-fable-5-2', 'week:Fable', undefined],
  ])('mid-turn finds the per-model limit of live Claude model %s', async (activeModel, window, saved) => {
    agent(durableId).config.model = saved;
    h.windows['claude-code'] = [reached(window)];
    expect(await run({ hasActiveTurn: true, activeModel }, true)).toMatchObject({ outcome: 'done' });
  });

  it('mid-turn ignores another Claude model’s limit', async () => {
    h.windows['claude-code'] = [reached('week_opus')];
    expect(await run({ hasActiveTurn: true, activeModel: 'claude-sonnet-5-5' }, true)).toMatchObject({
      outcome: 'failed', detail: expect.stringContaining('claude-code has not reached its limit'),
    });
  });

  it('mid-turn on a grouped limit only when its own model group is out', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.model = 'gemini-3-pro';
    h.quota['claude-code'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    expect(await run({ hasActiveTurn: true }, true)).toMatchObject({ outcome: 'failed' });
    h.quota['claude-code'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Gemini Models' }] };
    expect(await run({ hasActiveTurn: true }, true)).toMatchObject({ outcome: 'done' });
  });

  it('refuses mid-turn grouped failover when live activeModel is in a non-exhausted group even if saved config.model is exhausted', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.orchestrator = 'antigravity-cli';
    agent(durableId).config.model = 'claude-opus-4-6';
    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    expect(await run({ hasActiveTurn: true, activeModel: 'gemini-3-pro' }, false)).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining('antigravity-cli has not reached its limit'),
    });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it('allows mid-turn grouped failover when live activeModel is in an exhausted group even if saved config.model is non-exhausted or unset', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.orchestrator = 'antigravity-cli';
    agent(durableId).config.model = 'gemini-3-pro';
    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    expect(await run({ hasActiveTurn: true, activeModel: 'claude-opus-4-6' }, true)).toMatchObject({ outcome: 'done' });

    agent(durableId).config.model = undefined;
    expect(await run({ hasActiveTurn: true, activeModel: 'claude-opus-4-6' }, false)).toMatchObject({ outcome: 'done' });
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(agent(durableId).config.providerMove?.previousModel).toBe('claude-opus-4-6');
  });

  it('conservatively refuses mid-turn grouped failover when live activeModel is explicitly null despite exhausted saved config.model', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.orchestrator = 'antigravity-cli';
    agent(durableId).config.model = 'claude-opus-4-6';
    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    expect(await run({ hasActiveTurn: true, activeModel: null }, false)).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining('antigravity-cli has not reached its limit'),
    });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it('conservatively refuses mid-turn grouped failover on an auto-switched provider when live active model is unknown', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.orchestrator = 'claude-code';
    agent(durableId).config.model = 'claude-opus-4-6';
    agent(durableId).registeredOrchestrator = 'antigravity-cli';
    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    expect(await run({ hasActiveTurn: true }, false)).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining('antigravity-cli has not reached its limit'),
    });
    expect(h.stop).not.toHaveBeenCalled();
  });

  it('uses registration.model on an auto-switched provider when pending.activeModel is absent', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.orchestrator = 'claude-code';
    agent(durableId).config.model = 'claude-opus-4-6';
    agent(durableId).registeredOrchestrator = 'antigravity-cli';
    agent(durableId).registeredModel = 'gemini-3-pro';
    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    expect(await run({ hasActiveTurn: true }, true)).toMatchObject({ outcome: 'failed' });

    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Gemini Models' }] };
    expect(await run({ hasActiveTurn: true }, true)).toMatchObject({ outcome: 'done' });
  });

  it('uses session control events when pending.activeModel is absent', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.orchestrator = 'antigravity-cli';
    agent(durableId).config.model = 'claude-opus-4-6';
    Object.assign(agent(durableId).runtime, {
      getSessionControlEvents: () => [
        { type: 'session_info', data: { model: 'claude-opus-4-6' } },
        { type: 'model_changed', data: { modelId: 'gemini-3-pro' } },
      ],
    });
    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    expect(await run({ hasActiveTurn: true }, true)).toMatchObject({ outcome: 'failed' });

    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Gemini Models' }] };
    expect(await run({ hasActiveTurn: true }, true)).toMatchObject({ outcome: 'done' });
  });

  it('rejects failover when saved config.model changes between pre-check and commit', async () => {
    agent(durableId).config.model = 'claude-opus-4-6';
    const initial = structuredClone(agent(durableId).config);
    h.getConfig.mockImplementationOnce(async () => {
      agent(durableId).config.model = 'claude-sonnet-4-6';
      return initial;
    });
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining('settings changed before failover'),
    });
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(agent(durableId).config.model).toBe('claude-sonnet-4-6');
  });

  it('re-checks live activeModel before stopping when model changes mid-session during preparation', async () => {
    const bucket = { bucket: 'b', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true };
    agent(durableId).config.orchestrator = 'antigravity-cli';
    agent(durableId).config.model = 'claude-opus-4-6';
    agent(durableId).running = true;
    agent(durableId).pending = { ...idle, hasActiveTurn: true, activeModel: 'claude-opus-4-6', queuedMessages: [message('queued-1', 'keep going')] };
    h.quota['antigravity-cli'] = { state: 'exhausted', unscopedLimitReached: false, buckets: [{ ...bucket, group: 'Claude and GPT models' }] };
    h.saveQueue.mockImplementationOnce(async () => {
      agent(durableId).pending = { ...agent(durableId).pending, activeModel: 'gemini-3-pro' };
      return 1;
    });
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining('antigravity-cli has not reached its limit'),
    });
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('refuses a tool call that starts just before the stop, and puts the saved queue back', async () => {
    agent(durableId).running = true;
    agent(durableId).pending = { ...idle, queuedMessages: [message('queued-1', 'follow up')] };
    h.stop.mockImplementationOnce(async (_id, _path, _provider, _trigger, options) => {
      options.beforeStop?.();
      agent(durableId).pending = { ...agent(durableId).pending, inFlightToolCount: 1 };
      options.beforeStop?.();
    });
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('tool call') });
    expect(agent(durableId).running).toBe(true);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.queues.has(durableId)).toBe(false);
    expect(agent(durableId).release).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe('moving both Dispatcher roles', () => {
  beforeEach(runDispatcher);

  /** Restarted where it was: same provider and session, with its queued work delivered. */
  function expectRestored(id: string, text: string): void {
    expect(spawns(id)).toEqual([expect.objectContaining({ orchestrator: 'claude-code', resume: true, sessionId: `${id}-session`, mission: text })]);
    expect(agent(id)).toMatchObject({ running: true, config: { orchestrator: 'claude-code' } });
    expect(agent(id).config.providerMove).toBeUndefined();
    expect(h.queues.get(id) ?? []).toEqual([]);
  }

  function expectMoved(id: string): void {
    expect(spawns(id)).toEqual([expect.objectContaining({ orchestrator: 'codex-cli', resume: false, mission: `A lossy handoff for ${id}` })]);
    expect(agent(id)).toMatchObject({ running: true, config: { orchestrator: 'codex-cli' } });
  }

  it('stops both before changing either, then restarts both with their own handoff and queue', async () => {
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'done' });
    expect(Math.max(...h.stop.mock.invocationCallOrder)).toBeLessThan(Math.min(...h.record.mock.invocationCallOrder));
    expect(Math.max(...h.record.mock.invocationCallOrder)).toBeLessThan(Math.min(...h.update.mock.invocationCallOrder));
    for (const id of [work, chat]) {
      expectMoved(id);
      expect(agent(id).config.providerMove?.bootstrapPending).toBe(false);
      expect(h.queues.get(id)).toEqual([]);
      expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: id, after: 'codex-cli', outcome: 'ok' }));
    }
  });

  it('restarts work on its own provider when chat refuses to stop', async () => {
    h.stop.mockImplementation(async (id, _path, _provider, _trigger, options) => {
      if (id === chat) agent(chat).pending = { ...agent(chat).pending, pendingPermissionIds: ['permission'] };
      options.beforeStop?.();
      agent(id).running = false;
    });
    const result = await quotaFailoverStep(both, ctx, false);
    expect(result).toMatchObject({ outcome: 'failed', detail: expect.stringMatching(/pending permission or question.*\(work\) was restarted on claude-code/) });
    expectRestored(work, 'plan the release');
    expect(agent(chat).running).toBe(true);
    expect(spawns(chat)).toEqual([]);
    expect(h.queues.has(chat)).toBe(false);
    expect(h.record).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('also restarts a role whose stop reported a failure after it went down', async () => {
    h.stop.mockImplementation(async (id, _path, _provider, _trigger, options) => {
      options.beforeStop?.();
      agent(id).running = false;
      if (id === chat) throw new Error('Timed out waiting for agent exit');
    });
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('Timed out') });
    expectRestored(work, 'plan the release');
    expectRestored(chat, 'answer the user');
  });

  it('keeps the saved queue and says so when a stop times out with the agent still up', async () => {
    h.stop.mockImplementation(async (id, _path, _provider, _trigger, options) => {
      options.beforeStop?.();
      if (id === chat) {
        unconfirmed.add(id);
        throw new Error('Timed out waiting for agent exit');
      }
      agent(id).running = false;
    });
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('did not finish stopping') });
    expectRestored(work, 'plan the release');
    expect(spawns(chat)).toEqual([]);
    expect(h.queues.get(chat)).toHaveLength(1);
  });

  it.each(['ledger', 'config'])('restarts both on their own provider when the %s cannot be saved', async (stage) => {
    if (stage === 'ledger') h.record.mockRejectedValue(new Error('disk full'));
    else h.update.mockRejectedValue(new Error('disk full'));
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('disk full') });
    expectRestored(work, 'plan the release');
    expectRestored(chat, 'answer the user');
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: work, after: 'claude-code', outcome: 'refused' }));
  });

  it('restarts each role where its record says when only the first was saved', async () => {
    h.update.mockImplementation(async (_path, id, updates) => {
      if (id === chat) throw new Error('disk full');
      Object.assign(agent(id).config, updates);
    });
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'failed' });
    expectMoved(work);
    expectRestored(chat, 'answer the user');
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: work, after: 'codex-cli', outcome: 'ok' }));
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: chat, after: 'claude-code', outcome: 'refused' }));
  });

  it('keeps the queue and tells the user when a rollback restart fails too, and still restores the other role', async () => {
    h.record.mockRejectedValue(new Error('disk full'));
    const start = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation(async (params) => { if (params.agentId === work) throw new Error('no cli'); return start(params); });
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('could not be restarted on claude-code: no cli.') });
    expect(h.queues.get(work)).toHaveLength(1);
    expect(h.notice).toHaveBeenCalledWith(work, expect.objectContaining({ code: 'quota_failover_rollback_failed' }));
    expect(h.toast).toHaveBeenCalledWith('Provider failover did not finish', expect.stringContaining('queued messages are saved'), expect.any(Boolean));
    expect(h.logFailure).toHaveBeenCalled();
    expectRestored(chat, 'answer the user');
  });

  it.each(['throws', 'does not start'])('restarts chat when the work restart %s, and reports it', async (how) => {
    const start = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation(async (params) => {
      if (params.agentId !== work) return start(params);
      if (how === 'throws') throw new Error('no cli');
      params.onOutcome?.({ runtime: 'not_started', resumed: false, notStarted: 'start_failed', failure: 'no cli' });
    });
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringMatching(/\(work\) was moved but could not restart: no cli\./) });
    expectMoved(chat);
    expect(agent(work).config.providerMove?.bootstrapPending).toBe(true);
    expect(h.queues.get(work)).toHaveLength(1);
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: work, after: 'codex-cli', outcome: 'ok' }));
  });

  it('logs failed bookkeeping after a restart without failing the move or holding up chat', async () => {
    h.removeQueue.mockRejectedValueOnce(new Error('queue locked'));
    const save = h.update.getMockImplementation()!;
    h.update.mockImplementation(async (path, id, updates, beforeCommit) => {
      if (id === work && updates.providerMove?.bootstrapPending === false) throw new Error('disk full');
      return save(path, id, updates, beforeCommit);
    });
    expect(await quotaFailoverStep(both, ctx, false)).toMatchObject({ outcome: 'done' });
    expectMoved(work);
    expectMoved(chat);
    expect(agent(chat).config.providerMove?.bootstrapPending).toBe(false);
    expect(h.logFailure).toHaveBeenCalledTimes(2);
  });
});
