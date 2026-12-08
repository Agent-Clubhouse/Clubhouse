/**
 * The voice call transcript in the chat runtime: what the Dispatcher's agent
 * never received as a message on a voice call goes to it once, as labelled
 * context in front of the next message from a person, and never as an answer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatCapabilities, ChatEvent, ChatEventDraft, ContentBlock } from '../../../shared/chat';
import { MINIMAL_CHAT_CAPABILITIES } from '../../../shared/chat';

const transcript: ChatEvent[] = [];
vi.mock('./chat-transcript', () => ({
  agentMediaDir: (agentId: string) => `/tmp/voice-transcript-test/${agentId}/media`,
  appendChatEvent: vi.fn(async (e: ChatEvent) => { transcript.push(e); }),
  readChatTranscript: vi.fn(async () => []),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

import { ChatAgentRuntime } from './chat-runtime';
import { FakeChatDriver } from './fake-chat-driver';
import { removeAllChatEventListeners } from './chat-event-bus';
import {
  VOICE_TRANSCRIPT_CUT_CODE, VOICE_TRANSCRIPT_CUT_NOTICE, VOICE_TRANSCRIPT_END, VOICE_TRANSCRIPT_LABEL, VOICE_TRANSCRIPT_PENDING_MAX_CHARS, VOICE_TRANSCRIPT_PART_MAX_CHARS,
  voiceTranscriptBlocks,
} from './voice-call-transcript';

async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

const TURN_STARTED: ChatEventDraft = { type: 'turn_started', data: { trigger: 'prompt' } };
const TURN_ENDED: ChatEventDraft = { type: 'turn_ended', data: { stopReason: 'end_turn' } };
const STEERLESS: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, steer: false, queue: 'client', interrupt: true };
const BLOCK = `${VOICE_TRANSCRIPT_LABEL}\nPerson: hi, how are you\nVoice: Doing well. What can I do?\n${VOICE_TRANSCRIPT_END}`;
const transcriptBlock: ContentBlock = { type: 'text', text: BLOCK, contextOnly: true };

let runtime: ChatAgentRuntime | undefined;
afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  transcript.length = 0;
  removeAllChatEventListeners();
});

async function open(driver = new FakeChatDriver()): Promise<{ driver: FakeChatDriver; runtime: ChatAgentRuntime }> {
  let n = 0;
  runtime = new ChatAgentRuntime({
    agentId: 'dispatcher-chat', provider: 'claude-code', driverId: driver.id, cwd: '/repo', level: 'ask', idleTimeoutMs: 0,
    startSession: (resumeId) => driver.start({ agentId: 'dispatcher-chat', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId }),
    newId: () => `id-${++n}`,
    now: () => 1000,
  });
  await runtime.start();
  await flush();
  return { driver, runtime };
}

function heardAndSaid(rt: ChatAgentRuntime): void {
  rt.addVoiceTranscript('person', 'hi, how are you');
  rt.addVoiceTranscript('voice', 'Doing well. What can I do?');
}

const sentTexts = (driver: FakeChatDriver) => driver.last.sent.map((s) => s.content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)));
const userMessages = () => transcript.filter((e): e is Extract<ChatEvent, { type: 'user_message' }> => e.type === 'user_message');

describe('the voice call transcript reaches the model once, in front of a person\'s message', () => {
  it('structurally marked transcript parts reach the model but never become user bubbles', async () => {
    const { driver, runtime: rt } = await open();
    const text = 'a'.repeat(VOICE_TRANSCRIPT_PART_MAX_CHARS + 10);
    rt.addVoiceTranscript('person', text);
    const context = voiceTranscriptBlocks([{ speaker: 'person', text }]);
    expect(context.length).toBeGreaterThan(1);
    await rt.sendMessage('What happened?', { source: 'user', delivery: 'prompt' });
    expect(driver.last.sent[0].content).toEqual([...context, { type: 'text', text: 'What happened?' }]);
    expect(userMessages().map((e) => e.data.content)).toEqual([[{ type: 'text', text: 'What happened?' }]]);
    expect(context.every((block) => block.contextOnly === true)).toBe(true);
  });

  it('ignores a caller\'s contextOnly flag and shows its text as normal bubbles, including while queued', async () => {
    const { driver, runtime: rt } = await open(new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS));
    const context: ContentBlock[] = [{ type: 'text', text: 'Caller text', contextOnly: true }];
    const visible: ContentBlock[] = [{ type: 'text', text: 'Caller text' }];
    await rt.sendMessage(context, { source: 'user', delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    await flush();
    await rt.sendMessage([...context, { type: 'text', text: 'Follow up' }], { source: 'voice', delivery: 'queued' });
    expect(rt.getPendingSnapshot().queuedMessages.map((m) => m.text)).toEqual(['Caller text\nFollow up']);
    expect(userMessages().map((e) => e.data.content)).toEqual([visible, [...visible, { type: 'text', text: 'Follow up' }]]);
    driver.last.emit(TURN_ENDED);
    await flush();
    expect(driver.last.sent.map((s) => s.content)).toEqual([visible, [...visible, { type: 'text', text: 'Follow up' }]]);
    expect(userMessages().map((e) => e.data.content)).toEqual([visible, [...visible, { type: 'text', text: 'Follow up' }]]);
  });

  it('a typed message after a call the voice answered itself carries the transcript once', async () => {
    const { driver, runtime: rt } = await open();
    heardAndSaid(rt);
    await rt.sendMessage('what did I just ask?', { source: 'user', delivery: 'prompt' });
    expect(driver.last.sent[0].content).toEqual([transcriptBlock, { type: 'text', text: 'what did I just ask?' }]);
    // The chat shows and saves the person's own words only.
    expect(userMessages()[0].data.content).toEqual([{ type: 'text', text: 'what did I just ask?' }]);
    driver.last.emit(TURN_STARTED);
    driver.last.emit(TURN_ENDED);
    await flush();
    await rt.sendMessage('and now?', { source: 'user', delivery: 'prompt' });
    // Cleared once attached: never sent twice.
    expect(sentTexts(driver)).toEqual([[BLOCK, 'what did I just ask?'], ['and now?']]);
  });

  it.each(['voice', 'annex', 'mission', 'shoulder_tap'] as const)('a message from %s carries it too', async (source) => {
    const { driver, runtime: rt } = await open();
    heardAndSaid(rt);
    await rt.sendMessage('words', { source, delivery: 'prompt' });
    expect(sentTexts(driver)).toEqual([[BLOCK, 'words']]);
  });

  it.each(['mcp', 'action', 'group_project'] as const)('a %s message does not take it; the next person\'s message does', async (source) => {
    const { driver, runtime: rt } = await open();
    heardAndSaid(rt);
    await rt.sendMessage('helper-3 report', { source, delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    driver.last.emit(TURN_ENDED);
    await flush();
    await rt.sendMessage('typed', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver)).toEqual([['helper-3 report'], [BLOCK, 'typed']]);
  });

  it('adding to the transcript sends nothing and starts no turn', async () => {
    const { driver, runtime: rt } = await open();
    heardAndSaid(rt);
    await flush();
    expect(driver.last.sent).toEqual([]);
    expect(rt.getState()).toBe('idle');
    expect(rt.hasPendingWork()).toBe(false);
  });

  it('a slash command does not take it; the next message does', async () => {
    const { driver, runtime: rt } = await open();
    heardAndSaid(rt);
    await rt.sendMessage('/compact', { source: 'user', delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    driver.last.emit(TURN_ENDED);
    await flush();
    await rt.sendMessage('typed', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver)).toEqual([['/compact'], [BLOCK, 'typed']]);
  });

  it('a queued message carries it when it is sent, and the queue snapshot shows only the person\'s words', async () => {
    const { driver, runtime: rt } = await open(new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS));
    await rt.sendMessage('first', { source: 'user', delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    await flush();
    heardAndSaid(rt);
    expect((await rt.sendMessage('spoken later', { source: 'voice', delivery: 'queued' })).delivery).toBe('queued');
    expect(rt.getPendingSnapshot().queuedMessages.map((m) => m.text)).toEqual(['spoken later']);
    driver.last.emit(TURN_ENDED);
    await flush();
    expect(sentTexts(driver)).toEqual([['first'], [BLOCK, 'spoken later']]);
  });

  it('a queued message taken out gives its transcript back to the next message', async () => {
    const { driver, runtime: rt } = await open(new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS));
    await rt.sendMessage('first', { source: 'user', delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    await flush();
    heardAndSaid(rt);
    const queued = await rt.sendMessage('never mind', { source: 'user', delivery: 'queued' });
    await rt.removeQueued([queued.messageId!]);
    driver.last.emit(TURN_ENDED);
    await flush();
    await rt.sendMessage('typed', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver)).toEqual([['first'], [BLOCK, 'typed']]);
  });

  it('past the safety cap, the person gets one chat notice and the model gets the line saying what was left out', async () => {
    const { driver, runtime: rt } = await open();
    rt.addVoiceTranscript('person', 'a'.repeat(VOICE_TRANSCRIPT_PENDING_MAX_CHARS));
    rt.addVoiceTranscript('voice', 'b'.repeat(10));
    rt.addVoiceTranscript('person', 'c'.repeat(10));
    await flush();
    const notices = transcript.filter((e) => e.type === 'notice').map((e) => (e as Extract<ChatEvent, { type: 'notice' }>).data);
    expect(notices).toEqual([{ level: 'warn', code: VOICE_TRANSCRIPT_CUT_CODE, message: VOICE_TRANSCRIPT_CUT_NOTICE }]);
    expect(driver.last.sent).toEqual([]);
    await rt.sendMessage('typed', { source: 'user', delivery: 'prompt' });
    const sent = sentTexts(driver)[0].join('\n');
    expect(sent).toContain('[The earliest 20 characters of this call were left out here to stay within a size limit.');
    expect(sent.endsWith(`Person: ${'c'.repeat(10)}\n${VOICE_TRANSCRIPT_END}\ntyped`)).toBe(true);
  });

  it('a new conversation (clearContext) drops the pending transcript', async () => {
    const { driver, runtime: rt } = await open();
    heardAndSaid(rt);
    await rt.clearContext();
    await flush();
    await rt.sendMessage('fresh start', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver)).toEqual([['fresh start']]);
  });

  it('a new conversation also drops what a discarded queued message held', async () => {
    const { driver, runtime: rt } = await open(new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS));
    await rt.sendMessage('first', { source: 'user', delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    await flush();
    heardAndSaid(rt);
    expect((await rt.sendMessage('queued words', { source: 'user', delivery: 'queued' })).delivery).toBe('queued');
    await rt.clearContext();
    await flush();
    await rt.sendMessage('fresh start', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver)).toEqual([['fresh start']]);
    expect(JSON.stringify(driver.sessions.map((s) => s.sent))).not.toContain(VOICE_TRANSCRIPT_LABEL);
  });

  it('a message the driver refuses gives its transcript back', async () => {
    const { driver, runtime: rt } = await open();
    heardAndSaid(rt);
    const send = driver.last.send.bind(driver.last);
    let refuse = true;
    driver.last.send = async (content, delivery) => {
      if (refuse) { refuse = false; throw new Error('refused'); }
      return send(content, delivery);
    };
    await expect(rt.sendMessage('lost?', { source: 'user', delivery: 'prompt' })).rejects.toThrow('refused');
    await rt.sendMessage('typed', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver)).toEqual([[BLOCK, 'typed']]);
  });
});

describe('the transcript is never an answer', () => {
  it('while a permission waits, a message does not take it, the answer carries none of it, and the next message after does', async () => {
    const { driver, runtime: rt } = await open();
    await rt.sendMessage('start', { source: 'user', delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    driver.last.emit({ type: 'permission_request', data: { requestId: 'p', title: 'Approve?', options: [{ optionId: 'yes', kind: 'allow_once', label: 'Yes' }] } });
    await flush();
    expect(rt.getState()).toBe('waiting_permission');
    heardAndSaid(rt);
    await rt.sendMessage('meanwhile', { source: 'user' });
    expect(sentTexts(driver).at(-1)).toEqual(['meanwhile']);
    expect(driver.last.responses).toEqual([]);
    await rt.respondPermission('p', 'yes');
    expect(driver.last.responses).toEqual([{ requestId: 'p', optionId: 'yes' }]);
    driver.last.emit(TURN_ENDED);
    await flush();
    await rt.sendMessage('after', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver).at(-1)).toEqual([BLOCK, 'after']);
  });

  it('while a question waits, a message does not take it and the answer carries none of it', async () => {
    const { driver, runtime: rt } = await open();
    await rt.sendMessage('start', { source: 'user', delivery: 'prompt' });
    driver.last.emit(TURN_STARTED);
    driver.last.emit({ type: 'question', data: { requestId: 'q', questions: [{ id: 'q', prompt: 'Which?', multiSelect: false, allowFreeText: true }] } });
    await flush();
    expect(rt.getState()).toBe('waiting_input');
    heardAndSaid(rt);
    await rt.sendMessage('spoken meanwhile', { source: 'voice', delivery: 'queued' });
    await rt.answerQuestion('q', { q: 'main' });
    expect(driver.last.answers).toEqual([{ requestId: 'q', answers: { q: 'main' } }]);
    expect(JSON.stringify(driver.last.sent)).not.toContain(VOICE_TRANSCRIPT_LABEL);
    driver.last.emit(TURN_ENDED);
    await flush();
    driver.last.emit(TURN_STARTED);
    driver.last.emit(TURN_ENDED);
    await flush();
    await rt.sendMessage('after', { source: 'user', delivery: 'prompt' });
    expect(sentTexts(driver).at(-1)).toEqual([BLOCK, 'after']);
  });
});
