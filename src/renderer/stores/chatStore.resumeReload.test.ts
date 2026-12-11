/**
 * A resumed session must not reload a long-lived agent's whole transcript on
 * the renderer's main thread (#5366). Waking an orchestrator whose current
 * session had run to ~479k events (300 MB) read all of it, cloned it over IPC
 * and folded it: the window froze for ~9.7 s during a voice call.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MINIMAL_CHAT_CAPABILITIES, type ChatEvent } from '../../shared/chat';
import { resumeReloadTail, useChatStore } from './chatStore';
import { CHAT_TRANSCRIPT_TAIL } from './chatTranscriptTail';

const AGENT = 'durable_resume_guard';
const SESSION = 'long-session';

/**
 * A long orchestrator session shaped like the real one in #5366 (by type
 * counts, not content): turns of a prompt, streamed answer chunks, a thought,
 * tool calls with updates, usage and session state. 240k events, half the
 * real session, keeps the fixture cheap while the unbounded path stays far
 * over budget.
 */
function longSession(total: number): ChatEvent[] {
  const events: ChatEvent[] = [];
  let seq = 0;
  const push = (type: string, data: unknown, turnId?: string) => {
    seq++;
    events.push({ v: 2, agentId: AGENT, sessionId: SESSION, seq, ts: 1_000 + seq, type, data, ...(turnId && { turnId }) } as ChatEvent);
  };
  push('session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/fixture', resumed: false, capabilities: MINIMAL_CHAT_CAPABILITIES });
  for (let turn = 0; seq < total - 80; turn++) {
    const t = `t${turn}`;
    push('turn_started', { trigger: 'prompt' }, t);
    push('user_message', { messageId: `u${turn}`, content: [{ type: 'text', text: `prompt ${turn}` }], source: 'user', delivery: 'immediate' }, t);
    push('session_state', { state: 'running' }, t);
    push('agent_thought_chunk', { messageId: `th${turn}`, text: 'thinking ' }, t);
    push('agent_thought', { messageId: `th${turn}`, text: 'thinking about it' }, t);
    for (let k = 0; k < 3; k++) {
      push('tool_call', { toolCallId: `c${turn}-${k}`, title: 'Bash', kind: 'execute', status: 'pending' }, t);
      push('tool_call_update', { toolCallId: `c${turn}-${k}`, status: 'completed' }, t);
    }
    for (let k = 0; k < 57; k++) push('agent_message_chunk', { messageId: `m${turn}`, text: `word${k} ` }, t);
    push('agent_message', { messageId: `m${turn}`, text: 'the whole answer' }, t);
    push('usage', { scope: 'turn', tokens: { input: 10, output: 20 } }, t);
    push('session_state', { state: 'idle' }, t);
    push('turn_ended', { stopReason: 'end_turn' }, t);
  }
  return events;
}

describe('resumed session reload (#5366)', () => {
  let long: ChatEvent[];
  let transcript: ChatEvent[];
  const originalRead = window.clubhouse.chat.readTranscript;

  beforeAll(() => { long = longSession(240_000); });

  beforeEach(() => {
    useChatStore.getState().reset(AGENT);
    transcript = long;
    // Main answers the asked tail; the answer crosses IPC as a structured clone, on the renderer thread.
    window.clubhouse.chat.readTranscript = vi.fn(async (_agentId: string, tail?: number) => structuredClone(tail ? transcript.slice(-tail) : transcript));
  });

  afterEach(() => {
    useChatStore.getState().reset(AGENT);
    window.clubhouse.chat.readTranscript = originalRead;
  });

  function resume(): ChatEvent {
    const last = transcript[transcript.length - 1];
    return {
      v: 2, agentId: AGENT, sessionId: SESSION, seq: last.seq + 1, ts: last.ts + 1, type: 'session_started',
      data: { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/fixture', resumed: true, capabilities: MINIMAL_CHAT_CAPABILITIES },
    } as ChatEvent;
  }

  it('reloads only a view\'s tail for an agent no view has read, within budget', async () => {
    // Another session is on screen, so the resume is a session change.
    useChatStore.getState().applyEvent({ ...resume(), sessionId: 'other', seq: 1, data: { ...resume().data, resumed: false } } as ChatEvent);
    const started = performance.now();
    useChatStore.getState().applyEvent(resume());
    await vi.waitFor(() => expect(useChatStore.getState().loading[AGENT]).toBeUndefined());
    const elapsed = performance.now() - started;

    expect(window.clubhouse.chat.readTranscript).toHaveBeenCalledExactlyOnceWith(AGENT, CHAT_TRANSCRIPT_TAIL);
    expect(useChatStore.getState().agents[AGENT].sessionId).toBe(SESSION);
    expect(useChatStore.getState().partial[AGENT]).toBe(true);
    // The tail above is the main check. The time bound is a backstop: the
    // bounded reload clones and folds 1,500 events (a few ms locally), while
    // the whole-session reload of this fixture takes seconds. 2 s leaves
    // hundreds of times headroom for a loaded Windows runner.
    expect(elapsed).toBeLessThan(2_000);
  });

  it('reloads with the tail this window last read', async () => {
    await useChatStore.getState().loadTranscript(AGENT, 200);
    useChatStore.getState().applyEvent({ ...resume(), sessionId: 'other', seq: 1, data: { ...resume().data, resumed: false } } as ChatEvent);
    vi.mocked(window.clubhouse.chat.readTranscript).mockClear();
    useChatStore.getState().applyEvent(resume());
    await vi.waitFor(() => expect(useChatStore.getState().loading[AGENT]).toBeUndefined());
    expect(window.clubhouse.chat.readTranscript).toHaveBeenCalledExactlyOnceWith(AGENT, 200);
  });

  it('keeps the whole history when the user had asked for all of it', async () => {
    transcript = transcript.slice(0, 2_000);
    await useChatStore.getState().loadTranscript(AGENT);
    expect(resumeReloadTail(AGENT)).toBeUndefined();
    useChatStore.getState().applyEvent({ ...resume(), sessionId: 'other', seq: 1, data: { ...resume().data, resumed: false } } as ChatEvent);
    vi.mocked(window.clubhouse.chat.readTranscript).mockClear();
    useChatStore.getState().applyEvent(resume());
    await vi.waitFor(() => expect(useChatStore.getState().loading[AGENT]).toBeUndefined());
    expect(window.clubhouse.chat.readTranscript).toHaveBeenCalledExactlyOnceWith(AGENT, undefined);
    expect(useChatStore.getState().partial[AGENT]).toBe(false);
  });

  it('forgets the last read on reset', async () => {
    await useChatStore.getState().loadTranscript(AGENT);
    useChatStore.getState().reset(AGENT);
    expect(resumeReloadTail(AGENT)).toBe(CHAT_TRANSCRIPT_TAIL);
  });

  it('leaves a remote agent to its host\'s page limit', () => {
    expect(resumeReloadTail('remote||sat-1||durable_x')).toBeUndefined();
  });
});
