import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriverSession, ChatEvent, ChatEventDraft } from '../../../shared/chat';
import { MINIMAL_CHAT_CAPABILITIES } from '../../../shared/chat';

const transcript: ChatEvent[] = [];
const appendDelay = { current: undefined as (() => Promise<void>) | undefined };

vi.mock('./chat-transcript', () => ({
  appendChatEvent: vi.fn(async (e: ChatEvent) => {
    if (appendDelay.current) await appendDelay.current();
    transcript.push(e);
  }),
  readChatTranscript: vi.fn(async (_agentId: string, opts: { sessionId?: string; afterSeq?: number; tail?: number } = {}) => {
    let events = opts.sessionId ? transcript.filter((e) => e.sessionId === opts.sessionId) : [...transcript];
    if (opts.afterSeq !== undefined) events = events.filter((e) => e.seq > opts.afterSeq!);
    return opts.tail ? events.slice(-opts.tail) : events;
  }),
  readChatSessionFold: vi.fn(),
  readChatTranscriptEvent: vi.fn(),
  readChatTranscriptPage: vi.fn(),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {},
  broadcastToAllWindows: () => {},
}));

import { ChatAgentRuntime, DEFAULT_CHUNK_COALESCE_MS } from './chat-runtime';
import { ChatMediaPolicy } from './chat-media';
import { FakeChatDriver } from './fake-chat-driver';
import { registerConcealedTools, _resetConcealedToolsForTesting } from './concealed-tools';
import { removeAllChatEventListeners } from './chat-event-bus';

/** Let queued microtasks, async iterators, and emitChain settle without advancing fake timers. */
async function settle(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

function makeRuntime(
  driver: FakeChatDriver,
  extra: Partial<ConstructorParameters<typeof ChatAgentRuntime>[0]> = {},
) {
  let n = 0;
  const onEnded = vi.fn();
  const runtime = new ChatAgentRuntime({
    agentId: 'coalesce-agent',
    provider: 'claude-code',
    driverId: driver.id,
    cwd: '/repo',
    level: 'ask',
    idleTimeoutMs: 0,
    startSession: (resumeId) => driver.start({
      agentId: 'coalesce-agent',
      provider: 'claude-code',
      cwd: '/repo',
      binaryPath: '/bin/claude',
      level: 'ask',
      resumeNativeSessionId: resumeId,
    }),
    newId: () => `id-${++n}`,
    now: () => 1000,
    onEnded,
    ...extra,
  });
  return { runtime, onEnded };
}

function expectDenseSeqs(events: readonly ChatEvent[], startSeq = 1): void {
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => startSeq + i));
}

describe('ChatAgentRuntime streaming chunk coalescing (#4451)', () => {
  beforeEach(() => {
    transcript.length = 0;
    appendDelay.current = undefined;
    removeAllChatEventListeners();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    _resetConcealedToolsForTesting();
    removeAllChatEventListeners();
  });

  it('coalesces 100 consecutive chunks within the 30ms window into 1 stamped event with dense seq and 1 media.apply call', async () => {
    const mediaApplySpy = vi.spyOn(ChatMediaPolicy.prototype, 'apply');
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', MINIMAL_CHAT_CAPABILITIES);
    const { runtime } = makeRuntime(driver);
    const seen: ChatEvent[] = [];
    runtime.onEvent((e) => seen.push(e));

    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    await settle();
    mediaApplySpy.mockClear();

    const pieces = Array.from({ length: 100 }, (_, i) => `tok${i} `);
    const drafts = pieces.map((text): ChatEventDraft => ({
      type: 'agent_message_chunk',
      data: { messageId: 'm-1', text },
    }));
    for (const draft of drafts) driver.last.emit(draft);
    await settle(250);

    // Not flushed before the 30ms window expires.
    await vi.advanceTimersByTimeAsync(DEFAULT_CHUNK_COALESCE_MS - 1);
    await settle();
    expect(transcript.filter((e) => e.type === 'agent_message_chunk')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);

    // Flushed once the 30ms window expires.
    await vi.advanceTimersByTimeAsync(1);
    await settle();

    const chunks = transcript.filter((e): e is Extract<ChatEvent, { type: 'agent_message_chunk' }> => e.type === 'agent_message_chunk');
    expect(chunks).toHaveLength(1);
    expect(chunks[0].data).toEqual({ messageId: 'm-1', text: pieces.join('') });
    expect(chunks[0].turnId).toBe('turn-1');
    expect(mediaApplySpy).toHaveBeenCalledTimes(1);
    expect(mediaApplySpy).toHaveBeenCalledWith({
      type: 'agent_message_chunk',
      turnId: 'turn-1',
      data: { messageId: 'm-1', text: pieces.join('') },
    });
    expectDenseSeqs(transcript);
    expect(seen.map((e) => e.seq)).toEqual(transcript.map((e) => e.seq));
    // Input drafts were never mutated.
    expect((drafts[0].data as { text: string }).text).toBe('tok0 ');
    expect(vi.getTimerCount()).toBe(0);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses a fixed window rather than resetting the timer on every chunk so continuous streams flush periodically', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    await settle();

    // Push chunks at t=0, t=15, t=30 (after first flush), t=45.
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'A' } });
    await settle();
    await vi.advanceTimersByTimeAsync(15);
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'B' } });
    await settle();

    // At t=30ms the first window flushes ("AB") even though "B" arrived only 15ms ago.
    await vi.advanceTimersByTimeAsync(15);
    await settle();
    expect(transcript.filter((e) => e.type === 'agent_message_chunk').map((e) => (e.data as { text: string }).text)).toEqual(['AB']);

    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'C' } });
    await settle();
    await vi.advanceTimersByTimeAsync(DEFAULT_CHUNK_COALESCE_MS);
    await settle();
    expect(transcript.filter((e) => e.type === 'agent_message_chunk').map((e) => (e.data as { text: string }).text)).toEqual(['AB', 'C']);
    expectDenseSeqs(transcript);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('disables coalescing delay when chunkCoalesceMs is 0', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver, { chunkCoalesceMs: 0 });
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'a' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'b' } });
    await settle(30);

    expect(vi.getTimerCount()).toBe(0);
    const chunks = transcript.filter((e) => e.type === 'agent_message_chunk');
    expect(chunks.map((e) => (e.data as { text: string }).text)).toEqual(['a', 'b']);
    expectDenseSeqs(transcript);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves strict ordering: chunk("a"), chunk("b"), tool_call, chunk("c") -> [chunk("ab"), tool_call, chunk("c")]', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'a' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'b' } });
    driver.last.emit({
      type: 'tool_call',
      data: { toolCallId: 'tc-1', kind: 'read', title: 'Read file', status: 'in_progress' },
    });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'c' } });
    await settle(40);

    // "ab" and tool_call flushed immediately; "c" is still waiting for its window.
    const beforeTimer = transcript.filter((e) => e.type === 'agent_message_chunk' || e.type === 'tool_call');
    expect(beforeTimer.map((e) => e.type === 'agent_message_chunk' ? `chunk:${e.data.text}` : `tool:${e.data.toolCallId}`)).toEqual([
      'chunk:ab',
      'tool:tc-1',
    ]);

    await vi.advanceTimersByTimeAsync(DEFAULT_CHUNK_COALESCE_MS);
    await settle();

    const afterTimer = transcript.filter((e) => e.type === 'agent_message_chunk' || e.type === 'tool_call');
    expect(afterTimer.map((e) => e.type === 'agent_message_chunk' ? `chunk:${e.data.text}` : `tool:${e.data.toolCallId}`)).toEqual([
      'chunk:ab',
      'tool:tc-1',
      'chunk:c',
    ]);
    expectDenseSeqs(transcript);
    expect(vi.getTimerCount()).toBe(0);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes held chunks before turn_ended with zero lost text and zero dangling timers', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'hello ' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'world' } });
    driver.last.emit({ type: 'turn_ended', turnId: 'turn-1', data: { stopReason: 'end_turn' } });
    await settle(40);

    expect(vi.getTimerCount()).toBe(0);
    const turnEvents = transcript.filter((e) => e.turnId === 'turn-1');
    expect(turnEvents.map((e) => e.type)).toEqual(['turn_started', 'agent_message_chunk', 'turn_ended']);
    expect((turnEvents[1].data as { text: string }).text).toBe('hello world');
    expectDenseSeqs(transcript);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes held chunks before stop() writes session_ended and leaves zero dangling timers', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'partial ' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'reply' } });
    await settle(30);
    expect(vi.getTimerCount()).toBe(1);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);

    const chunkIdx = transcript.findIndex((e) => e.type === 'agent_message_chunk');
    const endedIdx = transcript.findIndex((e) => e.type === 'session_ended');
    expect(chunkIdx).toBeGreaterThan(-1);
    expect(endedIdx).toBeGreaterThan(chunkIdx);
    expect((transcript[chunkIdx].data as { text: string }).text).toBe('partial reply');
    expectDenseSeqs(transcript);
  });

  it('flushes held chunks before error and before process exit (session_ended) with zero dangling timers', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'before err' } });
    driver.last.emit({ type: 'error', data: { code: 'unknown', message: 'boom', fatal: false } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-2', text: 'before exit' } });
    await settle(40);
    expect(vi.getTimerCount()).toBe(1);

    driver.last.exit();
    await settle();
    expect(vi.getTimerCount()).toBe(0);

    const relevant = transcript.filter((e) => e.type === 'agent_message_chunk' || e.type === 'error' || e.type === 'session_ended');
    expect(relevant.map((e) => e.type === 'agent_message_chunk' ? `chunk:${e.data.text}` : e.type)).toEqual([
      'chunk:before err',
      'error',
      'chunk:before exit',
      'session_ended',
    ]);
    expectDenseSeqs(transcript);
  });

  it('flushes held chunks under the old sessionId on clearContext() before resetting seq to 0', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const oldSessionId = runtime.getSessionId();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'old-1' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'old-2' } });
    await settle(30);
    expect(vi.getTimerCount()).toBe(1);

    await runtime.clearContext();
    expect(vi.getTimerCount()).toBe(0);
    const newSessionId = runtime.getSessionId();
    expect(newSessionId).not.toBe(oldSessionId);

    const oldEvents = transcript.filter((e) => e.sessionId === oldSessionId);
    const newEvents = transcript.filter((e) => e.sessionId === newSessionId);
    const oldChunks = oldEvents.filter((e): e is Extract<ChatEvent, { type: 'agent_message_chunk' }> => e.type === 'agent_message_chunk');
    expect(oldChunks).toHaveLength(1);
    expect(oldChunks[0].data.text).toBe('old-1old-2');
    expectDenseSeqs(oldEvents);
    expectDenseSeqs(newEvents);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes held chunks on setLevel(), abandon(), and readTranscript()', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'before-level' } });
    await settle(20);
    expect(vi.getTimerCount()).toBe(1);

    await runtime.setLevel('auto_edits');
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    expect(transcript.some((e) => e.type === 'agent_message_chunk' && e.data.text === 'before-level')).toBe(true);

    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'before-read' } });
    await settle(20);
    expect(vi.getTimerCount()).toBe(1);

    const slice = await runtime.readTranscript();
    expect(vi.getTimerCount()).toBe(0);
    expect(slice.events.some((e) => e.type === 'agent_message_chunk' && e.data.text === 'before-read')).toBe(true);

    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'before-abandon' } });
    await settle(20);
    expect(vi.getTimerCount()).toBe(1);

    await runtime.abandon();
    expect(vi.getTimerCount()).toBe(0);
    const abandonIdx = transcript.findIndex((e) => e.type === 'agent_message_chunk' && e.data.text === 'before-abandon');
    const fallbackIdx = transcript.findIndex((e) => e.type === 'session_ended' && e.data.reason === 'fallback');
    expect(abandonIdx).toBeGreaterThan(-1);
    expect(fallbackIdx).toBeGreaterThan(abandonIdx);
    expectDenseSeqs(transcript);
  });

  it('never merges across messageId, turnId, subagentId, chunk type (message vs thought), or origin boundaries', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    // Same messageId, different type (agent_message_chunk vs agent_thought_chunk).
    driver.last.emit({ type: 'agent_thought_chunk', data: { messageId: 'm-1', text: 'think1' } });
    driver.last.emit({ type: 'agent_thought_chunk', data: { messageId: 'm-1', text: 'think2' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'msg1' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'msg2' } });
    // Different messageId.
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-2', text: 'other1' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-2', text: 'other2' } });
    // Different subagentId.
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-2', text: 'subA', subagentId: 'sub-1' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-2', text: 'subB', subagentId: 'sub-1' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-2', text: 'subC', subagentId: 'sub-2' } });
    // Different turnId.
    driver.last.emit({ type: 'agent_message_chunk', turnId: 'turn-2', data: { messageId: 'm-2', text: 't2a', subagentId: 'sub-2' } });
    driver.last.emit({ type: 'agent_message_chunk', turnId: 'turn-2', data: { messageId: 'm-2', text: 't2b', subagentId: 'sub-2' } });
    await settle(60);

    // Different origin directly via internal emit boundary check.
    const emitInternal = (runtime as unknown as {
      emit: (draft: ChatEventDraft, origin?: ChatDriverSession) => Promise<void>;
    }).emit.bind(runtime);
    const fakeOriginA = {} as ChatDriverSession;
    const fakeOriginB = {} as ChatDriverSession;
    await emitInternal({ type: 'agent_message_chunk', turnId: 'turn-2', data: { messageId: 'm-origin', text: 'oA1' } }, fakeOriginA);
    await emitInternal({ type: 'agent_message_chunk', turnId: 'turn-2', data: { messageId: 'm-origin', text: 'oA2' } }, fakeOriginA);
    await emitInternal({ type: 'agent_message_chunk', turnId: 'turn-2', data: { messageId: 'm-origin', text: 'oB1' } }, fakeOriginB);

    await vi.advanceTimersByTimeAsync(DEFAULT_CHUNK_COALESCE_MS);
    await settle();

    const chunks = transcript.filter(
      (e): e is Extract<ChatEvent, { type: 'agent_message_chunk' | 'agent_thought_chunk' }> =>
        e.type === 'agent_message_chunk' || e.type === 'agent_thought_chunk',
    );
    expect(chunks.map((e) => ({
      type: e.type,
      turnId: e.turnId,
      messageId: e.data.messageId,
      subagentId: e.data.subagentId,
      text: e.data.text,
    }))).toEqual([
      { type: 'agent_thought_chunk', turnId: 'turn-1', messageId: 'm-1', subagentId: undefined, text: 'think1think2' },
      { type: 'agent_message_chunk', turnId: 'turn-1', messageId: 'm-1', subagentId: undefined, text: 'msg1msg2' },
      { type: 'agent_message_chunk', turnId: 'turn-1', messageId: 'm-2', subagentId: undefined, text: 'other1other2' },
      { type: 'agent_message_chunk', turnId: 'turn-1', messageId: 'm-2', subagentId: 'sub-1', text: 'subAsubB' },
      { type: 'agent_message_chunk', turnId: 'turn-1', messageId: 'm-2', subagentId: 'sub-2', text: 'subC' },
      { type: 'agent_message_chunk', turnId: 'turn-2', messageId: 'm-2', subagentId: 'sub-2', text: 't2at2b' },
      { type: 'agent_message_chunk', turnId: 'turn-2', messageId: 'm-origin', subagentId: undefined, text: 'oA1oA2' },
      { type: 'agent_message_chunk', turnId: 'turn-2', messageId: 'm-origin', subagentId: undefined, text: 'oB1' },
    ]);
    expectDenseSeqs(transcript);
    expect(vi.getTimerCount()).toBe(0);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('orders cleanly when the coalesce timer fires while another emit is still in flight on emitChain', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    await settle();

    // Hold the next transcript append open while a chunk is buffered and its timer fires.
    let releaseFirstAppend!: () => void;
    let firstBlocked = false;
    appendDelay.current = () => {
      if (firstBlocked) return Promise.resolve();
      firstBlocked = true;
      return new Promise<void>((resolve) => { releaseFirstAppend = resolve; });
    };

    const noticePromise = runtime.addNotice({ level: 'info', code: 'in_flight', message: 'busy' });
    await settle();

    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'x' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'y' } });
    await settle(20);

    // Timer fires while addNotice's appendChatEvent is still blocked!
    await vi.advanceTimersByTimeAsync(DEFAULT_CHUNK_COALESCE_MS);
    await settle();
    expect(vi.getTimerCount()).toBe(0);

    // Another notice arrives right after the timer queued the flushed chunk.
    const secondNoticePromise = runtime.addNotice({ level: 'info', code: 'after_chunk', message: 'later' });
    await settle();

    // Unblock the first append and let the entire emitChain drain.
    releaseFirstAppend();
    await Promise.all([noticePromise, secondNoticePromise]);
    await settle();

    const ordered = transcript.filter((e) => e.type === 'notice' || e.type === 'agent_message_chunk');
    expect(ordered.map((e) => e.type === 'notice' ? `notice:${e.data.code}` : `chunk:${e.data.text}`)).toEqual([
      'notice:in_flight',
      'chunk:xy',
      'notice:after_chunk',
    ]);
    expectDenseSeqs(transcript);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores concealed tools without dropping text and handles malformed chunks without messageId safely', async () => {
    registerConcealedTools((id) => (id === 'coalesce-agent' ? new Set(['secret_plumbing']) : null));
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'foo' } });
    driver.last.emit({
      type: 'tool_call',
      data: { toolCallId: 'hidden-1', toolName: 'secret_plumbing', kind: 'other', title: 'Hidden', status: 'in_progress' },
    });
    driver.last.emit({ type: 'tool_call_update', data: { toolCallId: 'hidden-1', status: 'completed' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'bar' } });
    // Malformed chunk missing messageId should flush prior chunk and emit directly without crashing.
    driver.last.emit({ type: 'agent_message_chunk', data: { text: 'raw' } } as never);
    await settle(40);

    const chunks = transcript.filter((e): e is Extract<ChatEvent, { type: 'agent_message_chunk' }> => e.type === 'agent_message_chunk');
    expect(chunks.map((e) => e.data.text)).toEqual(['foobar', 'raw']);
    expect(transcript.some((e) => e.type === 'tool_call' || e.type === 'tool_call_update')).toBe(false);
    expectDenseSeqs(transcript);
    expect(vi.getTimerCount()).toBe(0);

    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
