import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Action, FailoverProviderStep } from '../../../shared/actions';
import type { PreservedQueuedMessage, RuntimePendingSnapshot } from '../../../shared/chat';
import type { DurableAgentConfig, DurableConfigUpdates } from '../../../shared/types';
import type { StepContext } from './engine-ports';

const h = vi.hoisted(() => ({
  safe: vi.fn<() => RuntimePendingSnapshot>(),
  stop: vi.fn(),
  spawn: vi.fn(),
  saveQueue: vi.fn(),
  removeQueue: vi.fn(),
  update: vi.fn<(path: string, id: string, updates: DurableConfigUpdates, beforeCommit?: () => void) => Promise<void>>(),
  build: vi.fn(),
  release: vi.fn(),
  notice: vi.fn(),
  toast: vi.fn(),
  audit: vi.fn(),
  record: vi.fn(),
  running: false,
  byHand: false,
  config: null as unknown as DurableAgentConfig,
}));

const durableId = 'agent-1';
vi.mock('../agent-config', () => ({
  getDurableConfig: async () => structuredClone(h.config),
  updateDurableConfig: h.update,
}));
vi.mock('../agent-registry', () => ({
  DEFAULT_ORCHESTRATOR: 'claude-code',
  agentRegistry: { get: () => h.running ? { orchestrator: 'claude-code' } : undefined },
  readProjectOrchestrator: async (): Promise<undefined> => undefined,
}));
vi.mock('../agent-system', () => ({
  isAgentRunning: () => h.running, isAgentStarting: () => false, isAgentStopping: () => false,
  checkAvailability: async () => ({ available: true }),
  killAgent: h.stop, waitForAgentStopped: async () => !h.running, spawnAgent: h.spawn,
}));
vi.mock('../app-event-sources', () => ({ knownAgent: (id: string) => id === durableId ? { projectPath: '/project' } : undefined }));
vi.mock('../agent-runtime', () => {
  const runtime = { kind: 'chat', isRunning: () => h.running, getPendingSnapshot: h.safe,
    freezeQueueForStop: () => ({ snapshot: h.safe, release: h.release }), getSessionId: () => 'session-1' };
  return { getAgentRuntime: () => h.running ? runtime : undefined };
});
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
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../notification-service', () => ({ getSettings: () => ({ enabled: true }), sendNotification: h.toast }));
vi.mock('../provider-move-bootstrap', () => ({
  buildProviderMoveBootstrap: h.build, readPreservedQueue: async (): Promise<PreservedQueuedMessage[]> => [], savePreservedQueue: h.saveQueue,
  removePreservedQueueMessages: h.removeQueue, clearPreservedQueue: vi.fn(),
}));
vi.mock('../provider-quota', () => ({
  isProviderCoolingDownNow: () => false,
  peekProviderQuota: () => ({ state: 'known', weekly: { usedPercent: 20 } }),
}));
vi.mock('../settings-audit', () => ({
  appendSettingsAudit: h.audit, withSettingsSurface: (_surface: unknown, _actor: unknown, run: () => unknown) => run(),
}));
vi.mock('./helper-auto-step', () => ({ actionAuditActor: () => ({ surface: 'system' }) }));

import { quotaFailoverStep } from './quota-failover-host';

const input: FailoverProviderStep = {
  kind: 'failover_provider', target: { kind: 'agent', agentId: durableId }, fallbackProviders: ['codex-cli'], allowLossyHandoff: true,
};
const ctx: StepContext = { action: { id: 'action', owner: { kind: 'user' } } as Action, chain: [], runId: 'run',
  failoverLedger: { get: () => undefined, record: h.record } };

beforeEach(() => {
  h.running = false;
  h.byHand = false;
  h.config = { id: durableId, name: 'Release lead', color: 'blue', createdAt: '2026-12-12T00:00:00.000Z', orchestrator: 'claude-code', access: 'ask', freeAgentMode: false };
  h.safe.mockReturnValue({ pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [], hasActiveTurn: false });
  h.stop.mockImplementation(async (_id, _path, _provider, _trigger, options) => { options.beforeStop(); h.running = false; });
  h.spawn.mockImplementation(async (options) => { options.beforeCreate(); options.onOutcome({ runtime: 'chat' }); });
  h.update.mockImplementation(async (_path, _id, updates, beforeCommit) => {
    beforeCommit?.();
    Object.assign(h.config, updates);
  });
  h.build.mockResolvedValue({ text: 'A lossy handoff', routedSummary: 'Summary handoff', deliveredQueuedIds: ['queued-1'] });
  h.saveQueue.mockResolvedValue(1);
});

describe('quota failover host integration', () => {
  it('keeps sleeping agents asleep and records a pending summary bootstrap and notice', async () => {
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'done', detail: expect.stringContaining('lossy summary handoff') });
    expect(h.config).toMatchObject({ orchestrator: 'codex-cli', access: 'ask', freeAgentMode: false,
      providerMove: { reason: 'quota_failover_action', targetProvider: 'codex-cli', bootstrapPending: true } });
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.notice).toHaveBeenCalledExactlyOnceWith(durableId, expect.objectContaining({ message: expect.stringContaining('lossy summary handoff') }));
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ key: 'orchestrator', before: 'claude-code', after: 'codex-cli', outcome: 'ok' }));
  });

  it('preserves queued work before stopping, launches with a fresh session and clears delivered messages after success', async () => {
    h.running = true;
    const queued = { messageId: 'queued-1', source: 'user' as const, queuedAt: 10, text: 'finish deployment review' };
    h.safe.mockReturnValue({ pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [queued], hasActiveTurn: true });
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'done' });
    expect(h.saveQueue).toHaveBeenCalledExactlyOnceWith(durableId, [queued]);
    expect(h.saveQueue.mock.invocationCallOrder[0]).toBeLessThan(h.stop.mock.invocationCallOrder[0]);
    expect(h.stop.mock.invocationCallOrder[0]).toBeLessThan(h.spawn.mock.invocationCallOrder[0]);
    expect(h.spawn).toHaveBeenCalledWith(expect.objectContaining({
      orchestrator: 'codex-cli', resume: false, unattended: true, mission: 'A lossy handoff',
      missionRouted: [{ text: 'Summary handoff', fromClubhouse: true }],
    }));
    expect(h.removeQueue).toHaveBeenCalledExactlyOnceWith(durableId, ['queued-1']);
    expect(h.config.providerMove?.bootstrapPending).toBe(false);
  });

  it('refuses an interaction that arrived during preparation without stopping or changing configuration', async () => {
    h.running = true;
    const queued = { messageId: 'queued-1', source: 'user' as const, queuedAt: 10, text: 'follow up' };
    h.safe.mockReturnValue({ pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [queued], hasActiveTurn: false });
    h.saveQueue.mockImplementationOnce(async () => {
      h.safe.mockReturnValue({ pendingPermissionIds: [], pendingQuestionIds: ['question'], queuedMessages: [queued], hasActiveTurn: true });
      return 1;
    });
    expect(await quotaFailoverStep(input, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('pending permission or question') });
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledExactlyOnceWith(false);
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
});
