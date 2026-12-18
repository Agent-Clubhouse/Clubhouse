/**
 * A delegation on Azure Voice Live from end to end (#5301): the real adapter
 * and the real Dispatcher bridge, over a fake control socket, data channel and
 * Dispatcher. Nothing reaches Azure.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => ({}) }));

import type { ChatEvent } from '../../../shared/chat';
import { AzureVoiceCredential, createAzureVoiceLiveBackend, type AzureVoiceLiveOwnerFields } from './azure-voice-live-backend';
import { CHECKING_LINE, PROGRESS_FIRST_MS, PROGRESS_LINES, VoiceDispatcherBridge } from './dispatcher-bridge';
import type { DispatcherRole, VoiceDispatcherPort } from './dispatcher-port';

const ANSWER_TEXT = 'Two agents are working on the release.';

async function call() {
  const sent: Array<Record<string, any>> = [];
  const handlers: Record<string, (arg?: unknown) => void> = {};
  let frame: (data: string) => void = () => undefined;
  const backend = createAzureVoiceLiveBackend({
    ownerFields: {} as AzureVoiceLiveOwnerFields,
    config: () => ({ endpoint: 'https://my-voice.services.ai.azure.com/', model: 'gpt-realtime' }),
    credential: async () => AzureVoiceCredential.entraToken('fake'),
    dataChannel: () => ({
      onOpen: (l) => { l(); return () => undefined; },
      onFrame: (l) => { frame = l; return () => undefined; },
      // The renderer's channel takes what it's given, and on a live call nothing sent there was spoken.
      send: () => undefined,
      onClosed: () => () => undefined,
      close: () => undefined,
    }),
    connect: () => ({
      on: (event: string, listener: (arg?: unknown) => void) => { handlers[event] = listener; },
      send: (data: string) => { sent.push(JSON.parse(data) as Record<string, any>); },
      close: () => undefined,
    }) as never,
    defer: (run) => run(),
  });
  const control = (event: unknown) => handlers.message(Buffer.from(JSON.stringify(event)));
  const data = (event: unknown) => frame(JSON.stringify(event));
  const creating = backend.create({ transport: 'webrtc', offerSdp: 'v=0\r\noffer' }, { instructions: 'x', idleTimeoutS: 60 });
  await vi.waitFor(() => expect(handlers.message).toBeDefined());
  control({ type: 'rtc.call.sdp.created', sdp_answer: 'v=0\r\nanswer' });
  const session = await creating;
  await session.attach();
  sent.length = 0;

  let emit: (event: ChatEvent, role: DispatcherRole) => void = () => undefined;
  const port = {
    onDispatcherEvent: (l: typeof emit) => { emit = l; return () => undefined; },
    sendVoiceMessage: vi.fn(async () => ({ kind: 'sent', messageId: 'm1' })),
    turnCarries: () => true,
    turnIsNews: () => false,
    waitingOnPerson: () => null,
    addVoiceNote: async () => undefined,
  } as unknown as VoiceDispatcherPort;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  let now = 0;
  const log = vi.fn();
  new VoiceDispatcherBridge(session, port, {
    log,
    now: () => now,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) (t as { live: boolean }).live = false; },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers.filter((x) => x.live && x.at <= now)) { t.live = false; t.fn(); }
  };
  const spoken = () => sent.map((e) => e.response?.pre_generated_assistant_message.content[0].text).filter(Boolean);
  return { session, sent, control, data, emit: (e: unknown) => emit(e as ChatEvent, 'controller'), port, advance, spoken, log };
}

describe('a delegated question on Azure Voice Live', () => {
  it('is acknowledged, gets progress lines, and its answer is returned and asked to be spoken', async () => {
    const c = await call();
    c.data({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'in_1', content_index: 0, transcript: "What's in flight right now?" });
    c.control({ type: 'response.function_call_arguments.done', response_id: 'resp_1', item_id: 'item_1', output_index: 0, call_id: 'call_1', arguments: '{}' });
    c.data({ type: 'response.done', response: { id: 'resp_1', status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'ask_clubhouse', status: 'completed' }] } });
    expect(c.spoken()).toEqual([CHECKING_LINE]);
    await vi.waitFor(() => expect(c.port.sendVoiceMessage).toHaveBeenCalledWith("What's in flight right now?"));
    c.data({ type: 'response.done', response: { id: 'resp_2', status: 'completed', output: [] } });

    c.emit({ type: 'turn_started', turnId: 't1', data: {} });
    c.advance(PROGRESS_FIRST_MS);
    expect(c.spoken()).toEqual([CHECKING_LINE, PROGRESS_LINES.working]);
    c.data({ type: 'response.done', response: { id: 'resp_3', status: 'completed', output: [] } });

    c.emit({ type: 'agent_message', turnId: 't1', data: { text: ANSWER_TEXT } });
    c.emit({ type: 'turn_ended', turnId: 't1', data: {} });
    expect(c.sent.slice(-2)).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: ANSWER_TEXT } },
      { type: 'response.create' },
    ]);

    const logged = c.log.mock.calls.map(([, , message, options]) => [message, options?.meta]);
    expect(logged).toEqual([
      ['Voice delegation started', { delegationId: 'call_1', requestChars: 27 }],
      ['Voice progress line sent', { delegationId: 'call_1', chars: PROGRESS_LINES.working.length }],
      ['Voice answer returned', { delegationId: 'call_1', chars: ANSWER_TEXT.length }],
    ]);
    await c.session.close();
  });
});
