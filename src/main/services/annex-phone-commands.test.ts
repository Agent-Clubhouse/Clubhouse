import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { TERMINAL_REFUSALS } from '../../shared/provider-move-guidance';
import type { MobileCommand } from '../../shared/mobile-control';
import { createPhoneCommands, type PhoneCommandDeps } from './annex-phone-commands';

const agents = vi.hoisted(() => ({
  getIdentity: vi.fn(), getAgentRuntime: vi.fn(), executeChatCommand: vi.fn(), wasReviewed: vi.fn(), isRevertRunning: vi.fn(),
  killAgent: vi.fn(), waitForAgentStopped: vi.fn(), persistGuidedSessionCapture: vi.fn(), withAgentTransition: vi.fn(),
  previewAgentProvider: vi.fn(), changeAgentProvider: vi.fn(), createMobileAgent: vi.fn(), updateMobileAgent: vi.fn(),
  updateMobileDispatcher: vi.fn(), restartManagedAgent: vi.fn(), broadcastToAllWindows: vi.fn(),
  namesExecutionPolicy: vi.fn(), mobileExecutionPolicies: { take: vi.fn() },
}));
const dispatcher = vi.hoisted(() => ({
  DISPATCHER_PROJECT_ID: 'dispatcher', isDispatcherProjectId: (id: string) => id === 'dispatcher',
  assertDispatcherCommand: vi.fn(), isDispatcherChatLockedByVoice: vi.fn(), startDispatcherFresh: vi.fn(),
  setDispatcherEnabledFromPhone: vi.fn(), clearDispatcherChatFromPhone: vi.fn(), forgetDispatcherFromPhone: vi.fn(),
  setDispatcherModelsFromPhone: vi.fn(), updateDispatcherFromPhone: vi.fn(),
}));
const store = vi.hoisted(() => ({
  list: vi.fn(), listDurable: vi.fn(), isProjectStateReady: vi.fn(), getProjectState: vi.fn(), applyProjectStateChange: vi.fn(),
  isFinishedQuickAgentsReady: vi.fn(), applyFinishedQuickAgentChange: vi.fn(),
}));
const services = vi.hoisted(() => ({
  grantRequestPlaces: vi.fn(), runGrantCommand: vi.fn(), runHelperCommand: vi.fn(), runHelperRoutingUpdate: vi.fn(),
  runMobileGroupCreate: vi.fn(), runMobileHandoff: vi.fn(), checkAppUpdate: vi.fn(), requestAppUpdate: vi.fn(), cancelAppUpdate: vi.fn(),
  dismissArtifactPresentation: vi.fn(), getArtifactPresentation: vi.fn(),
}));

vi.mock('./mobile-control', async importOriginal => ({
  ...await importOriginal<typeof import('./mobile-control')>(), executeChatCommand: agents.executeChatCommand,
}));
vi.mock('./deliver-to-agent', () => ({}));
vi.mock('./settings-audit', () => ({}));
vi.mock('./voice/voice-busy', () => ({}));
vi.mock('./agent-transition', () => agents);
vi.mock('./agent-runtime', () => agents);
vi.mock('./agent-runtime/checkpoint-tracker', () => agents);
vi.mock('./agent-system', () => agents);
vi.mock('./agent-provider-control', () => agents);
vi.mock('./annex-identity', () => agents);
vi.mock('./annex-full-events', () => agents);
vi.mock('./mobile-agents', () => agents);
vi.mock('./managed-agents', () => agents);
vi.mock('./mobile-execution-policy', () => agents);
vi.mock('../util/ipc-broadcast', () => agents);
vi.mock('./mobile-dispatcher', () => dispatcher);
vi.mock('./mobile-dispatcher-settings', () => dispatcher);
vi.mock('./dispatcher/dispatcher-clear-chat', () => dispatcher);
vi.mock('./agent-config', () => store);
vi.mock('./project-store', () => store);
vi.mock('./project-state-store', () => store);
vi.mock('./finished-quick-agents-store', () => store);
vi.mock('./grant-request-places', () => services);
vi.mock('./mobile-grant-requests', () => services);
vi.mock('./mobile-helper-requests', () => services);
vi.mock('./mobile-helper-routing', () => services);
vi.mock('./mobile-group-create', () => services);
vi.mock('./mobile-handoffs', () => services);
vi.mock('./app-update-request', () => services);
vi.mock('./agent-artifact-presentations', () => services);

const deps = {
  mobileCommands: { epoch: 'server' }, mobileStarts: { saved: vi.fn(), quick: vi.fn(), cancel: vi.fn() },
  mobileAttachments: { resolveFor: vi.fn() }, humanPairings: { capture: vi.fn() },
  trackedQuickAgents: new Map<string, { projectId: string; status: string }>(),
  findProjectById: vi.fn(), findMobileAgent: vi.fn(), isAgentRunning: vi.fn(), localQuickTargetCheck: vi.fn(),
  projectStateEntry: vi.fn(), finishedQuickAgentList: vi.fn(), executionPolicyOwner: vi.fn(), mobileLiveState: vi.fn(),
  stopAgentForAnnex: vi.fn(), broadcastSnapshotRefresh: vi.fn(), broadcastAgentChange: vi.fn(),
};
const execute = createPhoneCommands(deps as unknown as PhoneCommandDeps);
const authorize = vi.fn(), localTarget = vi.fn(), stillAllowed = vi.fn();
const envelope = { version: 1, commandId: 'id', epoch: 'epoch' } as const;
type Input<T = MobileCommand> = T extends MobileCommand ? Omit<T, keyof typeof envelope> : never;
const run = (input: Input) => execute({ ...envelope, ...input }, authorize, 'phone', ['review'], stillAllowed);
const project = { id: 'p', path: '/work' };
const durable = { project, config: { id: 'a', orchestrator: 'cli' } };
const local = Array(16).fill('ab').join(':');
const chat = { type: 'chat.send', agentId: 'a', sessionId: 's', text: 'hello' } as const;
const stop = { type: 'agent.stop', agentId: 'a', waitForStopped: true } as const;
const revoke = () => { throw Error('revoked'); };

beforeEach(() => {
  deps.findMobileAgent.mockResolvedValue(durable);
  deps.findProjectById.mockResolvedValue(project);
  deps.localQuickTargetCheck.mockReturnValue(localTarget);
  deps.humanPairings.capture.mockReturnValue({ key: 'lifetime' });
  agents.getIdentity.mockReturnValue({ fingerprint: local });
  agents.withAgentTransition.mockImplementation((_, work) => work());
  agents.waitForAgentStopped.mockResolvedValue(true);
  store.list.mockResolvedValue([project]);
  store.listDurable.mockResolvedValue([]);
  store.isProjectStateReady.mockReturnValue(true);
  store.isFinishedQuickAgentsReady.mockReturnValue(true);
  store.getProjectState.mockReturnValue({ pinnedProjectIds: [] });
});

afterEach(() => {
  deps.trackedQuickAgents.clear();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('command authority and target identity', () => {
  it('rejects revoked commands even on early-return routes', async () => {
    authorize.mockImplementation(revoke);
    await expect(run({ type: 'app.update.check' })).rejects.toThrow('revoked');
    expect(services.checkAppUpdate).not.toHaveBeenCalled();
  });

  it('refuses another machine before agent lookup and localizes this machine without mutating input', async () => {
    const remote = Array(16).fill('cd').join(':');
    await expect(run({ ...chat, agentId: 'a@' + remote })).rejects.toMatchObject({
      code: 'wrong_machine', statusCode: 409, outcome: 'rejected', extra: { machine: remote },
    });
    expect(deps.findMobileAgent).not.toHaveBeenCalled();
    const input = { ...chat, agentId: 'a@' + local.toUpperCase() };
    await run(input);
    expect(input.agentId).toContain('@');
    expect(dispatcher.assertDispatcherCommand).toHaveBeenCalledWith('chat.send', 'a');
    expect(deps.findMobileAgent).toHaveBeenCalledWith('a');
    expect(agents.executeChatCommand.mock.calls[0][0]).toEqual({ ...envelope, ...chat });
  });

  it('blocks the dispatcher pseudo-project and restricted commands before side effects', async () => {
    await expect(run({ type: 'agent.spawn', projectId: 'dispatcher', prompt: 'hello' })).rejects.toMatchObject({ code: 'dispatcher_locked' });
    expect(deps.mobileStarts.quick).not.toHaveBeenCalled();
    dispatcher.assertDispatcherCommand.mockImplementation(revoke);
    await expect(run(stop)).rejects.toThrow('revoked');
    expect(deps.mobileStarts.cancel).not.toHaveBeenCalled();
  });

  it.each([chat, stop, { type: 'agent.restart', agentId: 'a' }, { type: 'agent.update', agentId: 'a', name: 'new' },
    { type: 'agent.providerPreview', agentId: 'a', provider: 'cli' }] as const)('rejects disposed $type targets', async input => {
    deps.findMobileAgent.mockResolvedValue({ project, config: { disposedAt: 1 } });
    await expect(run(input)).rejects.toMatchObject({ code: 'agent_not_found', statusCode: 404 });
    expect(agents.executeChatCommand).not.toHaveBeenCalled();
    expect(deps.mobileStarts.cancel).not.toHaveBeenCalled();
    expect(agents.updateMobileAgent).not.toHaveBeenCalled();
  });

  it('resolves attachments and full-event reviews for the original peer and consults live voice and revert gates', async () => {
    const runtime = {};
    agents.getAgentRuntime.mockReturnValue(runtime);
    agents.executeChatCommand.mockResolvedValue('sent');
    await expect(run(chat)).resolves.toBe('sent');
    const [, target, canSend, check, resolve, reviewed, allowed, voiceLocked] = agents.executeChatCommand.mock.calls[0];
    expect(target).toBe(runtime);
    expect(allowed).toBe(stillAllowed);
    agents.isRevertRunning.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await canSend()).toBe(false);
    expect(await canSend()).toBe(true);
    dispatcher.isDispatcherChatLockedByVoice.mockReturnValue(true);
    expect(voiceLocked()).toBe(true);
    expect(dispatcher.isDispatcherChatLockedByVoice).toHaveBeenCalledWith('a');
    await resolve(['file'], { images: true });
    expect(deps.mobileAttachments.resolveFor).toHaveBeenCalledWith('phone', 'a', ['file'], { images: true });
    reviewed('request', 'digest');
    expect(agents.wasReviewed).toHaveBeenCalledWith('phone', 'server', 'request', 'digest');
    expect(check).not.toThrow();
    agents.getAgentRuntime.mockReturnValue({});
    expect(check).toThrow('session_mismatch');
  });

  it('admits only tracked quick agents and rechecks both caller and target when chat commits', async () => {
    deps.findMobileAgent.mockResolvedValue(null);
    await expect(run(chat)).rejects.toMatchObject({ code: 'agent_not_found' });
    deps.trackedQuickAgents.set('a', { projectId: 'p', status: 'running' });
    await run(chat);
    const check = agents.executeChatCommand.mock.calls[0][3];
    authorize.mockImplementationOnce(revoke);
    expect(check).toThrow('revoked');
    localTarget.mockImplementationOnce(revoke);
    expect(check).toThrow('revoked');
    expect(deps.localQuickTargetCheck).toHaveBeenCalledWith('a');
  });
});

describe('start, stop and restart', () => {
  it('distinguishes saved starts, quick spawns and new durable creation', async () => {
    const start = { type: 'agent.start', agentId: 'a', resume: true } as const;
    await run(start);
    expect(deps.mobileStarts.saved).toHaveBeenCalledWith({ ...envelope, ...start }, durable, 'phone', authorize);
    const spawn = { type: 'agent.spawn', projectId: 'p', prompt: 'do it' } as const;
    await run(spawn);
    expect(deps.mobileStarts.quick).toHaveBeenCalledWith({ ...envelope, ...spawn }, 'phone', authorize);
    const create = { type: 'agent.create', projectId: 'p', name: 'New', color: 'blue' } as const;
    agents.createMobileAgent.mockResolvedValue({ agentId: 'created' });
    await expect(run(create)).resolves.toEqual({ agentId: 'created' });
    expect(agents.createMobileAgent).toHaveBeenCalledWith(project, { ...envelope, ...create }, authorize);
    expect(deps.broadcastAgentChange).toHaveBeenCalledWith('p', 'created');
    deps.findMobileAgent.mockResolvedValue(null);
    deps.trackedQuickAgents.set('a', { projectId: 'p', status: 'running' });
    await expect(run(start)).rejects.toMatchObject({ code: 'agent_not_found' });
    expect(deps.mobileStarts.saved).toHaveBeenCalledOnce();
  });

  it('cancels a pending wake before immediate kill and refreshes only the quick catalog', async () => {
    deps.findMobileAgent.mockResolvedValue(null);
    deps.trackedQuickAgents.set('a', { projectId: 'p', status: 'running' });
    await expect(run({ ...stop, waitForStopped: false })).resolves.toEqual({ agentId: 'a', stopRequested: true });
    expect(deps.findProjectById).toHaveBeenCalledWith('p');
    expect(deps.mobileStarts.cancel).toHaveBeenCalledWith('a');
    expect(deps.mobileStarts.cancel).toHaveBeenCalledBefore(agents.killAgent);
    expect(agents.killAgent).toHaveBeenCalledWith('a', '/work', undefined);
    expect(agents.waitForAgentStopped).not.toHaveBeenCalled();
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledOnce();
    expect(deps.broadcastAgentChange).not.toHaveBeenCalled();
  });

  it('waits for the transition and captures the guided session before announcing sleep', async () => {
    await expect(run(stop)).resolves.toEqual({ agentId: 'a', stopRequested: true, state: 'sleeping', stopped: true });
    expect(agents.withAgentTransition).toHaveBeenCalledWith('a', expect.any(Function));
    expect(deps.stopAgentForAnnex).toHaveBeenCalledWith('a', '/work', 'cli');
    expect(deps.stopAgentForAnnex).toHaveBeenCalledBefore(agents.waitForAgentStopped);
    expect(agents.waitForAgentStopped).toHaveBeenCalledBefore(agents.persistGuidedSessionCapture);
    expect(agents.persistGuidedSessionCapture).toHaveBeenCalledWith('/work', 'a');
    expect(agents.persistGuidedSessionCapture).toHaveBeenCalledBefore(deps.broadcastAgentChange);
    expect(deps.broadcastAgentChange).toHaveBeenCalledWith('p', 'a');
    expect(agents.killAgent).not.toHaveBeenCalled();
  });

  it('does not claim sleep while stopping is incomplete', async () => {
    agents.waitForAgentStopped.mockResolvedValue(false);
    await expect(run(stop)).rejects.toMatchObject({ code: 'agent_stopping' });
    expect(agents.persistGuidedSessionCapture).not.toHaveBeenCalled();
    expect(deps.broadcastAgentChange).not.toHaveBeenCalled();
  });

  it.each(['caller', 'target'])('rechecks %s before cancellation and inside the stop transition', async gate => {
    const invalidate = () => (gate === 'caller' ? authorize : localTarget).mockImplementation(revoke);
    deps.findMobileAgent.mockImplementationOnce(async () => { invalidate(); return durable; });
    await expect(run(stop)).rejects.toThrow('revoked');
    expect(deps.mobileStarts.cancel).not.toHaveBeenCalled();
    authorize.mockReset();
    localTarget.mockReset();
    agents.withAgentTransition.mockImplementation((_, work) => { invalidate(); return work(); });
    await expect(run(stop)).rejects.toThrow('revoked');
    expect(deps.stopAgentForAnnex).not.toHaveBeenCalled();
  });

  it('withholds the stop result if authorization changes during capture', async () => {
    agents.persistGuidedSessionCapture.mockImplementation(async () => { authorize.mockImplementation(revoke); });
    await expect(run(stop)).rejects.toThrow('revoked');
    expect(deps.broadcastAgentChange).not.toHaveBeenCalled();
  });

  it('checks authority again after resolving the restart target', async () => {
    deps.findMobileAgent.mockImplementation(async () => { authorize.mockImplementation(revoke); return durable; });
    await expect(run({ type: 'agent.restart', agentId: 'a' })).rejects.toThrow('revoked');
    expect(agents.restartManagedAgent).not.toHaveBeenCalled();
    authorize.mockReset();
    const restart = run({ type: 'dispatcher.restart', scope: 'work' });
    authorize.mockImplementation(revoke);
    await expect(restart).rejects.toThrow('revoked');
    expect(dispatcher.startDispatcherFresh).not.toHaveBeenCalled();
  });

  it('passes reauthorization into deferred managed restarts', async () => {
    await run({ type: 'agent.restart', agentId: 'a', fresh: true, whenTurnEnds: true });
    const [path, id, options] = agents.restartManagedAgent.mock.calls[0];
    expect([path, id, options]).toEqual(['/work', 'a', { fresh: true, whenTurnEnds: true, authorize: expect.any(Function) }]);
    expect(await options.authorize()).toBe(authorize);
    authorize.mockImplementation(revoke);
    await expect(options.authorize()).rejects.toThrow('revoked');
  });

  it('maps restart errors to failed outcomes and forwards dispatcher scope and authority', async () => {
    agents.restartManagedAgent.mockRejectedValue('failure');
    dispatcher.startDispatcherFresh.mockRejectedValue(Error('busy'));
    await expect(run({ type: 'agent.restart', agentId: 'a' })).rejects.toMatchObject({
      code: 'restart_failed', statusCode: 409, outcome: 'failed', detail: 'Managed restart failed.',
    });
    await expect(run({ type: 'dispatcher.restart', scope: 'both' })).rejects.toMatchObject({
      code: 'restart_failed', statusCode: 409, outcome: 'failed', detail: 'busy',
    });
    expect(dispatcher.startDispatcherFresh).toHaveBeenCalledWith('both', { assertAuthorized: authorize });
  });
});

describe('project and quick-agent state', () => {
  const pin = { type: 'project.setPinned', projectId: 'p', pinned: true } as const;
  const clear = { type: 'quick.clear', projectId: 'p' } as const;
  const create = { type: 'agent.create', projectId: 'p', name: 'new', color: 'blue' } as const;

  it.each([pin, clear, create])('requires a current project and authority after lookup for $type', async input => {
    deps.findProjectById.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      authorize.mockImplementation(revoke);
      return project;
    });
    await expect(run(input)).rejects.toMatchObject({ code: 'project_not_found', statusCode: 404 });
    await expect(run(input)).rejects.toThrow('revoked');
    expect(store.applyFinishedQuickAgentChange).not.toHaveBeenCalled();
    expect(store.applyProjectStateChange).not.toHaveBeenCalled();
    expect(agents.createMobileAgent).not.toHaveBeenCalled();
  });

  it('protects unmigrated stores and pinned projects but allows reactivation', async () => {
    store.isProjectStateReady.mockReturnValueOnce(false);
    store.isFinishedQuickAgentsReady.mockReturnValue(false);
    await expect(run(pin)).rejects.toMatchObject({ code: 'project_state_unavailable' });
    await expect(run(clear)).rejects.toMatchObject({ code: 'finished_quick_agents_unavailable' });
    expect(store.applyFinishedQuickAgentChange).not.toHaveBeenCalled();
    store.getProjectState.mockReturnValue({ pinnedProjectIds: ['p'] });
    const inactive = { type: 'project.setInactive', projectId: 'p', inactive: true } as const;
    await expect(run(inactive)).rejects.toMatchObject({ code: 'project_pinned' });
    expect(store.applyProjectStateChange).not.toHaveBeenCalled();
    vi.spyOn(Date, 'now').mockReturnValue(456);
    await run({ ...inactive, inactive: false });
    expect(store.applyProjectStateChange).toHaveBeenCalledWith({ type: 'setInactive', projectId: 'p', inactive: false, at: 456 });
  });

  it.each(['none', 'quick', 'durable'])('counts only running visible agents in this project (%s)', async running => {
    store.listDurable.mockResolvedValue([{ id: 'disposed', disposedAt: 1 }, { id: 'hidden', controllerHelper: true }, { id: 'a' }]);
    deps.isAgentRunning.mockImplementation(id => id !== 'a' || running === 'durable');
    deps.trackedQuickAgents.set('other', { projectId: 'elsewhere', status: 'running' });
    deps.trackedQuickAgents.set('q', { projectId: 'p', status: running === 'quick' ? 'running' : 'finished' });
    deps.projectStateEntry.mockReturnValue({ pinned: true });
    store.applyProjectStateChange.mockReturnValue(running !== 'none');
    await expect(run(pin)).resolves.toEqual({ projectId: 'p', pinned: true });
    expect(store.applyProjectStateChange).toHaveBeenCalledWith({ type: 'setPinned', projectId: 'p', pinned: true });
    expect(deps.projectStateEntry).toHaveBeenCalledWith('p', new Set(running === 'none' ? [] : ['p']));
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(running === 'none' ? 1 : 0);
  });

  it('distinguishes single dismissal and clear, refreshing explicitly only on a no-op', async () => {
    store.applyFinishedQuickAgentChange.mockReturnValueOnce(true).mockReturnValueOnce(false);
    deps.finishedQuickAgentList.mockReturnValueOnce(['b']).mockReturnValueOnce([]);
    await expect(run({ type: 'quick.dismiss', projectId: 'p', agentId: 'a' })).resolves.toEqual({ projectId: 'p', finishedQuickAgents: ['b'] });
    expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
    await expect(run(clear)).resolves.toEqual({ projectId: 'p', finishedQuickAgents: [] });
    expect(store.applyFinishedQuickAgentChange.mock.calls).toEqual([
      [{ type: 'dismiss', projectId: 'p', agentId: 'a' }], [{ type: 'clear', projectId: 'p' }],
    ]);
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledOnce();
  });
});

describe('provider and settings writes', () => {
  const policy = { release: vi.fn(), assertAuthorized: vi.fn() };
  const update = { type: 'agent.update', agentId: 'a', expectedState: 'handle', sandbox: null } as const;
  const values = { name: 'new', color: 'blue', emoji: null, model: 'default', orchestrator: 'cli', freeAgentMode: false, access: 'full' };
  const settings = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));

  beforeEach(() => {
    deps.executionPolicyOwner.mockReturnValue('owner');
    agents.namesExecutionPolicy.mockReturnValue(true);
    agents.mobileExecutionPolicies.take.mockReturnValue(policy);
    agents.updateMobileAgent.mockResolvedValue({ agentId: 'a', settings });
  });

  it.each(['terminal_context_phone', 'terminal_context_held', 'terminal_context_pending', 'terminal_context_unreadable'] as const)(
    'passes %s through the phone command without a context opt-out or a write', async blocked => {
      const preview = { canSave: false, blocked, ...TERMINAL_REFUSALS[blocked] };
      agents.previewAgentProvider.mockResolvedValueOnce(preview);
      await expect(run({ type: 'agent.providerPreview', agentId: 'a', provider: 'cli', contractVersion: 2 }))
        .resolves.toEqual({ ...preview, canMoveWithoutContext: false });
      const call = agents.previewAgentProvider.mock.calls[0];
      expect(call[3]).not.toHaveProperty('defaultMoveContext');
      expect(call[4]).toBeUndefined();
      expect(call[5]).not.toHaveProperty('withoutContext');
      expect(agents.changeAgentProvider).not.toHaveBeenCalled();
      expect(deps.broadcastAgentChange).not.toHaveBeenCalled();
    },
  );

  it('separates legacy preview from a v2 commit and only publishes a successful change', async () => {
    const target = { agentId: 'a', provider: 'cli' };
    const checks = { assertAuthorized: authorize, assertCommitAuthorized: authorize };
    await run({ type: 'agent.providerPreview', ...target });
    expect(agents.previewAgentProvider).toHaveBeenCalledWith('/work', 'a', 'cli', { key: 'phone:phone', ...checks }, undefined,
      { contractVersion: undefined, model: undefined, effort: undefined });
    const selection = { contractVersion: 2, model: { kind: 'selected', id: 'model' }, effort: null } as const;
    const change = { type: 'agent.providerChange', ...target, ...selection, expectedState: 'previous' } as const;
    agents.changeAgentProvider.mockRejectedValueOnce(Error('stale')).mockResolvedValueOnce('changed');
    await expect(run(change)).rejects.toThrow('stale');
    expect(agents.broadcastToAllWindows).not.toHaveBeenCalled();
    expect(deps.broadcastAgentChange).not.toHaveBeenCalled();
    await expect(run(change)).resolves.toBe('changed');
    expect(agents.changeAgentProvider).toHaveBeenCalledWith('/work', 'a', 'cli', 'previous',
      { key: 'phone:provider-control-v2:epoch:phone', ...checks }, selection);
    expect(agents.broadcastToAllWindows).toHaveBeenCalledWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, 'p');
    expect(deps.broadcastAgentChange).toHaveBeenCalledWith('p', 'a');
  });

  it('uses the original policy owner, re-reads liveness and publishes only projected settings', async () => {
    deps.mobileLiveState.mockReturnValueOnce('starting').mockReturnValue('running');
    await run(update);
    expect(deps.executionPolicyOwner).toHaveBeenCalledWith('phone', 'epoch');
    expect(agents.mobileExecutionPolicies.take).toHaveBeenCalledWith('handle', project, durable.config, 'owner');
    const options = agents.updateMobileAgent.mock.calls[0][3];
    expect(options).toMatchObject({ live: 'starting', assertAuthorized: authorize, policy });
    expect(options.liveState()).toBe('running');
    expect(policy.release).toHaveBeenCalledBefore(policy.assertAuthorized);
    expect(policy.assertAuthorized).toHaveBeenCalledBefore(agents.broadcastToAllWindows);
    expect(agents.broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.AGENT_UPDATED, { agentId: 'a', ...values, model: null });
    expect(deps.broadcastAgentChange).toHaveBeenCalledWith('p', 'a');
  });

  it.each(['lookup', 'update', 'caller', 'policy'])('does not broadcast when %s invalidates the policy write', async failure => {
    if (failure === 'lookup') deps.findMobileAgent.mockImplementation(async () => { authorize.mockImplementation(revoke); return durable; });
    if (failure === 'update') agents.updateMobileAgent.mockRejectedValue(Error('revoked'));
    if (failure === 'caller') policy.release.mockImplementation(async () => { authorize.mockImplementation(revoke); });
    if (failure === 'policy') policy.assertAuthorized.mockImplementation(revoke);
    await expect(run(update)).rejects.toThrow('revoked');
    if (failure === 'lookup') expect(agents.mobileExecutionPolicies.take).not.toHaveBeenCalled();
    expect(policy.release).toHaveBeenCalledTimes(failure === 'lookup' ? 0 : 1);
    expect(agents.broadcastToAllWindows).not.toHaveBeenCalled();
    expect(deps.broadcastAgentChange).not.toHaveBeenCalled();
  });

  it('uses dispatcher settings without consuming a policy for ordinary edits', async () => {
    deps.findMobileAgent.mockResolvedValue({ ...durable, project: { ...project, id: 'dispatcher' } });
    agents.namesExecutionPolicy.mockReturnValue(false);
    agents.updateMobileDispatcher.mockResolvedValue({ agentId: 'a', settings: { ...settings, model: { value: 'custom' } } });
    await run({ type: 'agent.update', agentId: 'a', model: 'custom' });
    expect(agents.updateMobileAgent).not.toHaveBeenCalled();
    expect(agents.mobileExecutionPolicies.take).not.toHaveBeenCalled();
    expect(agents.broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.AGENT_UPDATED, expect.objectContaining({ model: 'custom' }));
    expect(deps.broadcastAgentChange).toHaveBeenCalledWith('dispatcher', 'a');
  });
});

describe('delegated command scopes', () => {
  it('isolates group creation from the envelope and binds handoffs to the server epoch and human lifetime', async () => {
    const group = { name: 'team', scope: { level: 'app', reach: 'local' }, membership: { autoJoin: true, includeLinkedComputers: false } } as const;
    await run({ type: 'group.create', ...group });
    expect(services.runMobileGroupCreate).toHaveBeenCalledWith(group, authorize);
    const handoff = { type: 'handoff.cancel', agentId: 'a', id: 'handoff' } as const;
    await run(handoff);
    expect(services.runMobileHandoff).toHaveBeenCalledWith({ ...envelope, ...handoff }, authorize, '["server","phone","lifetime"]');
    expect(deps.humanPairings.capture).toHaveBeenCalledWith('phone');
  });

  it('provides grant decisions with the viewer, supported reviews and current project places', async () => {
    services.grantRequestPlaces.mockReturnValue('places');
    const command = { type: 'grant.answer', requestId: 'r', answer: 'decline' } as const;
    await run(command);
    expect(services.grantRequestPlaces).toHaveBeenCalledWith([project]);
    expect(services.runGrantCommand).toHaveBeenCalledWith({ ...envelope, ...command }, 'places',
      { assertAuthorized: authorize, features: ['review'], viewer: 'phone' });
  });

  it('refreshes helper decisions and reloads only a matching project', async () => {
    services.runHelperCommand.mockResolvedValue('done');
    await expect(run({ type: 'helper.decline', requestId: 'r' })).resolves.toBe('done');
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledOnce();
    const { assertAuthorized, reloadProject } = services.runHelperCommand.mock.calls[0][1];
    expect(assertAuthorized).toBe(authorize);
    reloadProject('/other');
    reloadProject('/work/sub/..');
    await Promise.all(store.list.mock.results.map(result => result.value));
    expect(agents.broadcastToAllWindows).toHaveBeenCalledExactlyOnceWith(IPC.WINDOW.REQUEST_DURABLE_RELOAD, 'p');
    const routing = { type: 'helperRouting.update', revision: 'r', scope: 'app', auto: true } as const;
    await run(routing);
    expect(services.runHelperRoutingUpdate).toHaveBeenCalledWith({ ...envelope, ...routing }, authorize, deps.findProjectById);
  });

  it('forwards app update authority and cancellation identity separately', async () => {
    await run({ type: 'app.update.check' });
    await run({ type: 'app.update.request' });
    await run({ type: 'app.update.cancel', requestId: 'r' });
    expect(services.checkAppUpdate).toHaveBeenCalledOnce();
    expect(services.requestAppUpdate).toHaveBeenCalledWith(authorize);
    expect(services.cancelAppUpdate).toHaveBeenCalledWith('r');
  });

  it('preserves dispatcher edit identity and destructive confirmation tokens', async () => {
    const edit = { type: 'dispatcher.update', name: 'name' } as const;
    const models = { type: 'dispatcher.setModels', byHand: true } as const;
    await run(edit);
    await run(models);
    await run({ type: 'dispatcher.setEnabled', enabled: false });
    await run({ type: 'dispatcher.clearChat', expectedState: 'chat' });
    await run({ type: 'dispatcher.forgetEverything', expectedState: 'all' });
    expect(dispatcher.updateDispatcherFromPhone).toHaveBeenCalledWith({ ...envelope, ...edit }, 'phone', authorize);
    expect(dispatcher.setDispatcherModelsFromPhone).toHaveBeenCalledWith({ ...envelope, ...models }, 'phone', authorize);
    expect(dispatcher.setDispatcherEnabledFromPhone).toHaveBeenCalledWith(false, authorize);
    expect(dispatcher.clearDispatcherChatFromPhone).toHaveBeenCalledWith('chat', 'phone', authorize);
    expect(dispatcher.forgetDispatcherFromPhone).toHaveBeenCalledWith('all', 'phone', authorize);
  });

  it('dismisses artifact presentations for durable, quick, and active Dispatcher agents and enforces authorization', async () => {
    services.dismissArtifactPresentation.mockReturnValueOnce(true);
    await expect(run({
      type: 'agent.artifactPresentation.dismiss',
      agentId: 'a',
      presentationId: 'pres-1',
    })).resolves.toEqual({ agentId: 'a', presentationId: 'pres-1', dismissed: true });
    expect(dispatcher.assertDispatcherCommand).toHaveBeenCalledWith('agent.artifactPresentation.dismiss', 'a');
    expect(services.dismissArtifactPresentation).toHaveBeenCalledWith('a', 'pres-1');

    // Idempotent when already dismissed or stale presentationId
    services.dismissArtifactPresentation.mockReturnValueOnce(false);
    await expect(run({
      type: 'agent.artifactPresentation.dismiss',
      agentId: 'a',
      presentationId: 'pres-stale',
    })).resolves.toEqual({ agentId: 'a', presentationId: 'pres-stale', dismissed: false });

    // Unknown agent with no active presentation returns 404 agent_not_found
    deps.findMobileAgent.mockResolvedValueOnce(null);
    services.getArtifactPresentation.mockReturnValueOnce(undefined);
    await expect(run({
      type: 'agent.artifactPresentation.dismiss',
      agentId: 'unknown',
      presentationId: 'pres-1',
    })).rejects.toMatchObject({ code: 'agent_not_found', statusCode: 404 });

    // Revoked caller after lookup does not dismiss
    deps.findMobileAgent.mockImplementationOnce(async () => { authorize.mockImplementation(revoke); return durable; });
    await expect(run({
      type: 'agent.artifactPresentation.dismiss',
      agentId: 'a',
      presentationId: 'pres-1',
    })).rejects.toThrow('revoked');
  });
});
