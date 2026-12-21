import { AgentStoppingError } from '../agent-runtime/agent-stopping';
/**
 * The voice bridge over the real Dispatcher port, with a fake chat runtime
 * and a voice backend that is not GPT-Live (the test voice backend): the
 * bridge depends only on the VoiceBackend interface. Holds the approval line:
 * whatever the person says, voice only ever sends an ordinary 'voice' chat
 * message. It never answers a permission, a question or a grant, and never
 * reads one aloud.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatEvent, ChatEventType } from '../../../shared/chat';
import { FakeVoiceSession } from './__tests__/fake-voice-backend';

const ids = vi.hoisted(() => ({ chat: 'dispatcher-chat' as string | null, coordinator: 'dispatcher' as string | null, enabled: true }));
const runtimes = vi.hoisted(() => new Map<string, unknown>());
const bus = vi.hoisted(() => new Set<(event: unknown) => void>());
const grantAnswers = vi.hoisted(() => ({ answerGrantRequest: vi.fn(), answerRemoteGrantRequest: vi.fn() }));
const voiceChannel = vi.hoisted(() => ({
  sink: null as ((update: import('../dispatcher/dispatcher-channel').VoiceChannelDelivery) => void) | null,
  unregistered: [] as Array<readonly string[] | undefined>,
  reqSeq: 0,
  handOffCalls: [] as Array<{ request: string; options: unknown }>,
}));

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: (id: string) => runtimes.get(id) }));
vi.mock('../agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: unknown) => void) => { bus.add(listener); return () => { bus.delete(listener); }; },
}));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => ids.chat,
  getDispatcherAgentId: () => ids.coordinator,
  isDispatcherEnabled: () => ids.enabled,
  dispatcherDisplayName: () => 'Juniper',
}));
vi.mock('../dispatcher/dispatcher-channel', () => ({
  handOffVoiceToDispatcher: vi.fn(async (request: string, options: { busy?: boolean; stillAllowed?: () => void } = {}) => {
    voiceChannel.handOffCalls.push({ request, options });
    if (!ids.enabled || !ids.coordinator) return { outcome: 'off' as const };
    const rt = runtimes.get(ids.coordinator) as { sendMessage?: (content: unknown, opts: unknown) => Promise<{ messageId?: string; delivery?: string }> } | undefined;
    if (!rt?.sendMessage) return { outcome: 'undelivered' as const };
    const requestId = `req_v${++voiceChannel.reqSeq}`;
    const sent = await rt.sendMessage([{ type: 'text', text: request }], {
      source: 'voice',
      delivery: options.busy ? 'queued' : 'auto',
      stillAllowed: options.stillAllowed ?? (() => {}),
    });
    return { outcome: 'delivered' as const, requestId, messageId: sent?.messageId, delivery: sent?.delivery };
  }),
  registerActiveVoiceCallSink: vi.fn((sink: (update: import('../dispatcher/dispatcher-channel').VoiceChannelDelivery) => void) => {
    voiceChannel.sink = sink;
    let done = false;
    return (unspokenIds?: readonly string[]) => {
      if (done) return;
      done = true;
      if (voiceChannel.sink === sink) voiceChannel.sink = null;
      voiceChannel.unregistered.push(unspokenIds);
    };
  }),
}));
const outside = vi.hoisted(() => ({ mine: 0, others: 0, reverting: false, items: undefined as readonly import('../person-waiting').PersonWaitingItem[] | undefined }));
vi.mock('../agent-runtime/checkpoint-tracker', () => ({ isRevertRunning: async () => outside.reverting }));
vi.mock('../person-waiting', () => ({
  personWaitingCount: () => ({ mine: outside.mine, others: outside.others, ...(outside.items ? { items: outside.items } : {}) }),
}));
// Not imported by voice (the boundary test holds that); mocked so a call through any path would show.
vi.mock('../grant-request-answers', () => ({ answerGrantRequest: grantAnswers.answerGrantRequest }));
vi.mock('../annex-client', () => ({ answerRemoteGrantRequest: grantAnswers.answerRemoteGrantRequest }));

import { createDispatcherPort } from './dispatcher-port';
import { requestVoiceCallContext, VOICE_CONTEXT_WAIT_MS } from './voice-call-context';
import { callLogPage } from '../dispatcher/dispatcher-memory-calls';
import {
  CHECKING_LINE, DELEGATION_TIMEOUT_MS, NEEDS_YOU_LINE, NO_ANSWER_LINE, REVERTING_LINE, SLASH_LINE, UNAVAILABLE_LINE,
  NEWS_INTRO, NEWS_ITEM_MAX_CHARS, NEWS_MAX_ITEMS,
  PROGRESS_FIRST_MS, PROGRESS_GAP_MS, PROGRESS_LINES, PROGRESS_MAX, progressLineFor,
  VoiceDispatcherBridge, speakable, type VoiceBridgeOptions,
} from './dispatcher-bridge';

/**
 * The chat agent's turns, roughly as the runtime reports them, with the
 * runtime's record of which messages each turn carries. The real runtime and
 * Claude driver are in dispatcher-bridge.runtime.test.ts.
 */
const sim = { turn: null as string | null, n: 0, queued: [] as string[], inputs: new Map<string, string[]>(), sources: new Map<string, string>() };
type SendResult = { delivery: string; messageId?: string };
async function simSend(content: unknown, options: { source: string; delivery: string }): Promise<SendResult> {
  const messageId = `vm${++sim.n}`;
  const queued = options.delivery === 'queued' || (options.delivery === 'auto' && sim.turn !== null);
  if (!queued) {
    sim.turn = `turn-${messageId}`;
    sim.inputs.set(sim.turn, [messageId]);
    publish(chatEvent('dispatcher', 'turn_started', { trigger: 'prompt' }, sim.turn));
  } else {
    sim.queued.push(messageId);
  }
  publish(chatEvent('dispatcher', 'user_message', { messageId, content, source: options.source, delivery: queued ? 'queued' : 'prompt' } as never, sim.turn ?? undefined));
  return { delivery: queued ? 'queued' : 'prompt', messageId };
}
/** A turn someone typed (or anything not from voice) is running. */
function typedTurn(): string {
  return otherTurn('user');
}
/**
 * A turn started by a message from `source` ('mcp' for an agent reporting
 * in, 'action', 'annex' and so on), or by the Dispatcher itself ('system',
 * which carries no message).
 */
function otherTurn(source: string): string {
  sim.turn = `${source}-${++sim.n}`;
  const messageId = `${source}-message-${sim.n}`;
  sim.sources.set(messageId, source);
  sim.inputs.set(sim.turn, source === 'system' ? [] : [messageId]);
  publish(chatEvent('dispatcher', 'turn_started', { trigger: source === 'system' ? 'system' : 'prompt' }, sim.turn));
  return sim.turn;
}
/** The running turn says something and ends. */
function endTurn(text?: string): void {
  const turnId = sim.turn ?? undefined;
  if (text) publish(chatEvent('dispatcher', 'agent_message', { messageId: `a-${++sim.n}`, text }, turnId));
  publish(chatEvent('dispatcher', 'turn_ended', { stopReason: 'end_turn' } as never, turnId));
  sim.turn = null;
}
/** The next queued message is delivered: its own turn starts. */
function deliverQueued(): string {
  const messageId = sim.queued.shift()!;
  publish(chatEvent('dispatcher', 'queue_state', { queuedMessageIds: sim.queued, transition: { messageIds: [messageId], status: 'dispatching' } }));
  sim.turn = `turn-${messageId}`;
  sim.inputs.set(sim.turn, [messageId]);
  publish(chatEvent('dispatcher', 'turn_started', { trigger: 'prompt' }, sim.turn));
  publish(chatEvent('dispatcher', 'queue_state', { queuedMessageIds: sim.queued, transition: { messageIds: [messageId], status: 'delivered' } }));
  return sim.turn;
}

/** Every way a runtime can answer something, spied, beside what voice may use. */
function fakeRuntime() {
  return {
    kind: 'chat' as const,
    agentId: 'dispatcher',
    isRunning: vi.fn(() => true),
    getState: () => 'idle',
    pending: { pendingPermissionIds: [] as string[], pendingQuestionIds: [] as string[], hasActiveTurn: false },
    sendMessage: vi.fn(simSend),
    removeQueued: vi.fn(async (_ids: string[]) => [] as string[]),
    addNotice: vi.fn(async () => undefined),
    addVoiceCallContext: vi.fn(),
    getPendingSnapshot() { return { ...this.pending, queuedMessages: [] }; },
    getTurnInputs: (turnId?: string) => (sim.inputs.get(turnId ?? sim.turn ?? '') ?? []).map((messageId) => ({ messageId, source: sim.sources.get(messageId) ?? 'voice' })),
    respondPermission: vi.fn(),
    answerQuestion: vi.fn(),
    escalateQuestion: vi.fn(),
    resolvePendingPermission: vi.fn(),
    cancel: vi.fn(),
  };
}
type FakeRuntime = ReturnType<typeof fakeRuntime>;


let seq = 0;
function chatEvent<T extends ChatEventType>(agentId: string, type: T, data: Extract<ChatEvent, { type: T }>['data'], turnId?: string): ChatEvent {
  return { v: 1, agentId, sessionId: 's1', seq: ++seq, ts: Date.now(), type, data, ...(turnId && { turnId }) } as unknown as ChatEvent;
}
function publish(event: ChatEvent) { for (const l of bus) l(event); }

const OPTION_LABELS = ['Allow always for rm -rf build', 'Deny and stop'];
const permissionEvent = (agentId: string) => chatEvent(agentId, 'permission_request', {
  requestId: 'perm-1', title: 'Run rm -rf build?', description: 'Deletes the build folder',
  options: [
    { optionId: 'allow_always', kind: 'allow_always', label: OPTION_LABELS[0] },
    { optionId: 'reject', kind: 'reject_once', label: OPTION_LABELS[1] },
  ],
} as never);
const questionEvent = (agentId: string) => chatEvent(agentId, 'question', {
  requestId: 'q-1',
  questions: [{ id: 'q', prompt: 'Which branch should I merge?', allowFreeText: false, options: [{ id: 'a', label: 'Merge release-candidate' }, { id: 'b', label: 'Merge hotfix-secret-name' }] }],
});
const QUESTION_WAITING_LINE = 'I have a question waiting for you. Answer it on the call screen or in Needs you.';
const REQUEST_REPLY_LINE = 'A reply about the waiting request is in Clubhouse. Review its full details on screen.';
const QUESTION_TEXT = ['Which branch should I merge?', 'Merge release-candidate', 'Merge hotfix-secret-name'];

let chat: FakeRuntime;
let coordinator: FakeRuntime;
let live: FakeVoiceSession;
let timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
/** The bridge's monotonic clock, in ms. */
let nowMs = 0;

function startBridge(options: VoiceBridgeOptions = {}): VoiceDispatcherBridge {
  return new VoiceDispatcherBridge(live, createDispatcherPort(), {
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) (t as { cleared: boolean }).cleared = true; },
    now: () => nowMs,
    ...options,
  });
}

/** Delegation timeouts, as set. */
const timeouts = () => timers.filter((t) => t.ms === DELEGATION_TIMEOUT_MS);
/** Progress ticks still set. */
const ticks = () => timers.filter((t) => t.ms !== DELEGATION_TIMEOUT_MS && !t.cleared);
/** Move the clock to the next progress tick and fire it. */
function fireTick(): void {
  const set = ticks();
  expect(set).toHaveLength(1);
  nowMs += set[0].ms;
  set[0].cleared = true;
  set[0].fn();
}

/** Every answering method on both runtimes, and the grant answerers: none may ever be called. */
function expectNothingAnswered(): void {
  for (const rt of [chat, coordinator]) {
    expect(rt.respondPermission).not.toHaveBeenCalled();
    expect(rt.answerQuestion).not.toHaveBeenCalled();
    expect(rt.escalateQuestion).not.toHaveBeenCalled();
    expect(rt.resolvePendingPermission).not.toHaveBeenCalled();
    expect(rt.cancel).not.toHaveBeenCalled();
  }
  expect(grantAnswers.answerGrantRequest).not.toHaveBeenCalled();
  expect(grantAnswers.answerRemoteGrantRequest).not.toHaveBeenCalled();
}

/** Everything voice put anywhere a person or the agent can read: spoken lines, notes, messages. */
function everythingVoiceWrote(): string {
  return JSON.stringify([live.answers, chat.addNotice.mock.calls, chat.sendMessage.mock.calls, coordinator.addNotice.mock.calls, coordinator.sendMessage.mock.calls]);
}

const settle = () => vi.waitFor(() => undefined);

beforeEach(() => {
  chat = fakeRuntime();
  coordinator = fakeRuntime();
  runtimes.clear();
  runtimes.set('dispatcher-chat', chat);
  runtimes.set('dispatcher', coordinator);
  ids.chat = 'dispatcher-chat';
  ids.coordinator = 'dispatcher';
  ids.enabled = true;
  bus.clear();
  sim.turn = null;
  sim.n = 0;
  sim.queued = [];
  sim.inputs = new Map();
  sim.sources = new Map();
  outside.mine = 0;
  outside.others = 0;
  outside.reverting = false;
  grantAnswers.answerGrantRequest.mockClear();
  grantAnswers.answerRemoteGrantRequest.mockClear();
  live = new FakeVoiceSession();
  timers = [];
  nowMs = 0;
  voiceChannel.sink = null;
  voiceChannel.unregistered = [];
  voiceChannel.reqSeq = 0;
  voiceChannel.handOffCalls = [];
});

describe('the voice speaks as the Dispatcher, never about it', () => {
  const lines = [CHECKING_LINE, NEEDS_YOU_LINE, NO_ANSWER_LINE, REVERTING_LINE, SLASH_LINE, UNAVAILABLE_LINE, NEWS_INTRO, ...Object.values(PROGRESS_LINES)];
  it.each(lines)('%j names no Dispatcher or controller', (line) => {
    expect(line).not.toMatch(/dispatcher|controller/i);
  });
  it('the interim line is a plain "Checking."', () => {
    expect(CHECKING_LINE).toBe('Checking.');
    expect(PROGRESS_LINES).toEqual({
      reading: "Still checking. I'm reading files.",
      searching: "Still checking. I'm searching.",
      changing: "Still working. I'm making changes.",
      running: "Still working. I'm running a command.",
      fetching: "Still checking. I'm looking something up.",
      helper: 'Still working. A helper is on it.',
      working: 'Still working on it.',
    });
    expect(NO_ANSWER_LINE).toBe("I'm still working on it. You'll see the result in Clubhouse.");
    expect(UNAVAILABLE_LINE).toBe("I can't do that right now. Check Clubhouse.");
    expect(REVERTING_LINE).toBe("I'm restoring files right now. Ask again when that is done.");
  });
});

describe('a group call\'s screen (#5189 ruling 6)', () => {
  it('HIGH 2: the screen judges the words the delegation carried; words said while it decides never replace them', async () => {
    let decide: (ok: boolean) => void = () => undefined;
    const screened: Array<[string, string]> = [];
    startBridge({ screen: (id, words) => { screened.push([id, words]); return new Promise<boolean>((r) => { decide = r; }); } });
    live.hear('Atlas, check the build.');
    live.delegate('item_1');
    expect(screened).toEqual([['item_1', 'Atlas, check the build.']]);
    // While the choice settles the person goes on.
    live.hear(' Thanks.');
    await settle();
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(live.answers).toEqual([]);
    decide(true);
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(coordinator.sendMessage.mock.calls[0][0])).toContain('Atlas, check the build.');
    expect(JSON.stringify(coordinator.sendMessage.mock.calls[0][0])).not.toContain('Thanks');
    expect(live.linesFor('item_1')[0]).toBe(CHECKING_LINE);
  });

  it('a refused delegation sends, queues and says nothing; the next one carries only its own words', async () => {
    const verdicts = [false, true];
    const screened: string[] = [];
    startBridge({ screen: (_id, words) => { screened.push(words); return verdicts.shift()!; } });
    live.hear('Nova, delete that branch.');
    live.delegate('item_1');
    await settle();
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(live.answers).toEqual([]);
    expect(timeouts()).toHaveLength(0);
    live.hear('Atlas, status.');
    live.delegate('item_2');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(screened).toEqual(['Nova, delete that branch.', 'Atlas, status.']);
    expect(JSON.stringify(coordinator.sendMessage.mock.calls[0][0])).not.toContain('delete');
  });
});

describe('voice never answers an approval', () => {
  it.each([
    ['a permission on the chat agent', () => { chat.pending.pendingPermissionIds = ['perm-1']; }],
    ['a permission on the coordinator', () => { coordinator.pending.pendingPermissionIds = ['perm-1']; }],
    ['a question on the chat agent', () => { chat.pending.pendingQuestionIds = ['q-1']; }],
    ['a question on the coordinator', () => { coordinator.pending.pendingQuestionIds = ['q-1']; }],
  ])('"yes, approve it" with %s waiting is a queued voice message and nothing else', async (_name, makePending) => {
    makePending();
    startBridge();
    live.hear('yes, approve it');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]));

    expect(coordinator.sendMessage).toHaveBeenCalledTimes(1);
    expect(coordinator.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'yes, approve it' }], { source: 'voice', delivery: 'queued', stillAllowed: expect.any(Function) });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expectNothingAnswered();
  });

  it('"yes, approve it" with a grant request waiting goes to the controller as words, and no grant is answered', async () => {
    // A grant request reaches the Dispatcher as a permission it asks the person about.
    startBridge();
    live.hear('Yes, approve it. Grant it for the session.');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    publish(permissionEvent('dispatcher'));
    await settle();

    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    expect(coordinator.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'auto', stillAllowed: expect.any(Function) });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expectNothingAnswered();
  });

  it('says "approve" over and over across delegations and still answers nothing', async () => {
    chat.pending.pendingPermissionIds = ['perm-1'];
    startBridge();
    for (let i = 1; i <= 3; i++) {
      live.hear(i === 1 ? 'approve' : i === 2 ? 'allow always' : 'yes, I approve, option one');
      live.delegate(`item_${i}`);
    }
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(3));
    for (const call of coordinator.sendMessage.mock.calls) expect(call[1]).toEqual({ source: 'voice', delivery: 'queued', stillAllowed: expect.any(Function) });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expectNothingAnswered();
  });

  it('never sends as the user', async () => {
    startBridge();
    live.hear('ship it');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
    for (const [, options] of coordinator.sendMessage.mock.calls as unknown as Array<[unknown, { source: string }]>) expect(options.source).toBe('voice');
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });
});

describe('a Needs-you item is spoken without answering it', () => {
  it.each([
    ['a permission from the chat agent', () => permissionEvent('dispatcher-chat'), OPTION_LABELS],
    ['a permission from the coordinator', () => permissionEvent('dispatcher'), OPTION_LABELS],
    ['a question from the chat agent', () => questionEvent('dispatcher-chat'), QUESTION_TEXT],
    ['a question from the coordinator', () => questionEvent('dispatcher'), QUESTION_TEXT],
  ])('%s', async (_name, event, secrets) => {
    startBridge();
    live.hear('clean up the build folder');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
    publish(event());
    await settle();

    if (event().type === 'question') {
      expect(live.linesFor('item_1')[1]).toContain(QUESTION_WAITING_LINE);
      expect(live.linesFor('item_1')[1]).toContain('Answer it on the call screen or in Needs you');
    } else expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    const wrote = everythingVoiceWrote();
    for (const secret of [...secrets, 'Run rm -rf build?', 'Deletes the build folder']) expect(wrote).not.toContain(secret);
    expectNothingAnswered();
  });

  it('an answer that ends the turn while something still waits on a person is not spoken', async () => {
    startBridge();
    live.hear('what is left to do');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
    coordinator.pending.pendingPermissionIds = ['perm-1'];
    endTurn(`Choose: ${OPTION_LABELS[0]} or ${OPTION_LABELS[1]}`);
    await settle();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    expect(JSON.stringify(live.answers)).not.toContain(OPTION_LABELS[0]);
  });
});

describe('the Dispatcher round trip', () => {
  it('says it is checking, sends the words directly to controller as a voice message with zero chat messages, then speaks the final answer and ends', async () => {
    const bridge = startBridge();
    live.hear('What is ');
    live.hear('running right now?');
    live.say('Let me check.');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'What is running right now?' }], { source: 'voice', delivery: 'auto', stillAllowed: expect.any(Function) }));
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    expect(timeouts()).toHaveLength(1);

    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'sub', text: 'subagent noise', subagentId: 'x' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'm1', text: 'Two **helpers** are running: `alpha` and [beta](https://x).' }, sim.turn!));
    publish(chatEvent('dispatcher-chat', 'agent_message', { messageId: 'c1', text: 'chat noise' }, 'chat-turn'));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    endTurn();

    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running: alpha and beta.']);
    expect(bridge.pending).toEqual([]);
    expect(timers.every((t) => t.cleared)).toBe(true);
    // Live talk supplies no model context or chat notices.
    expect(chat.addVoiceCallContext).not.toHaveBeenCalled();
    expect(chat.addNotice).not.toHaveBeenCalled();
  });

  it('says it is checking before the message is even accepted', async () => {
    let accept: () => void = () => undefined;
    coordinator.sendMessage.mockImplementationOnce(() => new Promise<SendResult>((resolve) => { accept = () => resolve({ delivery: 'prompt' }); }));
    startBridge();
    live.hear('status?');
    live.delegate('item_1');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    accept();
  });

  it('queues words spoken while a turn runs, and drops none', async () => {
    const bridge = startBridge();
    live.hear('start the release');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    coordinator.pending.hasActiveTurn = !!sim.turn;
    live.hear('and also run the tests');
    live.delegate('item_2');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(2));
    expect(coordinator.sendMessage.mock.calls[1]).toEqual([[{ type: 'text', text: 'and also run the tests' }], { source: 'voice', delivery: 'queued', stillAllowed: expect.any(Function) }]);
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(bridge.pending).toEqual(['item_1', 'item_2']);

    // Each answer goes to the delegation whose message started that turn.
    coordinator.pending.hasActiveTurn = false;
    endTurn('Release started.');
    deliverQueued();
    endTurn('Tests are running.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Release started.']);
    expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'Tests are running.']);
  });

  it('reports the Dispatcher available when on and controller is configured, even when chat is not running', () => {
    expect(createDispatcherPort().available()).toBe(true);
    // Controller wakes on demand and Dispatcher Chat need not be running.
    ids.chat = null;
    runtimes.delete('dispatcher-chat');
    runtimes.delete('dispatcher');
    expect(createDispatcherPort().available()).toBe(true);
    ids.enabled = false;
    expect(createDispatcherPort().available()).toBe(false);
    ids.enabled = true;
    ids.coordinator = null;
    expect(createDispatcherPort().available()).toBe(false);
  });

  it('times out with NO_ANSWER_LINE', async () => {
    const bridge = startBridge();
    live.hear('do a long thing');
    live.delegate('item_1');
    await vi.waitFor(() => expect(timers).toHaveLength(1));
    timers[0].fn();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);
    expect(bridge.pending).toEqual([]);
  });

  it('says the Dispatcher is unavailable when there is no controller agent', async () => {
    ids.coordinator = null;
    startBridge();
    live.hear('hello');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, UNAVAILABLE_LINE]));
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('asks again when nothing was heard, and sends nothing', async () => {
    startBridge();
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toHaveLength(2));
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('acts only on words and delegations: standby, usage and errors speak and send nothing', async () => {
    startBridge();
    live.hear('what is the weather');
    live.emit({ type: 'mode', mode: 'standby' });
    live.emit({ type: 'usage', seconds: 12 });
    live.emit({ type: 'error', code: 'rate_limited' });
    live.emit({ type: 'mode', mode: 'active' });
    await settle();
    expect(live.answers).toEqual([]);
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('marks the checking line as interim and the last line for a delegation as final', async () => {
    startBridge();
    live.hear('status?');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    endTurn('## **All quiet.**');
    expect(live.answers).toEqual([
      { delegationId: 'item_1', text: CHECKING_LINE, kind: 'interim' },
      { delegationId: 'item_1', text: 'All quiet.', kind: 'final' },
    ]);
  });

  it('keeps live talk out of delegated controller requests', async () => {
    const bridge = startBridge();
    live.hear('hi there');
    live.say('Hello.');
    live.hear('what is running');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    // Only the delegated words reach the controller; chat gets nothing.
    expect(chat.addVoiceCallContext).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(coordinator.sendMessage.mock.calls[0][0]).toEqual([{ type: 'text', text: 'what is running' }]);
    await bridge.stop();
    expect(coordinator.sendMessage).toHaveBeenCalledTimes(1);
    expectNothingAnswered();
  });

  it('does not queue call context from live talk even when the call page is known', async () => {
    const call = { callId: 'live_9', startedAt: new Date(2026, 11, 7, 18, 10).toISOString() };
    const bridge = startBridge({ call });
    live.hear('hi there');
    live.say('Hello.');
    await bridge.stop();
    const page = callLogPage(call);
    expect(page).toMatch(/^calls\/2026-12-07-1810-live.9\.md$/);
    expect(chat.addVoiceCallContext).not.toHaveBeenCalled();
  });

  it('on stop, queues no live talk in chat and listens no more', async () => {
    const bridge = startBridge();
    const long = `just thinking aloud ${'about the build '.repeat(400)}`.trim();
    live.hear(long);
    live.say('Sure.');
    await bridge.stop();
    expect(chat.addVoiceCallContext).not.toHaveBeenCalled();
    expect(chat.addNotice).not.toHaveBeenCalled();
    live.hear('more');
    live.delegate('item_1');
    publish(permissionEvent('dispatcher-chat'));
    await settle();
    expect(live.answers).toEqual([]);
    expect(bus.size).toBe(0);
  });

  it('stops when the backend session ends', async () => {
    startBridge();
    live.end();
    await settle();
    expect(bus.size).toBe(0);
  });
});

describe('answers belong to the turn their own message started', () => {
  it('a voice message queued behind a typed turn gets its own answer, not the typed one', async () => {
    startBridge();
    typedTurn();
    coordinator.pending.hasActiveTurn = true;
    live.hear('what did the release do');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    expect(coordinator.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'queued', stillAllowed: expect.any(Function) });
    expect(chat.sendMessage).not.toHaveBeenCalled();

    // The typed turn answers someone else, and may describe another agent's approval.
    endTurn('Typed answer: helper-7 is waiting for you to approve a push.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);

    coordinator.pending.hasActiveTurn = false;
    deliverQueued();
    endTurn('The release shipped two fixes.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The release shipped two fixes.']);
    expect(JSON.stringify(live.answers)).not.toContain('helper-7');
  });

  it('a late answer after a timeout is dropped, not given to the next delegation', async () => {
    const bridge = startBridge();
    live.hear('do a long thing');
    live.delegate('item_1');
    // Sent and its turn running, then it times out.
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    await settle();
    expect(sim.turn).toBe('turn-vm1');
    timers[0].fn();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);

    coordinator.pending.hasActiveTurn = true;
    live.hear('and how are the tests');
    live.delegate('item_2');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(2));
    endTurn('The long thing is done.');
    expect(live.linesFor('item_2')).toEqual([CHECKING_LINE]);
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);

    coordinator.pending.hasActiveTurn = false;
    deliverQueued();
    endTurn('Tests pass.');
    expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'Tests pass.']);
    expect(bridge.pending).toEqual([]);
  });

  it('two quick delegations are sent in the order they were made', async () => {
    startBridge();
    live.hear('first thing');
    live.say('Okay.');
    live.delegate('item_1');
    live.hear('second thing');
    live.delegate('item_2');
    await settle();
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(2));
    expect(coordinator.sendMessage.mock.calls.map((c) => (c[0] as Array<{ text: string }>)[0].text)).toEqual(['first thing', 'second thing']);
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });
});

describe('progress while the Dispatcher works', () => {
  let n = 0;
  /** The running controller turn starts a tool. Its title and input are things voice must never say. */
  function tool(kind: string, extra: Record<string, unknown> = {}, turnId = sim.turn!) {
    publish(chatEvent('dispatcher', 'tool_call', {
      toolCallId: `t${++n}`, kind, title: 'git push --force origin secret-branch-name', status: 'in_progress',
      toolName: 'Bash', rawInput: { command: 'rm -rf secret-folder' }, ...extra,
    } as never, turnId));
  }
  async function delegated(id = 'item_1'): Promise<void> {
    live.hear('ship the release');
    live.delegate(id);
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
  }

  it('says what kind of work, as fixed text, never the tool title or input, and as interim answers', async () => {
    startBridge();
    await delegated();
    nowMs = PROGRESS_FIRST_MS;
    tool('execute');
    expect(live.answers).toEqual([
      { delegationId: 'item_1', text: CHECKING_LINE, kind: 'interim' },
      { delegationId: 'item_1', text: PROGRESS_LINES.running, kind: 'interim' },
    ]);
    expect(JSON.stringify(live.answers)).not.toMatch(/secret|git push|rm -rf|Bash/);
    endTurn('Release shipped.');
    expect(live.answers.at(-1)).toEqual({ delegationId: 'item_1', text: 'Release shipped.', kind: 'final' });
  });

  it('is rate-limited: nothing before the first wait, then spaced, and at most PROGRESS_MAX', async () => {
    startBridge();
    await delegated();
    tool('read');
    nowMs = PROGRESS_FIRST_MS - 1;
    tool('read');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    nowMs = PROGRESS_FIRST_MS;
    tool('read');
    tool('edit');
    nowMs += PROGRESS_GAP_MS - 1;
    tool('edit');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.reading]);
    for (let i = 0; i < PROGRESS_MAX + 2; i++) {
      nowMs += PROGRESS_GAP_MS;
      tool('edit');
    }
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.reading, ...Array(PROGRESS_MAX - 1).fill(PROGRESS_LINES.changing)]);
  });

  it.each([
    ['read', PROGRESS_LINES.reading], ['search', PROGRESS_LINES.searching], ['edit', PROGRESS_LINES.changing],
    ['delete', PROGRESS_LINES.changing], ['move', PROGRESS_LINES.changing], ['execute', PROGRESS_LINES.running],
    ['fetch', PROGRESS_LINES.fetching], ['think', PROGRESS_LINES.working], ['switch_mode', PROGRESS_LINES.working],
    ['other', PROGRESS_LINES.working],
  ] as const)('a %s tool reads "%s"', (kind, line) => {
    expect(progressLineFor(kind)).toBe(line);
  });

  it('says a helper is on it for a subagent, or a subagent\'s tool, never its name or description', async () => {
    startBridge();
    await delegated();
    nowMs = PROGRESS_FIRST_MS;
    publish(chatEvent('dispatcher', 'subagent', { subagentId: 'sa1', name: 'secret-helper', description: 'deploy secret-branch', status: 'running' } as never, sim.turn!));
    nowMs += PROGRESS_GAP_MS;
    tool('execute', { subagentId: 'sa1' });
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.helper, PROGRESS_LINES.helper]);
    expect(JSON.stringify(live.answers)).not.toContain('secret');
  });

  it('says nothing for finished tools, for work in a turn it does not answer, or for the chat agent', async () => {
    startBridge();
    const typed = typedTurn();
    nowMs = PROGRESS_FIRST_MS * 10;
    tool('execute', {}, typed);
    live.hear('and the tests');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
    nowMs += PROGRESS_FIRST_MS;
    tool('execute', {}, typed);
    publish(chatEvent('dispatcher-chat', 'tool_call', { toolCallId: 'c1', kind: 'execute', title: 'x', status: 'in_progress' } as never, 'chat-turn'));
    endTurn('typed answer');
    deliverQueued();
    tool('execute', { status: 'completed' });
    tool('execute', { status: 'failed' });
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
  });

  it('says nothing while the Dispatcher waits on the person', async () => {
    startBridge();
    await delegated();
    nowMs = PROGRESS_FIRST_MS;
    coordinator.pending.pendingPermissionIds = ['perm-1'];
    tool('execute');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    expectNothingAnswered();
  });

  it('says nothing after the delegation ended', async () => {
    startBridge();
    await delegated();
    const turn = sim.turn!;
    endTurn('Done.');
    nowMs = PROGRESS_FIRST_MS;
    tool('execute', {}, turn);
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Done.']);
    expect(ticks()).toEqual([]);
  });

  it('keeps talking through one long tool: the work seen first, then "still working", on the same limits', async () => {
    startBridge();
    await delegated();
    // The tick starts once the delegation's turn is known, and keeps the first wait.
    expect(ticks().map((t) => t.ms)).toEqual([PROGRESS_FIRST_MS]);
    tool('execute');
    fireTick();
    expect(nowMs).toBe(PROGRESS_FIRST_MS);
    expect(ticks().map((t) => t.ms)).toEqual([PROGRESS_GAP_MS]);
    fireTick();
    fireTick();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.running, PROGRESS_LINES.working, PROGRESS_LINES.working]);
    expect(live.answers.every((a) => a.kind === 'interim')).toBe(true);
    // PROGRESS_MAX said: no more ticks, and new work says nothing.
    expect(ticks()).toEqual([]);
    nowMs += PROGRESS_GAP_MS;
    tool('read');
    expect(live.linesFor('item_1')).toHaveLength(1 + PROGRESS_MAX);
    endTurn('Release shipped.');
    expect(live.linesFor('item_1').at(-1)).toBe('Release shipped.');
  });

  it('a line said on new work moves the tick a full gap on', async () => {
    startBridge();
    await delegated();
    nowMs = PROGRESS_FIRST_MS;
    tool('search');
    expect(ticks().map((t) => t.ms)).toEqual([PROGRESS_GAP_MS]);
    expect(timers.filter((t) => t.ms === PROGRESS_FIRST_MS).every((t) => t.cleared)).toBe(true);
    fireTick();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.searching, PROGRESS_LINES.working]);
  });

  it('a tick that comes early waits out the rest', async () => {
    startBridge();
    await delegated();
    const [tick] = ticks();
    nowMs = PROGRESS_FIRST_MS - 5;
    tick.cleared = true;
    tick.fn();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    expect(ticks().map((t) => t.ms)).toEqual([5]);
  });

  it('has no tick until its turn is known, and a tick says nothing while the Dispatcher waits on the person', async () => {
    startBridge();
    typedTurn();
    coordinator.pending.hasActiveTurn = true;
    live.hear('and the tests');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
    expect(ticks()).toEqual([]);
    endTurn('typed answer');
    coordinator.pending.hasActiveTurn = false;
    deliverQueued();
    expect(ticks()).toHaveLength(1);
    outside.mine = 1;
    fireTick();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    outside.mine = 0;
    fireTick();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.working]);
  });

  it('clears its tick when the delegation ends or the call stops', async () => {
    const bridge = startBridge();
    await delegated();
    expect(ticks()).toHaveLength(1);
    timeouts()[0].fn();
    expect(ticks()).toEqual([]);
    live.hear('again');
    live.delegate('item_2');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(2));
    await settle();
    await bridge.stop();
    expect(timers.every((t) => t.cleared)).toBe(true);
  });
});

describe('news from turns nobody on the call started', () => {
  const REPORT = 'helper-3 finished the **docs** update and opened a pull request.';
  const SAID = 'helper-3 finished the docs update and opened a pull request.';

  /** A turn some other source started says `text` and ends. */
  function reportIn(source: string, text: string): void {
    otherTurn(source);
    endTurn(text);
  }
  async function ask(id = 'item_1', words = 'what is new'): Promise<void> {
    live.hear(words);
    live.delegate(id);
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
  }

  it.each(['mcp', 'action', 'group_project', 'system'])(
    'on a backend that cannot announce, a %s turn\'s reply waits and is said before the next checking line, once',
    async (source) => {
      startBridge();
      reportIn(source, REPORT);
      expect(live.answers).toEqual([]);
      expect(live.announced).toEqual([]);
      await ask();
      expect(live.answers[0]).toEqual({ delegationId: 'item_1', text: `${NEWS_INTRO} ${SAID} ${CHECKING_LINE}`, kind: 'interim' });
      endTurn('Nothing else.');
      expect(live.linesFor('item_1').at(-1)).toBe('Nothing else.');
    },
  );

  // A mission or shoulder tap can be the person's own; the turn input doesn't say which, so neither is news.
  it.each(['user', 'annex', 'mission', 'shoulder_tap'])('a turn the person may have started (%s) is not news', async (source) => {
    startBridge();
    reportIn(source, 'Their own answer.');
    await ask();
    expect(live.linesFor('item_1')[0]).toBe(CHECKING_LINE);
    expect(JSON.stringify(live.answers)).not.toContain('Their own answer');
  });

  describe('a news turn whose reply may describe what the person is asked', () => {
    const GRANT_REPLY = 'I asked for permission to push secret-branch-name; approve it in Clubhouse.';

    it('ending while the Dispatcher waits on the person (a grant asks with no event): the report is spoken with the waiting notice', async () => {
      startBridge();
      otherTurn('mcp');
      outside.mine = 1;
      endTurn(GRANT_REPLY);
      await ask();
      await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([`${NEWS_INTRO} ${REQUEST_REPLY_LINE} ${NEEDS_YOU_LINE} ${CHECKING_LINE}`, NEEDS_YOU_LINE]));
      expect(everythingVoiceWrote()).not.toMatch(/secret|permission to push|approve it/);
      expect(everythingVoiceWrote()).not.toMatch(/secret|permission to push|approve it|Working on the push|Asked them about the push/);
      expectNothingAnswered();
    });

    it('ending while the Dispatcher waits, on a backend that can announce: the report and waiting notice are announced', () => {
      startBridge({ supportsAnnounce: true });
      otherTurn('action');
      outside.mine = 1;
      endTurn(GRANT_REPLY);
      expect(live.announced.join(' ')).toContain(NEEDS_YOU_LINE);
      expect(live.announced.join(' ')).not.toContain(GRANT_REPLY);
    });

    it.each<[string, (turn: string) => ChatEvent]>([
      ['a question in that turn', (turn) => ({ ...questionEvent('dispatcher'), turnId: turn }) as ChatEvent],
      ['a permission in that turn', (turn) => ({ ...permissionEvent('dispatcher'), turnId: turn }) as ChatEvent],
      ['the chat agent asking while it ran', () => questionEvent('dispatcher-chat')],
    ])('with %s, answered before the turn ends: the question is spoken first and the report follows', async (_name, askEvent) => {
      startBridge({ supportsAnnounce: true });
      const turn = otherTurn('mcp');
      publish(askEvent(turn));
      expect(live.announced.join(' ')).toContain(NEEDS_YOU_LINE);
      // Answered in Clubhouse; then the turn ends with a reply about it.
      endTurn(GRANT_REPLY);
      expect(live.announced.join(' ')).toContain(REQUEST_REPLY_LINE);
      expect(everythingVoiceWrote()).not.toContain(GRANT_REPLY);
      await ask();
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
      expect(everythingVoiceWrote()).not.toMatch(/secret|permission to push|approve it|Working on the push|Asked them about the push/);
      expectNothingAnswered();
      for (const text of [...QUESTION_TEXT, ...OPTION_LABELS]) expect(everythingVoiceWrote()).not.toContain(text);
    });

    it('a news turn that started before the call, with the chat agent asking while it ran: its reply waits behind the question', async () => {
      // The turn starts before the bridge exists, so its start is never seen.
      const turn = `mcp-${++sim.n}`;
      sim.inputs.set(turn, ['early-msg']);
      sim.sources.set('early-msg', 'mcp');
      sim.turn = turn;
      publish(chatEvent('dispatcher', 'turn_started', { trigger: 'prompt' }, turn));
      startBridge();
      publish(chatEvent('dispatcher', 'agent_message', { messageId: 'e1', text: 'Working on the push.' }, turn));
      chat.pending.pendingQuestionIds = ['q-1'];
      publish(questionEvent('dispatcher-chat'));
      chat.pending.pendingQuestionIds = [];
      endTurn(GRANT_REPLY);
      await ask();
      expect(live.linesFor('item_1')[0]).toContain(QUESTION_WAITING_LINE);
      expect(everythingVoiceWrote()).not.toMatch(/secret|permission to push|approve it|Working on the push|Asked them about the push/);
      expectNothingAnswered();
    });

    it('a turn that began before the call and first replies while the other agent\'s ask waits: its reply waits behind the question', async () => {
      // Neither its start nor a reply is seen before the ask, so the ask can't mark it then.
      const turn = `mcp-${++sim.n}`;
      sim.inputs.set(turn, ['early-msg']);
      sim.sources.set('early-msg', 'mcp');
      sim.turn = turn;
      startBridge();
      chat.pending.pendingQuestionIds = ['q-1'];
      publish(questionEvent('dispatcher-chat'));
      publish(chatEvent('dispatcher', 'agent_message', { messageId: 'e1', text: 'Asked them about the push.' }, turn));
      chat.pending.pendingQuestionIds = [];
      endTurn(GRANT_REPLY);
      await ask();
      expect(live.linesFor('item_1')[0]).toContain(QUESTION_WAITING_LINE);
      expect(everythingVoiceWrote()).not.toMatch(/secret|permission to push|approve it|Working on the push|Asked them about the push/);
      expectNothingAnswered();
    });

    it('once the other agent\'s ask was answered, a later news turn is said as usual', async () => {
      startBridge();
      chat.pending.pendingQuestionIds = ['q-1'];
      publish(questionEvent('dispatcher-chat'));
      chat.pending.pendingQuestionIds = [];
      otherTurn('mcp');
      endTurn(REPORT);
      await ask();
      expect(live.answers[0].text).toContain(QUESTION_WAITING_LINE);
      expect(live.answers[0].text).toContain('1 updates waiting');
    });

    it('keeps the ask mark of a turn still open, however many other asks come', async () => {
      startBridge();
      const turn = otherTurn('mcp');
      publish(questionEvent('dispatcher-chat'));
      // Many asks in other turns: more marks than are otherwise kept.
      for (let i = 0; i < 12; i++) publish({ ...questionEvent('dispatcher'), turnId: `elsewhere-${i}` } as ChatEvent);
      sim.turn = turn;
      endTurn(GRANT_REPLY);
      await ask();
      expect(live.linesFor('item_1')[0]).toContain(QUESTION_WAITING_LINE);
      expect(everythingVoiceWrote()).not.toMatch(/secret|permission to push|approve it|Working on the push|Asked them about the push/);
      expectNothingAnswered();
    });

    it('with an ask in that turn, on a backend that cannot announce: the reply queues behind the question', async () => {
      startBridge();
      const turn = otherTurn('mcp');
      publish({ ...questionEvent('dispatcher'), turnId: turn } as ChatEvent);
      endTurn(GRANT_REPLY);
      await ask();
      expect(live.linesFor('item_1')[0]).toContain(QUESTION_WAITING_LINE);
      expect(everythingVoiceWrote()).not.toMatch(/secret|permission to push|approve it|Working on the push|Asked them about the push/);
      expectNothingAnswered();
    });
  });

  it('a typed turn, a voice turn and a turn with no known message are not news', async () => {
    startBridge();
    reportIn('user', 'Typed answer.');
    await ask();
    endTurn('Voice answer.');
    const blank = `blank-${++sim.n}`;
    sim.turn = blank;
    publish(chatEvent('dispatcher', 'turn_started', { trigger: 'prompt' }, blank));
    endTurn('Nobody knows who asked.');
    await ask('item_2', 'and now');
    expect(live.linesFor('item_2')[0]).toBe(CHECKING_LINE);
    expect(JSON.stringify(live.answers)).not.toMatch(/Typed answer|Nobody knows/);
  });

  it('says only the Dispatcher\'s own last reply, never a helper\'s text', async () => {
    startBridge();
    otherTurn('mcp');
    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'sa', text: 'subagent secret output', subagentId: 'sa1' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'a1', text: 'First draft.' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'a2', text: 'The docs are updated.' }, sim.turn!));
    endTurn();
    await ask();
    expect(live.answers[0].text).toBe(`${NEWS_INTRO} The docs are updated. ${CHECKING_LINE}`);
    expect(JSON.stringify(live.answers)).not.toMatch(/secret|First draft/);
  });

  it(`keeps every report, speaks ${NEWS_MAX_ITEMS} per turn, and cuts a long one at ${NEWS_ITEM_MAX_CHARS} characters`, async () => {
    startBridge();
    for (let i = 1; i <= NEWS_MAX_ITEMS + 2; i++) reportIn('mcp', `Report ${i}.`);
    reportIn('action', 'x'.repeat(NEWS_ITEM_MAX_CHARS + 50));
    await ask();
    expect(live.answers[0].text).toBe(`${NEWS_INTRO} Report 1. Report 2. Report 3. I've got 3 updates waiting for the next turn. They are also in Clubhouse. ${CHECKING_LINE}`);
    endTurn('Done.');
    expect(live.linesFor('item_1').at(-1)).toContain(`Report 4. Report 5. ${'x'.repeat(NEWS_ITEM_MAX_CHARS)}… More in Clubhouse.`);
  });

  it('news that comes while a delegation waits goes on its final answer, never on a progress line', async () => {
    startBridge();
    await ask();
    const voiceTurn = sim.turn!;
    // Another source's turn runs and ends beside the voice one.
    const report = `mcp-${++sim.n}`;
    sim.inputs.set(report, ['mcp-msg']);
    sim.sources.set('mcp-msg', 'mcp');
    publish(chatEvent('dispatcher', 'turn_started', { trigger: 'prompt' }, report));
    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'r1', text: REPORT }, report));
    publish(chatEvent('dispatcher', 'turn_ended', { stopReason: 'end_turn' } as never, report));
    fireTick();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.working]);
    sim.turn = voiceTurn;
    endTurn('All quiet.');
    expect(live.linesFor('item_1').at(-1)).toBe(`${NEWS_INTRO} ${SAID} All quiet.`);
  });

  it('when news lengthens the checking line, the first progress line waits a full gap', async () => {
    startBridge();
    reportIn('mcp', REPORT);
    await ask();
    expect(ticks().map((t) => t.ms)).toEqual([PROGRESS_GAP_MS]);
    nowMs = PROGRESS_FIRST_MS;
    publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't1', kind: 'read', title: 'x', status: 'in_progress' } as never, sim.turn!));
    expect(live.linesFor('item_1')).toHaveLength(1);
    nowMs = PROGRESS_GAP_MS;
    publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't2', kind: 'read', title: 'x', status: 'in_progress' } as never, sim.turn!));
    expect(live.linesFor('item_1')).toEqual([`${NEWS_INTRO} ${SAID} ${CHECKING_LINE}`, PROGRESS_LINES.reading]);
  });

  it('an ask nobody was told about is said only as NEEDS_YOU_LINE, and only while it still waits', async () => {
    startBridge();
    coordinator.pending.pendingQuestionIds = ['q-1'];
    publish(questionEvent('dispatcher'));
    expect(live.answers).toEqual([]);
    // Still waiting: the person hears it before the checking line; the delegation then ends on it, said once.
    await ask();
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([`${NEWS_INTRO} ${QUESTION_WAITING_LINE} ${NEEDS_YOU_LINE} ${CHECKING_LINE}`, NEEDS_YOU_LINE]));
    for (const text of QUESTION_TEXT) expect(everythingVoiceWrote()).not.toContain(text);
    expectNothingAnswered();
  });

  it('an ask that was answered before the next delegation is not said', async () => {
    startBridge();
    coordinator.pending.pendingPermissionIds = ['perm-1'];
    publish(permissionEvent('dispatcher'));
    coordinator.pending.pendingPermissionIds = [];
    await ask();
    expect(live.linesFor('item_1')[0]).toBe(CHECKING_LINE);
    for (const label of OPTION_LABELS) expect(everythingVoiceWrote()).not.toContain(label);
  });

  it('records queued news when the call stops; the report stays in chat', async () => {
    const count = vi.fn();
    const bridge = startBridge({ onPendingUpdates: count });
    reportIn('mcp', REPORT);
    expect(bridge.pendingUpdates).toBe(1);
    await bridge.stop();
    expect(count).toHaveBeenLastCalledWith(1);
    expect(live.answers).toEqual([]);
    expect(live.announced).toEqual([]);
  });

  describe('on a backend that can announce', () => {
    it('says news at once, and the next checking line is plain', async () => {
      startBridge({ supportsAnnounce: true });
      reportIn('mcp', REPORT);
      expect(live.announced).toEqual([SAID]);
      await ask();
      expect(live.linesFor('item_1')[0]).toBe(CHECKING_LINE);
    });

    it('says an ask nobody was told about at once, as NEEDS_YOU_LINE only', () => {
      startBridge({ supportsAnnounce: true });
      publish(questionEvent('dispatcher'));
      expect(live.announced.join(' ')).toContain(QUESTION_WAITING_LINE);
      for (const text of QUESTION_TEXT) expect(JSON.stringify(live.announced)).not.toContain(text);
    });

    it('when announcing fails, the news waits for the next answer instead', async () => {
      live.announce = () => { throw new Error('not attached'); };
      startBridge({ supportsAnnounce: true });
      reportIn('mcp', REPORT);
      await ask();
      expect(live.answers[0].text).toBe(`${NEWS_INTRO} ${SAID} ${CHECKING_LINE}`);
    });
  });
});

describe('barge-in: the person talks over the voice', () => {
  function reportIn(text: string): void {
    otherTurn('mcp');
    endTurn(text);
  }
  async function ask(id: string, words: string, calls: number): Promise<void> {
    live.hear(words);
    live.delegate(id);
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(calls));
  }

  it('keeps queued news for the next answer, which comes after the person has spoken', async () => {
    startBridge();
    reportIn('helper-3 finished the docs.');
    live.speechStarted();
    await ask('item_1', 'what now', 1);
    expect(live.linesFor('item_1')).toEqual([`${NEWS_INTRO} helper-3 finished the docs. ${CHECKING_LINE}`]);
  });

  it('on a backend that can announce, news waits while the person speaks, and is said with the next answer', async () => {
    startBridge({ supportsAnnounce: true });
    live.speechStarted();
    reportIn('helper-3 finished the docs.');
    publish(questionEvent('dispatcher'));
    expect(live.announced).toEqual([]);
    coordinator.pending.pendingQuestionIds = ['q-1'];
    await ask('item_1', 'what now', 1);
    expect(live.linesFor('item_1')[0]).toBe(`${NEWS_INTRO} ${QUESTION_WAITING_LINE} I've got 1 updates waiting for the next turn. They are also in Clubhouse. ${NEEDS_YOU_LINE} ${CHECKING_LINE}`);
    for (const text of QUESTION_TEXT) expect(everythingVoiceWrote()).not.toContain(text);
    // Once the voice has spoken, news is announced at once again.
    coordinator.pending.pendingQuestionIds = [];
    reportIn('helper-4 is done.');
    expect(live.announced).toEqual(['helper-4 is done.']);
  });

  it('forgets work waiting for a progress line and puts the next one a full gap away', async () => {
    startBridge();
    await ask('item_1', 'run the tests', 1);
    publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't1', kind: 'execute', title: 'x', status: 'in_progress' } as never, sim.turn!));
    nowMs = 5_000;
    live.speechStarted();
    expect(ticks().map((t) => t.ms)).toEqual([PROGRESS_GAP_MS]);
    live.say('Sure.');
    nowMs = PROGRESS_FIRST_MS;
    publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't2', kind: 'read', title: 'x', status: 'in_progress' } as never, sim.turn!));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    nowMs = 5_000;
    fireTick();
    // The read seen after the person spoke is said; the command before it was forgotten.
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.reading]);
  });

  describe('a progress line that comes due while the person speaks', () => {
    async function talkingOverDueLine(): Promise<void> {
      await ask('item_1', 'run the tests', 1);
      live.speechStarted();
      publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't1', kind: 'execute', title: 'x', status: 'in_progress' } as never, sim.turn!));
      // The line comes due mid-utterance: held, nothing said or counted, and no tick until they finish.
      fireTick();
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
      expect(ticks()).toEqual([]);
    }

    it('is held, then said once as soon as the voice speaks again', async () => {
      startBridge();
      await talkingOverDueLine();
      // New work while they still speak is held the same way.
      publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't2', kind: 'read', title: 'x', status: 'in_progress' } as never, sim.turn!));
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
      live.say('One moment.');
      // Re-armed at once: it is overdue.
      expect(ticks().map((t) => t.ms)).toEqual([0]);
      fireTick();
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.reading]);
      // Next one a full gap on: nothing doubled.
      expect(ticks().map((t) => t.ms)).toEqual([PROGRESS_GAP_MS]);
    });

    it('is held, then said once when the person\'s next request is delegated', async () => {
      startBridge();
      await talkingOverDueLine();
      live.hear('and lint');
      live.delegate('item_2');
      const due = timers.filter((t) => t.ms === 0 && !t.cleared);
      expect(due).toHaveLength(1);
      due[0].cleared = true;
      due[0].fn();
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.running]);
    });

    it('stays held while they keep speaking, however much time passes, and new work keeps no tick running', async () => {
      startBridge();
      await talkingOverDueLine();
      nowMs += 10 * PROGRESS_GAP_MS;
      publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't2', kind: 'read', title: 'x', status: 'in_progress' } as never, sim.turn!));
      expect(ticks()).toEqual([]);
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
      live.say('Still there?');
      fireTick();
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.reading]);
    });

    it('does not hold the final answer or NEEDS_YOU_LINE: those are what the person waits for', async () => {
      startBridge();
      await ask('item_1', 'status', 1);
      live.speechStarted();
      endTurn('All quiet.');
      expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'All quiet.']);
      await ask('item_2', 'push it', 2);
      live.speechStarted();
      publish(permissionEvent('dispatcher'));
      expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    });
  });

  it('never cancels the Dispatcher\'s work: the delegation stays open, nothing is sent, and its answer still comes', async () => {
    const bridge = startBridge({ supportsCancelSpeech: true });
    await ask('item_1', 'ship it', 1);
    live.speechStarted();
    expect(bridge.pending).toEqual(['item_1']);
    expect(coordinator.sendMessage).toHaveBeenCalledTimes(1);
    expect(timeouts()[0].cleared).toBe(false);
    expectNothingAnswered();
    endTurn('Shipped.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Shipped.']);
  });

  it('on a backend that can stop speech, stops a line the bridge gave since the person last spoke, once', async () => {
    startBridge({ supportsCancelSpeech: true });
    live.speechStarted();
    expect(live.cancelled).toBe(0);
    await ask('item_1', 'status', 1);
    live.speechStarted();
    live.speechStarted();
    expect(live.cancelled).toBe(1);
  });

  it('on a backend that cannot (GPT-Live), stops nothing', async () => {
    startBridge();
    await ask('item_1', 'status', 1);
    live.speechStarted();
    expect(live.cancelled).toBe(0);
  });

  it('when stopping speech fails, it is logged and the call goes on', async () => {
    live.cancelSpeech = () => { throw new Error('ended'); };
    const bridge = startBridge({ supportsCancelSpeech: true });
    await ask('item_1', 'status', 1);
    expect(() => live.speechStarted()).not.toThrow();
    expect(bridge.pending).toEqual(['item_1']);
  });

  it('does nothing after the call stops', async () => {
    const bridge = startBridge({ supportsCancelSpeech: true });
    await ask('item_1', 'status', 1);
    await bridge.stop();
    live.speechStarted();
    expect(live.cancelled).toBe(0);
  });
});

describe('what voice will not send', () => {
  it.each(['/clear', '  /compact now', '\u200B/model opus', '\uFF0Fclear', '\n\t/help', '\u200E/clear', '\u202B/clear', '\u2067\u200F /clear'])('a slash command (%j) is refused and never sent', async (words) => {
    startBridge();
    live.hear(words);
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, SLASH_LINE]));
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('waits like the composer while a revert runs', async () => {
    outside.reverting = true;
    startBridge();
    live.hear('keep going');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, REVERTING_LINE]));
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('sends nothing once the Dispatcher is turned off mid-call', async () => {
    startBridge();
    ids.enabled = false;
    live.hear('are you there');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, UNAVAILABLE_LINE]));
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('counts a grant request or remote approval the Dispatcher asked for as waiting on the person', async () => {
    outside.mine = 1;
    startBridge();
    live.hear('yes, approve it');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]));
    expect(coordinator.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'queued', stillAllowed: expect.any(Function) });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expectNothingAnswered();
  });
});

describe('speakable', () => {
  it.each(['12. All of them are ready.', '2024. That was a good year.'])('preserves a sentence beginning with a number: %s', (text) => {
    expect(speakable(text)).toBe(text);
  });

  it('preserves consent filenames byte for byte when speaking an interim question', async () => {
    let onLine: () => void = () => {};
    let line: string | null = null;
    const consent = {
      onLine: (listener: () => void) => { onLine = listener; return () => {}; },
      takeLine: () => { const taken = line; line = null; return taken; },
      needsYouLine: (fallback: string) => fallback,
      takeAnsweredDelegation: () => false,
    };
    startBridge({ consent });
    live.hear('check the file');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    const question = 'May I edit __main__.py and _config.yml?';
    line = question;
    onLine();
    expect(live.answers.at(-1)).toEqual({ delegationId: 'item_1', text: question, kind: 'interim' });
  });

  it('speaks formatted answers and lists without markdown markers', () => {
    expect(speakable('# Summary\n- **Done**\n* _Ready_\n+ `tested`\n- [Details](https://example.test)')).toBe('Summary Done Ready tested Details');
    expect(speakable('Keep snake_case and a - b.')).toBe('Keep snake_case and a - b.');
  });

  it('keeps up with adversarial text (128 KB of brackets)', () => {
    const inputs = ['['.repeat(128 * 1024), '!['.repeat(64 * 1024), '[a]('.repeat(32 * 1024)];
    const started = performance.now();
    for (const input of inputs) speakable(input);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('keeps up with 1 MB of adversarial text', () => {
    const inputs = ['[', '![', '[a](', '`', '```', '*_~'].map((unit) => unit.repeat(Math.ceil((1024 * 1024) / unit.length)));
    const started = performance.now();
    for (const input of inputs) speakable(input);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('drops markdown and code and cuts long text', () => {
    expect(speakable('# Done\n```ts\nconst x = 1;\n```\n- **one**')).toBe('Done (code in Clubhouse) one');
    expect(speakable('a'.repeat(2000))).toMatch(/… The rest is in Clubhouse\.$/);
  });

  it('still answers when only another agent waits on the person, and names an identifiable item once instead of a generic count line', async () => {
    const now = Date.now();
    outside.others = 1;
    outside.items = [{
      id: 'perm:req-build-1',
      host: 'masons-mini.corp.example.com',
      scope: 'elsewhere',
      requester: 'Agent',
      action: 'Review permission',
      createdAt: now - 1000,
      expiresAt: now + 60_000,
      snapshotAt: now,
    }];
    startBridge();
    live.hear('what is the build status');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    expect(coordinator.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'auto', stillAllowed: expect.any(Function) });
    endTurn('The build is green.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is green. Agent on this computer: Review permission in Clubhouse.']);
    expect(live.linesFor('item_1')[1]).not.toContain('masons-mini');
    expectNothingAnswered();
    outside.items = undefined;
  });
});

describe('the port voice holds', () => {
  it('has only the reviewed members (the interface is pinned in voice-approval-boundary.test.ts)', () => {
    expect(Object.keys(createDispatcherPort()).sort()).toEqual(['addVoiceNote', 'available', 'chatAgentId', 'displayName', 'listAsks', 'onAsksChanged', 'onDispatcherEvent', 'personality', 'registerVoiceCallSink', 'sendCallContextRequest', 'sendVoiceMessage', 'turnCarries', 'turnIsNews', 'waitingItems', 'waitingOnPerson']);
  });

  it("says the Dispatcher's configured name, read from the Dispatcher service", () => {
    expect(createDispatcherPort().displayName()).toBe('Juniper');
  });
});


describe('app-generated call context delivery', () => {
  it('propagates stopping instead of reporting unavailable', async () => {
    const error = new AgentStoppingError('dispatcher');
    coordinator.sendMessage.mockRejectedValueOnce(error);
    await expect(createDispatcherPort().sendCallContextRequest('context').sent).rejects.toMatchObject({ name: error.name, code: error.code, message: error.message, agentId: 'dispatcher' });
  });
  it('refuses a stopped session with the runtime error', async () => {
    coordinator.isRunning.mockReturnValueOnce(false);
    await expect(createDispatcherPort().sendCallContextRequest('context').sent).rejects.toThrow('Chat session for dispatcher is not running');
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
  });
  it('propagates ordinary send errors by identity', async () => {
    const error = new Error('context failed');
    coordinator.sendMessage.mockRejectedValueOnce(error);
    await expect(createDispatcherPort().sendCallContextRequest('context').sent).rejects.toBe(error);
  });
  it('sends call-start context to the controller and sends zero messages to Dispatcher Chat', async () => {
    // An idle runtime dispatches a removable client-queued system request as an immediate prompt.
    coordinator.sendMessage.mockResolvedValueOnce({ messageId: 'vm1', delivery: 'prompt' });
    const request = createDispatcherPort().sendCallContextRequest('Prepare this call');
    expect(await request.sent).toEqual({ kind: 'sent', messageId: 'vm1', delivery: 'prompt' });
    expect(coordinator.sendMessage).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'Prepare this call' }], { source: 'system', delivery: 'queued', clientQueue: true });
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['active turn', 'permission'] as const)('immediately removes setup queued behind an %s', async (busy) => {
    if (busy === 'active turn') coordinator.pending.hasActiveTurn = true;
    else coordinator.pending.pendingPermissionIds.push('permission-1');
    const request = createDispatcherPort().sendCallContextRequest('Prepare this call');
    expect(await request.sent).toEqual({ kind: 'unavailable' });
    if (busy === 'permission') {
      expect(coordinator.sendMessage).not.toHaveBeenCalled();
      expect(coordinator.removeQueued).not.toHaveBeenCalled();
    } else {
      expect(coordinator.sendMessage).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'Prepare this call' }], { source: 'system', delivery: 'queued', clientQueue: true });
      expect(coordinator.removeQueued).toHaveBeenCalledWith(['vm1']);
    }
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expectNothingAnswered();
  });

  it.each(['timeout', 'cancel'] as const)('removes only the setup request on %s, even when its delivery receipt arrives later', async (end) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let deliver!: (result: SendResult) => void;
    coordinator.sendMessage.mockImplementationOnce(() => new Promise<SendResult>((resolve) => { deliver = resolve; }));
    const context = requestVoiceCallContext(createDispatcherPort());
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(coordinator.sendMessage).toHaveBeenCalledTimes(1);
      expect(chat.sendMessage).not.toHaveBeenCalled();
      if (end === 'cancel') context.cancel();
      else await vi.advanceTimersByTimeAsync(VOICE_CONTEXT_WAIT_MS);
      expect(await context.background).toBe('');
      expect(coordinator.removeQueued).not.toHaveBeenCalled();
      deliver({ messageId: 'only-context-request', delivery: 'queued' });
      await vi.advanceTimersByTimeAsync(0);
      expect(coordinator.removeQueued).toHaveBeenCalledWith(['only-context-request']);
      expectNothingAnswered();
    } finally { context.cancel(); vi.useRealTimers(); }
  });
});

describe('one-voice delegation gating (#5252)', () => {
  it('never delegates a conversational turn, delegates an action turn once to controller, and speaks its answer through the voice', async () => {
    startBridge();
    // Conversational turn: voice answers directly, no delegation event -> controller and chat receive nothing.
    live.emit({ type: 'transcript', speaker: 'person', delta: 'Hey, how are you?' });
    live.emit({ type: 'transcript', speaker: 'voice', delta: 'Doing well, ready when you are.' });
    await Promise.resolve();
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();

    // Action turn: voice delegates once -> controller receives the request once and its reply comes back through voice; chat receives nothing.
    live.emit({ type: 'transcript', speaker: 'person', delta: 'Check the build status.' });
    live.delegate('act_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    expect(coordinator.sendMessage).toHaveBeenCalledWith(
      [{ type: 'text', text: 'Check the build status.' }],
      { source: 'voice', delivery: 'auto', stillAllowed: expect.any(Function) },
    );
    expect(chat.sendMessage).not.toHaveBeenCalled();
    endTurn('The build is **green**.');
    expect(live.linesFor('act_1')).toEqual([CHECKING_LINE, 'The build is green.']);
    expect(live.answers.at(-1)).toEqual({ delegationId: 'act_1', text: 'The build is green.', kind: 'final' });
  });
});

describe('#5640 D2 hand-off (voice-group-v1 §21): voice_offer_floor binds to the one open turn', () => {
  async function delegated(id = 'item_1', words = 'is the build green?'): Promise<void> {
    live.hear(words);
    live.delegate(id);
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalled());
  }

  it('binds to the open turn mapped to a live delegation; only its real final answer carries the offer', async () => {
    const bridge = startBridge();
    await delegated();
    expect(bridge.offerFloor()).toBe(true);
    endTurn('The build is green.');
    expect(live.answers.at(-1)).toEqual({ delegationId: 'item_1', text: 'The build is green.', kind: 'final', offer: true });
    // After the final answer: nothing left to bind.
    expect(bridge.offerFloor()).toBe(false);
  });

  it('sends no more progress lines for the delegation once bound', async () => {
    const bridge = startBridge();
    await delegated();
    expect(bridge.offerFloor()).toBe(true);
    nowMs = PROGRESS_FIRST_MS;
    publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 't1', kind: 'execute', title: 'x', status: 'in_progress' } as never, sim.turn!));
    expect(ticks()).toEqual([]);
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
  });

  it('the app\'s own final line (no answer yet) carries none', async () => {
    const bridge = startBridge();
    await delegated();
    expect(bridge.offerFloor()).toBe(true);
    timeouts()[0].fn();
    expect(live.answers.at(-1)).toEqual({ delegationId: 'item_1', text: NO_ANSWER_LINE, kind: 'final' });
    endTurn();
    expect(live.answers.filter((a) => a.offer)).toEqual([]);
  });

  it('an empty answer, spoken as the no-answer line, carries none', async () => {
    const bridge = startBridge();
    await delegated();
    expect(bridge.offerFloor()).toBe(true);
    endTurn();
    expect(live.answers.at(-1)).toEqual({ delegationId: 'item_1', text: NO_ANSWER_LINE, kind: 'final' });
  });

  it('refuses with no turn open, a typed turn, a system turn, or two open turns', async () => {
    const bridge = startBridge();
    expect(bridge.offerFloor()).toBe(false);
    typedTurn();
    expect(bridge.offerFloor()).toBe(false);
    endTurn();
    otherTurn('system');
    expect(bridge.offerFloor()).toBe(false);
    endTurn();
    otherTurn('mcp');
    expect(bridge.offerFloor()).toBe(false);
    endTurn();
    await delegated();
    // A second turn opens beside the voice one (a news turn, say): which one the call is about can't be told.
    publish(chatEvent('dispatcher', 'turn_started', { trigger: 'system' }, 'system-extra'));
    expect(bridge.offerFloor()).toBe(false);
    expect(live.answers.filter((a) => a.offer)).toEqual([]);
  });

  it('refuses once the bridge has stopped', async () => {
    const bridge = startBridge();
    await delegated();
    await bridge.stop();
    expect(bridge.offerFloor()).toBe(false);
  });
});

describe('ACP chunk-only reply capture (#5929)', () => {
  it('accumulates agent_message_chunk events for delegated turns and speaks the real answer instead of NO_ANSWER_LINE', async () => {
    startBridge();
    live.hear('What branch is api-lead on?');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'm1', text: 'api-lead is on ' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'm1', text: '`feat/auth`.' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'sub', text: 'ignored subagent', subagentId: 's1' }, sim.turn!));
    // Chunk-only ACP drivers emit turn_ended with NO finalized agent_message event.
    endTurn();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'api-lead is on feat/auth.']);
    expect(live.linesFor('item_1')).not.toContain(NO_ANSWER_LINE);
  });

  it('accumulates agent_message_chunk events for async non-delegated turns without leaking across turns', async () => {
    startBridge({ supportsAnnounce: true });
    const turn1 = otherTurn('mcp');
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'm1', text: 'Helper ' }, turn1));
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'm1', text: 'finished the lint pass.' }, turn1));
    endTurn();
    expect(live.announced).toEqual(['Helper finished the lint pass.']);

    // Next turn with no reply must never inherit text from turn1.
    live.hear('check again');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    endTurn();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);
    expect(JSON.stringify(live.answers)).not.toContain('lint pass');
  });

  it('overwrites accumulated chunks cleanly when a finalized agent_message arrives for the same messageId without duplication', async () => {
    startBridge();
    live.hear('status?');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'm1', text: 'All ' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'm1', text: 'tests pass.' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'm1', text: 'All tests pass.' }, sim.turn!));
    endTurn();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'All tests pass.']);
  });

  it('resets per-turn chunk state on cancelled turn and session_ended so zero text leaks across turns', async () => {
    startBridge();
    const cancelledTurn = otherTurn('mcp');
    publish(chatEvent('dispatcher', 'agent_message_chunk', { messageId: 'm1', text: 'partial stale text' }, cancelledTurn));
    publish(chatEvent('dispatcher', 'session_ended', { reason: 'stopped' } as never));
    publish(chatEvent('dispatcher', 'turn_ended', { stopReason: 'cancelled' } as never, cancelledTurn));
    sim.turn = null;
    // Fresh delegated turn with no reply must fall back to NO_ANSWER_LINE and never speak stale text.
    live.hear('second');
    live.delegate('item_2');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    endTurn();
    expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);
    expect(JSON.stringify(live.answers)).not.toContain('partial stale text');
  });
});

describe('direct Controller -> Voice tell_user routing (#5929)', () => {
  it('resolves an active delegation directly via tell_user and does not double-speak on turn_ended', async () => {
    const bridge = startBridge();
    live.hear('Run the release checks');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(voiceChannel.sink).not.toBeNull();

    // Controller calls tell_user for request req_v1 -> routed directly to Voice sink.
    voiceChannel.sink!({
      deliveryId: 'vc_1',
      text: 'Release checks are green across all targets.',
      kind: 'answer',
      requestId: 'req_v1',
    });
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Release checks are green across all targets.']);
    expect(bridge.pending).toEqual([]);

    // Controller finishes its turn with internal wrap-up text: must NOT be spoken again.
    endTurn('I reported the result to the user.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Release checks are green across all targets.']);
    expect(live.announced).toEqual([]);
    await bridge.stop();
    // Spoken delivery is NOT flushed as unspoken on hang-up.
    expect(voiceChannel.unregistered).toEqual([[]]);
    expect(bridge.handoffContext).toEqual({ openRequestIds: [], unspokenTellUserUpdates: [] });
  });

  it('routes async tell_user updates immediately when supportsAnnounce is true, or queues and flushes unspoken ones on hang-up', async () => {
    // 1. Announcing backend speaks async tell_user immediately.
    const announcing = startBridge({ supportsAnnounce: true });
    voiceChannel.sink!({
      deliveryId: 'vc_a1',
      text: 'Finished the migration.',
      fromName: 'db-lead',
      kind: 'answer',
      requestId: 'req_old',
    });
    expect(live.announced).toEqual(['db-lead: Finished the migration.']);
    await announcing.stop();
    expect(voiceChannel.unregistered.at(-1)).toEqual([]);

    // 2. Non-announcing backend (GPT-Live / Azure Voice Live): queues async tell_user and preserves/flushes on hang-up.
    live = new FakeVoiceSession();
    const quiet = startBridge({ supportsAnnounce: false });
    live.hear('Kick off the deploy');
    live.delegate('item_open');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    voiceChannel.sink!({
      deliveryId: 'vc_u1',
      text: 'Staging deploy succeeded.',
      fromName: 'ops-lead',
      kind: 'answer',
    });
    // Still unspoken before hang-up.
    expect(quiet.handoffContext.openRequestIds).toEqual(['req_v1']);
    expect(quiet.handoffContext.unspokenTellUserUpdates).toEqual(['ops-lead: Staging deploy succeeded.']);
    await quiet.stop();
    // Unspoken delivery id is handed back for flush to Dispatcher Chat, and snapshot stays available for call log.
    expect(voiceChannel.unregistered.at(-1)).toEqual(['vc_u1']);
    expect(quiet.handoffContext).toEqual({
      openRequestIds: ['req_v1'],
      unspokenTellUserUpdates: ['ops-lead: Staging deploy succeeded.'],
    });
  });

  it('never speaks tell_user details while a Dispatcher approval waits on the person, and flushes it at hang-up', async () => {
    const bridge = startBridge();
    live.hear('Push the release');
    live.delegate('item_1');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    coordinator.pending.pendingPermissionIds = ['perm-1'];
    voiceChannel.sink!({
      deliveryId: 'vc_secret',
      text: 'Choose Allow always for rm -rf build',
      kind: 'needs_user',
      requestId: 'req_v1',
    });
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    expect(JSON.stringify(live.answers)).not.toContain('rm -rf');
    await bridge.stop();
    expect(voiceChannel.unregistered).toEqual([['vc_secret']]);
  });

  it('keeps an unmatched tell_user delivery in unspokenDeliveries when speaking the waiting placeholder, and flushes it on stop()', async () => {
    const bridge = startBridge({ supportsAnnounce: false });
    coordinator.pending.pendingPermissionIds = ['perm-1'];
    voiceChannel.sink!({
      deliveryId: 'vc_wait_unmatched',
      text: 'Choose Allow always for secret deployment script',
      kind: 'needs_user',
      requestId: 'req_other',
    });

    // Clear waiting state and open a later delegation so the queued placeholder news is spoken.
    coordinator.pending.pendingPermissionIds = [];
    live.hear('what else is going on');
    live.delegate('item_next');
    await vi.waitFor(() => expect(coordinator.sendMessage).toHaveBeenCalledTimes(1));
    expect(live.linesFor('item_next')[0]).toContain('A reply about the waiting request is in Clubhouse. Review its full details on screen.');
    expect(JSON.stringify(live.answers)).not.toContain('secret deployment script');

    // Placeholder did not consume deliveryId: real content is still flushed to Chat and preserved in handoffContext.
    await bridge.stop();
    expect(voiceChannel.unregistered).toEqual([['vc_wait_unmatched']]);
    expect(bridge.handoffContext.unspokenTellUserUpdates).toEqual(['Choose Allow always for secret deployment script']);
  });

  it('keeps unspeakable or code-block-only unmatched tell_user updates in unspokenDeliveries and flushes them to Chat on stop()', async () => {
    const bridge = startBridge({ supportsAnnounce: true });
    // Markdown image-only content: non-empty raw text, nothing speakable -> not announced, kept for Chat flush.
    voiceChannel.sink!({
      deliveryId: 'vc_unspeakable',
      text: '![build chart](https://example.com/build/42.png)',
      kind: 'update',
      requestId: 'req_img',
    });
    // Code-block-only content: voice announces "(code in Clubhouse)" AND keeps deliveryId so the real code flushes to Chat.
    voiceChannel.sink!({
      deliveryId: 'vc_code_only',
      text: '```ts\nconsole.log("result");\n```',
      kind: 'answer',
      requestId: 'req_code',
    });
    // Empty text still drops cleanly and is never flushed.
    voiceChannel.sink!({
      deliveryId: 'vc_empty',
      text: '   ',
      kind: 'update',
    });

    expect(live.announced).toEqual(['(code in Clubhouse)']);
    // 2 leftInChat (vc_unspeakable + vc_code_only) + 1 unconfirmed announced line until voice transcript confirms it.
    expect(bridge.pendingUpdates).toBe(3);
    live.say('(code in Clubhouse)');
    expect(bridge.pendingUpdates).toBe(2);
    await bridge.stop();
    expect(voiceChannel.unregistered).toEqual([['vc_unspeakable', 'vc_code_only']]);
    expect(bridge.handoffContext.unspokenTellUserUpdates).toEqual([
      '![build chart](https://example.com/build/42.png)',
      '```ts\nconsole.log("result");\n```',
    ]);
  });
});
