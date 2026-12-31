/**
 * Dispose decisions for a helper whose orchestrator is in another project
 * (#2513): the request records the helper's project, and everything about the
 * helper is read from there while the orchestrator is reached by id.
 */
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, HelperDisposeChecks } from '../../shared/types';

const { configs, sent } = vi.hoisted(() => ({
  configs: new Map<string, DurableAgentConfig[]>(),
  sent: [] as string[],
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const keepForOwner = vi.hoisted(() => vi.fn());
vi.mock('./helper-ownership/owner-delivery', () => ({ keepForOwner }));
vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn(async (p: string, id: string) => (configs.get(p) ?? []).find((a) => a.id === id) ?? null),
  getDisposeChecks: vi.fn(async (): Promise<HelperDisposeChecks> => ({ dirty: 0, unpushed: 0, unmerged: 0 })),
  disposeHelper: vi.fn(async () => ({ ok: true, message: 'Disposed' })),
}));
vi.mock('./agent-system', () => ({ isAgentRunning: vi.fn(() => false), killAgent: vi.fn() }));
vi.mock('./orchestration-policy', () => ({
  withAgentLock: vi.fn(async (_p: string, _id: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./agent-runtime/registry', () => ({
  getAgentRuntime: vi.fn((id: string) => (id === 'durable_orch'
    ? { agentId: id, kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage: async (text: string) => { sent.push(text); return { delivery: 'prompt' }; } }
    : undefined)),
}));

import * as agentConfig from './agent-config';
import * as agentSystem from './agent-system';
import { disposeHelperForUser, reportDisposeDecision, sleepDisposeRequest, worseThan } from './helper-dispose-decisions';
import { _setHelperEvalsStoreForTesting, type HelperEvalsStore } from './helper-evals-store';
import { listDisposeRequests, recordDisposeRequest, _resetDisposeRequestsForTesting } from './helper-dispose-requests';

const orchestratorProject = path.join(os.tmpdir(), 'clubhouse-dispose-decisions', 'orchestrator');
const helperProject = path.join(os.tmpdir(), 'clubhouse-dispose-decisions', 'helper');
const clean: HelperDisposeChecks = { dirty: 0, unpushed: 0, unmerged: 0 };

const agent = (id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig =>
  ({ id, name: id.replace('durable_', ''), color: 'blue', createdAt: '2026-10-31', ...extra }) as DurableAgentConfig;

beforeEach(() => {
  // Never the default store, which writes under the app's own folder.
  _setHelperEvalsStoreForTesting({ dispose: async () => {}, read: async (): Promise<undefined> => undefined } as unknown as HelperEvalsStore);
  vi.mocked(agentSystem.isAgentRunning).mockReturnValue(false);
  configs.clear();
  sent.length = 0;
  configs.set(orchestratorProject, [agent('durable_orch')]);
  configs.set(helperProject, [agent('durable_far', { parentAgentId: 'durable_orch', parentProjectPath: orchestratorProject })]);
});
afterEach(() => {
  _setHelperEvalsStoreForTesting();
  vi.clearAllMocks();
  _resetDisposeRequestsForTesting();
});

describe('deleting a helper from its dialog', () => {
  it('asks again when a Git operation the user did not see is unfinished', () => {
    const rebase = { ...clean, unfinished: 'rebase' as const };
    expect(worseThan(rebase, clean)).toBe(true);
    expect(worseThan({ ...clean, unfinished: 'merge' }, rebase)).toBe(true);
    expect([worseThan(rebase, rebase), worseThan(clean, rebase)]).toEqual([false, false]);
  });

  it('passes on a warning about a commit that could not be kept', async () => {
    vi.mocked(agentConfig.disposeHelper).mockResolvedValueOnce({ ok: true, message: 'Deleted', commitWarning: 'Its commit abc is on no branch.' });
    expect(await disposeHelperForUser(helperProject, 'durable_far', { force: false }))
      .toMatchObject({ ok: true, commitWarning: 'Its commit abc is on no branch.' });
    expect(await disposeHelperForUser(helperProject, 'durable_far', { force: false })).not.toHaveProperty('commitWarning');
  });
});

describe('a helper in another project', () => {
  it('reports the decision on a request recorded with the helper\'s project to the orchestrator', async () => {
    recordDisposeRequest(helperProject, 'durable_far', 'durable_orch', {
      projectPath: helperProject, orchestratorId: 'durable_orch', helperId: 'durable_far', helperName: 'far', checks: clean, forceRequested: false,
    });
    expect(await reportDisposeDecision(helperProject, 'durable_far', 'declined')).toEqual({ ok: true, delivered: true, message: 'Reported' });
    expect(sent).toEqual(['[Clubhouse] The user declined your request to dispose of far. Nothing was changed.']);
    // Answered once.
    expect((await reportDisposeDecision(helperProject, 'durable_far', 'declined')).ok).toBe(false);
  });

  it('disposes it in its own project, checked against its orchestrator', async () => {
    const result = await disposeHelperForUser(helperProject, 'durable_far', { force: false });
    expect(result).toEqual({ ok: true, message: 'Disposed' });
    expect(agentConfig.getDisposeChecks).toHaveBeenCalledWith(helperProject, 'durable_far');
    expect(agentConfig.disposeHelper).toHaveBeenCalledWith(helperProject, 'durable_far', { force: false, expectedParentId: 'durable_orch' });
  });

  it.each([['running', 1], ['idle', 0]])('notes a turn the user\'s disposal cut off (chat %s)', async (state, times) => {
    const evals = { dispose: vi.fn(async () => {}), read: vi.fn(async (): Promise<unknown> => undefined), turnCutOff: vi.fn(async () => {}) };
    _setHelperEvalsStoreForTesting(evals as unknown as HelperEvalsStore);
    vi.mocked(agentSystem.isAgentRunning).mockReturnValue(true);
    vi.mocked(getAgentRuntime).mockReturnValueOnce({ kind: 'chat', getState: () => state } as never);
    expect((await disposeHelperForUser(helperProject, 'durable_far', { force: false })).ok).toBe(true);
    expect(evals.turnCutOff).toHaveBeenCalledTimes(times);
  });

  it('seals the helper\'s eval when the user disposes it, and only then', async () => {
    const evals = { dispose: vi.fn(async () => {}), read: vi.fn(async (): Promise<unknown> => undefined) };
    _setHelperEvalsStoreForTesting(evals as unknown as HelperEvalsStore);
    vi.mocked(agentConfig.disposeHelper).mockResolvedValueOnce({ ok: false, message: 'Busy' });
    await disposeHelperForUser(helperProject, 'durable_far', { force: false });
    expect(evals.dispose).not.toHaveBeenCalled();
    evals.dispose.mockRejectedValueOnce(new Error('disk full'));
    expect((await disposeHelperForUser(helperProject, 'durable_far', { force: false })).ok).toBe(true);
    expect(evals.dispose).toHaveBeenCalledWith('durable_far', false, clean);
    expect(evals.read).toHaveBeenCalledWith('durable_far');
  });
});


it('claims Just sleep once before stopping, and never deletes files', async () => {
  recordDisposeRequest(helperProject, 'durable_far', 'durable_orch', {
    projectPath: helperProject, orchestratorId: 'durable_orch', helperId: 'durable_far', helperName: 'far', checks: clean, forceRequested: false,
  });
  const id = listDisposeRequests()[0].requestId;
  vi.mocked(agentSystem.isAgentRunning).mockReturnValue(true);
  let finishStop!: () => void;
  vi.mocked(agentSystem.killAgent).mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve; }));
  const first = sleepDisposeRequest(helperProject, 'durable_far', id, () => {});
  await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalled());
  expect(listDisposeRequests()).toEqual([]);
  await expect(sleepDisposeRequest(helperProject, 'durable_far', id, () => {})).resolves.toMatchObject({ ok: false });
  finishStop();
  await expect(first).resolves.toMatchObject({ ok: true, stopped: true });
  expect(agentConfig.disposeHelper).not.toHaveBeenCalled();
  expect(sent).toHaveLength(1);
});

import { getAgentRuntime } from './agent-runtime/registry';
import { AgentStoppingError } from './agent-runtime/agent-stopping';
import { SubmitUnconfirmedError } from './agent-runtime/submit-unconfirmed';
import { AgentWaitingError } from './agent-runtime/terminal-input-guard';
import { appLog } from './log-service';

it.each(['missing', 'asleep', 'stopping', 'error', 'waiting', 'unconfirmed'] as const)('reports a delivery that failed, and keeps the decision for the orchestrator: %s', async (mode) => {
  recordDisposeRequest(helperProject, 'durable_far', 'durable_orch', {
    projectPath: helperProject, orchestratorId: 'durable_orch', helperId: 'durable_far', helperName: 'far', checks: clean, forceRequested: false,
  });
  const failure = mode === 'stopping' ? new AgentStoppingError('durable_orch') : mode === 'waiting' ? new AgentWaitingError('durable_orch')
    : mode === 'unconfirmed' ? new SubmitUnconfirmedError('durable_orch') : new Error('ordinary failure');
  const sendMessage = vi.fn(async () => {
    throw failure;
  });
  vi.mocked(getAgentRuntime).mockReturnValueOnce(mode === 'missing' ? undefined : { agentId: 'durable_orch', kind: 'chat', isRunning: () => mode !== 'asleep', getState: () => 'idle', sendMessage } as never);
  const message = (mode === 'asleep' || mode === 'missing') ? "The orchestrator isn't running. It is told when it next wakes."
    : mode === 'stopping' ? 'The orchestrator is shutting down. It is told when it next wakes.' : failure.message;
  expect(await reportDisposeDecision(helperProject, 'durable_far', 'declined')).toEqual({ ok: true, delivered: false, message });
  if (mode === 'asleep' || mode === 'missing') { expect(sendMessage).not.toHaveBeenCalled(); expect(appLog).not.toHaveBeenCalled(); }
  else expect(appLog).toHaveBeenCalledWith('core:orchestration', 'warn', expect.stringContaining('Dispose decision not delivered'), { meta: { orchestratorId: 'durable_orch', error: message } });
  expect(keepForOwner).toHaveBeenCalledExactlyOnceWith('durable_orch', expect.objectContaining({
    kind: 'message', text: '[Clubhouse] The user declined your request to dispose of far. Nothing was changed.', helperId: 'durable_far',
  }), mode === 'unconfirmed');
});
