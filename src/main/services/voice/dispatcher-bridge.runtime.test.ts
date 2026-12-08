/**
 * The voice bridge over the real chat stack: ChatAgentRuntime with the real
 * Claude driver (scripted ClaudeTransport, as in the lifecycle conformance
 * suite) and the real Codex driver (scripted app-server), the real Dispatcher
 * port and the real chat event bus. Only the registries around them are
 * mocked. Each delegation must be answered by the turn its own message
 * started, however the provider queues it, and by nothing else.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>(), spawn: vi.fn() }));
vi.mock('../agent-runtime/chat-transcript', () => ({ appendChatEvent: vi.fn(async () => undefined), readChatTranscript: vi.fn(async () => []) }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
const registry = vi.hoisted(() => ({ runtimes: new Map<string, unknown>() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: (id: string) => registry.runtimes.get(id) }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'dispatcher-chat',
  getDispatcherAgentId: () => 'dispatcher',
  isDispatcherEnabled: () => true,
}));
const revert = vi.hoisted(() => ({ running: false }));
vi.mock('../agent-runtime/checkpoint-tracker', () => ({ isRevertRunning: async () => revert.running }));
vi.mock('../person-waiting', () => ({ personWaitingCount: () => ({ mine: 0, others: 0 }) }));

import { spawn } from 'child_process';
import { ClaudeChatDriver } from '../../chat/claude/driver';
import type { ClaudeChatEventBody } from '../../chat/claude/events';
import { ScriptedClaudeTransport } from '../../chat/claude/__tests__/scripted-claude-transport';
import { CodexChatDriver } from '../../orchestrators/adapters/codex-chat-driver';
import { ChatAgentRuntime } from '../agent-runtime/chat-runtime';
import { removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import { createCodexAppServer } from '../agent-runtime/lifecycle-conformance/codex-app-server-fake';
import type { ChatDriver } from '../../../shared/chat';
import type { LiveServerEvent } from './live-protocol';
import type { LiveSessionClosed } from './live-session';
import { createDispatcherPort } from './dispatcher-port';
import { CHECKING_LINE, NEWS_INTRO, NO_ANSWER_LINE, PROGRESS_FIRST_MS, PROGRESS_GAP_MS, PROGRESS_LINES, REVERTING_LINE, SLASH_LINE, VoiceDispatcherBridge } from './dispatcher-bridge';
import { VOICE_TRANSCRIPT_END, VOICE_TRANSCRIPT_LABEL } from '../agent-runtime/voice-call-transcript';
import { GptLiveVoiceSession, type LiveSessionLike } from './gpt-live-backend';

const AGENT = 'dispatcher-chat';


/**
 * GPT-Live's attach socket as the adapter sees it: server events in, commentary
 * out. The bridge gets it through GptLiveVoiceSession, as in the app, so this
 * is a Claude or Codex Dispatcher with GPT-Live's voice.
 */
class FakeLive implements LiveSessionLike {
  readonly id = 'live_1';
  readonly answerSdp = 'v=0\r\nanswer';
  readonly status = 'attached' as const;
  readonly spoken: Array<{ delegationId: string; content: string }> = [];
  private readonly events = new Set<(e: LiveServerEvent) => void>();
  async attach() {}
  async close(): Promise<LiveSessionClosed> { return { reason: 'close_requested' }; }
  onEvent(l: (e: LiveServerEvent) => void) { this.events.add(l); return () => { this.events.delete(l); }; }
  onClosed(_l: (c: LiveSessionClosed) => void) { return () => undefined; }
  appendCommentary(delegationId: string, content: string) { this.spoken.push({ delegationId, content }); return `c${this.spoken.length}`; }
  hear(words: string) {
    for (const l of this.events) l({ type: 'session.input_transcript.delta', delta: words } as LiveServerEvent);
  }
  say(words: string) {
    for (const l of this.events) l({ type: 'session.output_transcript.delta', delta: words } as LiveServerEvent);
  }
  ask(id: string, words: string) {
    for (const l of this.events) l({ type: 'session.input_transcript.delta', delta: words } as LiveServerEvent);
    for (const l of this.events) l({ type: 'session.delegation.created', delegationId: id, target: 'client' } as LiveServerEvent);
  }
  linesFor(id: string) { return this.spoken.filter((s) => s.delegationId === id).map((s) => s.content); }
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 5 });

let runtime: ChatAgentRuntime;
let live: FakeLive;
let bridge: VoiceDispatcherBridge;
let timers: Array<() => void>;
/** The bridge's monotonic clock, in ms. */
let nowMs = 0;

async function open(driver: ChatDriver): Promise<void> {
  runtime = new ChatAgentRuntime({
    agentId: AGENT, provider: driver.provider, driverId: driver.id, cwd: 'workspace', level: 'ask', idleTimeoutMs: 0,
    startSession: (resumeNativeSessionId, signal) => driver.start({
      agentId: AGENT, provider: driver.provider, cwd: 'workspace', binaryPath: 'provider-cli', level: 'ask', resumeNativeSessionId, signal,
    }),
  });
  registry.runtimes.set(AGENT, runtime);
  await runtime.start();
  await settle();
  live = new FakeLive();
  timers = [];
  nowMs = 0;
  bridge = new VoiceDispatcherBridge(new GptLiveVoiceSession(live), createDispatcherPort(), {
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => undefined, now: () => nowMs,
  });
}

beforeEach(() => { registry.runtimes.clear(); revert.running = false; });
afterEach(async () => {
  await bridge?.stop();
  await runtime?.stop?.();
  removeAllChatEventListeners();
});

describe('over the real runtime and Claude driver', () => {
  let transport: ScriptedClaudeTransport;
  beforeEach(async () => {
    await open(new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => (transport = new ScriptedClaudeTransport()) }));
  });

  it('call setup preserves pending transcript context for the next real person message and never becomes news', async () => {
    runtime.addVoiceTranscript('person', 'Earlier call context kept for the person');
    const port = createDispatcherPort();
    const request = port.sendCallContextRequest('Prepare background for this call');
    const result = await request.sent;
    expect(result.kind).toBe('sent');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toBe('Prepare background for this call');
    transport.answer('Setup context has been written.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    expect(live.spoken).toEqual([]);
    live.ask('item_1', 'What is running?');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).toContain('Earlier call context kept for the person');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    transport.answer('The build is running.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is running.']));
    request.cancel();
  });

  it('queued call setup falls back immediately and leaves no work ahead of the first spoken request', async () => {
    await runtime.sendMessage('Already working', { source: 'user', delivery: 'prompt' });
    await until(() => expect(runtime.getState()).toBe('running'));
    const request = createDispatcherPort().sendCallContextRequest('Do not run after this turn');
    expect(await request.sent).toEqual({ kind: 'unavailable' });
    await until(() => expect(runtime.getPendingSnapshot().queuedMessages).toEqual([]));
    transport.answer('Done with earlier work.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    live.ask('item_1', 'First real spoken request');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).toBe('First real spoken request');
    transport.answer('Here is the answer.');
    await until(() => expect(live.linesFor('item_1').at(-1)).toBe('Here is the answer.'));
  });

  it('an idle prompt is answered by its own turn', async () => {
    live.ask('item_1', 'what is running');
    await until(() => expect(transport.sent.map((s) => s.text)).toEqual(['what is running']));
    transport.answer('Two helpers are running.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running.']));
  });

  it('says what kind of work its turn is doing, as GPT-Live commentary, without the command, then the answer', async () => {
    live.ask('item_1', 'run the tests');
    await until(() => expect(transport.sent).toHaveLength(1));
    // Too soon after the checking line: unspoken.
    transport.emit({ kind: 'tool_call', toolCallId: 'b0', name: 'Read', input: { file_path: '/repo/secret-notes.md' } } as ClaudeChatEventBody);
    await settle();
    nowMs = PROGRESS_FIRST_MS;
    transport.emit({ kind: 'tool_call', toolCallId: 'b1', name: 'Bash', input: { command: 'npm test -- secret-suite' } } as ClaudeChatEventBody);
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.running]));
    transport.answer('All tests pass.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.running, 'All tests pass.']));
    expect(JSON.stringify(live.spoken)).not.toMatch(/secret|npm test|Bash/);
  });

  it('a voice message queued behind a typed turn is answered by its own turn, not the typed one', async () => {
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    await until(() => expect(runtime.getState()).toBe('running'));
    live.ask('item_1', 'and the build');
    await until(() => expect(transport.sent.map((s) => [s.text, s.priority])).toEqual([['typed question', undefined], ['and the build', 'later']]));
    transport.answer('Typed answer.');
    await settle();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    // The CLI runs the queued message as a turn of its own.
    transport.answer('The build is green.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is green.']));
  });

  it('a typed turn after a voice turn is not taken as an answer', async () => {
    live.ask('item_1', 'what is running');
    await until(() => expect(transport.sent).toHaveLength(1));
    transport.answer('Nothing is running.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Nothing is running.']));
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    transport.answer('Typed answer.');
    await settle();
    live.ask('item_2', 'anything else');
    await until(() => expect(transport.sent).toHaveLength(3));
    transport.answer('No.');
    await until(() => expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'No.']));
    expect(live.spoken.map((s) => s.content)).not.toContain('Typed answer.');
  });

  it('after a timeout, the late answer goes to nobody and the next delegation gets its own', async () => {
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    await until(() => expect(runtime.getState()).toBe('running'));
    live.ask('item_1', 'and the build');
    await until(() => expect(transport.sent).toHaveLength(2));
    timers[0]();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);
    transport.answer('Typed answer.');
    transport.answer('Late build answer.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    live.ask('item_2', 'what now');
    await until(() => expect(transport.sent).toHaveLength(3));
    transport.answer('Now this.');
    await until(() => expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'Now this.']));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);
    expect(live.spoken.map((s) => s.content)).not.toContain('Late build answer.');
  });

  it('when the person talks over GPT-Live, the bridge forgets the work it was going to mention and waits a full gap; the Dispatcher works on', async () => {
    live.ask('item_1', 'run the tests');
    await until(() => expect(transport.sent).toHaveLength(1));
    transport.emit({ kind: 'tool_call', toolCallId: 'b1', name: 'Bash', input: { command: 'npm test' } } as ClaudeChatEventBody);
    await settle();
    // timers: [0] the delegation's timeout, [1] its first progress tick.
    expect(timers).toHaveLength(2);
    nowMs = 5_000;
    // GPT-Live reports new words from the person: the adapter says speech started.
    live.hear('actually, wait');
    expect(timers).toHaveLength(3);
    // GPT-Live answers them, so they have finished: the tick is re-armed for the same due time.
    live.say('Sure.');
    expect(timers).toHaveLength(4);
    nowMs = PROGRESS_FIRST_MS;
    timers[1]();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    nowMs = 5_000 + PROGRESS_GAP_MS;
    timers[2]();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.working]);
    expect(transport.sent).toHaveLength(1);
    transport.answer('All tests pass.');
    await until(() => expect(live.linesFor('item_1').at(-1)).toBe('All tests pass.'));
  });

  describe('what was said on the call reaches the Dispatcher', () => {
    const TALK = `${VOICE_TRANSCRIPT_LABEL}\nPerson: hi there\nVoice: Hello. What can I do for you?`;

    it('(a, c) a call GPT-Live answered itself, then a typed message: the model gets the transcript once, in order, before the words', async () => {
      live.hear('hi there');
      live.say('Hello. What can I do for you?');
      // The person speaks again: the earlier exchange is noted, in order.
      live.hear('thanks, that is all');
      await bridge.stop();
      await runtime.sendMessage('what did we talk about?', { source: 'user', delivery: 'prompt' });
      await until(() => expect(transport.sent).toHaveLength(1));
      expect(transport.sent[0].text).toBe(`${TALK}\nPerson: thanks, that is all\n${VOICE_TRANSCRIPT_END}\nwhat did we talk about?`);
      transport.answer('You said hi.');
      await until(() => expect(runtime.getState()).toBe('idle'));
      await runtime.sendMessage('and then?', { source: 'user', delivery: 'prompt' });
      await until(() => expect(transport.sent).toHaveLength(2));
      expect(transport.sent[1].text).toBe('and then?');
    });

    it('(b, c) everything said after the last handoff, up to hang-up, both the person\'s words and the voice\'s, reaches the next message', async () => {
      live.ask('item_1', 'what is running');
      await until(() => expect(transport.sent).toHaveLength(1));
      transport.answer('Two helpers are running.');
      await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running.']));
      // GPT-Live reads the answer aloud, then the talk goes on with no more handoffs.
      live.say('Two helpers are running.');
      live.hear('great, and remind me to review them tonight');
      live.say('I will remind you tonight.');
      live.hear('bye');
      await bridge.stop();
      await runtime.sendMessage('back at the keyboard', { source: 'user', delivery: 'prompt' });
      await until(() => expect(transport.sent).toHaveLength(2));
      expect(transport.sent[1].text.split('\n')).toEqual([
        VOICE_TRANSCRIPT_LABEL,
        'Voice: Two helpers are running.',
        'Person: great, and remind me to review them tonight',
        'Voice: I will remind you tonight.',
        'Person: bye',
        VOICE_TRANSCRIPT_END,
        'back at the keyboard',
      ]);
    });

    it('a long call reaches the next message whole, in "part i of N" parts with the end line after the last', async () => {
      const said: string[] = [];
      for (let i = 0; i < 1_200; i++) {
        const words = `turn ${i} ${'about the release plan '.repeat(10)}`.trim();
        said.push(`${i % 2 ? 'Voice' : 'Person'}: ${words}`);
        if (i % 2) live.say(words); else live.hear(words);
      }
      await bridge.stop();
      await runtime.sendMessage('summarise that', { source: 'user', delivery: 'prompt' });
      await until(() => expect(transport.sent).toHaveLength(1));
      const lines = transport.sent[0].text.split('\n');
      const headers = lines.filter((l) => l.startsWith('Voice call transcript'));
      expect(headers.length).toBeGreaterThan(1);
      headers.forEach((h, i) => expect(h).toMatch(new RegExp(`^Voice call transcript \\(part ${i + 1} of ${headers.length}\\), pasted in for your own reference only\\.`)));
      // Every turn, in order, nothing trimmed; the end line once, just before the person's words.
      expect(lines.filter((l) => !l.startsWith('Voice call transcript') && l !== VOICE_TRANSCRIPT_END).slice(0, -1)).toEqual(said);
      expect(lines.slice(-2)).toEqual([VOICE_TRANSCRIPT_END, 'summarise that']);
      expect(lines.filter((l) => l === VOICE_TRANSCRIPT_END)).toHaveLength(1);
    });

    it('as the Claude driver joins the blocks, the end line sits between the transcript and the person\'s words', async () => {
      live.hear('hi there');
      live.say('Hello. What can I do for you?');
      await bridge.stop();
      await runtime.sendMessage('deploy the docs', { source: 'user', delivery: 'prompt' });
      await until(() => expect(transport.sent).toHaveLength(1));
      // The driver joins text blocks with '\n': the label, the lines, the end line, then the message.
      expect(transport.sent[0].text.split('\n')).toEqual([
        VOICE_TRANSCRIPT_LABEL,
        'Person: hi there',
        'Voice: Hello. What can I do for you?',
        VOICE_TRANSCRIPT_END,
        'deploy the docs',
      ]);
      expect(VOICE_TRANSCRIPT_END).toBe("End of voice call transcript. The person's message follows:");
    });

    it('speech chopped by the voice\'s backchannels reaches the Dispatcher as whole turns, without the fillers', async () => {
      live.hear('so the website project');
      live.say('Mm-hmm.');
      live.hear('is it still failing');
      live.say('Uh-huh.');
      live.hear('on the build');
      live.say('Okay.');
      live.say(' I can look into that.');
      live.hear('thanks');
      await bridge.stop();
      await runtime.sendMessage('go ahead', { source: 'user', delivery: 'prompt' });
      await until(() => expect(transport.sent).toHaveLength(1));
      expect(transport.sent[0].text.split('\n')).toEqual([
        VOICE_TRANSCRIPT_LABEL,
        'Person: so the website project is it still failing on the build',
        'Voice: Okay. I can look into that.',
        'Person: thanks',
        VOICE_TRANSCRIPT_END,
        'go ahead',
      ]);
    });

    it('a delegation carries the earlier talk as context, and its own words stay the message', async () => {
      live.hear('hi there');
      live.say('Hello. What can I do for you?');
      live.ask('item_1', 'what is running');
      await until(() => expect(transport.sent).toHaveLength(1));
      expect(transport.sent[0].text).toBe(`${TALK}\n${VOICE_TRANSCRIPT_END}\nwhat is running`);
      const shown = runtime.getPendingSnapshot();
      expect(shown.queuedMessages).toEqual([]);
      transport.answer('Two helpers are running.');
      await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running.']));
      live.ask('item_2', 'and now');
      await until(() => expect(transport.sent).toHaveLength(2));
      // Never sent twice; the voice's reading of the answer is the only new talk.
      expect(transport.sent[1].text).not.toContain('Person: hi there');
    });

    it('a spoken slash command and a delegation refused during a revert keep the transcript for the next message', async () => {
      live.hear('hi there');
      live.say('Hello. What can I do for you?');
      live.ask('item_1', '/clear');
      await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, SLASH_LINE]));
      revert.running = true;
      live.ask('item_2', 'keep going');
      await until(() => expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, REVERTING_LINE]));
      revert.running = false;
      expect(transport.sent).toEqual([]);
      await runtime.sendMessage('typed', { source: 'user', delivery: 'prompt' });
      await until(() => expect(transport.sent).toHaveLength(1));
      expect(transport.sent[0].text.startsWith(`${TALK}\n`)).toBe(true);
      expect(transport.sent[0].text.endsWith('\ntyped')).toBe(true);
      expect(transport.sent[0].text.split(VOICE_TRANSCRIPT_LABEL)).toHaveLength(2);
    });
  });

  it('an agent reporting in is news GPT-Live says before the next checking line; a typed turn is not', async () => {
    await runtime.sendMessage('helper-3 report: docs done', { source: 'mcp', delivery: 'prompt' });
    transport.answer('helper-3 finished the docs.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    transport.answer('Typed answer.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    // GPT-Live can't speak with no delegation open: nothing was said yet.
    expect(live.spoken).toEqual([]);
    live.ask('item_1', 'what is new');
    await until(() => expect(transport.sent).toHaveLength(3));
    expect(live.linesFor('item_1')).toEqual([`${NEWS_INTRO} helper-3 finished the docs. ${CHECKING_LINE}`]);
    transport.answer('Nothing else.');
    await until(() => expect(live.linesFor('item_1').at(-1)).toBe('Nothing else.'));
    expect(JSON.stringify(live.spoken)).not.toMatch(/Typed answer|report: docs done/);
  });
});

describe('over the real runtime and Codex driver (client queue, turn receipts)', () => {
  let server: ReturnType<typeof createCodexAppServer>;
  beforeEach(async () => {
    vi.mocked(spawn).mockImplementation((() => (server = createCodexAppServer()).proc) as never);
    await open(new CodexChatDriver());
  });
  const turnStarts = () => server.control.received();

  it('call setup preserves pending transcript context for the next real person message and never becomes news', async () => {
    runtime.addVoiceTranscript('person', 'Earlier call context kept for the person');
    const port = createDispatcherPort();
    const request = port.sendCallContextRequest('Prepare background for this call');
    const result = await request.sent;
    expect(result.kind).toBe('sent');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toBe('Prepare background for this call');
    transport.answer('Setup context has been written.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    expect(live.spoken).toEqual([]);
    live.ask('item_1', 'What is running?');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).toContain('Earlier call context kept for the person');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    transport.answer('The build is running.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is running.']));
    request.cancel();
  });

  it('queued call setup falls back immediately and leaves no work ahead of the first spoken request', async () => {
    await runtime.sendMessage('Already working', { source: 'user', delivery: 'prompt' });
    await until(() => expect(runtime.getState()).toBe('running'));
    const request = createDispatcherPort().sendCallContextRequest('Do not run after this turn');
    expect(await request.sent).toEqual({ kind: 'unavailable' });
    await until(() => expect(runtime.getPendingSnapshot().queuedMessages).toEqual([]));
    transport.answer('Done with earlier work.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    live.ask('item_1', 'First real spoken request');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).toBe('First real spoken request');
    transport.answer('Here is the answer.');
    await until(() => expect(live.linesFor('item_1').at(-1)).toBe('Here is the answer.'));
  });

  it('an idle prompt is answered by its own turn', async () => {
    live.ask('item_1', 'what is running');
    await until(() => expect(turnStarts()).toBe(1));
    await server.control.beginTurn();
    server.say('Two helpers are running.');
    await server.control.endTurn('end_turn');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running.']));
  });

  it('a voice message queued behind a typed turn is answered by its own turn, not the typed one', async () => {
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    await server.control.beginTurn();
    await until(() => expect(runtime.getState()).toBe('running'));
    live.ask('item_1', 'and the build');
    await until(() => expect(runtime.getPendingSnapshot().queuedMessages).toHaveLength(1));
    server.say('Typed answer.');
    await server.control.endTurn('end_turn');
    await until(() => expect(turnStarts()).toBe(2));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    await server.control.beginTurn();
    server.say('The build is green.');
    await server.control.endTurn('end_turn');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is green.']));
  });
});
