/**
 * GPT-Live as a VoiceBackend: its protocol maps to neutral events and ends,
 * both kinds of answer go out as commentary on the delegation, and create
 * takes the media offer's SDP and nothing else.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const live = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./live-session', () => ({ createLiveSession: live.create }));

import { GPT_LIVE_DESCRIPTOR, VOICE_BACKEND_ENDS } from '../../../shared/voice';
import { LIVE_CLOSE_REASONS, type LiveCloseReason, type LiveServerEvent } from './live-protocol';
import type { LiveSessionClosed } from './live-session';
import type { VoiceBackendClosed, VoiceEvent } from './backend';
import { GptLiveVoiceSession, gptLiveBackend, voiceEndOf, voiceEventOf, type LiveSessionLike } from './gpt-live-backend';

class FakeLive implements LiveSessionLike {
  readonly id = 'live_1';
  readonly answerSdp = 'v=0\r\nanswer';
  status: LiveSessionLike['status'] = 'attached';
  readonly appended: Array<[string, string]> = [];
  readonly attach = vi.fn(async () => undefined);
  readonly close = vi.fn(async (): Promise<LiveSessionClosed> => ({ reason: 'close_requested', seconds: 42 }));
  private readonly events = new Set<(e: LiveServerEvent) => void>();
  private readonly closes = new Set<(c: LiveSessionClosed) => void>();
  onEvent(l: (e: LiveServerEvent) => void) { this.events.add(l); return () => { this.events.delete(l); }; }
  onClosed(l: (c: LiveSessionClosed) => void) { this.closes.add(l); return () => { this.closes.delete(l); }; }
  appendCommentary(delegationId: string, content: string) { this.appended.push([delegationId, content]); return `c${this.appended.length}`; }
  appendInstructions() { return 'i1'; }
  emit(e: LiveServerEvent) { for (const l of this.events) l(e); }
  end(c: LiveSessionClosed) { this.status = 'closed'; for (const l of this.closes) l(c); }
}

beforeEach(() => { live.create.mockReset(); });

describe('GPT-Live events in neutral terms', () => {
  it.each<[string, LiveServerEvent, VoiceEvent | null]>([
    ['the person\'s words', { type: 'session.input_transcript.delta', delta: 'hi' }, { type: 'transcript', speaker: 'person', delta: 'hi' }],
    ['the voice\'s words', { type: 'session.output_transcript.delta', delta: 'hello' }, { type: 'transcript', speaker: 'voice', delta: 'hello' }],
    ['a delegation to the client', { type: 'session.delegation.created', delegationId: 'item_1', target: 'client' }, { type: 'delegation', id: 'item_1' }],
    ['a delegation to its own tools', { type: 'session.delegation.created', delegationId: 'item_2', target: 'responses' }, null],
    ['a delegation to anything else', { type: 'session.delegation.created', delegationId: 'item_3', target: 'other' }, null],
    ['standby', { type: 'session.paused' }, { type: 'mode', mode: 'standby' }],
    ['resuming', { type: 'session.resumed' }, { type: 'mode', mode: 'active' }],
    ['usage', { type: 'session.usage.updated', seconds: 12 }, { type: 'usage', seconds: 12 }],
    ['usage with no seconds', { type: 'session.usage.updated' }, null],
    ['an error with a code', { type: 'error', code: 'rate_limited', errorType: 'x' }, { type: 'error', code: 'rate_limited' }],
    ['an error without one', { type: 'error' }, { type: 'error' }],
    ['the session starting', { type: 'session.started', sessionId: 'live_1' }, null],
    ['the session updating', { type: 'session.updated' }, null],
    ['commentary accepted', { type: 'session.commentary.appended', clientEventId: 'c1' }, null],
    ['thinking accepted', { type: 'session.thinking.appended' }, null],
    ['the close event itself (onClosed carries it)', { type: 'session.closed', reason: 'expired' }, null],
    ['anything ignored', { type: 'ignored', name: 'session.output_audio.delta' }, null],
  ])('%s', (_name, event, expected) => {
    expect(voiceEventOf(event)).toEqual(expected);
  });
});

describe('GPT-Live ends in neutral terms', () => {
  it.each<[LiveCloseReason, (typeof VOICE_BACKEND_ENDS)[number]]>([
    ['close_requested', 'requested'],
    ['expired', 'expired'],
    ['content', 'provider_ended'],
    // The media leg went away gracefully: the person hears that voice lost its connection.
    ['remote_hangup', 'connection_lost'],
    ['connection_lost', 'connection_lost'],
    ['other', 'other'],
  ])('%s is %s', (reason, end) => {
    expect(voiceEndOf(reason)).toBe(end);
  });

  it('maps every documented reason to a neutral end', () => {
    for (const reason of [...LIVE_CLOSE_REASONS, 'other' as const]) expect(VOICE_BACKEND_ENDS).toContain(voiceEndOf(reason));
  });
});

describe('GptLiveVoiceSession', () => {
  it('passes on mapped events only, and stops when unsubscribed', () => {
    const fake = new FakeLive();
    const session = new GptLiveVoiceSession(fake);
    const seen: VoiceEvent[] = [];
    const off = session.onEvent((e) => seen.push(e));
    fake.emit({ type: 'session.input_transcript.delta', delta: 'status?' });
    fake.emit({ type: 'session.delegation.created', delegationId: 'item_9', target: 'responses' });
    fake.emit({ type: 'session.delegation.created', delegationId: 'item_1', target: 'client' });
    off();
    fake.emit({ type: 'session.paused' });
    expect(seen).toEqual([{ type: 'speech_started' }, { type: 'transcript', speaker: 'person', delta: 'status?' }, { type: 'delegation', id: 'item_1' }]);
  });

  it('says the person started speaking once per utterance, before its words', () => {
    const fake = new FakeLive();
    const seen: VoiceEvent[] = [];
    new GptLiveVoiceSession(fake).onEvent((e) => seen.push(e));
    const heard = (delta: string) => fake.emit({ type: 'session.input_transcript.delta', delta });
    heard('what is ');
    heard('running');
    fake.emit({ type: 'session.delegation.created', delegationId: 'item_1', target: 'client' });
    heard('and ');
    fake.emit({ type: 'session.output_transcript.delta', delta: 'Checking.' });
    // Talking over the voice: a new start.
    heard('wait');
    heard(' stop');
    fake.emit({ type: 'session.paused' });
    // Speech wakes it from standby: that is the start; the words that follow are not another.
    fake.emit({ type: 'session.resumed' });
    heard('hello');
    expect(seen.map((e) => (e.type === 'transcript' ? `${e.speaker}:${e.delta}` : e.type === 'mode' ? `mode:${e.mode}` : e.type))).toEqual([
      'speech_started', 'person:what is ', 'person:running', 'delegation',
      'speech_started', 'person:and ', 'voice:Checking.',
      'speech_started', 'person:wait', 'person: stop', 'mode:standby',
      'speech_started', 'mode:active', 'person:hello',
    ]);
  });

  it('tracks speech for each listener on its own', () => {
    const fake = new FakeLive();
    const session = new GptLiveVoiceSession(fake);
    const first: VoiceEvent[] = [];
    session.onEvent((e) => first.push(e));
    fake.emit({ type: 'session.input_transcript.delta', delta: 'hi' });
    const second: VoiceEvent[] = [];
    session.onEvent((e) => second.push(e));
    fake.emit({ type: 'session.input_transcript.delta', delta: ' there' });
    expect(first.filter((e) => e.type === 'speech_started')).toHaveLength(1);
    expect(second[0]).toEqual({ type: 'speech_started' });
  });

  it('has no cancelSpeech: GPT-Live stops speech only at the client', () => {
    expect((new GptLiveVoiceSession(new FakeLive()) as { cancelSpeech?: unknown }).cancelSpeech).toBeUndefined();
    expect(GPT_LIVE_DESCRIPTOR.supportsCancelSpeech).toBe(false);
  });

  it('speaks interim and final answers alike, as commentary on the delegation', () => {
    const fake = new FakeLive();
    const session = new GptLiveVoiceSession(fake);
    session.answer('item_1', 'Checking.', 'interim');
    session.answer('item_1', 'Done.', 'final');
    expect(fake.appended).toEqual([['item_1', 'Checking.'], ['item_1', 'Done.']]);
  });

  it('passes on a failure to speak, so the bridge can log it', () => {
    const fake = new FakeLive();
    fake.appendCommentary = () => { throw new Error('not attached'); };
    expect(() => new GptLiveVoiceSession(fake).answer('item_1', 'x', 'final')).toThrow('not attached');
  });

  it('reports its end and its close in neutral terms, with the billed seconds', async () => {
    const fake = new FakeLive();
    const session = new GptLiveVoiceSession(fake);
    const ends: VoiceBackendClosed[] = [];
    session.onClosed((c) => ends.push(c));
    expect(session.isClosed).toBe(false);
    fake.end({ reason: 'content', seconds: 9 });
    expect(ends).toEqual([{ reason: 'provider_ended', seconds: 9 }]);
    expect(session.isClosed).toBe(true);
    expect(await session.close()).toEqual({ reason: 'requested', seconds: 42 });
  });

  it('gives the id and SDP answer of the Live session, and attaches it', async () => {
    const fake = new FakeLive();
    const session = new GptLiveVoiceSession(fake);
    expect([session.id, session.answerSdp]).toEqual(['live_1', 'v=0\r\nanswer']);
    await session.attach();
    expect(fake.attach).toHaveBeenCalledTimes(1);
  });
});

describe('gptLiveBackend', () => {
  const SETTINGS = { instructions: 'be brief', idleTimeoutS: 60 };

  it('describes itself with the GPT-Live descriptor', () => {
    expect(gptLiveBackend.info).toBe(GPT_LIVE_DESCRIPTOR);
  });

  it('creates a Live session from the offer SDP and the settings, nothing else', async () => {
    live.create.mockResolvedValue(new FakeLive());
    const session = await gptLiveBackend.create({ transport: 'webrtc', offerSdp: 'v=0\r\noffer' }, SETTINGS);
    // With no voice chosen, the default goes in, fixed for the session.
    expect(live.create.mock.calls).toEqual([['v=0\r\noffer', { instructions: 'be brief', idleTimeoutS: 60, voice: 'marin' }]]);
    expect(session).toBeInstanceOf(GptLiveVoiceSession);
  });

  it('creates the session with the chosen voice', async () => {
    live.create.mockResolvedValue(new FakeLive());
    await gptLiveBackend.create({ transport: 'webrtc', offerSdp: 'v=0\r\noffer' }, { ...SETTINGS, voice: 'cedar' });
    expect(live.create.mock.calls[0][1]).toEqual({ instructions: 'be brief', idleTimeoutS: 60, voice: 'cedar' });
  });

  it('falls back to marin for a voice GPT-Live does not offer', async () => {
    live.create.mockResolvedValue(new FakeLive());
    await gptLiveBackend.create({ transport: 'webrtc', offerSdp: 'v=0\r\noffer' }, { ...SETTINGS, voice: 'retired-voice' });
    expect(live.create.mock.calls[0][1]).toMatchObject({ voice: 'marin' });
  });

  it.each([
    ['a bare string', 'v=0\r\noffer'],
    ['an extra field', { transport: 'webrtc', offerSdp: 'v=0\r\noffer', baseUrl: 'http://evil' }],
    ['another transport', { transport: 'websocket', offerSdp: 'v=0\r\noffer' }],
    ['nothing', undefined],
  ])('hands %s on as no offer, which the Live session refuses', async (_name, media) => {
    live.create.mockRejectedValue(new Error('bad offer'));
    await expect(gptLiveBackend.create(media as never, SETTINGS)).rejects.toThrow('bad offer');
    expect(live.create.mock.calls[0][0]).toBeNull();
  });
});
