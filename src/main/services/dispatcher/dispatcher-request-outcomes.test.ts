import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterAll, afterEach, beforeEach as rawBeforeEach, describe, expect, it as rawIt, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DurableAgentConfig } from '../../../shared/types';
import { FixtureWork, ownedRegistration } from '../../../../test/dispatcher-work-owner';

/**
 * The failure-after-accept path (#3237), end to end: start_work hands the
 * request off and says it is under way; the Dispatcher's turn then fails, and
 * the chat the user sees gets that request's failure.
 */

const h = vi.hoisted(() => ({
  base: '',
  running: new Set<string>(),
  toChat: [] as Array<{ id: string; text: string }>,
  /** The running case's record of each outcome dispatched to the chat; unset between cases. */
  record: undefined as ((dispatch: Promise<ChannelResult>) => void) | undefined,
  handlers: new Map<string, (agentId: string, args: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('./dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
vi.mock('./dispatcher-paths', () => ({ getDispatcherPath: () => '/base/dispatcher', getDispatcherChatPath: () => '/base/dispatcher-chat' }));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({
  dispatcherInboxId: () => 'coordinator',
  // The Dispatcher was idle: the hand-off starts its turn.
  deliverToDispatcher: vi.fn(async (): Promise<unknown> => ({ delivered: true, woke: false, delivery: 'prompt' })),
}));
vi.mock('./dispatcher-service', () => ({
  dispatcherDisplayName: () => 'Dispatcher',
  getDispatcherAgentId: () => 'coordinator',
  getDispatcherChatAgentId: () => 'chat',
  isDispatcherAgentId: (id: string) => id === 'coordinator',
  isDispatcherChatAgentId: (id: string) => id === 'chat',
}));
vi.mock('../agent-config', () => ({
  getDurableConfig: vi.fn(async (): Promise<DurableAgentConfig> => ({ id: 'chat', name: 'Dispatcher', color: 'indigo', createdAt: 'now', orchestrator: 'codex-cli' })),
}));
vi.mock('../agent-system', () => ({
  isAgentRunning: (id: string) => h.running.has(id),
  isAgentStopping: () => false,
  waitForAgentStopped: vi.fn(async () => true),
  spawnAgent: vi.fn(async () => undefined),
}));
vi.mock('../clubhouse-mcp/tools/helper-delivery', () => ({
  deliverNow: vi.fn(async (id: string, text: string) => { h.toChat.push({ id, text }); return 'delivered'; }),
}));
vi.mock('./dispatcher-channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dispatcher-channel')>();
  return {
    ...actual,
    // Transparent: the caller gets the real dispatch, and the running case keeps it to join.
    deliverUpdateToChat: (message: Parameters<typeof actual.deliverUpdateToChat>[0]) => {
      const dispatch = actual.deliverUpdateToChat(message);
      h.record?.(dispatch);
      return dispatch;
    },
  };
});
vi.mock('../clubhouse-mcp/tool-registry', () => ({
  registerGlobalTool: (name: string, _def: unknown, handler: (agentId: string, args: Record<string, unknown>) => Promise<unknown>) => {
    h.handlers.set(name, handler);
  },
}));

import { publishChatEvent, removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import type { ChatEvent, ChatEventDataMap } from '../../../shared/chat';
import { deliverToDispatcher } from '../clubhouse-mcp/tools/dispatcher-delivery';
import { registerDispatcherChatTools } from '../clubhouse-mcp/tools/dispatcher-chat-tools';
import { _resetDispatcherChannelForTesting, setChatDelivery, type ChannelResult } from './dispatcher-channel';
import { installRequestTracking, requestEndedMessage } from './dispatcher-request-outcomes';
import { _resetDispatcherRequestsForTesting, _whenRequestsSavedForTesting, getRequest, getRequests, getRequestsPath, noteRequestDone, requestsUnderWay } from './dispatcher-requests';

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-outcomes-test-'));

/** One serial Vitest case. The object outlives a timeout until its raw setup, body and dispatches have ended. */
interface HarnessCase {
  work: FixtureWork;
  epoch?: ReturnType<FixtureWork['epoch']>;
  /** Set only once installRequestTracking returned, and cleared when called: never stale, never twice. */
  stop?: () => void;
  /** Every outcome this case dispatched to the chat, oldest first. */
  deliveries: Array<Promise<ChannelResult>>;
  /** Teardown runs once per case; a later hook of a refused successor must not report it again. */
  teardownStarted: boolean;
  teardownComplete: boolean;
}
let current: HarnessCase | undefined;

function fixture(): HarnessCase {
  if (!current) throw new Error('Dispatcher outcomes fixture has not started');
  return current;
}
function epochWork() {
  const epoch = fixture().epoch;
  if (!epoch) throw new Error('Dispatcher outcomes fixture has no epoch');
  return epoch.work;
}
function observeCase(promise: Promise<unknown>): void { fixture().work.roots.observe(promise); }

// The raw setup and body promises outlive Vitest's timeout wrappers, so teardown can join them.
const it = ownedRegistration(rawIt, 1, observeCase);
const beforeEach = ownedRegistration(rawBeforeEach, 0, observeCase);

/**
 * Act on the shared fixture only while the case is live. Once teardown has
 * begun this throws, so a timed-out body or setup cannot publish, hand off or
 * reset in a successor's state.
 */
function act<T>(run: () => T): T {
  let result!: T;
  fixture().work.start(() => { result = run(); return undefined; });
  return result;
}
/** Run an asynchronous action and keep its promise, rejected or not, for teardown to join. */
function actAsync<T>(run: () => Promise<T>): Promise<T> {
  const work = epochWork(); // Captured before the action, never after an await.
  return act(() => work.observe(run()));
}

function stopOnce(owner: HarnessCase): void {
  const stop = owner.stop;
  owner.stop = undefined;
  stop?.();
}

function assertRetired(owner: HarnessCase): void {
  owner.work.assertSettled();
  if (!owner.teardownComplete) throw new Error('Previous dispatcher outcomes fixture teardown is incomplete');
}

/** Every settlement of the case's dispatches, including any appended while earlier ones were pending. */
async function settlements(owner: HarnessCase): Promise<Array<PromiseSettledResult<ChannelResult>>> {
  const all: Array<PromiseSettledResult<ChannelResult>> = [];
  while (all.length < owner.deliveries.length) all.push(...await Promise.allSettled(owner.deliveries.slice(all.length)));
  return all;
}
/** Joins every dispatch of the case: the real settlement of what the chat was told. */
const settleDeliveries = () => settlements(fixture());
const DELIVERED = { status: 'fulfilled', value: { outcome: 'delivered' } } as const;

/**
 * The chat is running, so an outcome reaches it synchronously as the event is
 * published: the dispatch is recorded and its message is already in `toChat`.
 */
function expectDispatched(count: number): void {
  expect(fixture().deliveries).toHaveLength(count);
  expect(h.toChat).toHaveLength(count);
}

function publish<T extends keyof ChatEventDataMap>(agentId: string, type: T, data: ChatEventDataMap[T]): void {
  act(() => { publishChatEvent({ v: 1, agentId, sessionId: 's', seq: 1, ts: Date.now(), type, data } as unknown as ChatEvent); });
}

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
const tool = (name: string, caller: string, args: Record<string, unknown>) =>
  actAsync(() => h.handlers.get(name)!(caller, args) as Promise<ToolResult>);

async function startWork(request: string, extra: Record<string, unknown> = {}): Promise<string> {
  const result = await tool('start_work', 'chat', { request, ...extra });
  expect(result.isError).toBeUndefined();
  return result.content[0].text;
}

const idIn = (text: string) => /Request (req_\w+)/.exec(text)?.[1] ?? '';

beforeEach(async () => {
  // Fail closed before touching shared state if an earlier case's raw work or teardown is unfinished.
  if (current) assertRetired(current);
  const owner: HarnessCase = { work: new FixtureWork(), deliveries: [], teardownStarted: false, teardownComplete: false };
  current = owner;
  // The shared reset mutates after its own await; no other case can start until this setup has ended.
  await _resetDispatcherRequestsForTesting();
  // Nothing awaits between the liveness check and these mutations.
  owner.work.start(() => {
    fs.rmSync(getRequestsPath(), { force: true });
    _resetDispatcherChannelForTesting();
    h.running = new Set(['chat', 'coordinator']);
    h.toChat = [];
    h.handlers.clear();
    h.record = (dispatch) => { owner.deliveries.push(dispatch); owner.epoch?.work.observe(dispatch); };
    // Tracking is stopped explicitly in teardown, where a failing stop is reported as itself.
    owner.epoch = owner.work.epoch(() => undefined);
    registerDispatcherChatTools();
    owner.stop = installRequestTracking();
    return undefined;
  });
});

afterEach(async () => {
  const owner = fixture();
  if (owner.teardownStarted) return;
  owner.teardownStarted = true;
  // A cleanup-only failure is surfaced; each step is attempted whatever the others did.
  const failures: Array<{ error: unknown }> = [];
  const attempt = async (step: () => unknown): Promise<void> => {
    try { await step(); } catch (error) { failures.push({ error }); }
  };
  let closing: Promise<void> = Promise.resolve();
  // Synchronous: revokes the case before any await, so a late body or setup continuation is refused.
  await attempt(() => { closing = owner.work.close(); });
  await attempt(() => stopOnce(owner));
  await attempt(() => removeAllChatEventListeners());
  // Raw setup, body and every dispatch, including those registered while it waited.
  await attempt(() => closing);
  await attempt(async () => {
    for (const result of await settlements(owner)) {
      if (result.status === 'rejected') failures.push({ error: result.reason });
      else if (result.value.outcome !== 'delivered') failures.push({ error: new Error(`A request outcome was not delivered to the chat: ${result.value.outcome}`) });
    }
  });
  // Only once everything has ended: otherwise teardown stays incomplete and the next case is refused.
  await attempt(() => owner.work.admitNext(() => {
    h.record = undefined;
    h.running = new Set();
    h.handlers.clear();
    _resetDispatcherChannelForTesting();
    owner.teardownComplete = true;
    return undefined;
  }));
  if (failures.length === 1) throw failures[0].error;
  // Several: keep every original reason, in order, on one error.
  if (failures.length > 1) throw Object.assign(new Error('Dispatcher outcomes fixture teardown failed'), { reasons: failures.map((failure) => failure.error) });
});

/**
 * The one suite exit. Nothing is deleted unless every producer has retired and
 * the request file has no save left; a failure is rethrown as it was, with no
 * removal.
 */
afterAll(async () => {
  if (current) assertRetired(current);
  // Producers have stopped. A save the last case queued is outside FixtureWork: join it, and any newer one.
  let saved = _whenRequestsSavedForTesting();
  await saved;
  while (_whenRequestsSavedForTesting() !== saved) {
    saved = _whenRequestsSavedForTesting();
    await saved;
  }
  // Re-checked in the same turn as the removal, so a continuation that outlived a timed-out hook cannot delete against unfinished ownership.
  if (current) assertRetired(current);
  removeTestTempDirSync(h.base);
});

describe('a request whose turn fails after it was accepted (#3237)', () => {
  it('start_work reports an exact Restart unknown outcome without claiming it did not start', async () => {
    vi.mocked(deliverToDispatcher).mockRejectedValueOnce(Object.assign(new Error('Synthetic unknown send'), { code: 'chat_input_outcome_unknown' }));
    const result = await tool('start_work', 'chat', { request: 'synthetic request interrupted by Restart' });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: "Delivery unknown. Clubhouse was restarting the agent and can't tell whether it got this message. It won't be resent automatically. Check the agent before sending it again." }] });
    expect(getRequests()[0]).toMatchObject({ status: 'failed', outcomeUnknown: true });
  });

  it('start_work gives a request id, and the chat gets that request\'s failure', async () => {
    const text = await startWork('Tag 1.0 on main.');
    const id = idIn(text);
    expect(id).toMatch(/^req_/);
    expect(text).toContain('whether it worked, failed or was stopped');
    expect(requestsUnderWay()).toBe(1);

    publish('coordinator', 'turn_started', { trigger: 'prompt' });
    publish('coordinator', 'error', { code: 'provider_error', message: 'Model overloaded', fatal: false } as ChatEventDataMap['error']);
    publish('coordinator', 'turn_ended', { stopReason: 'error' });
    expectDispatched(1);
    expect(await settleDeliveries()).toEqual([DELIVERED]);

    expect(getRequest(id)?.status).toBe('failed');
    expect(requestsUnderWay()).toBe(0);
    expect(h.toChat).toEqual([{ id: 'chat', text: requestEndedMessage({ id }, 'failed', 'Model overloaded').text }]);
    expect(h.toChat[0].text).toContain(`Request ${id} stopped with an error: Model overloaded`);
    expect(h.toChat[0].text).toContain(`start_work with request_id ${id}`);
  });

  it('a retry reuses the failed request\'s id', async () => {
    const id = idIn(await startWork('Tag 1.0 on main.'));
    publish('coordinator', 'turn_started', { trigger: 'prompt' });
    publish('coordinator', 'turn_ended', { stopReason: 'error' });
    expectDispatched(1);
    expect(await settleDeliveries()).toEqual([DELIVERED]);
    const retry = await startWork('Tag 1.0 on main.', { request_id: id });
    expect(retry).toBe(`Request ${id} is under way again. Its outcome will come back here as a message from Clubhouse, whether it worked, failed or was stopped.`);
    expect(getRequest(id)?.status).toBe('under_way');
  });

  it('a second start_work for the same request while it is under way isn\'t handed off again', async () => {
    const id = idIn(await startWork('Tag 1.0 on main.'));
    expect(await startWork('tag 1.0 on main')).toContain(`Request ${id} is already under way, so it wasn't handed off twice.`);
  });

  it('a stopped turn tells the chat it was stopped', async () => {
    const id = idIn(await startWork('Tag 1.0 on main.'));
    publish('coordinator', 'turn_started', { trigger: 'prompt' });
    publish('coordinator', 'turn_ended', { stopReason: 'cancelled' });
    expectDispatched(1);
    expect(await settleDeliveries()).toEqual([DELIVERED]);
    expect(h.toChat[0].text).toContain(`Request ${id} was stopped before it finished.`);
  });

  it('pays no attention to other agents\' turns', async () => {
    const id = idIn(await startWork('Tag 1.0 on main.'));
    publish('chat', 'turn_started', { trigger: 'prompt' });
    publish('chat', 'turn_ended', { stopReason: 'error' });
    publish('webapp-lead', 'turn_started', { trigger: 'prompt' });
    publish('webapp-lead', 'turn_ended', { stopReason: 'error' });
    expect(getRequest(id)?.status).toBe('under_way');
    expect(h.toChat).toEqual([]);
    expect(fixture().deliveries).toHaveLength(0);

    // The Dispatcher's own failing turn is the control: only its outcome reaches the chat.
    publish('coordinator', 'turn_started', { trigger: 'prompt' });
    publish('coordinator', 'turn_ended', { stopReason: 'error' });
    expectDispatched(1);
    expect(await settleDeliveries()).toEqual([DELIVERED]);
    expect(getRequest(id)?.status).toBe('failed');
    expect(h.toChat).toEqual([{ id: 'chat', text: requestEndedMessage({ id }, 'failed').text }]);
  });

  it('refuses a request_id that isn\'t one', async () => {
    const result = await tool('start_work', 'chat', { request: 'x', request_id: 'r'.repeat(101) });
    expect(result.isError).toBe(true);
  });
});

describe('tell_user (#3204)', () => {
  it('passes the request id on with the report, for the group chat to key it', async () => {
    const delivery = vi.fn(() => ({ hold: 'later' as const, reason: 'held' }));
    act(() => { setChatDelivery(delivery); });
    await tool('tell_user', 'coordinator', { message: 'Tagged 1.0.', kind: 'answer', request_id: 'req_1' });
    expect(delivery).toHaveBeenCalledWith({ message: 'Tagged 1.0.', kind: 'answer', request: 'req_1' });
  });
});

describe('steps done (#3241)', () => {
  const tellUser = (args: Record<string, unknown>) => tool('tell_user', 'coordinator', args);

  it('notes the finished steps on the request, even when the news is held', async () => {
    act(() => { setChatDelivery(() => ({ hold: 'later' as const, reason: 'Held for the next check-in summary.' })); });
    const id = idIn(await startWork('Clone acme/web into ~/src/web and add it.'));
    const result = await tellUser({ message: 'Cloned it.', kind: 'routine', request_id: id, done: ['Cloned acme/web into ~/src/web'] });
    expect(result.content[0].text).toBe(`Not shown yet. Held for the next check-in summary. Noted 1 step done for request ${id}.`);
    expect(getRequest(id)?.done).toEqual(['Cloned acme/web into ~/src/web']);
  });

  it('needs a request id that names a request, and a short list', async () => {
    expect((await tellUser({ message: 'x', done: ['a'] })).content[0].text).toBe('done needs request_id: the steps belong to a request.');
    expect((await tellUser({ message: 'x', request_id: 'req_nope', done: ['a'] })).isError).toBe(true);
    const id = idIn(await startWork('one'));
    expect((await tellUser({ message: 'x', request_id: id, done: [1] })).isError).toBe(true);
    expect((await tellUser({ message: 'x', request_id: id, done: Array.from({ length: 11 }, (_, i) => `s${i}`) })).isError).toBe(true);
  });

  it('a failed request tells the chat what is done, and a retry won\'t repeat it', async () => {
    const id = idIn(await startWork('Clone acme/web into ~/src/web and add it.'));
    act(() => noteRequestDone(id, ['Cloned acme/web into ~/src/web']));
    publish('coordinator', 'turn_started', { trigger: 'prompt' });
    publish('coordinator', 'turn_ended', { stopReason: 'error' });
    expectDispatched(1);
    expect(await settleDeliveries()).toEqual([DELIVERED]);
    expect(h.toChat[0].text).toContain('These parts are done, and a retry won\'t repeat them:\n- Cloned acme/web into ~/src/web');
  });
});

describe('what the chat is told', () => {
  it('names no second agent, and asks for a short reply in the user\'s terms', () => {
    for (const ending of ['failed', 'cancelled', 'timed_out'] as const) {
      const { text, routed } = requestEndedMessage({ id: 'req_1' }, ending);
      expect(text.startsWith('[FROM:Clubhouse] Request req_1')).toBe(true);
      expect(text).toContain('Tell the user in a few words');
      expect(text).not.toMatch(/coordinator|session/i);
      expect(routed).toEqual([{ fromClubhouse: true, text: expect.any(String) }]);
    }
  });
});
