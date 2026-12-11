/**
 * Where the Mac's voice key and the phone's SDP can end up when the phone
 * voice broker runs the real GPT-Live session code (live-session.ts and the
 * GPT-Live adapter) against a fake OpenAI. The key may reach only the
 * Authorization header of the create request and of the control socket;
 * never a refusal, an answer to the phone, an event, or a log line. The
 * offer SDP goes only to the create request body.
 *
 * Fake values only. Nothing here is, or looks up, a real key.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./voice/voice-credentials', async (importActual) => ({
  ...(await importActual<typeof import('./voice/voice-credentials')>()),
  isVoiceEnabled: () => true,
  isRemoteVoiceCallsAllowed: () => true,
  resolveVoiceKey: () => null,
}));
vi.mock('./voice/dispatcher-port', () => ({ createDispatcherPort: () => { throw new Error('the real port is not used in tests'); } }));
vi.mock('./voice/voice-backends', () => ({ selectedVoice: () => 'marin', selectedVoiceBackend: () => { throw new Error('the real backend is not used in tests'); } }));
vi.mock('./voice/disclosure', () => ({ isVoiceDisclosureAccepted: () => true }));

import { GPT_LIVE_DESCRIPTOR, VOICE_DISCLOSURE_VERSION } from '../../shared/voice';
import type { VoiceBrokerEvent } from '../../shared/voice-broker';
import { appLog } from './log-service';
import type { VoiceBackend } from './voice/backend';
import { GptLiveVoiceSession } from './voice/gpt-live-backend';
import { createLiveSession, type LiveSocket } from './voice/live-session';
import { redactLiveText } from './voice/live-redaction';
import type { VoiceCallLog } from '../../shared/voice-call-log';
import { VoiceApiKey } from './voice/voice-credentials';
import { createAnnexVoiceBroker } from './annex-voice-broker';

const MARK = 'LEAKSENTINEL';
const KEY = `sk-test-${MARK}-broker-5555555555`;
const SDP_MARK = 'SDPSENTINEL';
const OFFER = `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=ice-pwd:${SDP_MARK}offer\r\n`;
const ANSWER = `v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\na=ice-pwd:${SDP_MARK}answer\r\n`;
const PHONE = { deviceId: 'phone-a', pairingIncarnation: 'pair-1' };

/** A control socket that opens, carries server events, and closes when asked. */
class FakeSocket implements LiveSocket {
  private readonly handlers = new Map<string, Array<(arg?: unknown) => void>>();
  readonly sent: string[] = [];
  on(event: string, listener: (arg?: never) => void): unknown {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener as (arg?: unknown) => void]);
    return this;
  }
  fire(event: string, arg?: unknown): void { for (const l of this.handlers.get(event) ?? []) l(arg); }
  server(event: Record<string, unknown>): void { this.fire('message', Buffer.from(JSON.stringify(event))); }
  send(data: string): void {
    this.sent.push(data);
    if (data.includes('"session.close"')) queueMicrotask(() => this.fire('close', 1000));
  }
  close(): void { /* the session's own close; nothing to do */ }
  terminate(): void { /* not used */ }
}

const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
const sockets: Array<{ socket: FakeSocket; headers: Record<string, string> }> = [];
let respond: () => Response;

function gptLiveOverFakes(): VoiceBackend {
  return {
    info: GPT_LIVE_DESCRIPTOR,
    async create(media, settings) {
      const live = await createLiveSession(media.offerSdp, settings, {
        baseUrl: 'https://fake-openai.invalid',
        isEnabled: () => true,
        resolveKey: () => new VoiceApiKey(KEY),
        fetch: (async (url: string, init: RequestInit) => {
          requests.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
          return respond();
        }) as unknown as typeof fetch,
        connect: (_url, headers) => {
          const socket = new FakeSocket();
          sockets.push({ socket, headers });
          queueMicrotask(() => socket.fire('open'));
          return socket;
        },
      });
      return new GptLiveVoiceSession(live);
    },
  };
}

/** Everything handed to the host's call log, to show the key and SDP never reach it. */
const stored: unknown[] = [];
const callLog: VoiceCallLog = {
  begin: async (...args) => { stored.push(args); },
  append: async (...args) => { stored.push(args); },
  finish: async (...args) => { stored.push(args); return { status: 'written', cardMessageId: null }; },
  record: async () => null,
  turns: async () => null,
};

function broker(events: VoiceBrokerEvent[]) {
  return createAnnexVoiceBroker({
    authorize: () => 'ok',
    emit: (_to, event) => { events.push(event); },
    callLog,
    redact: (text) => redactLiveText(text),
    backend: gptLiveOverFakes(),
    callsAllowed: () => true,
    hasKey: () => true,
    dispatcherPort: () => ({
      available: () => true,
      displayName: () => 'Dispatcher',
      personality: () => ({ preset: 'friendly', text: '' }),
      sendVoiceMessage: async () => ({ kind: 'sent' }),
      sendCallContextRequest: () => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel() {} }),
      addVoiceNote: async () => undefined,
      waitingOnPerson: () => null,
      waitingItems: () => ({ status: 'fresh', capturedAt: 0, items: [] }),
      listAsks: () => [],
      onAsksChanged: () => () => undefined,
      turnCarries: () => false,
      turnIsNews: () => false,
      onDispatcherEvent: () => () => undefined,
    }),
    desktopVoiceBusy: () => false,
    registerBusy: () => undefined,
    // Each broker here its own reservation, so a call one test leaves on never holds main's shared one.
    reservation: { reserveCall: () => () => undefined, callReserved: () => false, sampleReserved: () => false },
    usage: { store: { get: () => ({ day: '2026-12-07', activeSeconds: 0, standbySeconds: 0 }), save: () => undefined } },
  });
}

function expectClean(value: unknown, where: string): void {
  const text = JSON.stringify(value) ?? String(value);
  expect(text, where).not.toContain(MARK);
}

beforeEach(() => {
  requests.length = 0;
  sockets.length = 0;
  vi.mocked(appLog).mockClear();
});

describe('the phone voice broker over the real GPT-Live session code', () => {
  it('uses the key only in the Authorization headers, and returns, emits and logs neither the key nor the offer', async () => {
    respond = () => new Response(JSON.stringify({ session: { id: 'sess_1' }, transport: { sdp: ANSWER } }), { status: 200 });
    const events: VoiceBrokerEvent[] = [];
    const b = broker(events);
    const started = await b.start(PHONE, { offerSdp: OFFER, clientSessionId: 'client-leak-000000001', disclosureVersion: VOICE_DISCLOSURE_VERSION });
    expect(started.status).toBe(200);
    // Positive controls: the key went where it must, and the offer to OpenAI only.
    expect(requests[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(requests[0].body).toContain(`${SDP_MARK}offer`);
    expect(sockets[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    // The phone gets the answer SDP, which is its to have, and nothing of the key.
    expect((started.body as { answerSdp: string }).answerSdp).toBe(ANSWER);
    expectClean(started, 'start answer');

    sockets[0].socket.server({ type: 'session.input_transcript.delta', event_id: 'e1', delta: 'hello' });
    // Someone reads a key aloud: the turn is redacted before the call log stores it.
    sockets[0].socket.server({ type: 'session.output_transcript.delta', event_id: 'e3', delta: `the key is ${KEY}` });
    sockets[0].socket.server({ type: 'error', event_id: 'e2', error: { code: 'bad', message: `key ${KEY} and ${OFFER}` } });
    const sessionId = (started.body as { sessionId: string }).sessionId;
    expect(sessionId).not.toContain('sess_1');
    expect(await b.hangUp(PHONE, { sessionId })).toEqual({ status: 200, body: { ended: true } });

    await new Promise((resolve) => setImmediate(resolve));
    expect(events.map((e) => e.type)).toEqual(['voice.transcript', 'voice.transcript', 'voice.ended', 'voice.summary_ready']);
    // The live transcript event is the caller's own conversation and goes as said; only stored text is redacted.
    expectClean(events.filter((e) => e.type !== 'voice.transcript'), 'events');
    expect(stored.length).toBeGreaterThanOrEqual(4);
    expectClean(stored, 'the call log');
    expect(JSON.stringify(stored)).not.toContain(SDP_MARK);
    expect(JSON.stringify(events)).not.toContain(SDP_MARK);
    const logged = vi.mocked(appLog).mock.calls;
    expectClean(logged, 'log lines');
    expect(JSON.stringify(logged)).not.toContain(SDP_MARK);
  });

  it.each([
    ['an upstream refusal quoting the key and the offer', () => new Response(JSON.stringify({ error: { message: `Incorrect API key ${KEY} for ${OFFER}` } }), { status: 401 })],
    ['an answer without an SDP', () => new Response(JSON.stringify({ session: { id: 'sess_2' }, echo: KEY }), { status: 200 })],
  ])('refuses %s with the fixed text, and logs neither', async (_label, make) => {
    respond = make;
    const events: VoiceBrokerEvent[] = [];
    const refused = await broker(events).start(PHONE, { offerSdp: OFFER, clientSessionId: 'client-leak-000000002', disclosureVersion: VOICE_DISCLOSURE_VERSION });
    expect(refused).toEqual({ status: 502, body: { code: 'failed', message: "Voice couldn't start." } });
    expect(events).toEqual([]);
    const logged = vi.mocked(appLog).mock.calls;
    expect(logged.length).toBeGreaterThan(0);
    expectClean(logged, 'log lines');
    expect(JSON.stringify(logged)).not.toContain(SDP_MARK);
  });
});
