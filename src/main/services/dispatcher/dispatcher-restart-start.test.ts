/** Host startup and fallback with real runtime queue ownership and made-up driver input. */
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatEvent } from '../../../shared/chat';
import type { DurableAgentConfig } from '../../../shared/types';
import { ChatAgentRuntime } from '../agent-runtime/chat-runtime';
import { FakeChatDriver } from '../agent-runtime/fake-chat-driver';
import { _resetDurableRestartForTesting, hasHeldDurableRestart, restartDurableAgent } from './dispatcher-restart-agent';

const events = vi.hoisted(() => [] as ChatEvent[]);
vi.mock('../agent-runtime/chat-transcript', () => ({ appendChatEvent: vi.fn(async (event: ChatEvent) => { events.push(event); }), readChatTranscript: vi.fn(async () => []) }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-system', () => ({ isAgentStarting: () => false, killAgent: vi.fn(), isAgentRunning: vi.fn(), spawnAgent: vi.fn() }));
vi.mock('./dispatcher-service', () => ({ getDispatcherAgentId: () => 'third-failure', getDispatcherChatAgentId: () => 'chat', dispatcherDisplayName: () => 'Navi', isDispatcherEnabled: () => true }));
vi.mock('./dispatcher-requests', () => ({ getRequests: () => [], holdQueuedRequestsForRecovery: vi.fn() }));
vi.mock('./dispatcher-recovery-budget', async () => {
  const actual = await vi.importActual<typeof import('./dispatcher-recovery-budget')>('./dispatcher-recovery-budget');
  return { ...actual, dispatcherRecoveryBudget: { reserve: async () => true, release: async () => {}, blocked: () => false, reset: async () => {} } };
});
vi.mock('../agent-config', () => ({ getDurableConfig: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
afterEach(() => { _resetDurableRestartForTesting(); events.length = 0; });

it.each([false, true])('keeps held input after a real startup failure (fallback in same launch: %s)', async fallback => {
  const driver = new FakeChatDriver();
  let serial = 0;
  const make = (fail = false) => new ChatAgentRuntime({ agentId: 'restart-test', provider: 'claude-code', driverId: driver.id,
    permissionLaunch: { kind: 'ordinary', agentId: 'restart-test' }, cwd: '/made-up-project', level: 'ask', idleTimeoutMs: 0,
    newId: () => `restart-${++serial}`, now: () => 1_800_000_000_000,
    startSession: async () => { if (fail) throw new Error('Synthetic driver start failure'); return driver.start({ agentId: 'restart-test', provider: 'claude-code', cwd: '/made-up-project', binaryPath: 'made-up-cli', level: 'ask' }); }, onEnded: () => {} });
  const source = make(); await source.start();
  await source.sendMessage('input already running', { source: 'user', taskId: 'running-task' });
  driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
  const first = await source.sendMessage('first never-sent input', { source: 'user', taskId: 'first-task', delivery: 'queued', clientQueue: true, restartQueue: true });
  const second = await source.sendMessage('second never-sent input', { source: 'user', taskId: 'second-task', delivery: 'queued', clientQueue: true, restartQueue: true });
  Object.assign(driver.last, { stopForRestart: async () => { await driver.last.close(); return { exitConfirmed: true }; } });
  let current: AgentRuntime | undefined = source;
  let attempt = 0;
  const failed: ChatAgentRuntime[] = [];
  const deps = { runtimeOf: () => current, isRunning: () => !!current?.isRunning(), runningProvider: () => 'claude-code',
    readConfig: async () => ({ id: 'restart-test', orchestrator: 'claude-code' }) as DurableAgentConfig,
    stop: async () => { expect(await source.stopForRestart()).toEqual({ exitConfirmed: true }); current = undefined; },
    spawn: async (params: import('../agent-system').SpawnAgentParams) => {
      if (attempt++ === 0) {
        const candidate = make(true); failed.push(candidate); current = candidate; await params.prepareRestartCandidate?.(candidate); params.beforeCreate?.(candidate);
        try { await candidate.start(); } catch (error) { await candidate.abandon(); current = undefined; if (!fallback) throw error; }
      }
      const target = make(); current = target; await params.prepareRestartCandidate?.(target); params.beforeCreate?.(target); await target.start();
    } };
  const options = { agentId: 'restart-test', projectPath: '/made-up-project', mode: 'fresh' as const };
  if (!fallback) {
    await expect(restartDurableAgent(options, deps)).rejects.toThrow('Synthetic driver start failure');
    expect(hasHeldDurableRestart('restart-test')).toBe(true);
    expect(events.filter(event => event.type === 'user_message' && [first.messageId, second.messageId].includes(event.data.messageId))).toHaveLength(2);
  }
  const result = await restartDurableAgent(options, deps);
  expect(result.restoredMessageIds).toEqual([first.messageId, second.messageId]);
  expect(result.restoredTaskIds).toEqual(['first-task', 'second-task']);
  expect(result.unknownTaskIds).toContain('running-task');
  expect(hasHeldDurableRestart('restart-test')).toBe(false);
  expect(failed.every(runtime => !runtime.isRunning())).toBe(true);
  await flush(); expect(driver.last.sent.map(message => message.content)).toEqual([[{ type: 'text', text: 'first never-sent input' }]]);
  driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
  driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
  await flush(); expect(driver.last.sent).toHaveLength(2);
  expect(driver.last.sent[1].content).toEqual([{ type: 'text', text: 'second never-sent input' }]);
  await current?.stop();
});

it('takes the third failed turn queue before afterEvent can drain its next message', async () => {
  const { noteWorkChatEvent, _whenRecoveredForTesting, _resetDispatcherWorkHealthForTesting } = await import('./dispatcher-work-health');
  _resetDispatcherWorkHealthForTesting();
  const driver = new FakeChatDriver(); let serial = 0;
  const make = () => new ChatAgentRuntime({ agentId: 'third-failure', provider: 'claude-code', driverId: driver.id, cwd: '/made-up-project', level: 'ask',
    permissionLaunch: { kind: 'ordinary', agentId: 'third-failure' }, idleTimeoutMs: 0, newId: () => `third-${++serial}`,
    startSession: () => driver.start({ agentId: 'third-failure', provider: 'claude-code', cwd: '/made-up-project', binaryPath: 'made-up-cli', level: 'ask' }), onEnded: () => {} });
  const source = make(); await source.start(); const originalSession = driver.last;
  Object.assign(originalSession, { stopForRestart: async () => { await originalSession.close(); return { exitConfirmed: true }; }, hasExited: () => originalSession.closed });
  let current: AgentRuntime | undefined = source;
  const restart = vi.fn(() => restartDurableAgent({ agentId: source.agentId, projectPath: '/made-up-project', mode: 'fresh', automatic: true }, {
    runtimeOf: () => current, isRunning: () => !!current?.isRunning(), readConfig: async () => ({ id: source.agentId }) as DurableAgentConfig,
    stop: async () => { expect(await source.stopForRestart()).toEqual({ exitConfirmed: true }); current = undefined; },
    spawn: async params => { const target = make(); current = target; await params.prepareRestartCandidate?.(target); params.beforeCreate?.(target); await target.start(); },
  }));
  const off = source.onEvent(event => noteWorkChatEvent(event, { workAgentId: () => source.agentId, runtimeOf: () => current, startFresh: restart }));
  try {
    for (let turn = 0; turn < 3; turn++) {
      await source.sendMessage(`turn ${turn}`, { source: 'user' });
      originalSession.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
      if (turn === 2) await source.sendMessage('next queued request', { source: 'mcp', taskId: 'queued-request', clientQueue: true, delivery: 'queued', stillAllowed: () => {} });
      originalSession.emit({ type: 'error', data: { code: 'protocol_error', message: 'Synthetic failure', fatal: false } });
      originalSession.emit({ type: 'turn_ended', data: { stopReason: 'error' } }); await flush();
    }
    await _whenRecoveredForTesting(); await flush();
    expect(restart).toHaveBeenCalledOnce();
    expect(originalSession.sent).toHaveLength(3);
    expect(driver.last).not.toBe(originalSession);
    expect(driver.last.sent).toHaveLength(1);
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'next queued request' }]);
  } finally { off(); await current?.stop(); _resetDispatcherWorkHealthForTesting(); }
});

it('recovers a real stalled ChatAgentRuntime without replaying unacknowledged input, and never burns budget or loops on RestartDeclined', async () => {
  const { checkDispatcherWorkHealth, noteWorkChatEvent, WORK_HEALTH_POLL_MS, WORK_STALL_MS, _whenRecoveredForTesting, _resetDispatcherWorkHealthForTesting } = await import('./dispatcher-work-health');
  const { createRecoveryBudget } = await import('./dispatcher-recovery-budget');
  _resetDispatcherWorkHealthForTesting();
  let savedBudget: unknown;
  const budget = createRecoveryBudget({ read: () => savedBudget, write: async (next) => { savedBudget = structuredClone(next); } });
  let clock = 1_800_000_000_000;
  const driver = new FakeChatDriver(); let serial = 0;
  const make = () => new ChatAgentRuntime({ agentId: 'third-failure', provider: 'claude-code', driverId: driver.id, cwd: '/made-up-project', level: 'ask',
    permissionLaunch: { kind: 'ordinary', agentId: 'third-failure' }, idleTimeoutMs: 0, newId: () => `stall-${++serial}`, now: () => clock,
    startSession: () => driver.start({ agentId: 'third-failure', provider: 'claude-code', cwd: '/made-up-project', binaryPath: 'made-up-cli', level: 'ask' }), onEnded: () => {} });
  const source = make();
  let current: AgentRuntime | undefined = source;
  let lastResult: import('./dispatcher-restart-agent').DurableRestartResult | undefined;
  const restart = vi.fn(async () => {
    lastResult = await restartDurableAgent({ agentId: source.agentId, projectPath: '/made-up-project', mode: 'fresh', automatic: true, allowStalledPending: true }, {
      runtimeOf: () => current, isRunning: () => !!current?.isRunning(), readConfig: async () => ({ id: source.agentId }) as DurableAgentConfig,
      stop: async () => { expect(await source.stopForRestart()).toEqual({ exitConfirmed: true }); current = undefined; },
      spawn: async params => { const target = make(); current = target; await params.prepareRestartCandidate?.(target); params.beforeCreate?.(target); await target.start(); },
    });
  });
  const deps = {
    workAgentId: () => source.agentId, runtimeOf: () => current, now: () => clock,
    startFresh: restart, reserveRestart: (at: number) => budget.reserve(at), releaseRestart: (at: number) => budget.release(at), budgetBlocked: () => budget.blocked(),
    tell: vi.fn(),
  };
  const off = source.onEvent(event => noteWorkChatEvent(event, deps));
  await source.start(); const originalSession = driver.last;
  Object.assign(originalSession, { stopForRestart: async () => { await originalSession.close(); return { exitConfirmed: true }; }, hasExited: () => originalSession.closed });
  try {
    // 1) Stalled unacknowledged direct send + queued follow-up: never emits turn_started for 5 minutes.
    await source.sendMessage('stalled unacknowledged input', { source: 'mcp', taskId: 'stalled-task' });
    await source.sendMessage('queued follow-up input', { source: 'mcp', taskId: 'followup-task', delivery: 'queued', clientQueue: true, restartQueue: true, stillAllowed: () => {} });
    await flush();
    clock += WORK_STALL_MS;
    checkDispatcherWorkHealth(deps);
    await _whenRecoveredForTesting(); await flush();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(lastResult?.unknownTaskIds).toContain('stalled-task');
    expect(lastResult?.restoredTaskIds).toContain('followup-task');
    expect(driver.last).not.toBe(originalSession);
    expect(driver.last.sent.map(m => m.content)).toEqual([[{ type: 'text', text: 'queued follow-up input' }]]);
    expect(budget.blocked()).toBe(false);

    // 2) RestartDeclined on a live turn must refund the budget slot and must NOT loop every 30s.
    const liveSession = driver.last;
    const declinedRestart = vi.fn(async () => {
      // Simulate a live turn starting right before stop inside restartDurableAgent.
      liveSession.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      await flush();
      await restartDurableAgent({ agentId: source.agentId, projectPath: '/made-up-project', mode: 'fresh', automatic: true, allowStalledPending: true }, {
        runtimeOf: () => current, isRunning: () => !!current?.isRunning(), readConfig: async () => ({ id: source.agentId }) as DurableAgentConfig,
        stop: async () => { throw new Error('must not stop live turn'); },
        spawn: async () => { throw new Error('must not spawn'); },
      });
    });
    const declinedDeps = { ...deps, startFresh: declinedRestart };
    noteWorkChatEvent({ v: 2, agentId: source.agentId, sessionId: current!.getSessionId(), seq: 1, ts: clock, type: 'session_started', data: { resumed: false } } as ChatEvent, declinedDeps);
    noteWorkChatEvent({ v: 2, agentId: source.agentId, sessionId: current!.getSessionId(), seq: 2, ts: clock, type: 'user_message', data: { messageId: 'm2', delivery: 'queued' } } as ChatEvent, declinedDeps);
    clock += WORK_STALL_MS;
    checkDispatcherWorkHealth(declinedDeps);
    await _whenRecoveredForTesting();
    expect(declinedRestart).toHaveBeenCalledTimes(1);
    // Subsequent 30s polls must not re-fire or burn the budget.
    for (let i = 0; i < 4; i++) {
      clock += WORK_HEALTH_POLL_MS;
      checkDispatcherWorkHealth(declinedDeps);
      await _whenRecoveredForTesting();
    }
    expect(declinedRestart).toHaveBeenCalledTimes(1);
    expect(budget.blocked()).toBe(false);
    // Only the first real recovery spent 1 of 2 slots; one more slot remains available.
    expect(await budget.reserve(clock + 1)).toBe(true);
    expect(budget.blocked()).toBe(false);
  } finally { off(); await current?.stop(); _resetDispatcherWorkHealthForTesting(); }
});
