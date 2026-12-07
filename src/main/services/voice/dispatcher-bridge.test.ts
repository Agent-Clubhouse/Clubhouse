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

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: (id: string) => runtimes.get(id) }));
vi.mock('../agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: unknown) => void) => { bus.add(listener); return () => { bus.delete(listener); }; },
}));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => ids.chat,
  getDispatcherAgentId: () => ids.coordinator,
  isDispatcherEnabled: () => ids.enabled,
}));
const outside = vi.hoisted(() => ({ mine: 0, others: 0, reverting: false }));
vi.mock('../agent-runtime/checkpoint-tracker', () => ({ isRevertRunning: async () => outside.reverting }));
vi.mock('../person-waiting', () => ({ personWaitingCount: () => ({ mine: outside.mine, others: outside.others }) }));
// Not imported by voice (the boundary test holds that); mocked so a call through any path would show.
vi.mock('../grant-request-answers', () => ({ answerGrantRequest: grantAnswers.answerGrantRequest }));
vi.mock('../annex-client', () => ({ answerRemoteGrantRequest: grantAnswers.answerRemoteGrantRequest }));

import { createDispatcherPort, VOICE_NOTE_CODES } from './dispatcher-port';
import {
  CHECKING_LINE, ELSEWHERE_LINE, NEEDS_YOU_LINE, NO_ANSWER_LINE, REVERTING_LINE, SLASH_LINE, UNAVAILABLE_LINE,
  PROGRESS_FIRST_MS, PROGRESS_GAP_MS, PROGRESS_LINES, PROGRESS_MAX, progressLineFor,
  VoiceDispatcherBridge, speakable,
} from './dispatcher-bridge';

/**
 * The chat agent's turns, roughly as the runtime reports them, with the
 * runtime's record of which messages each turn carries. The real runtime and
 * Claude driver are in dispatcher-bridge.runtime.test.ts.
 */
const sim = { turn: null as string | null, n: 0, queued: [] as string[], inputs: new Map<string, string[]>() };
type SendResult = { delivery: string; messageId?: string };
async function simSend(content: unknown, options: { source: string; delivery: string }): Promise<SendResult> {
  const messageId = `vm${++sim.n}`;
  const queued = options.delivery === 'queued' || (options.delivery === 'auto' && sim.turn !== null);
  if (!queued) {
    sim.turn = `turn-${messageId}`;
    sim.inputs.set(sim.turn, [messageId]);
    publish(chatEvent('dispatcher-chat', 'turn_started', { trigger: 'prompt' }, sim.turn));
  } else {
    sim.queued.push(messageId);
  }
  publish(chatEvent('dispatcher-chat', 'user_message', { messageId, content, source: options.source, delivery: queued ? 'queued' : 'prompt' } as never, sim.turn ?? undefined));
  return { delivery: queued ? 'queued' : 'prompt', messageId };
}
/** A turn someone typed (or anything not from voice) is running. */
function typedTurn(): string {
  sim.turn = `typed-${++sim.n}`;
  sim.inputs.set(sim.turn, [`typed-message-${sim.n}`]);
  publish(chatEvent('dispatcher-chat', 'turn_started', { trigger: 'prompt' }, sim.turn));
  return sim.turn;
}
/** The running turn says something and ends. */
function endTurn(text?: string): void {
  const turnId = sim.turn ?? undefined;
  if (text) publish(chatEvent('dispatcher-chat', 'agent_message', { messageId: `a-${++sim.n}`, text }, turnId));
  publish(chatEvent('dispatcher-chat', 'turn_ended', { stopReason: 'end_turn' } as never, turnId));
  sim.turn = null;
}
/** The next queued message is delivered: its own turn starts. */
function deliverQueued(): string {
  const messageId = sim.queued.shift()!;
  publish(chatEvent('dispatcher-chat', 'queue_state', { queuedMessageIds: sim.queued, transition: { messageIds: [messageId], status: 'dispatching' } }));
  sim.turn = `turn-${messageId}`;
  sim.inputs.set(sim.turn, [messageId]);
  publish(chatEvent('dispatcher-chat', 'turn_started', { trigger: 'prompt' }, sim.turn));
  publish(chatEvent('dispatcher-chat', 'queue_state', { queuedMessageIds: sim.queued, transition: { messageIds: [messageId], status: 'delivered' } }));
  return sim.turn;
}

/** Every way a runtime can answer something, spied, beside what voice may use. */
function fakeRuntime() {
  return {
    kind: 'chat' as const,
    pending: { pendingPermissionIds: [] as string[], pendingQuestionIds: [] as string[], hasActiveTurn: false },
    sendMessage: vi.fn(simSend),
    addNotice: vi.fn(async () => undefined),
    getPendingSnapshot() { return { ...this.pending, queuedMessages: [] }; },
    getTurnInputs: (turnId?: string) => (sim.inputs.get(turnId ?? sim.turn ?? '') ?? []).map((messageId) => ({ messageId, source: 'voice' })),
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
const QUESTION_TEXT = ['Which branch should I merge?', 'Merge release-candidate', 'Merge hotfix-secret-name'];

let chat: FakeRuntime;
let coordinator: FakeRuntime;
let live: FakeVoiceSession;
let timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
/** The bridge's monotonic clock, in ms. */
let nowMs = 0;

function startBridge(): VoiceDispatcherBridge {
  return new VoiceDispatcherBridge(live, createDispatcherPort(), {
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) (t as { cleared: boolean }).cleared = true; },
    now: () => nowMs,
  });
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
  outside.mine = 0;
  outside.others = 0;
  outside.reverting = false;
  grantAnswers.answerGrantRequest.mockClear();
  grantAnswers.answerRemoteGrantRequest.mockClear();
  live = new FakeVoiceSession();
  timers = [];
  nowMs = 0;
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

    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
    expect(chat.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'yes, approve it' }], { source: 'voice', delivery: 'queued' });
    expect(coordinator.sendMessage).not.toHaveBeenCalled();
    expectNothingAnswered();
  });

  it('"yes, approve it" with a grant request waiting goes to the chat as words, and no grant is answered', async () => {
    // A grant request reaches the Dispatcher as a permission it asks the person about.
    startBridge();
    live.hear('Yes, approve it. Grant it for the session.');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
    publish(permissionEvent('dispatcher'));
    await settle();

    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    expect(chat.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'auto' });
    expectNothingAnswered();
  });

  it('says "approve" over and over across delegations and still answers nothing', async () => {
    chat.pending.pendingPermissionIds = ['perm-1'];
    startBridge();
    for (let i = 1; i <= 3; i++) {
      live.hear(i === 1 ? 'approve' : i === 2 ? 'allow always' : 'yes, I approve, option one');
      live.delegate(`item_${i}`);
    }
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(3));
    for (const call of chat.sendMessage.mock.calls) expect(call[1]).toEqual({ source: 'voice', delivery: 'queued' });
    expectNothingAnswered();
  });

  it('never sends as the user', async () => {
    startBridge();
    live.hear('ship it');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalled());
    for (const [, options] of chat.sendMessage.mock.calls as unknown as Array<[unknown, { source: string }]>) expect(options.source).toBe('voice');
  });
});

describe('a Needs-you item is spoken only as "this needs you in Clubhouse"', () => {
  it.each([
    ['a permission from the chat agent', () => permissionEvent('dispatcher-chat'), OPTION_LABELS],
    ['a permission from the coordinator', () => permissionEvent('dispatcher'), OPTION_LABELS],
    ['a question from the chat agent', () => questionEvent('dispatcher-chat'), QUESTION_TEXT],
    ['a question from the coordinator', () => questionEvent('dispatcher'), QUESTION_TEXT],
  ])('%s', async (_name, event, secrets) => {
    startBridge();
    live.hear('clean up the build folder');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalled());
    publish(event());
    await settle();

    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    const wrote = everythingVoiceWrote();
    for (const secret of [...secrets, 'Run rm -rf build?', 'Deletes the build folder']) expect(wrote).not.toContain(secret);
    expectNothingAnswered();
  });

  it('an answer that ends the turn while something still waits on a person is not spoken', async () => {
    startBridge();
    live.hear('what is left to do');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalled());
    chat.pending.pendingPermissionIds = ['perm-1'];
    endTurn(`Choose: ${OPTION_LABELS[0]} or ${OPTION_LABELS[1]}`);
    await settle();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]);
    expect(JSON.stringify(live.answers)).not.toContain(OPTION_LABELS[0]);
  });
});

describe('the Dispatcher round trip', () => {
  it('says it is checking, sends the words as a voice message, then speaks the final answer and ends', async () => {
    const bridge = startBridge();
    live.hear('What is ');
    live.hear('running right now?');
    live.say('Let me check.');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'What is running right now?' }], { source: 'voice', delivery: 'auto' }));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    expect(timers).toHaveLength(1);

    publish(chatEvent('dispatcher-chat', 'agent_message', { messageId: 'sub', text: 'subagent noise', subagentId: 'x' }, sim.turn!));
    publish(chatEvent('dispatcher-chat', 'agent_message', { messageId: 'm1', text: 'Two **helpers** are running: `alpha` and [beta](https://x).' }, sim.turn!));
    publish(chatEvent('dispatcher', 'agent_message', { messageId: 'c1', text: 'coordinator text' }, 'coord-turn'));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    endTurn();

    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running: alpha and beta.']);
    expect(bridge.pending).toEqual([]);
    expect(timers[0].cleared).toBe(true);
    // What the voice model said went in as a display-only note.
    expect(chat.addNotice).toHaveBeenCalledWith({ level: 'info', code: VOICE_NOTE_CODES.said, message: 'Voice: Let me check.' });
  });

  it('says it is checking before the message is even accepted', async () => {
    let accept: () => void = () => undefined;
    chat.sendMessage.mockImplementationOnce(() => new Promise<SendResult>((resolve) => { accept = () => resolve({ delivery: 'prompt' }); }));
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
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
    chat.pending.hasActiveTurn = !!sim.turn;
    live.hear('and also run the tests');
    live.delegate('item_2');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(2));
    expect(chat.sendMessage.mock.calls[1]).toEqual([[{ type: 'text', text: 'and also run the tests' }], { source: 'voice', delivery: 'queued' }]);
    expect(bridge.pending).toEqual(['item_1', 'item_2']);

    // Each answer goes to the delegation whose message started that turn.
    chat.pending.hasActiveTurn = false;
    endTurn('Release started.');
    deliverQueued();
    endTurn('Tests are running.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Release started.']);
    expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'Tests are running.']);
  });

  it('reports the Dispatcher available only when it is on and its chat agent runs', () => {
    expect(createDispatcherPort().available()).toBe(true);
    ids.enabled = false;
    expect(createDispatcherPort().available()).toBe(false);
    ids.enabled = true;
    ids.chat = null;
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

  it('says the Dispatcher is not running when there is no chat agent', async () => {
    ids.chat = null;
    startBridge();
    live.hear('hello');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, UNAVAILABLE_LINE]));
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('asks again when nothing was heard, and sends nothing', async () => {
    startBridge();
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toHaveLength(2));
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
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('marks the checking line as interim and the last line for a delegation as final', async () => {
    startBridge();
    live.hear('status?');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
    endTurn('All quiet.');
    expect(live.answers).toEqual([
      { delegationId: 'item_1', text: CHECKING_LINE, kind: 'interim' },
      { delegationId: 'item_1', text: 'All quiet.', kind: 'final' },
    ]);
  });

  it('on stop, notes what was heard and said, and listens no more', async () => {
    const bridge = startBridge();
    live.hear('just thinking aloud');
    live.say('Sure.');
    await bridge.stop();
    expect(chat.addNotice.mock.calls.map((c) => (c as unknown as [{ code: string; message: string }])[0])).toEqual([
      { level: 'info', code: VOICE_NOTE_CODES.said, message: 'Voice: Sure.' },
      { level: 'info', code: VOICE_NOTE_CODES.heard, message: 'You (spoken): just thinking aloud' },
    ]);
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
    chat.pending.hasActiveTurn = true;
    live.hear('what did the release do');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
    expect(chat.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'queued' });

    // The typed turn answers someone else, and may describe another agent's approval.
    endTurn('Typed answer: helper-7 is waiting for you to approve a push.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);

    chat.pending.hasActiveTurn = false;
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
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
    await settle();
    expect(sim.turn).toBe('turn-vm1');
    timers[0].fn();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);

    chat.pending.hasActiveTurn = true;
    live.hear('and how are the tests');
    live.delegate('item_2');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(2));
    endTurn('The long thing is done.');
    expect(live.linesFor('item_2')).toEqual([CHECKING_LINE]);
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);

    chat.pending.hasActiveTurn = false;
    deliverQueued();
    endTurn('Tests pass.');
    expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'Tests pass.']);
    expect(bridge.pending).toEqual([]);
  });

  it('two quick delegations are sent in the order they were made', async () => {
    let noted: () => void = () => undefined;
    chat.addNotice.mockImplementationOnce(() => new Promise<undefined>((resolve) => { noted = () => resolve(undefined); }));
    startBridge();
    live.hear('first thing');
    live.say('Okay.');
    live.delegate('item_1');
    live.hear('second thing');
    live.delegate('item_2');
    await settle();
    noted();
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(2));
    expect(chat.sendMessage.mock.calls.map((c) => (c[0] as Array<{ text: string }>)[0].text)).toEqual(['first thing', 'second thing']);
  });
});

describe('progress while the Dispatcher works', () => {
  let n = 0;
  /** The running chat turn starts a tool. Its title and input are things voice must never say. */
  function tool(kind: string, extra: Record<string, unknown> = {}, turnId = sim.turn!) {
    publish(chatEvent('dispatcher-chat', 'tool_call', {
      toolCallId: `t${++n}`, kind, title: 'git push --force origin secret-branch-name', status: 'in_progress',
      toolName: 'Bash', rawInput: { command: 'rm -rf secret-folder' }, ...extra,
    } as never, turnId));
  }
  async function delegated(id = 'item_1'): Promise<void> {
    live.hear('ship the release');
    live.delegate(id);
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalled());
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
    publish(chatEvent('dispatcher-chat', 'subagent', { subagentId: 'sa1', name: 'secret-helper', description: 'deploy secret-branch', status: 'running' } as never, sim.turn!));
    nowMs += PROGRESS_GAP_MS;
    tool('execute', { subagentId: 'sa1' });
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.helper, PROGRESS_LINES.helper]);
    expect(JSON.stringify(live.answers)).not.toContain('secret');
  });

  it('says nothing for finished tools, for work in a turn it does not answer, or for the coordinator', async () => {
    startBridge();
    const typed = typedTurn();
    nowMs = PROGRESS_FIRST_MS * 10;
    tool('execute', {}, typed);
    live.hear('and the tests');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalled());
    nowMs += PROGRESS_FIRST_MS;
    tool('execute', {}, typed);
    publish(chatEvent('dispatcher', 'tool_call', { toolCallId: 'c1', kind: 'execute', title: 'x', status: 'in_progress' } as never, 'coord-turn'));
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
    chat.pending.pendingPermissionIds = ['perm-1'];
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
  });
});

describe('what voice will not send', () => {
  it.each(['/clear', '  /compact now', '\u200B/model opus', '\uFF0Fclear', '\n\t/help', '\u200E/clear', '\u202B/clear', '\u2067\u200F /clear'])('a slash command (%j) is refused and never sent', async (words) => {
    startBridge();
    live.hear(words);
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, SLASH_LINE]));
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('waits like the composer while a revert runs', async () => {
    outside.reverting = true;
    startBridge();
    live.hear('keep going');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, REVERTING_LINE]));
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('sends nothing once the Dispatcher is turned off mid-call', async () => {
    startBridge();
    ids.enabled = false;
    live.hear('are you there');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, UNAVAILABLE_LINE]));
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('counts a grant request or remote approval the Dispatcher asked for as waiting on the person', async () => {
    outside.mine = 1;
    startBridge();
    live.hear('yes, approve it');
    live.delegate('item_1');
    await vi.waitFor(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NEEDS_YOU_LINE]));
    expect(chat.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'queued' });
    expectNothingAnswered();
  });
});

describe('speakable', () => {
  it('keeps up with adversarial text (128 KB of brackets)', () => {
    const started = performance.now();
    speakable('['.repeat(128 * 1024));
    speakable('!['.repeat(64 * 1024));
    speakable('[a](' .repeat(32 * 1024));
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('keeps up with 1 MB of adversarial text', () => {
    const started = performance.now();
    for (const unit of ['[', '![', '[a](', '`', '```', '*_~']) speakable(unit.repeat(Math.ceil((1024 * 1024) / unit.length)));
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('drops markdown and code and cuts long text', () => {
    expect(speakable('# Done\n```ts\nconst x = 1;\n```\n- **one**')).toBe('Done (code in Clubhouse) - one');
    expect(speakable('a'.repeat(2000))).toMatch(/… The rest is in Clubhouse\.$/);
  });

  it('still answers when only another agent waits on the person, then says something else needs them', async () => {
    outside.others = 2;
    startBridge();
    live.hear('what is the build status');
    live.delegate('item_1');
    await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
    expect(chat.sendMessage.mock.calls[0][1]).toEqual({ source: 'voice', delivery: 'auto' });
    endTurn('The build is green.');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, `The build is green. ${ELSEWHERE_LINE}`]);
    expectNothingAnswered();
  });
});

describe('the port voice holds', () => {
  it('has only the reviewed members (the interface is pinned in voice-approval-boundary.test.ts)', () => {
    expect(Object.keys(createDispatcherPort()).sort()).toEqual(['addVoiceNote', 'available', 'onDispatcherEvent', 'sendVoiceMessage', 'turnCarries', 'waitingOnPerson']);
  });
});
