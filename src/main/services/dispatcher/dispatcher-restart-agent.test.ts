import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatRestartCustody, RuntimePendingSnapshot } from '../../../shared/chat';
import type { SpawnAgentParams } from '../agent-system';
import type { DurableAgentConfig } from '../../../shared/types';
import { RUNTIME_PREFERENCE_CASES } from './__test-utils__/runtime-preference-cases';
import { _resetDurableRestartForTesting, assertDurableRestartCanStart, RESTART_HOLD_LIMIT_MS, hasHeldDurableRestart, restartDurableAgent, type DurableRestartDeps } from './dispatcher-restart-agent';
import { _resetDispatcherDeliveryHoldForTesting, dispatcherStopGeneration } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';

const chat = vi.hoisted(() => ({ enabled: true, providerRuntime: {} as Record<string, { mode: 'chat' | 'terminal'; driver?: string }> }));
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => chat.enabled, getSettings: () => chat.providerRuntime }));
vi.mock('../agent-system', () => ({ isAgentStarting: () => false, killAgent: vi.fn(), isAgentRunning: vi.fn(), spawnAgent: vi.fn() }));
vi.mock('../agent-config', () => ({ getDurableConfig: vi.fn() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));

beforeEach(() => { _resetDurableRestartForTesting(); _resetDispatcherDeliveryHoldForTesting(); chat.enabled = true; chat.providerRuntime = {}; });

function fixture(hadOriginInput = false) {
  const custody: ChatRestartCustody = Object.freeze({ hadOriginInput, restoredMessageIds: ['first', 'second'], restoredTaskIds: ['local', 'remote'], unknownMessageIds: ['inflight'], unknownTaskIds: ['maybe-ran'], withdrawnApprovalCount: 0 });
  const order: string[] = [];
  let owned = false;
  const facts = { exitProven: false, stopHandleAvailable: true, noHandleLeft: false };
  const source = { kind: 'chat', isRunning: () => live, getRestartSourceFacts: () => facts,
    stopForRestart: vi.fn(async () => { facts.exitProven = true; return { exitConfirmed: true }; }),
    authorizeRestartQueueWithoutExit: vi.fn((_queue: ChatRestartCustody, authorize: () => void) => authorize()),
    getNativeSessionId: () => 'same-conversation', takeQueueForRestart: vi.fn(async () => custody), getPendingSnapshot: () => ({ pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [], hasActiveTurn: false, inFlightToolCount: 0 }) } as unknown as AgentRuntime;
  const target = { kind: 'chat', prepareRestartResume: vi.fn(), restoreQueueAfterRestart: vi.fn(async (_input: ChatRestartCustody) => { order.push('restore'); owned = true; }),
    ownsRestartQueue: () => owned, reclaimQueueAfterRestart: vi.fn(async () => { owned = false; order.push('reclaim'); }),
    setRecoveryHold: vi.fn((held) => { order.push(held ? 'hold-new' : 'release'); }) } as unknown as AgentRuntime;
  let current: AgentRuntime | undefined = source;
  let live = true;
  let saved = { id: 'durable', orchestrator: 'claude-code', lastSessionId: 'same-conversation', model: 'made-up-model' } as DurableAgentConfig;
  const stop = vi.fn(async (_id: string, _dir: string, _check?: () => void) => { _check?.(); order.push('confirmed-stop'); facts.exitProven = true; live = false; current = undefined; });
  const spawn = vi.fn(async (params: SpawnAgentParams) => { order.push(params.resume ? 'resume' : 'fresh'); await params.prepareRestartCandidate?.(target); params.beforeCreate?.(target); current = target; live = true; });
  const deps: DurableRestartDeps = { runtimeOf: () => current, isRunning: () => live, readConfig: async () => saved,
    stop, spawn, runningProvider: () => 'claude-code', runtimeMode: () => 'chat' };
  const options = { agentId: 'durable', projectPath: '/made-up-project', mode: 'resume' as const,
    afterRestore: () => { order.push('account'); } };
  return { custody, facts, order, source, target, stop, spawn, deps, options,
    replace: (runtime: AgentRuntime) => { current = runtime; live = true; }, save: (config: DurableAgentConfig) => { saved = config; }, retire: () => { current = undefined; live = false; } };
}

describe('normal host Restart', () => {
  it('stops with exit confirmed, resumes the same saved chat and restores queued input and its metadata before releasing it', async () => {
    const f = fixture();
    const result = await restartDurableAgent(f.options, f.deps);
    expect(f.order).toEqual(['confirmed-stop', 'resume', 'hold-new', 'restore', 'account', 'release']);
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ resume: true, strictResume: true, sessionId: 'same-conversation' }));
    expect(result).toMatchObject({ restoredMessageIds: ['first', 'second'], unknownMessageIds: ['inflight'], conversationKept: true });
    expect(hasHeldDurableRestart('durable')).toBe(false);
  });

  it('never launches after unconfirmed exit and retries the stop with the same held queue', async () => {
    const f = fixture();
    f.stop.mockRejectedValueOnce(new Error('Process exit unconfirmed'));
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('has not confirmed');
    expect(f.spawn).not.toHaveBeenCalled();
    expect(hasHeldDurableRestart('durable')).toBe(true);
    await restartDurableAgent(f.options, f.deps);
    expect(f.source.takeQueueForRestart).toHaveBeenCalledTimes(1);
    expect(f.stop).toHaveBeenCalledTimes(2);
    expect(f.target.restoreQueueAfterRestart).toHaveBeenCalledExactlyOnceWith(f.custody);
  });

  it('retains the queue and saved chat on failed wake and retries without silently starting an empty conversation', async () => {
    const f = fixture();
    f.spawn.mockRejectedValueOnce(new Error('Provider unavailable'));
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('Provider unavailable');
    expect(hasHeldDurableRestart('durable')).toBe(true);
    await restartDurableAgent(f.options, f.deps);
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.spawn.mock.calls.every(([params]) => params.resume && params.strictResume && params.sessionId === 'same-conversation')).toBe(true);
  });

  it('takes held input back when a candidate was created before start failed', async () => {
    const f = fixture();
    f.spawn.mockImplementationOnce(async params => { await params.prepareRestartCandidate?.(f.target); params.beforeCreate?.(f.target); throw new Error('Driver startup failed'); });
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('Driver startup failed');
    expect(f.target.reclaimQueueAfterRestart).toHaveBeenCalledExactlyOnceWith(f.custody);
    await restartDurableAgent(f.options, f.deps);
    expect(f.target.restoreQueueAfterRestart).toHaveBeenCalledTimes(2);
    expect(f.order.at(-1)).toBe('release');
  });

  it('reclaims an earlier candidate before trying a fallback and requires live ownership', async () => {
    const f = fixture();
    const fallback = { ...f.target, restoreQueueAfterRestart: vi.fn(async () => {}), ownsRestartQueue: () => false } as AgentRuntime;
    f.spawn.mockImplementationOnce(async params => { await params.prepareRestartCandidate?.(f.target); params.beforeCreate?.(f.target); await params.prepareRestartCandidate?.(fallback); params.beforeCreate?.(fallback); });
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    expect(f.target.reclaimQueueAfterRestart).toHaveBeenCalledWith(f.custody);
    expect(hasHeldDurableRestart('durable')).toBe(true);
    await restartDurableAgent(f.options, f.deps);
    expect(f.order.at(-1)).toBe('release');
  });

  it('stops on the old provider and starts the saved changed provider with queued input kept', async () => {
    const f = fixture();
    f.save({ id: 'durable', orchestrator: 'codex-cli' } as DurableAgentConfig);
    const result = await restartDurableAgent(f.options, f.deps);
    expect(f.order).toEqual(['confirmed-stop', 'fresh', 'hold-new', 'restore', 'account', 'release']);
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ orchestrator: 'codex-cli', resume: false }));
    expect(result.conversationKept).toBe(false);
    expect(f.target.restoreQueueAfterRestart).toHaveBeenCalledExactlyOnceWith(f.custody);
  });

  it('rejects missing same-provider resume identity without losing the saved queue', async () => {
    const f = fixture();
    f.save({ id: 'durable', orchestrator: 'claude-code' } as DurableAgentConfig);
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('saved conversation');
    expect(f.spawn).not.toHaveBeenCalled();
    expect(hasHeldDurableRestart('durable')).toBe(true);
  });

  it('checks automatic approval safety before stopping, with authorization passed to the normal stop', async () => {
    const f = fixture();
    const assertAuthorized = vi.fn();
    await restartDurableAgent({ ...f.options, automatic: true, assertAuthorized }, f.deps);
    expect(f.source.takeQueueForRestart).toHaveBeenCalledWith({ automatic: true, assertAuthorized });
    expect(f.stop).toHaveBeenCalledWith('durable', '/made-up-project', expect.any(Function));
    expect(assertAuthorized).toHaveBeenCalled();
  });

  it('aligns allowStalledPending with stalled unacknowledged work while still declining live turns and approvals', async () => {
    const ok = fixture();
    Object.assign(ok.source, { getPendingWorkDiagnostic: () => ({ hasTurnId: false, pendingTurnsCount: 1, pendingDispatch: true, draining: true }) });
    await restartDurableAgent({ ...ok.options, mode: 'fresh', automatic: true, allowStalledPending: true }, ok.deps);
    expect(ok.source.takeQueueForRestart).toHaveBeenCalledWith({ automatic: true, assertAuthorized: undefined, allowStalledPending: true });
    expect(ok.spawn).toHaveBeenCalledTimes(1);

    const pendingSnapshot = (overrides: Partial<RuntimePendingSnapshot>): RuntimePendingSnapshot => ({
      pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [], hasActiveTurn: false, inFlightToolCount: 0, ...overrides,
    });
    for (const reason of ['turn', 'tool', 'permission', 'question'] as const) {
      const f = fixture();
      if (reason === 'turn') Object.assign(f.source, { getPendingWorkDiagnostic: () => ({ hasTurnId: true }) });
      if (reason === 'tool') Object.assign(f.source, { getPendingSnapshot: (): RuntimePendingSnapshot => pendingSnapshot({ inFlightToolCount: 1 }) });
      if (reason === 'permission') Object.assign(f.source, { getPendingSnapshot: (): RuntimePendingSnapshot => pendingSnapshot({ pendingPermissionIds: ['p1'] }) });
      if (reason === 'question') Object.assign(f.source, { getPendingSnapshot: (): RuntimePendingSnapshot => pendingSnapshot({ pendingQuestionIds: ['q1'] }) });
      await expect(restartDurableAgent({ ...f.options, mode: 'fresh', automatic: true, allowStalledPending: true }, f.deps)).rejects.toMatchObject({ restartDeclined: true });
      expect(f.stop).not.toHaveBeenCalled();
      expect(f.spawn).not.toHaveBeenCalled();
    }
  });
});

it('requires an observed exit for automatic recovery after retirement but lets a manual Restart state the uncertainty', async () => {
  const f = fixture(); f.retire();
  await expect(restartDurableAgent({ ...f.options, mode: 'fresh', automatic: true, processLoss: { confirmed: false } }, f.deps)).rejects.toThrow('could not confirm exit');
  await expect(restartDurableAgent({ ...f.options, mode: 'fresh', automatic: true }, f.deps)).rejects.toThrow('could not confirm exit');
  expect(f.spawn).not.toHaveBeenCalled();
  const manual = await restartDurableAgent({ ...f.options, mode: 'fresh', processLoss: { confirmed: false } }, f.deps);
  expect(manual).toMatchObject({ previousExitUnconfirmed: true, messagesMayNeedResending: true, unknownMessageIds: [], restoredMessageIds: [] });
  expect(f.source.takeQueueForRestart).not.toHaveBeenCalled();
});

it('allows automatic recovery after retirement when child exit was observed, or for a cleanly sleeping quiet rollover', async () => {
  const confirmed = fixture(); confirmed.retire();
  const recovered = await restartDurableAgent({ ...confirmed.options, mode: 'fresh', automatic: true, processLoss: { confirmed: true } }, confirmed.deps);
  expect(recovered).toMatchObject({ messagesMayNeedResending: true, unknownMessageIds: [], restoredMessageIds: [] });
  expect(recovered.previousExitUnconfirmed).toBeUndefined();
  expect(confirmed.spawn).toHaveBeenCalledTimes(1);

  const sleeping = fixture(); sleeping.retire();
  await expect(restartDurableAgent({ ...sleeping.options, mode: 'fresh', automatic: true, allowStopped: true, processLoss: { confirmed: false } }, sleeping.deps)).rejects.toThrow('could not confirm exit');
  expect(sleeping.spawn).not.toHaveBeenCalled();
  const rolled = await restartDurableAgent({ ...sleeping.options, mode: 'fresh', automatic: true, allowStopped: true }, sleeping.deps);
  expect(rolled.previousExitUnconfirmed).toBeUndefined();
  expect(sleeping.spawn).toHaveBeenCalledTimes(1);
});

it('returns a declined automatic take to the same live source and releases its hold', async () => {
  const f = fixture(); const restore = vi.fn(), release = vi.fn();
  Object.assign(f.source, { restoreTakenQueueAfterRestartDecline: restore, setRecoveryHold: release,
    getPendingWorkDiagnostic: () => ({ pendingTurnsCount: 1 }) });
  await expect(restartDurableAgent({ ...f.options, automatic: true }, f.deps)).rejects.toMatchObject({ restartDeclined: true });
  expect(restore).toHaveBeenCalledWith(f.custody); expect(release).toHaveBeenCalledWith(false);
  expect(hasHeldDurableRestart('durable')).toBe(false); expect(f.stop).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
});

it('retrieves input retained when its source retires during queue preparation', async () => {
  const f = fixture();
  vi.mocked(f.source.takeQueueForRestart!).mockImplementationOnce(async () => { f.retire(); throw new Error('Source retired during preparation'); });
  const held = vi.fn();
  await expect(restartDurableAgent({ ...f.options, afterQueueHeld: held }, f.deps)).rejects.toThrow('retired during preparation');
  expect(held).toHaveBeenCalledWith(f.custody); expect(f.spawn).not.toHaveBeenCalled();
  await restartDurableAgent(f.options, f.deps);
  expect(f.source.takeQueueForRestart).toHaveBeenCalledTimes(2);
  expect(f.target.restoreQueueAfterRestart).toHaveBeenCalledExactlyOnceWith(f.custody);
});

it('continues when the original source exits between attempts and retains its exit proof', async () => {
  const f = fixture(); f.stop.mockRejectedValueOnce(new Error('not confirmed'));
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('not confirmed');
  f.retire(); f.facts.exitProven = true;
  await restartDurableAgent(f.options, f.deps);
  expect(f.source.stopForRestart).toHaveBeenCalledOnce();
  expect(f.source.takeQueueForRestart).toHaveBeenCalledOnce();
  expect(f.target.restoreQueueAfterRestart).toHaveBeenCalledWith(f.custody);
});

it('never converts an unconfirmed stop into no-handle permission on a second click', async () => {
  const f = fixture(); f.stop.mockRejectedValueOnce(new Error('not confirmed'));
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow("Messages still waiting won't be kept");
  f.retire(); f.facts.stopHandleAvailable = false; f.facts.noHandleLeft = true;
  vi.mocked(f.source.stopForRestart!).mockResolvedValueOnce({ exitConfirmed: false });
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('quit and reopen');
  expect(f.source.stopForRestart).toHaveBeenCalledOnce();
  expect(f.source.authorizeRestartQueueWithoutExit).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
  f.facts.exitProven = true;
  await restartDurableAgent(f.options, f.deps);
  expect(f.source.stopForRestart).toHaveBeenCalledTimes(2);
});

it('allows only a manual no-handle transfer that never had an unconfirmed Restart stop', async () => {
  const f = fixture();
  const afterQueueHeld = () => { f.retire(); f.facts.stopHandleAvailable = false; f.facts.noHandleLeft = true; };
  const result = await restartDurableAgent({ ...f.options, afterQueueHeld }, f.deps);
  expect(result.previousExitUnconfirmed).toBe(true);
  expect(f.source.authorizeRestartQueueWithoutExit).toHaveBeenCalledWith(f.custody, expect.any(Function));
  expect(f.stop).not.toHaveBeenCalled(); expect(result.restoredMessageIds).toEqual(['first', 'second']);
});

it('automatic recovery does not use the manual no-handle authorization', async () => {
  const f = fixture();
  await expect(restartDurableAgent({ ...f.options, automatic: true, afterQueueHeld: () => {
    f.retire(); f.facts.noHandleLeft = true; f.facts.stopHandleAvailable = false;
  } }, f.deps)).rejects.toThrow('Press Restart');
  expect(f.source.authorizeRestartQueueWithoutExit).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
});

it('does not launch when the process still appears live after its stop returned', async () => {
  const f = fixture(); f.stop.mockImplementationOnce(async () => {});
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('has not confirmed');
  expect(f.spawn).not.toHaveBeenCalled(); expect(hasHeldDurableRestart('durable')).toBe(true);
});

it.each([false, true])('holds both source identities and combines older input before replacement input (new stop initially fails: %s)', async newStopFails => {
  const f = fixture(); f.stop.mockRejectedValueOnce(new Error('Original stop unconfirmed'));
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('not confirmed');
  const newerQueue: ChatRestartCustody = { restoredMessageIds: ['newer'], restoredTaskIds: ['new-task'], unknownMessageIds: ['new-unknown'], unknownTaskIds: [], withdrawnApprovalCount: 0 };
  const newerFacts = { exitProven: false, stopHandleAvailable: true, noHandleLeft: false };
  const newer = { kind: 'chat', getNativeSessionId: () => 'replacement', getRestartSourceFacts: () => newerFacts,
    takeQueueForRestart: vi.fn(async () => newerQueue) } as unknown as AgentRuntime;
  f.replace(newer);
  const combine = vi.fn((queues: readonly ChatRestartCustody[]) => ({
    restoredMessageIds: queues.flatMap(queue => [...queue.restoredMessageIds]), restoredTaskIds: queues.flatMap(queue => [...queue.restoredTaskIds]),
    unknownMessageIds: queues.flatMap(queue => [...queue.unknownMessageIds]), unknownTaskIds: queues.flatMap(queue => [...queue.unknownTaskIds]), withdrawnApprovalCount: 0,
  }));
  Object.assign(f.source, { combineRestartQueues: combine });
  if (newStopFails) {
    f.stop.mockRejectedValueOnce(new Error('Newer stop unconfirmed'));
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('not confirmed');
    expect(combine).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
  }
  f.stop.mockImplementationOnce(async () => { newerFacts.exitProven = true; f.order.push('stop-newer'); f.retire(); });
  const result = await restartDurableAgent(f.options, f.deps);
  expect(combine).toHaveBeenCalledExactlyOnceWith([f.custody, newerQueue]);
  expect(newer.takeQueueForRestart).toHaveBeenCalledOnce(); expect(f.source.takeQueueForRestart).toHaveBeenCalledOnce();
  expect(f.source.stopForRestart).toHaveBeenCalledOnce();
  expect(result.restoredMessageIds).toEqual(['first', 'second', 'newer']);
  expect(result.unknownMessageIds).toEqual(['inflight', 'new-unknown']);
});

it('refuses a terminal before allocating held recovery state', async () => {
  const f = fixture(); f.replace({ kind: 'pty', getNativeSessionId: () => 'terminal' } as AgentRuntime);
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('cannot preserve');
  expect(hasHeldDurableRestart('durable')).toBe(false); expect(f.stop).not.toHaveBeenCalled();
});
it('cleans up a pre-custody refusal without leaving held state', async () => {
  const f = fixture(); vi.mocked(f.source.takeQueueForRestart!).mockRejectedValue(new Error('Preflight refused'));
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('Preflight refused');
  expect(hasHeldDurableRestart('durable')).toBe(false); expect(f.stop).not.toHaveBeenCalled();
});

it('a manual host Restart waits for automatic recovery then starts its own attempt', async () => {
  const f = fixture(), person = fixture(); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.options.afterRestore = async () => { await gate; };
  const automatic = restartDurableAgent({ ...f.options, automatic: true }, f.deps);
  const manual = restartDurableAgent(person.options, person.deps);
  const again = restartDurableAgent(person.options, person.deps);
  expect(person.stop).not.toHaveBeenCalled(); release();
  await Promise.all([automatic, manual, again]);
  expect(person.stop).toHaveBeenCalledOnce(); expect(person.spawn).toHaveBeenCalledOnce();
});

it('automatic recovery refuses a failed candidate without exit proof even when its handle is gone', async () => {
  const f = fixture();
  Object.assign(f.target, { getRestartSourceFacts: () => ({ exitProven: false, stopHandleAvailable: false, noHandleLeft: true }) });
  f.spawn.mockImplementationOnce(async params => { await params.prepareRestartCandidate?.(f.target); throw new Error('start failed'); });
  await expect(restartDurableAgent({ ...f.options, automatic: true }, f.deps)).rejects.toThrow('has not confirmed');
  expect(hasHeldDurableRestart('durable')).toBe(true); expect(f.target.reclaimQueueAfterRestart).toHaveBeenCalled();
});

describe('Restart held input limit', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_700_000_000_000); });
  afterEach(() => { _resetDurableRestartForTesting(); vi.useRealTimers(); });
  function expiring() {
    const f = fixture();
    const end = vi.fn(async () => ({ notSentMessageIds: ['first', 'second'], notSentTaskIds: ['local', 'remote'] }));
    Object.assign(f.source, { endHeldQueueForRestart: end });
    Object.assign(f.target, { endHeldQueueForRestart: end });
    const notice = vi.fn();
    const options = { ...f.options, afterHoldExpired: notice };
    f.stop.mockRejectedValue(new Error('still running'));
    return { ...f, options, end, notice };
  }
  it('ends unsent input once at 30 minutes while retaining its unknown input outcome', async () => {
    const f = expiring();
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('has not confirmed');
    await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS);
    expect(f.end).toHaveBeenCalledExactlyOnceWith(f.custody);
    expect(f.notice).toHaveBeenCalledExactlyOnceWith({ notSentMessageIds: ['first', 'second'], notSentTaskIds: ['local', 'remote'] });
    expect(f.spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS);
    expect(f.notice).toHaveBeenCalledOnce();
  });
  it('checks elapsed time after sleep and still restarts without restoring expired input', async () => {
    const f = expiring();
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    vi.setSystemTime(Date.now() + RESTART_HOLD_LIMIT_MS);
    f.stop.mockImplementation(async () => { f.facts.exitProven = true; f.retire(); });
    const result = await restartDurableAgent(f.options, f.deps);
    expect(f.target.restoreQueueAfterRestart).not.toHaveBeenCalled();
    expect(result).toMatchObject({ restoredMessageIds: [], restoredTaskIds: [], unknownMessageIds: ['inflight'], provenUnsentTaskIds: ['local', 'remote'] });
    expect(f.notice).toHaveBeenCalledOnce(); expect(f.spawn).toHaveBeenCalledOnce();
    expect(hasHeldDurableRestart('durable')).toBe(false);
  });
  it('does not extend the original limit when another stop attempt fails', async () => {
    const f = expiring();
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS / 2);
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS / 2 - 1);
    expect(f.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.end).toHaveBeenCalledOnce(); expect(f.notice).toHaveBeenCalledOnce();
  });
  it('expires a combined queue through the exact runtime that combined it', async () => {
    const f = expiring();
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    const newerQueue = { ...f.custody, restoredMessageIds: ['newer'], restoredTaskIds: ['newer-task'] };
    const combined = { ...f.custody, restoredMessageIds: ['first', 'second', 'newer'], restoredTaskIds: ['local', 'remote', 'newer-task'] };
    const end = vi.fn(async () => ({ notSentMessageIds: combined.restoredMessageIds, notSentTaskIds: combined.restoredTaskIds }));
    const newer = { kind: 'chat', getNativeSessionId: () => 'newer', takeQueueForRestart: async () => newerQueue,
      getRestartSourceFacts: () => ({ exitProven: false, stopHandleAvailable: true, noHandleLeft: false }),
      combineRestartQueues: vi.fn(() => combined), endHeldQueueForRestart: end } as unknown as AgentRuntime;
    f.replace(newer); f.stop.mockImplementation(async () => { f.retire(); });
    f.spawn.mockRejectedValue(new Error('provider unavailable'));
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('provider unavailable');
    await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS);
    expect(newer.combineRestartQueues).toHaveBeenCalledWith([f.custody, newerQueue]);
    expect(end).toHaveBeenCalledExactlyOnceWith(combined); expect(f.end).not.toHaveBeenCalled();
  });
  it.each([10, 35])('gives a new session its own hold deadline after %s minutes without extending the first', async minutes => {
    const f = expiring();
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(minutes * 60_000);
    const newerQueue = { ...f.custody, restoredMessageIds: ['new-session-input'], restoredTaskIds: ['new-task'], unknownMessageIds: [], unknownTaskIds: [] };
    const endNew = vi.fn(async () => ({ notSentMessageIds: ['new-session-input'], notSentTaskIds: ['new-task'] }));
    const newer = { kind: 'chat', getNativeSessionId: () => 'new-conversation', takeQueueForRestart: vi.fn(async () => newerQueue),
      getRestartSourceFacts: () => ({ exitProven: false, stopHandleAvailable: true, noHandleLeft: false }), endHeldQueueForRestart: endNew } as unknown as AgentRuntime;
    f.facts.exitProven = true; f.replace(newer);
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    expect(endNew).not.toHaveBeenCalled(); expect(f.source.takeQueueForRestart).toHaveBeenCalledOnce();
    if (minutes < 30) {
      expect(f.end).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync((30 - minutes) * 60_000);
      expect(f.end).toHaveBeenCalledExactlyOnceWith(f.custody);
      expect(endNew).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(endNew).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else {
      expect(f.end).toHaveBeenCalledExactlyOnceWith(f.custody);
      await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS - 1);
      expect(endNew).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(endNew).toHaveBeenCalledExactlyOnceWith(newerQueue);
    expect(f.notice).toHaveBeenCalledTimes(2);
  });
  it('finishes an already started release once if the limit passes during bookkeeping', async () => {
    const f = expiring();
    f.stop.mockImplementation(async () => { f.facts.exitProven = true; f.retire(); });
    let finish!: () => void, entered!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = restartDurableAgent({ ...f.options, afterRestore: async () => { entered(); await release; } }, f.deps);
    await started;
    await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS);
    expect(f.end).not.toHaveBeenCalled();
    finish(); const result = await pending;
    expect(result.restoredMessageIds).toEqual(['first', 'second']);
    expect(f.target.setRecoveryHold).toHaveBeenLastCalledWith(false);
    expect(f.notice).not.toHaveBeenCalled(); expect(f.spawn).toHaveBeenCalledOnce();
  });
});

it('refuses a saved terminal CLI before taking input or stopping the current chat', async () => {
  const f = fixture(); f.deps.runtimeMode = () => 'terminal';
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('Choose a chat CLI');
  expect(f.source.takeQueueForRestart).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
  expect(hasHeldDurableRestart('durable')).toBe(false);
});
it('ends unsent input and leaves normal wake available when chat falls back to the terminal', async () => {
  const f = fixture();
  const ended = vi.fn(async () => ({ notSentMessageIds: ['first', 'second'], notSentTaskIds: ['local', 'remote'] }));
  Object.assign(f.source, { endHeldQueueForRestart: ended });
  f.spawn.mockImplementationOnce(async params => { params.beforeCreate?.(); });
  const notice = vi.fn();
  await expect(restartDurableAgent({ ...f.options, afterHoldExpired: notice }, f.deps)).rejects.toThrow('Wake the agent to open its terminal');
  expect(ended).toHaveBeenCalledExactlyOnceWith(f.custody); expect(notice).toHaveBeenCalledOnce();
  expect(hasHeldDurableRestart('durable')).toBe(false);
  Object.assign(f.source, { takeQueueForRestart: vi.fn(async () => ({ ...f.custody, restoredMessageIds: [], restoredTaskIds: [] })) });
  await restartDurableAgent(f.options, f.deps);
  expect(f.target.restoreQueueAfterRestart).not.toHaveBeenCalledWith(f.custody);
});

it.each([false, true])('prepares the resumed session guard after held input has ended (origin input: %s)', async origin => {
  vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000);
  const f = fixture(origin);
  Object.assign(f.source, { endHeldQueueForRestart: vi.fn(async () => ({ notSentMessageIds: ['first', 'second'], notSentTaskIds: ['local', 'remote'] })) });
  try {
    f.stop.mockRejectedValueOnce(new Error('Exit unconfirmed'));
    await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(RESTART_HOLD_LIMIT_MS);
    const result = await restartDurableAgent(f.options, f.deps);
    expect(f.target.restoreQueueAfterRestart).not.toHaveBeenCalled();
    expect(f.target.prepareRestartResume).toHaveBeenCalledExactlyOnceWith(origin);
    expect(result.restoredMessageIds).toEqual([]);
  } finally { _resetDurableRestartForTesting(); vi.useRealTimers(); }
});
it('does not prepare an old-session guard for a fresh conversation', async () => {
  const f = fixture(true);
  await restartDurableAgent({ ...f.options, mode: 'fresh' }, f.deps);
  expect(f.target.prepareRestartResume).not.toHaveBeenCalled();
});

it.each(['no-handle', 'process-loss'] as const)('records a process stop on %s Restart without calling stopForRestart', async kind => {
  const f = fixture();
  const before = dispatcherStopGeneration('durable');
  if (kind === 'no-handle') {
    f.facts.stopHandleAvailable = false; f.facts.noHandleLeft = true;
  } else {
    f.retire();
  }
  await restartDurableAgent(kind === 'process-loss' ? { ...f.options, processLoss: { confirmed: false } } : f.options, f.deps);
  expect(dispatcherStopGeneration('durable')).toBe(before + 1);
});

it('does not record a process stop when Restart fails before stopping', async () => {
  const f = fixture();
  const before = dispatcherStopGeneration('durable');
  f.stop.mockRejectedValueOnce(new Error('still running'));
  await expect(restartDurableAgent(f.options, f.deps)).rejects.toThrow('has not confirmed');
  expect(dispatcherStopGeneration('durable')).toBe(before);
});

describe('the saved Chat / CLI preference before Restart (#5462)', () => {
  const REFUSED = 'Restart cannot switch this chat to a terminal CLI. Choose a chat CLI and try again. This attempt did not change the current session.';
  const check = (config: Partial<DurableAgentConfig>) => assertDurableRestartCanStart('durable', '/made-up-project',
    { readConfig: async () => ({ id: 'durable', ...config } as DurableAgentConfig) });

  it.each(RUNTIME_PREFERENCE_CASES)('allows only a chat preference: $name', async ({ provider, runtimeMode, chatEnabled, providerRuntime, mode }) => {
    chat.enabled = chatEnabled; chat.providerRuntime = providerRuntime;
    const result = check({ orchestrator: provider, runtimeMode });
    if (mode === 'chat') await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toHaveProperty('message', REFUSED);
  });
  it('reads the claude-code setting when no CLI is saved', async () => {
    chat.providerRuntime = { 'claude-code': { mode: 'terminal' } };
    await expect(check({})).rejects.toHaveProperty('message', REFUSED);
  });
});
