import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./voice-credentials', () => ({ isVoiceEnabled: () => false, resolveVoiceKey: () => null }));

import {
  CallTranscriptRecorder,
  JOURNAL_EVERY_MS,
  _setVoiceCallLogDepsForTesting,
  setVoiceCallJournal,
  followCall,
  watchLiveTranscript,
  LIVE_TRANSCRIPT_EVERY_MS,
  onVoiceCallLog,
  redactCallLog,
  type VoiceCallLog,
} from './voice-call-log';
import type { VoiceEvent } from './backend';

const tick = () => new Promise((resolve) => setImmediate(resolve));

const FAKE_KEY = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefgh';

let got: VoiceCallLog[];
let off: () => void;

beforeEach(() => {
  got = [];
  off = onVoiceCallLog((log) => got.push(log));
  _setVoiceCallLogDepsForTesting({ enabled: () => true, now: () => new Date('2026-12-07T14:00:00Z') });
});
afterEach(() => {
  off();
  _setVoiceCallLogDepsForTesting(null);
});

describe('the recorder', () => {
  it('groups deltas into turns by speaker and starts a new turn when the person speaks again', () => {
    const recorder = new CallTranscriptRecorder('c');
    recorder.onEvent({ type: 'speech_started' });
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Hel' });
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'lo.' });
    recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: 'Hi.' });
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'One.' });
    recorder.onEvent({ type: 'speech_started' });
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Two.' });
    recorder.onEvent({ type: 'mode', mode: 'standby' });
    recorder.onEvent({ type: 'delegation', id: 'd1' });
    const log = recorder.end('idle')!;
    expect(log.turns.map((t) => `${t.speaker}:${t.text}`)).toEqual(['person:Hello.', 'voice:Hi.', 'person:One.', 'person:Two.']);
    expect(log).toMatchObject({ callId: 'c', startedAt: '2026-12-07T14:00:00.000Z', endedAt: '2026-12-07T14:00:00.000Z', endReason: 'idle' });
    expect(recorder.end('stopped')).toBeNull();
  });

  it('keeps text only: audio-like fields on events are dropped', () => {
    const recorder = new CallTranscriptRecorder('c');
    const audio = Buffer.from('AUDIO-BYTES');
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Hello.', audio } as unknown as VoiceEvent);
    recorder.onEvent({ type: 'audio', data: audio } as unknown as VoiceEvent);
    const log = recorder.end('stopped')!;
    expect(JSON.stringify(log)).not.toContain('AUDIO');
    for (const turn of log.turns) expect(Object.keys(turn).sort()).toEqual(['at', 'speaker', 'text']);
  });
});

describe('the recorder: order by when an utterance started (#5301)', () => {
  const lines = (log: { turns: { speaker: string; text: string }[] }) => log.turns.map((t) => `${t.speaker}:${t.text}`);
  function clock() {
    let t = 1_000;
    _setVoiceCallLogDepsForTesting({ enabled: () => true, now: () => new Date(t) });
    return (ms: number) => { t = ms; };
  }

  it('puts a late person transcript before the voice reply that began after the person started speaking', () => {
    const at = clock();
    const recorder = new CallTranscriptRecorder('c');
    recorder.onEvent({ type: 'speech_started', utterance: 'u1' });
    at(1_500);
    recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: 'Reply.' });
    at(1_552);
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Question.', utterance: 'u1' });
    expect(lines(recorder.end('stopped')!)).toEqual(['person:Question.', 'voice:Reply.']);
  });

  it('keeps one utterance whose deltas arrive after the reply in one turn', () => {
    const at = clock();
    const recorder = new CallTranscriptRecorder('c');
    recorder.onEvent({ type: 'speech_started', utterance: 'u1' });
    at(1_500);
    recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: 'Reply.' });
    at(1_552);
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Ques', utterance: 'u1' });
    at(1_600);
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'tion.', utterance: 'u1' });
    at(1_700);
    recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: ' More.' });
    expect(lines(recorder.end('stopped')!)).toEqual(['person:Question.', 'voice:Reply. More.']);
  });

  it('does not give a start that never had words to the next utterance', () => {
    const at = clock();
    at(500);
    const recorder = new CallTranscriptRecorder('c');
    recorder.onEvent({ type: 'speech_started', utterance: 'noise' });
    at(3_000);
    recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: 'Reply.' });
    at(5_000);
    recorder.onEvent({ type: 'speech_started', utterance: 'real' });
    at(5_100);
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Next question.', utterance: 'real' });
    expect(lines(recorder.end('stopped')!)).toEqual(['voice:Reply.', 'person:Next question.']);
  });

  it('leaves a sequential exchange as it arrived', () => {
    const at = clock();
    const recorder = new CallTranscriptRecorder('c');
    recorder.onEvent({ type: 'speech_started', utterance: 'a' });
    at(1_100);
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'One.', utterance: 'a' });
    at(1_200);
    recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: 'Two.' });
    at(5_000);
    recorder.onEvent({ type: 'speech_started', utterance: 'b' });
    at(5_100);
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Three.', utterance: 'b' });
    expect(lines(recorder.end('stopped')!)).toEqual(['person:One.', 'voice:Two.', 'person:Three.']);
  });
});

describe('followCall', () => {
  it('records unspoken updates even on a silent call, without attributing them to a speaker', async () => {
    const follow = followCall('unspoken');
    follow.setUnspokenUpdates(3);
    follow.onEnded('stopped');
    await tick();
    expect(got).toHaveLength(1);
    expect(redactCallLog(got[0])).toMatchObject({ turns: [], unspokenUpdates: 3 });
  });

  it('clears delivery metadata once the updates have been spoken', async () => {
    const follow = followCall('delivered');
    follow.setUnspokenUpdates(3);
    follow.onEvent({ type: 'transcript', speaker: 'voice', delta: 'The report.' });
    follow.setUnspokenUpdates(0);
    follow.onEnded('stopped');
    await tick();
    expect(got[0]).not.toHaveProperty('unspokenUpdates');
  });

  it('hands the listeners the call once, on a later tick, off the end path', async () => {
    const follow = followCall('voice_1');
    follow.onEvent({ type: 'transcript', speaker: 'person', delta: 'Is it green?' });
    follow.onEvent({ type: 'transcript', speaker: 'voice', delta: 'Noted.' });
    follow.onEnded('stopped');
    follow.onEnded('stopped');
    expect(got).toHaveLength(0);
    await tick();
    expect(got).toHaveLength(1);
    expect(got[0].turns.map((t) => t.speaker)).toEqual(['person', 'voice']);
    expect(got[0].endReason).toBe('stopped');
  });

  it('redactCallLog catches a key split across deltas and an Authorization header, and keeps only text fields', () => {
    const recorder = new CallTranscriptRecorder('voice_1');
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: `key ${FAKE_KEY.slice(0, 20)}` });
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: `${FAKE_KEY.slice(20)} and Authorization: Bearer abc123secretvalue456` });
    const text = JSON.stringify(redactCallLog(recorder.end('stopped')!));
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain('abc123secretvalue456');
  });

  it('hands on nothing while the flag is off, or when it went off during the call', async () => {
    _setVoiceCallLogDepsForTesting({ enabled: () => false });
    const offAtStart = followCall('voice_off');
    offAtStart.onEvent({ type: 'transcript', speaker: 'person', delta: 'hi' });
    offAtStart.onEnded('stopped');

    let on = true;
    _setVoiceCallLogDepsForTesting({ enabled: () => on });
    const offDuring = followCall('voice_off_during');
    offDuring.onEvent({ type: 'transcript', speaker: 'person', delta: 'hi' });
    on = false;
    offDuring.onEnded('turned_off');
    await tick();
    expect(got).toEqual([]);
  });

  it('hands on nothing for a call where nothing was said', () => {
    const follow = followCall('voice_silent');
    follow.onEnded('stopped');
    expect(got).toEqual([]);
  });

  it('a failing listener never reaches the caller', async () => {
    const offBad = onVoiceCallLog(() => { throw new Error('boom'); });
    const follow = followCall('voice_2');
    follow.onEvent({ type: 'transcript', speaker: 'person', delta: 'hi' });
    expect(() => follow.onEnded('stopped')).not.toThrow();
    await tick();
    expect(got).toHaveLength(1);
    offBad();
  });
});

describe('the journal of a live call', () => {
  it('saves the final words and end reason before handing the call to a sink, once', async () => {
    const saved: VoiceCallLog[] = [];
    const offJournal = setVoiceCallJournal({ save: (log) => saved.push(log), done: vi.fn() });
    try {
      const follow = followCall('c-final-journal');
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: 'First words.' });
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: ' Last words.' });
      expect(saved).toHaveLength(1);
      follow.onEnded('remote_closed');
      follow.onEnded('stopped');
      expect(saved).toHaveLength(2);
      expect(saved[1]).toMatchObject({ endReason: 'remote_closed', turns: [{ text: 'First words. Last words.' }] });
      expect(got).toHaveLength(0);
      await tick();
      expect(got).toEqual([saved[1]]);
    } finally {
      offJournal();
    }
  });

  it('saves the call so far at most every few seconds, and says done for a call with nothing said', () => {
    let now = new Date('2026-12-07T14:00:00Z');
    _setVoiceCallLogDepsForTesting({ enabled: () => true, now: () => now });
    const saved: VoiceCallLog[] = [];
    const done: string[] = [];
    const offJournal = setVoiceCallJournal({ save: (log) => saved.push(log), done: (id) => done.push(id) });
    try {
      const follow = followCall('c-live');
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: 'one' });
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: ' two' });
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ callId: 'c-live', endReason: 'in_progress' });
      now = new Date(now.getTime() + JOURNAL_EVERY_MS);
      follow.onEvent({ type: 'transcript', speaker: 'voice', delta: 'three' });
      expect(saved).toHaveLength(2);
      expect(saved[1].turns.map((t) => t.text)).toEqual(['one two', 'three']);
      // Snapshots are copies: later words don't change a saved one.
      expect(saved[0].turns.map((t) => t.text)).toEqual(['one']);

      const quiet = followCall('c-quiet');
      quiet.onEnded('stopped');
      expect(done).toEqual(['c-quiet']);
    } finally {
      offJournal();
    }
  });

  it('a failing journal never stops the call', async () => {
    const offJournal = setVoiceCallJournal({ save: () => { throw new Error('disk'); }, done: () => {} });
    try {
      const follow = followCall('c-fail');
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: 'hello' });
      follow.onEnded('stopped');
      await tick();
      expect(got).toHaveLength(1);
    } finally {
      offJournal();
    }
  });
});

describe('watching a live call (the call screen)', () => {
  const say = (follow: ReturnType<typeof followCall>, speaker: 'person' | 'voice', delta: string) => follow.onEvent({ type: 'transcript', speaker, delta });

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends the turns so far soon after they change, whole, and once more as the call ends', () => {
    const follow = followCall('voice_live');
    say(follow, 'voice', 'Hello.');
    const seen: string[][] = [];
    const stop = watchLiveTranscript('voice_live', (turns) => seen.push(turns.map((t) => `${t.seq} ${t.speaker}:${t.text}`)));
    vi.advanceTimersByTime(LIVE_TRANSCRIPT_EVERY_MS);
    expect(seen).toEqual([['0 voice:Hello.']]);
    say(follow, 'person', 'Is it ');
    say(follow, 'person', 'green?');
    expect(seen).toHaveLength(1);
    vi.advanceTimersByTime(LIVE_TRANSCRIPT_EVERY_MS);
    expect(seen[1]).toEqual(['0 voice:Hello.', '1 person:Is it green?']);
    say(follow, 'voice', 'It is.');
    follow.onEnded('stopped');
    expect(seen[2]).toEqual(['0 voice:Hello.', '1 person:Is it green?', '2 voice:It is.']);
    vi.advanceTimersByTime(LIVE_TRANSCRIPT_EVERY_MS * 4);
    expect(seen).toHaveLength(3);
    stop();
    expect(watchLiveTranscript('voice_live', () => { throw new Error('not live'); })).toBeTypeOf('function');
  });

  it('redacts what it sends and keeps only the latest turns, each by its own number', () => {
    const follow = followCall('voice_long');
    const watcher = vi.fn();
    watchLiveTranscript('voice_long', watcher);
    for (let i = 0; i < 50; i++) say(follow, i % 2 ? 'voice' : 'person', `turn ${i}. `);
    say(follow, 'person', `key ${FAKE_KEY.slice(0, 20)}`);
    say(follow, 'person', FAKE_KEY.slice(20));
    vi.advanceTimersByTime(LIVE_TRANSCRIPT_EVERY_MS);
    const turns = watcher.mock.calls[0][0] as Array<{ seq: number; text: string }>;
    expect(turns).toHaveLength(40);
    expect(JSON.stringify(turns)).not.toContain(FAKE_KEY.slice(20));
    expect(turns.map((t) => t.seq)).toEqual([...new Set(turns.map((t) => t.seq))].sort((a, b) => a - b));
    expect(turns.find((t) => t.seq === 49)?.text).toBe('turn 49. ');
    follow.onEnded('stopped');
  });

  it("a watcher that throws costs the call nothing, and a call with voice off can't be watched", async () => {
    const follow = followCall('voice_throws');
    watchLiveTranscript('voice_throws', () => { throw new Error('boom'); });
    say(follow, 'person', 'Still recorded.');
    expect(() => vi.advanceTimersByTime(LIVE_TRANSCRIPT_EVERY_MS)).not.toThrow();
    expect(() => follow.onEnded('stopped')).not.toThrow();
    _setVoiceCallLogDepsForTesting({ enabled: () => false });
    const off = followCall('voice_off');
    const watcher = vi.fn();
    watchLiveTranscript('voice_off', watcher);
    say(off, 'person', 'Not kept.');
    vi.advanceTimersByTime(LIVE_TRANSCRIPT_EVERY_MS);
    expect(watcher).not.toHaveBeenCalled();
  });
});
