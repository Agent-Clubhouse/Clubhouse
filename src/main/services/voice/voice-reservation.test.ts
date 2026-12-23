/** Real call/sample services share admission and serialize their usage meters. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./voice-backends', () => ({ selectedVoice: () => 'bright', selectedVoiceBackend: () => { throw new Error('test backend required'); }, disclosureContextForBackend: (info: { id: string }) => ({ provider: info.id }) }));
vi.mock('./voice-credentials', () => ({ isVoiceEnabled: () => true, isVoiceAzureEnabled: () => false }));
vi.mock('./disclosure', () => ({ isVoiceDisclosureAccepted: () => true, sameVoiceDisclosureContext: () => true }));
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => ({ available: () => true, displayName: () => 'Test', sendCallContextRequest: () => ({ sent: Promise.resolve({ kind: 'unavailable' }), cancel() {} }) }) }));
vi.mock('./dispatcher-bridge', () => ({ VoiceDispatcherBridge: class { async stop() {} } }));

import { _setVoiceSampleDepsForTesting, playVoiceSample, stopVoiceSample } from './voice-preview';
import { _setVoiceBackendForTesting, _setVoiceUsageDepsForTesting, isVoiceSessionActive, startVoiceSession, stopVoiceSession } from './voice-session-service';
import { FAKE_OPENING_PROMPT_VOICE_INFO, FakeVoiceSession, fakeVoiceBackend } from './__tests__/fake-voice-backend';
import type { VoiceDayUsage, VoiceUsageDeps } from './usage';

const OFFER = { transport: 'webrtc' as const, offerSdp: 'v=0\r\ntest' };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

let at: number;
let saved: VoiceDayUsage;
let sample: FakeVoiceSession;
let call: FakeVoiceSession;
let sampleCreate: ReturnType<typeof vi.fn<() => Promise<FakeVoiceSession>>>;
let callCreate: ReturnType<typeof vi.fn<() => Promise<FakeVoiceSession>>>;

beforeEach(() => {
  at = 1_000_000;
  saved = { day: '', activeSeconds: 0, standbySeconds: 0 };
  sample = new FakeVoiceSession('sample');
  call = new FakeVoiceSession('call');
  sampleCreate = vi.fn(async () => sample);
  callCreate = vi.fn(async () => call);
  const usage: VoiceUsageDeps = {
    elapsed: () => at, now: () => at, setTimer: () => null, clearTimer() {},
    store: { get: () => saved, save: (value) => { saved = { ...value }; } },
  };
  _setVoiceSampleDepsForTesting({
    backend: () => fakeVoiceBackend(sampleCreate, FAKE_OPENING_PROMPT_VOICE_INFO),
    speaker: () => ({ name: 'Test', personality: { preset: 'friendly', text: '' } }),
    now: () => at, usage, setTimer: () => null, clearTimer() {},
  });
  _setVoiceBackendForTesting(fakeVoiceBackend(callCreate));
  _setVoiceUsageDepsForTesting(usage);
});

afterEach(async () => {
  await stopVoiceSample();
  await stopVoiceSession();
  _setVoiceSampleDepsForTesting();
  _setVoiceBackendForTesting();
  _setVoiceUsageDepsForTesting({});
});

describe('shared call/sample reservation', () => {
  it('refuses a sample while call create is pending, and preserves both sessions\' usage', async () => {
    const entered = deferred();
    const gate = deferred();
    callCreate.mockImplementation(async () => { entered.resolve(); await gate.promise; return call; });
    const starting = startVoiceSession(OFFER);
    await entered.promise;
    expect(isVoiceSessionActive()).toBe(false);
    const attempt = await playVoiceSample(OFFER).catch((error: unknown) => error);
    gate.resolve();
    await starting;
    at += 2_000;
    await stopVoiceSession();
    // Drain even on the old implementation, so the regression fails without leaking work.
    await stopVoiceSample();
    expect(attempt).toMatchObject({ code: 'call_active' });
    expect(sampleCreate).not.toHaveBeenCalled();
    await playVoiceSample(OFFER);
    at += 2_000;
    await stopVoiceSample();
    expect(saved).toMatchObject({ activeSeconds: 4, standbySeconds: 0 });
  });

  it.each(['create', 'attach', 'close'] as const)('drains a sample\'s pending %s before creating a call', async (phase) => {
    const entered = deferred();
    const gate = deferred();
    if (phase === 'create') sampleCreate.mockImplementation(async () => { entered.resolve(); await gate.promise; return sample; });
    if (phase === 'attach') sample.attachImpl = async () => { entered.resolve(); await gate.promise; };
    const realClose = sample.close.bind(sample);
    if (phase === 'close') vi.spyOn(sample, 'close').mockImplementation(async () => { entered.resolve(); await gate.promise; return realClose(); });
    const playing = playVoiceSample(OFFER).catch((error: unknown) => error);
    let stopping: Promise<void> | undefined;
    if (phase === 'close') {
      await playing;
      at += 2_000;
      stopping = stopVoiceSample();
    }
    await entered.promise;
    if (phase === 'attach') at += 2_000;
    // A page can stop the sample before the call arrives. It still owns its drain.
    stopping ??= stopVoiceSample();
    const starting = startVoiceSession(OFFER);
    const attempt = await playVoiceSample(OFFER).catch((error: unknown) => error);
    const callsBeforeDrain = callCreate.mock.calls.length;
    gate.resolve();
    await Promise.all([playing, stopping, starting]);
    expect(callsBeforeDrain).toBe(0);
    expect(attempt).toMatchObject({ code: 'call_active' });
    expect(sample.isClosed).toBe(true);
    expect(sample.closeCalls).toBe(1);
    at += 2_000;
    await stopVoiceSession();
    expect(saved).toMatchObject({ activeSeconds: phase === 'create' ? 2 : 4, standbySeconds: 0 });
  });
});
