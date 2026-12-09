/**
 * The call greeting's trigger on the wire: the real LiveSession and GPT-Live
 * adapter over a fake socket. Nothing reaches OpenAI.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { GPT_LIVE_DESCRIPTOR } from '../../../shared/voice';
import { createLiveSession, type LiveSocket } from './live-session';
import type { VoiceApiKey } from './voice-credentials';
import { GptLiveVoiceSession, OPENING_PROMPT_WAIT_MS } from './gpt-live-backend';
import { CALL_GREETING_TRIGGER, triggerCallGreeting } from './voice-greeting';

async function attached() {
  const sent: Array<Record<string, unknown>> = [];
  const handlers: Record<string, (arg?: unknown) => void> = {};
  const socket = {
    on: (event: string, listener: (arg?: unknown) => void) => { handlers[event] = listener; },
    send: (data: string) => { sent.push(JSON.parse(data) as Record<string, unknown>); },
    close: () => undefined,
    terminate: () => undefined,
  } as unknown as LiveSocket;
  const live = await createLiveSession('v=0\r\noffer', { instructions: 'x' }, {
    isEnabled: () => true,
    resolveKey: () => ({ reveal: () => 'fake' }) as unknown as VoiceApiKey,
    fetch: (async () => new Response(JSON.stringify({ session: { id: 'live_1' }, transport: { sdp: 'v=0\r\nanswer' } }), { status: 201 })) as typeof fetch,
    connect: () => socket,
  });
  const session = new GptLiveVoiceSession(live);
  const opening = session.attach();
  handlers.open();
  await opening;
  const receive = (event: Record<string, unknown>) => handlers.message(Buffer.from(JSON.stringify(event)));
  const triggers = () => sent.filter((e) => e.type === 'session.instructions.append');
  return { session, receive, triggers, drop: () => handlers.close(1006) };
}

const greet = (session: GptLiveVoiceSession, resumed = false) => triggerCallGreeting(session, GPT_LIVE_DESCRIPTOR, { resumed });

afterEach(() => { vi.useRealTimers(); });

describe('the call greeting trigger', () => {
  it('is session.instructions.append with a null delegation, sent once after session.started', async () => {
    vi.useFakeTimers();
    const call = await attached();
    greet(call.session);
    expect(call.triggers()).toEqual([]);
    call.receive({ type: 'session.started', event_id: 'e1', session: { id: 'live_1' } });
    expect(call.triggers()).toEqual([{ type: 'session.instructions.append', event_id: expect.any(String), delegation_id: null, content: CALL_GREETING_TRIGGER }]);
    greet(call.session);
    call.receive({ type: 'session.started', event_id: 'e2' });
    call.receive({ type: 'session.paused', event_id: 'e3' });
    call.receive({ type: 'session.resumed', event_id: 'e4' });
    vi.advanceTimersByTime(OPENING_PROMPT_WAIT_MS * 2);
    expect(call.triggers()).toHaveLength(1);
  });

  it('goes at once when session.started came first', async () => {
    const call = await attached();
    call.receive({ type: 'session.started', event_id: 'e1' });
    greet(call.session);
    expect(call.triggers()).toHaveLength(1);
  });

  it('goes after a short wait when session.started never reaches the control socket, still only once', async () => {
    vi.useFakeTimers();
    const call = await attached();
    greet(call.session);
    vi.advanceTimersByTime(OPENING_PROMPT_WAIT_MS - 1);
    expect(call.triggers()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    call.receive({ type: 'session.started', event_id: 'e1' });
    expect(call.triggers()).toHaveLength(1);
  });

  it('is never sent for a resumed call', async () => {
    vi.useFakeTimers();
    const call = await attached();
    call.receive({ type: 'session.started', event_id: 'e1' });
    expect(greet(call.session, true)).toBe(false);
    vi.advanceTimersByTime(OPENING_PROMPT_WAIT_MS);
    expect(call.triggers()).toEqual([]);
  });

  it.each([['before', true], ['after', false]])('barge-in %s the greeting is asked for cancels it', async (_when, before) => {
    vi.useFakeTimers();
    const call = await attached();
    const talk = () => call.receive({ type: 'session.input_transcript.delta', event_id: 'e1', delta: 'hi' });
    if (before) talk();
    greet(call.session);
    if (!before) talk();
    call.receive({ type: 'session.started', event_id: 'e2' });
    vi.advanceTimersByTime(OPENING_PROMPT_WAIT_MS);
    expect(call.triggers()).toEqual([]);
  });

  it('asks the voice to stop and listen when they talk over it', () => {
    expect(CALL_GREETING_TRIGGER).toContain('If they start talking, stop and listen.');
    expect(CALL_GREETING_TRIGGER).not.toMatch(/\bdispatcher\b|\bcontroller\b/i);
  });

  it('is dropped when the call ends first', async () => {
    vi.useFakeTimers();
    const call = await attached();
    greet(call.session);
    call.drop();
    vi.advanceTimersByTime(OPENING_PROMPT_WAIT_MS);
    expect(call.triggers()).toEqual([]);
  });
});
