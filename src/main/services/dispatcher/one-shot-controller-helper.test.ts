import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '../../../shared/agent-access';
import type { ChatEvent } from '../../../shared/chat';
import type { StartDurableCreationParams } from '../../../shared/types';

const state = vi.hoisted(() => ({
  listeners: new Set<(event: ChatEvent) => void>(),
  grants: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' }] as Array<{
    action: string; target: { kind: string }; mode: 'allow' | 'ask' | 'refuse';
  }>,
  ceiling: 'full_access' as AccessLevel,
  cap: 10,
  existing: 0,
  nextId: 0,
  configs: new Map<string, StartDurableCreationParams>(),
  chain: Promise.resolve() as Promise<unknown>,
  order: [] as string[],
  spawnGate: null as Promise<void> | null,
  script: null as ((id: string) => void) | null,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const mkdir = vi.fn(async () => undefined);
  return { ...actual, mkdir, default: { ...actual, mkdir } };
});
// Transitive imports and barrel re-exports need each service's complete surface;
// override only the behavior controlled by this lifecycle characterization.
vi.mock('../log-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../log-service')>(), appLog: vi.fn(),
}));
vi.mock('./dispatcher-paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('./dispatcher-paths')>(),
  getDispatcherPath: () => '/dispatcher',
  getDispatcherHelpersPath: () => '/dispatcher-helpers',
  getControllerHelperDir: (id: string) => `/dispatcher-helpers/${id}`,
}));
vi.mock('./dispatcher-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('./dispatcher-service')>(), getDispatcherAgentId: () => 'controller',
}));
vi.mock('../clubhouse-mcp/dispatcher-gate', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'controller',
}));
vi.mock('../clubhouse-mcp/access-ceiling', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/access-ceiling')>(), callerRunningAccess: () => state.ceiling, accessAbove: vi.fn(),
}));
vi.mock('../clubhouse-mcp/grant-check', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/grant-check')>(),
  callerGrants: vi.fn(() => state.grants),
}));
vi.mock('../clubhouse-mcp/tools/helper-tools', async (importOriginal) => ({
  ...await importOriginal<typeof import('../clubhouse-mcp/tools/helper-tools')>(),
  currentHelperLoad: vi.fn(async () => ({})),
  withStartLock: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => {
    const run = state.chain.then(fn, fn);
    state.chain = run.then(() => undefined, () => undefined);
    return run;
  }),
}));
vi.mock('../orchestration-policy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../orchestration-policy')>(),
  checkControllerHelperLimitFor: vi.fn(async () => {
    const helperCount = state.existing + state.configs.size;
    return helperCount < state.cap
      ? { ok: true, helperCount, maxHelpers: state.cap }
      : { ok: false, helperCount, maxHelpers: state.cap, message: 'Controller cap is full.' };
  }),
}));
vi.mock('../agent-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-config')>(),
  beginDurableCreation: vi.fn(async (_path: string, params: StartDurableCreationParams) => {
    const id = `helper-${++state.nextId}`;
    state.configs.set(id, params);
    return { done: Promise.resolve({ id }) };
  }),
  getDurableConfig: vi.fn(async (_path: string, id: string) => state.configs.get(id) ?? null),
  disposeHelper: vi.fn(async (_path: string, id: string) => {
    state.order.push('dispose');
    state.configs.delete(id);
    return { ok: true, message: 'Deleted' };
  }),
}));
vi.mock('../agent-system', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-system')>(),
  spawnAgent: vi.fn(async (params: { agentId: string }) => {
    if (state.spawnGate) await state.spawnGate;
    state.order.push('spawn');
    state.script?.(params.agentId);
  }),
  isAgentRunning: vi.fn(() => false),
  killAgent: vi.fn(async () => { state.order.push('kill'); }),
}));
vi.mock('../agent-runtime/chat-event-bus', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-runtime/chat-event-bus')>(),
  onChatEvent: (listener: (event: ChatEvent) => void) => {
    state.listeners.add(listener);
    return () => { state.listeners.delete(listener); };
  },
}));
vi.mock('../helper-routing', async (importOriginal) => ({
  ...await importOriginal<typeof import('../helper-routing')>(),
  AUTO_CLI: 'auto',
  planControllerHelperStart: vi.fn(),
  decideAutoPlan: vi.fn(),
  startDecisionRecord: vi.fn(() => ({ decisionId: 'summary-decision' })),
}));
vi.mock('../helper-auto-state', async (importOriginal) => ({
  ...await importOriginal<typeof import('../helper-auto-state')>(), commitAutoDecision: vi.fn(), settleAutoDecision: vi.fn(),
}));
vi.mock('../../telemetry/helper-usage', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../telemetry/helper-usage')>(), recordHelperDecision: vi.fn(), recordHelperSpawnResult: vi.fn(),
}));

import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import * as grantCheck from '../clubhouse-mcp/grant-check';
import { withStartLock } from '../clubhouse-mcp/tools/helper-tools';
import { commitAutoDecision, settleAutoDecision } from '../helper-auto-state';
import { decideAutoPlan, planControllerHelperStart } from '../helper-routing';
import { appLog } from '../log-service';
import { checkControllerHelperLimitFor } from '../orchestration-policy';
import {
  CALL_SUMMARY_SPAWN_SETTLE_MS,
  CALL_SUMMARY_TIMEOUT_MS,
  runCallSummaryHelper,
} from './dispatcher-call-summary-helper';

function emit(event: ChatEvent): void {
  for (const listener of [...state.listeners]) listener(event);
}

function message(id: string, text: string, options: { chunk?: boolean; subagentId?: string; messageId?: string } = {}): void {
  emit({
    v: 2, seq: 1, ts: 1, sessionId: 'session', agentId: id,
    type: options.chunk ? 'agent_message_chunk' : 'agent_message',
    data: { text, messageId: options.messageId ?? 'reply', ...(options.subagentId ? { subagentId: options.subagentId } : {}) },
  });
}

function end(id: string): void {
  emit({ v: 2, seq: 2, ts: 2, sessionId: 'session', agentId: id, type: 'turn_ended', data: { stopReason: 'end_turn' } });
}

const run = () => runCallSummaryHelper({ callId: 'one-shot', prompt: 'Summarize.' });

/** Stands for what a disposal's own message can carry: folders, file names, agent names. */
const SENSITIVE = '/private-folder/secret-name/.mcp.json';
/** The two ways a disposal fails. Neither mock removes the helper's record. */
const DISPOSAL_FAILURES: Array<[string, 'refused' | 'rejected', () => void]> = [
  ['is refused', 'refused', () => { vi.mocked(agentConfig.disposeHelper).mockResolvedValueOnce({ ok: false, message: SENSITIVE }); }],
  ['rejects', 'rejected', () => {
    vi.mocked(agentConfig.disposeHelper).mockRejectedValueOnce(Object.assign(new Error(SENSITIVE), { name: SENSITIVE }));
  }],
];
const dispatcherLogs = () => vi.mocked(appLog).mock.calls.filter(([namespace]) => namespace === 'core:dispatcher');
function expectOneDisposalWarning(result: 'refused' | 'rejected'): void {
  expect(dispatcherLogs()).toEqual([['core:dispatcher', 'warn', expect.stringContaining('could not be deleted'), { meta: { result } }]]);
  expect(JSON.stringify(dispatcherLogs())).not.toMatch(/private-folder|secret-name|mcp\.json|helper-1|call-summary/);
}

beforeEach(() => {
  vi.resetAllMocks();
  state.listeners.clear();
  state.configs.clear();
  state.grants = [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' }];
  state.ceiling = 'full_access';
  state.cap = 10;
  state.existing = 0;
  state.nextId = 0;
  state.chain = Promise.resolve();
  state.order = [];
  state.spawnGate = null;
  state.script = (id) => {
    message(id, 'Summary.');
    end(id);
  };
  vi.mocked(planControllerHelperStart).mockResolvedValue({
    ok: true,
    plan: { provider: 'codex-cli', model: 'summary-model', effort: 'low', routing: { mode: 'auto' } as never },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the one-turn helper behind a voice call summary', () => {
  it('runs read-only with the routed CLI and model, under the start lock, and is disposed of', async () => {
    expect(await run()).toEqual({ ok: true, text: 'Summary.' });
    const fixed = { orchestrator: 'codex-cli', model: 'summary-model', access: 'plan', sandbox: 'read-only', approvalPolicy: 'never' };
    expect(agentConfig.beginDurableCreation).toHaveBeenCalledWith('/dispatcher-helpers', expect.objectContaining({
      ...fixed, disposable: true, controllerHelper: true, parentAgentId: 'controller', parentProjectPath: '/dispatcher',
    }), { connectToDispatcher: false });
    expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ ...fixed, freeAgentMode: false, kind: 'durable' }));
    expect(grantCheck.callerGrants).toHaveBeenCalledWith('controller');
    expect(checkControllerHelperLimitFor).toHaveBeenCalledWith('controller', '/dispatcher');
    expect(withStartLock).toHaveBeenCalledTimes(1);
    expect(planControllerHelperStart).toHaveBeenCalledWith({ cli: 'auto', autoLevel: 'minimum' });
    expect(commitAutoDecision).toHaveBeenCalledWith('summary-decision', 'helper-1');
    expect(settleAutoDecision).toHaveBeenCalledWith('summary-decision', 'started');
    expect(agentConfig.disposeHelper).toHaveBeenCalledWith('/dispatcher-helpers', 'helper-1', { force: true });
    expect(state.listeners.size).toBe(0);
    expect(dispatcherLogs()).toEqual([]);
  });

  it.each<[string, typeof state.grants]>([
    ['asks first', [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' }]],
    ['is off', [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'refuse' }]],
    ['is missing, whatever a broader one says', [{ action: 'agent.create', target: { kind: 'project' }, mode: 'allow' }]],
  ])('starts nothing when the permission on its helpers %s', async (_label, grants) => {
    state.grants = grants;
    expect(await run()).toEqual({ ok: false, reason: 'not_allowed', ran: false });
    expect(checkControllerHelperLimitFor).not.toHaveBeenCalled();
    expect(agentConfig.beginDurableCreation).not.toHaveBeenCalled();
  });

  it('stays under the cap, also when two start at once', async () => {
    state.existing = state.cap - 1;
    state.script = null;
    const runs = [run(), run()];
    // The first one is still there while the second asks for a place.
    await vi.waitFor(() => expect(checkControllerHelperLimitFor).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(1));
    message('helper-1', 'Summary.');
    end('helper-1');
    const results = await Promise.all(runs);
    expect(results).toContainEqual({ ok: false, reason: 'controller_helper_cap', ran: false });
    expect(results).toContainEqual({ ok: true, text: 'Summary.' });
    expect(agentConfig.beginDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('offers Auto only the CLIs with a read-only sandbox, and refuses under a lower ceiling', async () => {
    vi.mocked(planControllerHelperStart).mockResolvedValueOnce({ ok: true, plan: {
      routing: { mode: 'auto' } as never,
      pendingAuto: { options: [{ provider: 'claude-code' }, { provider: 'codex-cli' }] as never, skipped: {}, difficulty: 'easy' },
    } });
    vi.mocked(decideAutoPlan).mockReturnValueOnce({ ok: true, plan: {
      provider: 'codex-cli', model: 'summary-model', routing: { mode: 'auto' } as never,
    } });
    await run();
    expect(vi.mocked(decideAutoPlan).mock.calls[0][0].pendingAuto?.options).toEqual([{ provider: 'codex-cli' }]);
    state.ceiling = 'plan';
    expect(await run()).toEqual({ ok: false, reason: 'execution_policy', ran: false });
  });

  it('keeps the last message of its own turn, up to 8,000 characters', async () => {
    state.script = (id) => {
      message('another-helper', 'Wrong helper');
      message(id, 'Thinking.', { messageId: 'thinking' });
      message(id, 'partial', { chunk: true });
      message(id, 'replacement');
      message(id, 'x'.repeat(9_000));
      message(id, 'subagent noise', { messageId: 'sub', subagentId: 'child' });
      end(id);
    };
    expect(await run()).toEqual({ ok: true, text: 'x'.repeat(8_000) });
  });

  it('reads a reply from a session that ended without a turn end, and reports an unfinished turn', async () => {
    state.script = (id) => {
      message(id, 'Final reply.');
      emit({ v: 2, seq: 2, ts: 2, sessionId: 'session', agentId: id, type: 'session_ended', data: { reason: 'process_exit' } });
    };
    expect(await run()).toEqual({ ok: true, text: 'Final reply.' });
    state.script = (id) => {
      emit({ v: 2, seq: 2, ts: 2, sessionId: 'session', agentId: id, type: 'turn_ended', data: { stopReason: 'error' } });
    };
    expect(await run()).toEqual({ ok: false, reason: 'turn_error', ran: true });
  });

  it('reports a creation or a spawn that failed', async () => {
    vi.mocked(agentConfig.beginDurableCreation).mockRejectedValueOnce(new RangeError('creation failed'));
    expect(await run()).toEqual({ ok: false, reason: 'RangeError', ran: false });
    expect(settleAutoDecision).toHaveBeenCalledWith('summary-decision', 'creation_refused');
    expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    vi.mocked(agentSystem.spawnAgent).mockRejectedValueOnce(new TypeError('failed to spawn'));
    expect(await run()).toEqual({ ok: false, reason: 'TypeError', ran: false });
    expect(agentConfig.disposeHelper).toHaveBeenCalledTimes(1);
  });

  it('stops a spawn that arrives after its disposal gave up waiting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    state.script = null;
    let release!: () => void;
    state.spawnGate = new Promise<void>((resolve) => { release = resolve; });
    const summary = run();
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(CALL_SUMMARY_TIMEOUT_MS + CALL_SUMMARY_SPAWN_SETTLE_MS + 1);
    expect(await summary).toEqual({ ok: false, reason: 'timeout', ran: true });
    expect(state.order).toEqual(['dispose']);
    release();
    await vi.waitFor(() => expect(state.order).toEqual(['dispose', 'spawn', 'kill']));
    expect(settleAutoDecision).toHaveBeenCalledWith('summary-decision', 'cancelled');
  });

  it.each(DISPOSAL_FAILURES)('keeps the reply, warns once and leaves the helper counted when its disposal %s', async (_label, result, fail) => {
    state.cap = 1;
    fail();
    expect(await run()).toEqual({ ok: true, text: 'Summary.' });
    expectOneDisposalWarning(result);
    expect(agentConfig.disposeHelper).toHaveBeenCalledTimes(1);
    // The one stop before disposal; a failure adds none.
    expect(agentSystem.killAgent).toHaveBeenCalledTimes(1);
    expect(await run()).toEqual({ ok: false, reason: 'controller_helper_cap', ran: false });
    expect(agentConfig.disposeHelper).toHaveBeenCalledTimes(1);
  });

  it.each(DISPOSAL_FAILURES)('keeps a spawn failure as the outcome when the disposal %s too', async (_label, result, fail) => {
    vi.mocked(agentSystem.spawnAgent).mockRejectedValueOnce(new TypeError('failed to spawn'));
    fail();
    expect(await run()).toEqual({ ok: false, reason: 'TypeError', ran: false });
    expectOneDisposalWarning(result);
    expect(agentConfig.disposeHelper).toHaveBeenCalledTimes(1);
  });

  it.each(DISPOSAL_FAILURES)('still times out, and stops a late spawn, when the disposal %s', async (_label, result, fail) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    state.script = null;
    let release!: () => void;
    state.spawnGate = new Promise<void>((resolve) => { release = resolve; });
    fail();
    const summary = run();
    await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(CALL_SUMMARY_TIMEOUT_MS + CALL_SUMMARY_SPAWN_SETTLE_MS + 1);
    expect(await summary).toEqual({ ok: false, reason: 'timeout', ran: true });
    expectOneDisposalWarning(result);
    release();
    await vi.waitFor(() => expect(state.order).toEqual(['spawn', 'kill']));
    expect(agentConfig.disposeHelper).toHaveBeenCalledTimes(1);
    expectOneDisposalWarning(result);
  });
});
