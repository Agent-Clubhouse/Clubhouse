/**
 * Test this voice: a short session with the chosen voice, one at a time,
 * never during a call, ended by main within VOICE_SAMPLE_MAX_MS, nothing read
 * from it or kept, and an intro built from the Dispatcher's name and
 * personality.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const chosen = vi.hoisted(() => ({ voice: 'bright' }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./voice-backends', () => ({
  selectedVoiceBackend: () => { throw new Error('tests pass a backend'); },
  selectedVoice: () => chosen.voice,
}));
vi.mock('./voice-credentials', () => ({ isVoiceEnabled: () => true }));
vi.mock('./disclosure', () => ({ isVoiceDisclosureAccepted: () => true }));
// Nothing reaches the Dispatcher, its memory or the call log: any use of these fails the test.
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => { throw new Error('a voice test must not reach the Dispatcher'); } }));
vi.mock('./dispatcher-bridge', () => ({ VoiceDispatcherBridge: class { constructor() { throw new Error('a voice test must not open a bridge'); } } }));

import { VOICE_SAMPLE_MAX_MS } from '../../../shared/voice';
import { PERSONALITY_PRESET_TEXT, type DispatcherPersonality } from '../../../shared/dispatcher-personality';
import type { VoiceBackendSession, VoiceSessionSettings } from './backend';
import { FakeVoiceSession, fakeVoiceBackend } from './__tests__/fake-voice-backend';
import {
  _setVoiceSampleDepsForTesting, isVoiceSamplePlaying, playVoiceSample, sampleInstructions, sampleIntro, stopVoiceSample,
  type VoiceSampleSpeaker,
} from './voice-preview';

const OFFER = { transport: 'webrtc' as const, offerSdp: 'v=0\r\nsample-offer' };
const friendly: DispatcherPersonality = { preset: 'friendly', text: PERSONALITY_PRESET_TEXT.friendly };
let speaker: VoiceSampleSpeaker;

let timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
let sessions: FakeVoiceSession[];
let create: ReturnType<typeof vi.fn<(media: unknown, settings: VoiceSessionSettings) => Promise<VoiceBackendSession>>>;
const flags = { enabled: true, disclosure: true, call: false };

beforeEach(() => {
  timers = [];
  sessions = [];
  flags.enabled = true;
  flags.disclosure = true;
  flags.call = false;
  chosen.voice = 'bright';
  speaker = { name: 'Navi', personality: friendly };
  create = vi.fn(async () => { const s = new FakeVoiceSession(`test_${sessions.length + 1}`); vi.spyOn(s, 'onEvent'); sessions.push(s); return s; });
  _setVoiceSampleDepsForTesting({
    backend: () => fakeVoiceBackend(create),
    callActive: () => flags.call,
    enabled: () => flags.enabled,
    disclosureAccepted: () => flags.disclosure,
    speaker: () => speaker,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (h) => { if (h) (h as { cleared: boolean }).cleared = true; },
  });
});

afterEach(async () => {
  await stopVoiceSample();
  _setVoiceSampleDepsForTesting();
});

describe('the intro', () => {
  it('is said in the Dispatcher\'s configured name, and is the same every time for the same name and personality', () => {
    expect(sampleIntro(speaker)).toBe("Hey, I'm Navi! Happy to help with your agents and projects.");
    expect(sampleIntro({ name: 'Rosie', personality: friendly })).toBe("Hey, I'm Rosie! Happy to help with your agents and projects.");
    expect(sampleInstructions(speaker)).toBe(sampleInstructions({ name: 'Navi', personality: { ...friendly } }));
  });

  it('follows the personality: each preset has its own line, and the personality text sets the tone', () => {
    const lines = (['friendly', 'concise', 'detailed'] as const).map((preset) =>
      sampleIntro({ name: 'Navi', personality: { preset, text: PERSONALITY_PRESET_TEXT[preset] } }));
    expect(new Set(lines).size).toBe(3);
    for (const line of lines) expect(line).toMatch(/^(Hey|Hi), I'm Navi[.!]/);
    expect(sampleInstructions(speaker)).toContain(PERSONALITY_PRESET_TEXT.friendly);
    expect(sampleInstructions(speaker)).toContain(sampleIntro(speaker));
  });

  it('carries custom instructions as the tone, on one line and capped, with a plain intro', () => {
    const custom = { name: 'Rosie', personality: { preset: 'custom' as const, text: 'Talk like a pirate.\nNo emoji.' } };
    expect(sampleIntro(custom)).toBe("Hey, I'm Rosie. I'm here to help with your agents and projects.");
    expect(sampleInstructions(custom)).toContain('Talk like a pirate. No emoji.');
    const long = { name: 'Rosie', personality: { preset: 'custom' as const, text: 'x'.repeat(2_000) } };
    expect(sampleInstructions(long)).not.toContain('x'.repeat(601));
  });

  it('falls back to the default name when the configured one is blank', () => {
    expect(sampleIntro({ name: '  ', personality: friendly })).toMatch(/^Hey, I'm \S/);
  });
});

describe('Test this voice', () => {
  it('starts a session with the chosen voice and the intro, attached, and answers its media', async () => {
    const started = await playVoiceSample(OFFER);
    expect(started).toEqual({ sampleId: expect.stringMatching(/^sample_\d+$/), answerSdp: 'v=0\r\ntest-answer', maxMs: VOICE_SAMPLE_MAX_MS });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toEqual(OFFER);
    expect(create.mock.calls[0][1]).toEqual({ instructions: sampleInstructions(speaker), idleTimeoutS: 5, voice: 'bright' });
    expect(create.mock.calls[0][1].instructions).toContain("Hey, I'm Navi!");
    expect(isVoiceSamplePlaying()).toBe(true);
  });

  it('reads the name and personality at click time, so a change shows in the next test', async () => {
    await playVoiceSample(OFFER);
    await stopVoiceSample();
    speaker = { name: 'Rosie', personality: { preset: 'concise', text: PERSONALITY_PRESET_TEXT.concise } };
    await playVoiceSample(OFFER);
    expect(create.mock.calls[1][1].instructions).toContain("Hi, I'm Rosie.");
  });

  it('is ended by main after at most 5 seconds, whatever the renderer does', async () => {
    const onEnded = vi.fn();
    await playVoiceSample(OFFER, onEnded);
    expect(timers.map((t) => t.ms)).toEqual([VOICE_SAMPLE_MAX_MS]);
    expect(VOICE_SAMPLE_MAX_MS).toBeLessThanOrEqual(5_000);
    timers[0].fn();
    await vi.waitFor(() => expect(sessions[0].closeCalls).toBe(1));
    expect(isVoiceSamplePlaying()).toBe(false);
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('plays one at a time: a second click while one plays is refused, and nothing more is created', async () => {
    const first = playVoiceSample(OFFER);
    await expect(playVoiceSample(OFFER)).rejects.toMatchObject({ code: 'busy' });
    await first;
    await expect(playVoiceSample(OFFER)).rejects.toMatchObject({ code: 'busy' });
    expect(create).toHaveBeenCalledTimes(1);
    await stopVoiceSample();
    await playVoiceSample(OFFER);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['voice is off', () => { flags.enabled = false; }, 'off'],
    ['the disclosure is not accepted', () => { flags.disclosure = false; }, 'disclosure'],
    ['a call is on', () => { flags.call = true; }, 'call_active'],
  ])('is refused when %s, before any session', async (_name, set, code) => {
    set();
    await expect(playVoiceSample(OFFER)).rejects.toMatchObject({ code });
    expect(create).not.toHaveBeenCalled();
    expect(isVoiceSamplePlaying()).toBe(false);
  });

  it('reads nothing from the session: no transcript is kept', async () => {
    await playVoiceSample(OFFER);
    expect(sessions[0].onEvent).not.toHaveBeenCalled();
  });

  it('stops early by its id only, and ends when the backend ends it', async () => {
    const started = await playVoiceSample(OFFER);
    await stopVoiceSample('sample_other');
    expect(isVoiceSamplePlaying()).toBe(true);
    sessions[0].end('connection_lost');
    await vi.waitFor(() => expect(isVoiceSamplePlaying()).toBe(false));
    expect(timers[0].cleared).toBe(true);
    await playVoiceSample(OFFER);
    await stopVoiceSample(started.sampleId);
    expect(isVoiceSamplePlaying()).toBe(true);
  });

  it('a failed create or attach leaves nothing playing and closes what was made', async () => {
    create.mockRejectedValueOnce(new Error('create failed'));
    await expect(playVoiceSample(OFFER)).rejects.toThrow('create failed');
    expect(isVoiceSamplePlaying()).toBe(false);
    create.mockImplementationOnce(async () => {
      const s = new FakeVoiceSession('test_attach', 'v=0\r\nx', async () => { throw new Error('attach failed'); });
      sessions.push(s);
      return s;
    });
    await expect(playVoiceSample(OFFER)).rejects.toThrow('attach failed');
    expect(sessions.at(-1)?.closeCalls).toBe(1);
    expect(isVoiceSamplePlaying()).toBe(false);
  });
});
