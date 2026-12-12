/**
 * The caller's side of a voice call to another paired computer, against a
 * fake host: every refusal, hang-up as DELETE, resume only within its
 * guards, events only to the owning window, and no SDP, key or token in any
 * log line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteVoiceCaller, type RemoteVoiceDeps, type RemoteVoiceRequest } from './annex-voice-remote';
import { REMOTE_VOICE_REFUSAL_CODES, REMOTE_VOICE_RESUME_MAX } from '../../shared/voice-remote';
import { VOICE_DISCLOSURE_VERSION } from '../../shared/voice';

const OFFER = 'v=0\r\no=- 1 2 IN IP4 192.168.1.20\r\na=ice-ufrag:OFFERUFRAG\r\na=ice-pwd:OFFERSECRETPWD\r\n';
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 10.0.0.9\r\na=ice-ufrag:ANSWERUFRAG\r\na=ice-pwd:ANSWERSECRETPWD\r\n';
const KEY = 'sk-proj-FAKEKEYDONOTLOG';
const TOKEN = 'ek_FAKEEPHEMERALTOKEN';
const MACHINE = 'macmini';
const WIN = 7;

type Reply = { status: number; body: unknown } | Error;

function fakeHost(replies: Partial<Record<string, Reply>> = {}) {
  const calls: Array<{ machine: string; input: RemoteVoiceRequest }> = [];
  let n = 0;
  const request = vi.fn(async (machine: string, input: RemoteVoiceRequest) => {
    calls.push({ machine, input });
    const reply = replies[`${input.method} ${input.path}`] ?? replies[input.method]
      ?? (input.method === 'POST' ? { status: 200, body: { sessionId: `vs_${++n}`, answerSdp: ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' } } : { status: 200, body: { ended: true } });
    if (reply instanceof Error) throw reply;
    return { status: reply.status, body: Buffer.from(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)) };
  });
  return { request, calls };
}

function caller(overrides: Partial<RemoteVoiceDeps> = {}, host = fakeHost()) {
  const log = vi.fn();
  const deps: RemoteVoiceDeps = {
    request: host.request,
    peerState: () => 'connected',
    isVoiceEnabled: () => true,
    isDisclosureAccepted: () => true,
    supportsPut: false,
    log,
    newId: () => 'client_1',
    ...overrides,
  };
  return { c: new RemoteVoiceCaller(deps), host, log };
}

function expectCleanLogs(log: ReturnType<typeof vi.fn>) {
  const text = JSON.stringify(log.mock.calls);
  for (const secret of ['v=0', 'ice-pwd', 'ice-ufrag', 'OFFERSECRETPWD', 'ANSWERSECRETPWD', KEY, TOKEN, '192.168.1.20', '10.0.0.9']) {
    expect(text).not.toContain(secret);
  }
}

describe('starting a call', () => {
  it('sends only the offer, a client id and the disclosure version, and answers the host\'s answer', async () => {
    const { c, host, log } = caller();
    const result = await c.start(WIN, 'MacMini', OFFER);
    expect(result).toEqual({ ok: true, sessionId: 'vs_1', answerSdp: ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' });
    expect(host.calls).toHaveLength(1);
    const { machine, input } = host.calls[0];
    expect(machine).toBe(MACHINE);
    expect(input.method).toBe('POST');
    expect(input.path).toBe('/api/v1/mobile/voice/session');
    expect(JSON.parse(input.body!)).toEqual({ offerSdp: OFFER, clientSessionId: 'client_1', disclosureVersion: VOICE_DISCLOSURE_VERSION });
    expectCleanLogs(log);
  });

  it.each([
    ['off', { isVoiceEnabled: () => false }],
    ['disclosure', { isDisclosureAccepted: () => false }],
    ['not_paired', { peerState: () => 'unpaired' as const }],
    ['unreachable', { peerState: () => 'offline' as const }],
  ])('refuses %s on this computer without asking the host', async (code, overrides) => {
    const { c, host } = caller(overrides as Partial<RemoteVoiceDeps>);
    expect(await c.start(WIN, MACHINE, OFFER)).toEqual({ ok: false, code });
    expect(host.request).not.toHaveBeenCalled();
  });

  it.each(REMOTE_VOICE_REFUSAL_CODES)('passes the host\'s %s refusal on, without its message or body in a log line', async (code) => {
    const host = fakeHost({ POST: { status: code === 'rate_limited' ? 429 : 409, body: { code, message: `nope ${KEY} ${TOKEN} ${OFFER}`, retryAfter: 30, reason: 'chain_cap' } } });
    const { c, log } = caller({}, host);
    expect(await c.start(WIN, MACHINE, OFFER)).toEqual({ ok: false, code });
    expect(c._sessionCount()).toBe(0);
    expectCleanLogs(log);
    expect(JSON.stringify(log.mock.calls)).not.toContain('nope');
  });

  it('reads an unknown refusal by its status', async () => {
    for (const [status, code] of [[404, 'session_gone'], [429, 'rate_limited'], [403, 'not_paired'], [500, 'failed']] as const) {
      const { c } = caller({}, fakeHost({ POST: { status, body: 'not json' } }));
      expect(await c.start(WIN, MACHINE, OFFER)).toEqual({ ok: false, code });
    }
  });

  it('a transport failure is unreachable, and its text is not logged', async () => {
    const { c, log } = caller({}, fakeHost({ POST: Object.assign(new Error(`socket closed ${TOKEN}`), { code: 'transport_unavailable' }) }));
    expect(await c.start(WIN, MACHINE, OFFER)).toEqual({ ok: false, code: 'unreachable' });
    expectCleanLogs(log);
    expect(JSON.stringify(log.mock.calls)).toContain('transport_unavailable');
  });

  it('an answer that isn\'t one is bad_answer', async () => {
    const { c } = caller({}, fakeHost({ POST: { status: 200, body: { sessionId: 'vs_1', answerSdp: 'nope', expiresAt: 'x' } } }));
    expect(await c.start(WIN, MACHINE, OFFER)).toEqual({ ok: false, code: 'bad_answer' });
  });

  it('refuses an offer that isn\'t SDP', async () => {
    const { c, host } = caller();
    expect(await c.start(WIN, MACHINE, 'hello')).toEqual({ ok: false, code: 'failed' });
    expect(host.request).not.toHaveBeenCalled();
  });
});

describe('hanging up', () => {
  it('sends DELETE for the owner\'s session, once', async () => {
    const { c, host, log } = caller();
    await c.start(WIN, MACHINE, OFFER);
    await c.stop(WIN, 'vs_1');
    await c.stop(WIN, 'vs_1');
    const deletes = host.calls.filter((x) => x.input.method === 'DELETE');
    expect(deletes).toEqual([{ machine: MACHINE, input: expect.objectContaining({ method: 'DELETE', path: '/api/v1/mobile/voice/session/vs_1' }) }]);
    expect(deletes[0].input.body).toBeUndefined();
    expectCleanLogs(log);
  });

  it('another window can\'t hang up a call it doesn\'t own', async () => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    await c.stop(WIN + 1, 'vs_1');
    expect(host.calls.some((x) => x.input.method === 'DELETE')).toBe(false);
  });

  it('the owner\'s page going away hangs up all its calls', async () => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    await c.ownerGone(WIN);
    expect(host.calls.filter((x) => x.input.method === 'DELETE')).toHaveLength(1);
    expect(c._sessionCount()).toBe(0);
  });

  it('a call the host already ended isn\'t deleted again', async () => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.ended', { sessionId: 'vs_1', reason: 'lifetime_cap' });
    await c.stop(WIN, 'vs_1');
    expect(host.calls.some((x) => x.input.method === 'DELETE')).toBe(false);
  });

  it('a hang-up that can\'t reach the host doesn\'t throw', async () => {
    const { c } = caller({}, fakeHost({ DELETE: new Error('gone') }));
    await c.start(WIN, MACHINE, OFFER);
    await expect(c.stop(WIN, 'vs_1')).resolves.toBeUndefined();
  });
});

describe('resuming a dropped call', () => {
  it('resumes the owner\'s call on the same computer with resumeOf', async () => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    const resumed = await c.start(WIN, MACHINE, OFFER, 'vs_1');
    expect(resumed).toMatchObject({ ok: true, sessionId: 'vs_2' });
    expect(JSON.parse(host.calls[1].input.body!)).toMatchObject({ resumeOf: 'vs_1' });
  });

  it(`stops after ${REMOTE_VOICE_RESUME_MAX} resumes`, async () => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    let last = 'vs_1';
    for (let i = 0; i < REMOTE_VOICE_RESUME_MAX; i++) {
      const r = await c.start(WIN, MACHINE, OFFER, last);
      expect(r.ok).toBe(true);
      if (r.ok) last = r.sessionId;
    }
    const before = host.calls.length;
    expect(await c.start(WIN, MACHINE, OFFER, last)).toEqual({ ok: false, code: 'resume_refused' });
    expect(host.calls.length).toBe(before);
  });

  it.each([
    ['another window', async (c: RemoteVoiceCaller) => c.start(WIN + 1, MACHINE, OFFER, 'vs_1')],
    ['another computer', async (c: RemoteVoiceCaller) => c.start(WIN, 'laptop', OFFER, 'vs_1')],
    ['an unknown session', async (c: RemoteVoiceCaller) => c.start(WIN, MACHINE, OFFER, 'vs_404')],
    ['a call the host ended', async (c: RemoteVoiceCaller) => { c.receive(MACHINE, 'voice.ended', { sessionId: 'vs_1', reason: 'revoked' }); return c.start(WIN, MACHINE, OFFER, 'vs_1'); }],
  ])('refuses from %s without asking the host', async (_label, attempt) => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    const before = host.calls.length;
    expect(await attempt(c)).toEqual({ ok: false, code: 'resume_refused' });
    expect(host.calls.length).toBe(before);
  });

  it('refuses once the call\'s lifetime is over', async () => {
    let now = 0;
    const host = fakeHost({ POST: { status: 200, body: { sessionId: 'vs_1', answerSdp: ANSWER, expiresAt: new Date(60_000).toISOString() } } });
    const { c } = caller({ now: () => now }, host);
    await c.start(WIN, MACHINE, OFFER);
    now = 61_000;
    expect(await c.start(WIN, MACHINE, OFFER, 'vs_1')).toEqual({ ok: false, code: 'resume_refused' });
  });

  it('passes the host\'s own resume_refused on', async () => {
    const host = fakeHost();
    const { c } = caller({}, host);
    await c.start(WIN, MACHINE, OFFER);
    host.request.mockImplementationOnce(async () => ({ status: 409, body: Buffer.from(JSON.stringify({ code: 'resume_refused', message: 'x', reason: 'already_resumed' })) }));
    expect(await c.start(WIN, MACHINE, OFFER, 'vs_1')).toEqual({ ok: false, code: 'resume_refused' });
  });
});

describe('ICE restart', () => {
  it('is renegotiate_unsupported without PUT, and sends nothing', async () => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    expect(await c.restart(WIN, 'vs_1', OFFER)).toEqual({ ok: false, code: 'renegotiate_unsupported' });
    expect(host.calls).toHaveLength(1);
  });

  it('with PUT, sends the new offer and passes the host\'s answer or refusal on', async () => {
    const host = fakeHost({ PUT: { status: 409, body: { code: 'renegotiate_unsupported', message: 'no' } } });
    const { c, log } = caller({ supportsPut: true }, host);
    await c.start(WIN, MACHINE, OFFER);
    expect(await c.restart(WIN, 'vs_1', OFFER)).toEqual({ ok: false, code: 'renegotiate_unsupported' });
    expect(host.calls[1].input).toMatchObject({ method: 'PUT', path: '/api/v1/mobile/voice/session/vs_1/offer' });
    expectCleanLogs(log);
  });

  it('only for the owner\'s live session', async () => {
    const { c } = caller({ supportsPut: true });
    await c.start(WIN, MACHINE, OFFER);
    expect(await c.restart(WIN + 1, 'vs_1', OFFER)).toEqual({ ok: false, code: 'session_gone' });
  });
});

describe('the host\'s events', () => {
  it('go only to the owning window, for its own session from its own computer', async () => {
    const { c } = caller();
    const heard = vi.fn();
    c.onEvent(heard);
    await c.start(WIN, MACHINE, OFFER);
    expect(c.receive(MACHINE, 'voice.transcript', { sessionId: 'vs_1', speaker: 'voice', delta: 'Hi' })).toBe(true);
    expect(c.receive('laptop', 'voice.mode', { sessionId: 'vs_1', mode: 'standby' })).toBe(true);
    expect(c.receive(MACHINE, 'voice.mode', { sessionId: 'vs_9', mode: 'standby' })).toBe(true);
    expect(c.receive(MACHINE, 'voice.mode', { sessionId: 'vs_1', mode: 'loud' })).toBe(true);
    expect(c.receive(MACHINE, 'voice.attention', { type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'agent_1' })).toBe(true);
    expect(heard.mock.calls).toEqual([
      [WIN, MACHINE, { type: 'voice.transcript', sessionId: 'vs_1', speaker: 'voice', delta: 'Hi' }],
      [WIN, MACHINE, { type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'agent_1' }],
    ]);
  });

  it('an end forgets the session; other frames aren\'t voice', async () => {
    const { c } = caller();
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.ended', { sessionId: 'vs_1', reason: 'hangup' });
    expect(c._sessionCount()).toBe(0);
    expect(c.receive(MACHINE, 'snapshot', {})).toBe(false);
  });

  it('what was said is never logged', async () => {
    const { c, log } = caller();
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.transcript', { sessionId: 'vs_1', speaker: 'person', delta: `my key is ${KEY}` });
    c.receive(MACHINE, 'voice.ended', { sessionId: 'vs_1', reason: 'provider_error' });
    expectCleanLogs(log);
    expect(JSON.stringify(log.mock.calls)).not.toContain('my key is');
  });
});

describe('the host\'s voice availability', () => {
  const AVAILABILITY = {
    dispatcherId: 'disp', voice: { enabled: false, provider: 'GPT-Live', providerAvailable: false, allowPairedCalls: true, disclosureVersion: VOICE_DISCLOSURE_VERSION, reasons: ['key_missing', 'made_up'] },
  };

  it('is read fresh from the catalog each time, keeping only known reasons', async () => {
    const host = fakeHost({ GET: { status: 200, body: { providers: [{ id: 'gpt-live', secret: KEY }], availability: AVAILABILITY } } });
    const { c, log } = caller({}, host);
    const first = await c.availability('MacMini');
    expect(first).toEqual({ ok: true, availability: { ...AVAILABILITY, voice: { ...AVAILABILITY.voice, reasons: ['key_missing'] } } });
    await c.availability(MACHINE);
    expect(host.calls.map((x) => [x.machine, x.input.method, x.input.path])).toEqual([
      [MACHINE, 'GET', '/api/v1/mobile/voice/catalog'], [MACHINE, 'GET', '/api/v1/mobile/voice/catalog'],
    ]);
    expectCleanLogs(log);
  });

  it('an unpaired or offline host, or voice off here, isn\'t asked', async () => {
    for (const [overrides, code] of [[{ peerState: () => 'unpaired' as const }, 'not_paired'], [{ peerState: () => 'offline' as const }, 'unreachable'], [{ isVoiceEnabled: () => false }, 'off']] as const) {
      const { c, host } = caller(overrides);
      expect(await c.availability(MACHINE)).toEqual({ ok: false, code });
      expect(host.request).not.toHaveBeenCalled();
    }
  });

  it('a refusal or an answer without the block says nothing about why', async () => {
    const { c } = caller({}, fakeHost({ GET: { status: 401, body: { code: 'not_paired', message: 'x' } } }));
    expect(await c.availability(MACHINE)).toEqual({ ok: false, code: 'not_paired' });
    const { c: c2 } = caller({}, fakeHost({ GET: { status: 200, body: { dispatcherId: 'd', voice: AVAILABILITY.voice } } }));
    expect(await c2.availability(MACHINE)).toEqual({ ok: false, code: 'bad_answer' });
  });
});

describe('the heartbeat', () => {
  const sid = (n: number) => `vb_${String(n).padStart(32, '0')}`;
  function beating(overrides: Partial<RemoteVoiceDeps> = {}) {
    let n = 0;
    const host = fakeHost();
    host.request.mockImplementation(async (machine: string, input: RemoteVoiceRequest) => {
      host.calls.push({ machine, input });
      const body = input.method === 'POST' ? { sessionId: sid(++n), answerSdp: ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' } : { ended: true };
      return { status: 200, body: Buffer.from(JSON.stringify(body)) };
    });
    const frames: Array<{ machine: string; frame: unknown }> = [];
    const sendFrame = vi.fn((machine: string, frame: unknown) => { frames.push({ machine, frame }); });
    const made = caller({ sendFrame, ...overrides }, host);
    return { ...made, frames, sendFrame };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('beats at the answer and every 15 s, with exactly type, sessionId and seq from 1', async () => {
    const { c, frames } = beating();
    await c.start(WIN, 'MacMini', OFFER);
    expect(frames).toEqual([{ machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: sid(1), seq: 1 } }]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(frames.map((f) => (f.frame as { seq: number }).seq)).toEqual([1, 2, 3, 4]);
    for (const { frame } of frames) expect(Object.keys(frame as object).sort()).toEqual(['seq', 'sessionId', 'type']);
  });

  it('carries no SDP, IP, key, token or speech', async () => {
    const { c, frames } = beating();
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.transcript', { sessionId: sid(1), speaker: 'person', delta: `secret words ${KEY}` });
    await vi.advanceTimersByTimeAsync(45_000);
    const text = JSON.stringify(frames);
    for (const leak of ['v=0', 'ice-pwd', 'OFFERSECRETPWD', 'ANSWERSECRETPWD', '192.168.1.20', '10.0.0.9', KEY, TOKEN, 'secret words']) expect(text).not.toContain(leak);
  });

  it('stops on hang-up', async () => {
    const { c, frames } = beating();
    await c.start(WIN, MACHINE, OFFER);
    await c.stop(WIN, sid(1));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(frames).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops when the window goes away', async () => {
    const { c, frames } = beating();
    await c.start(WIN, MACHINE, OFFER);
    await c.ownerGone(WIN);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(frames).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops when the host ends the call', async () => {
    const { c, frames } = beating();
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.ended', { sessionId: sid(1), reason: 'hangup' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(frames).toHaveLength(1);
  });

  it('a resume stops the old beat and starts the new session again at seq 1', async () => {
    const { c, frames } = beating();
    await c.start(WIN, MACHINE, OFFER);
    await vi.advanceTimersByTimeAsync(15_000);
    await c.start(WIN, MACHINE, OFFER, sid(1));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(frames.map((f) => f.frame)).toEqual([
      { type: 'voice.heartbeat', sessionId: sid(1), seq: 1 },
      { type: 'voice.heartbeat', sessionId: sid(1), seq: 2 },
      { type: 'voice.heartbeat', sessionId: sid(2), seq: 1 },
      { type: 'voice.heartbeat', sessionId: sid(2), seq: 2 },
    ]);
  });

  it('a send that throws doesn\'t stop the next beat or the call', async () => {
    const sendFrame = vi.fn(() => { throw new Error('socket'); });
    const { c } = beating({ sendFrame });
    expect((await c.start(WIN, MACHINE, OFFER)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendFrame).toHaveBeenCalledTimes(2);
  });

  it('a refused start never beats', async () => {
    const sendFrame = vi.fn();
    const { c } = caller({ sendFrame }, fakeHost({ POST: { status: 409, body: { code: 'busy', message: 'x' } } }));
    await c.start(WIN, MACHINE, OFFER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendFrame).not.toHaveBeenCalled();
  });

  it('forwards voice.ending to the owning window and sends one immediate drained beat with the next seq', async () => {
    const { c, frames } = beating();
    const heard = vi.fn();
    c.onEvent(heard);
    await c.start(WIN, MACHINE, OFFER);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(frames).toEqual([
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: sid(1), seq: 1 } },
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: sid(1), seq: 2 } },
    ]);

    expect(c.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: sid(1) })).toBe(true);
    expect(heard).toHaveBeenCalledWith(WIN, MACHINE, { type: 'voice.ending', sessionId: sid(1) });

    c.playbackDrained(WIN, sid(1));
    c.playbackDrained(WIN, sid(1)); // at most once per session
    expect(frames).toEqual([
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: sid(1), seq: 1 } },
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: sid(1), seq: 2 } },
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: sid(1), seq: 3, playbackDrained: true } },
    ]);

    // Later periodic beats leave playbackDrained out and keep advancing seq.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(frames[3]).toEqual({ machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: sid(1), seq: 4 } });
    expect(Object.keys(frames[3].frame as object).sort()).toEqual(['seq', 'sessionId', 'type']);
  });

  it('ignores playbackDrained before voice.ending, from another window, for a stale sessionId, after stop/DELETE, after voice.ended, or when transport dropped', async () => {
    let peer: 'connected' | 'offline' | 'unpaired' = 'connected';
    const { c, frames } = beating({ peerState: () => peer });
    await c.start(WIN, MACHINE, OFFER);
    expect(frames).toHaveLength(1);

    // Before voice.ending: ignored.
    c.playbackDrained(WIN, sid(1));
    expect(frames).toHaveLength(1);

    // Stale sessionId on voice.ending: ignored.
    c.receive(MACHINE, 'voice.ending', { sessionId: sid(99) });
    c.playbackDrained(WIN, sid(99));
    expect(frames).toHaveLength(1);

    // Now real voice.ending arrives.
    c.receive(MACHINE, 'voice.ending', { sessionId: sid(1) });

    // Non-owning window: ignored.
    c.playbackDrained(WIN + 1, sid(1));
    expect(frames).toHaveLength(1);

    // Transport dropped (offline or unpaired): ignored.
    peer = 'offline';
    c.playbackDrained(WIN, sid(1));
    peer = 'unpaired';
    c.playbackDrained(WIN, sid(1));
    expect(frames).toHaveLength(1);

    // After DELETE / stop: ignored even if transport comes back.
    peer = 'connected';
    await c.stop(WIN, sid(1));
    c.playbackDrained(WIN, sid(1));
    expect(frames).toHaveLength(1);

    // After voice.ended: ignored.
    await c.start(WIN, MACHINE, OFFER);
    expect(frames).toHaveLength(2);
    c.receive(MACHINE, 'voice.ending', { sessionId: sid(2) });
    c.receive(MACHINE, 'voice.ended', { sessionId: sid(2), reason: 'hangup' });
    c.playbackDrained(WIN, sid(2));
    expect(frames).toHaveLength(2);
  });

  it('refuses to resume a session once voice.ending has arrived', async () => {
    const { c, host } = beating();
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.ending', { sessionId: sid(1) });
    const before = host.calls.length;
    expect(await c.start(WIN, MACHINE, OFFER, sid(1))).toEqual({ ok: false, code: 'resume_refused' });
    expect(host.calls.length).toBe(before);
  });
});

describe('a group call leg (#5189, voice-group-v1 §4)', () => {
  it('adds the group field and the provider_reason capability to the start, and nothing else', async () => {
    const { c, host, log } = caller();
    const result = await c.start(-1, MACHINE, OFFER, undefined, { version: 1, callId: 'call-1', catchUp: 'Person: hi' });
    expect(result.ok).toBe(true);
    expect(JSON.parse(host.calls[0].input.body!)).toEqual({
      offerSdp: OFFER, clientSessionId: 'client_1', disclosureVersion: VOICE_DISCLOSURE_VERSION,
      capabilities: ['provider_reason'], group: { version: 1, callId: 'call-1', catchUp: 'Person: hi' },
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('Person: hi');
    expectCleanLogs(log);
  });

  it('reads the host\'s group_calls_off refusal as its own code', async () => {
    const host = fakeHost({ POST: { status: 409, body: { code: 'group_calls_off', message: 'x' } } });
    const { c } = caller({}, host);
    expect(await c.start(-1, MACHINE, OFFER, undefined, { version: 1, callId: 'c' })).toEqual({ ok: false, code: 'group_calls_off' });
  });

  it('asks the catalog for the group block, and reads it; a host without one has no group', async () => {
    const availability = { dispatcherId: 'd1', voice: { enabled: true, provider: 'GPT-Live', providerAvailable: true, allowPairedCalls: true, disclosureVersion: VOICE_DISCLOSURE_VERSION, reasons: [] } };
    const groupBlock = {
      version: 1, enabled: false, reasons: ['group_calls_off', 'made_up'], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live',
      audioRecipient: 'OpenAI', voice: 'v1', voiceLabel: 'Voice 1', activePerMin: 0.1, requiresDataChannel: false, extra: 'dropped',
    };
    const host = fakeHost({ GET: { status: 200, body: { providers: [], availability: { ...availability, group: groupBlock } } } });
    const { c } = caller({}, host);
    const read = await c.availability(MACHINE, ['provider_reason', 'group_call']);
    expect(host.calls[0].input.path).toBe('/api/v1/mobile/voice/catalog?capabilities=provider_reason,group_call');
    expect(read).toMatchObject({ ok: true, group: { enabled: false, reasons: ['group_calls_off'], label: 'Nova' } });
    expect((read as unknown as { group: Record<string, unknown> }).group.extra).toBeUndefined();
    const old = fakeHost({ GET: { status: 200, body: { providers: [], availability } } });
    const plain = await caller({}, old).c.availability(MACHINE, ['group_call']);
    expect(plain.ok && 'group' in plain).toBe(false);
  });

  it('#5734: relay is read only behind the group_call capability; without it, a relay: true block gives no group and no relay', async () => {
    const availability = { dispatcherId: 'd1', voice: { enabled: true, provider: 'GPT-Live', providerAvailable: true, allowPairedCalls: true, disclosureVersion: VOICE_DISCLOSURE_VERSION, reasons: [] } };
    const groupBlock = {
      version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live',
      audioRecipient: 'OpenAI', voice: 'v1', voiceLabel: 'Voice 1', activePerMin: 0.1, requiresDataChannel: false, relay: true,
    };
    const body = { providers: [], availability: { ...availability, group: groupBlock } };
    const without = fakeHost({ GET: { status: 200, body } });
    const read = await caller({}, without).c.availability(MACHINE, ['provider_reason']);
    expect(without.calls[0].input.path).not.toContain('group_call');
    expect(read.ok).toBe(true);
    expect('group' in read).toBe(false);
    expect(JSON.stringify(read)).not.toContain('"relay"');
    const withCapability = fakeHost({ GET: { status: 200, body } });
    const grouped = await caller({}, withCapability).c.availability(MACHINE, ['group_call']);
    expect(grouped).toMatchObject({ ok: true, group: { relay: true } });
  });
});

describe('the group delegation verdict (#5189 ruling 6, 1d)', () => {
  it('POSTs exactly { delegationId, proceed } to the leg\'s host, for the owner\'s own live session only', async () => {
    const { c, host } = caller();
    await c.start(WIN, MACHINE, OFFER);
    await c.answerGroupDelegation(WIN, 'vs_1', 'call_1', false);
    await c.answerGroupDelegation(WIN + 1, 'vs_1', 'call_2', true);
    await c.answerGroupDelegation(WIN, 'vs_9', 'call_3', true);
    await c.answerGroupDelegation(WIN, 'vs_1', 'bad id', true);
    const posts = host.calls.filter((x) => x.input.path.endsWith('/group/delegation'));
    expect(posts).toEqual([{ machine: MACHINE, input: expect.objectContaining({
      method: 'POST', path: '/api/v1/mobile/voice/session/vs_1/group/delegation', body: JSON.stringify({ delegationId: 'call_1', proceed: false }),
    }) }]);
    expect(posts[0].input.timeoutMs).toBeLessThanOrEqual(3_000);
  });

  it('never throws: a refusal or a failed request is logged by status or kind only', async () => {
    const host = fakeHost({ 'POST /api/v1/mobile/voice/session/vs_1/group/delegation': new Error('boom secret') });
    const { c, log } = caller({}, host);
    await c.start(WIN, MACHINE, OFFER);
    await expect(c.answerGroupDelegation(WIN, 'vs_1', 'call_1', true)).resolves.toBeUndefined();
    expect(JSON.stringify(log.mock.calls)).not.toContain('boom secret');
    expectCleanLogs(log);
  });

  it('voice.group.delegation reaches the owner as an event; a bad one is dropped', async () => {
    const { c } = caller();
    const heard = vi.fn();
    c.onEvent(heard);
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.group.delegation', { sessionId: 'vs_1', delegationId: 'call_1', words: 'never kept' });
    c.receive(MACHINE, 'voice.group.delegation', { sessionId: 'vs_1', delegationId: 'a b' });
    expect(heard.mock.calls).toEqual([[WIN, MACHINE, { type: 'voice.group.delegation', sessionId: 'vs_1', delegationId: 'call_1' }]]);
  });
});

describe('#5640 phase 3: relaying a reply to a paired computer\'s leg', () => {
  const RELAY = { callId: 'g1', from: 'Atlas', text: 'the build is green' };
  const PATH = '/api/v1/mobile/voice/session/vs_1/group/relay';

  it('POSTs exactly { callId, from, text } for the owner\'s own live session, and reads applied', async () => {
    const host = fakeHost({ [`POST ${PATH}`]: { status: 200, body: { applied: true } } });
    const { c } = caller({}, host);
    await c.start(WIN, MACHINE, OFFER);
    await expect(c.relayToGroupLeg(WIN, 'vs_1', RELAY)).resolves.toBe(true);
    await expect(c.relayToGroupLeg(WIN + 1, 'vs_1', RELAY)).resolves.toBe(false);
    await expect(c.relayToGroupLeg(WIN, 'vs_9', RELAY)).resolves.toBe(false);
    const posts = host.calls.filter((x) => x.input.path.endsWith('/group/relay'));
    expect(posts).toEqual([{ machine: MACHINE, input: expect.objectContaining({ method: 'POST', path: PATH, body: JSON.stringify(RELAY) }) }]);
  });

  it.each([
    ['a refusal', { status: 409, body: { error: 'session_gone' } }],
    ['applied false', { status: 200, body: { applied: false } }],
    ['not JSON', { status: 200, body: 'nope' }],
    ['a failed request', new Error('boom the build is green')],
  ] as Array<[string, Reply]>)('%s is false, never a throw, and no words are logged', async (_label, reply) => {
    const host = fakeHost({ [`POST ${PATH}`]: reply });
    const { c, log } = caller({}, host);
    await c.start(WIN, MACHINE, OFFER);
    await expect(c.relayToGroupLeg(WIN, 'vs_1', RELAY)).resolves.toBe(false);
    expect(JSON.stringify(log.mock.calls)).not.toContain('the build is green');
    expectCleanLogs(log);
  });
});

describe('#5640 D2 hand-off (voice-group-v1 §21): the cue to a paired computer\'s leg, and its offers', () => {
  const CUE = { callId: 'g1', cueSeq: 1, from: 'Atlas' };
  const PATH = '/api/v1/mobile/voice/session/vs_1/group/cue';

  it('POSTs exactly { callId, cueSeq, from } for the owner\'s own live session, and reads applied', async () => {
    const host = fakeHost({ [`POST ${PATH}`]: { status: 200, body: { applied: true } } });
    const { c } = caller({}, host);
    await c.start(WIN, MACHINE, OFFER);
    await expect(c.cueGroupLeg(WIN, 'vs_1', CUE)).resolves.toBe(true);
    await expect(c.cueGroupLeg(WIN + 1, 'vs_1', CUE)).resolves.toBe(false);
    await expect(c.cueGroupLeg(WIN, 'vs_9', CUE)).resolves.toBe(false);
    const posts = host.calls.filter((x) => x.input.path.endsWith('/group/cue'));
    expect(posts).toEqual([{ machine: MACHINE, input: expect.objectContaining({ method: 'POST', path: PATH, body: JSON.stringify(CUE) }) }]);
  });

  it.each([
    ['a refusal', { status: 409, body: { error: 'session_gone' } }],
    ['applied false', { status: 200, body: { applied: false } }],
    ['not JSON', { status: 200, body: 'nope' }],
    ['a failed request', new Error('boom Atlas')],
  ] as Array<[string, Reply]>)('%s is false, never a throw, and no label is logged', async (_label, reply) => {
    const host = fakeHost({ [`POST ${PATH}`]: reply });
    const { c, log } = caller({}, host);
    await c.start(WIN, MACHINE, OFFER);
    await expect(c.cueGroupLeg(WIN, 'vs_1', CUE)).resolves.toBe(false);
    expect(JSON.stringify(log.mock.calls)).not.toContain('Atlas');
    expectCleanLogs(log);
  });

  it('voice.group.offer reaches the owner as an event; a bad one is dropped', async () => {
    const { c } = caller();
    const heard = vi.fn();
    c.onEvent(heard);
    await c.start(WIN, MACHINE, OFFER);
    c.receive(MACHINE, 'voice.group.offer', { sessionId: 'vs_1', delegationId: 'call_1', voiceAt: 12, words: 'never kept' });
    c.receive(MACHINE, 'voice.group.offer', { sessionId: 'vs_1', delegationId: 'call_1', voiceAt: -1 });
    expect(heard.mock.calls).toEqual([[WIN, MACHINE, { type: 'voice.group.offer', sessionId: 'vs_1', delegationId: 'call_1', voiceAt: 12 }]]);
  });
});
