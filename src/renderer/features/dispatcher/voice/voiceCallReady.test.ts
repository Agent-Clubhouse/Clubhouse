/**
 * "Getting ready" (#5302): a live call is not ready until the voice has spoken
 * or a short fallback passes. The chime plays once, when it is on and the call
 * isn't muted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chime = vi.hoisted(() => ({ play: vi.fn(), enabled: true }));
vi.mock('./ready-chime', () => ({
  playReadyChime: chime.play,
  readyChimeEnabled: () => chime.enabled,
  setReadyChimeEnabled: (on: boolean) => { chime.enabled = on; },
}));

import { fakeDisclosurePrompt, fakeMain, FAKE_ANSWER } from './__tests__/voice-fakes';
import { READY_FALLBACK_MS, attachVoiceCall, resetVoiceCallStoreForTests, useVoiceCallStore, voiceCall } from './voiceCallStore';

const disclosure = { getPrompt: async () => fakeDisclosurePrompt(true), accept: async () => undefined };
const turns = (speaker: 'person' | 'voice', text: string) => [{ seq: 1, speaker, at: 1, text }];

async function live() {
  const main = fakeMain({ ok: true, sessionId: 'live_1', answerSdp: FAKE_ANSWER });
  attachVoiceCall(main.deps, disclosure);
  voiceCall.begin();
  await vi.advanceTimersByTimeAsync(50);
  expect(useVoiceCallStore.getState().call.phase).toBe('live');
  return main;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  chime.play.mockClear();
  chime.enabled = true;
  resetVoiceCallStoreForTests();
  vi.stubGlobal('RTCPeerConnection', undefined);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
});
afterEach(() => {
  resetVoiceCallStoreForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('getting ready', () => {
  it('is ready, with the chime once, when the voice first speaks', async () => {
    const main = await live();
    expect(useVoiceCallStore.getState().ready).toBe(false);
    main.words({ sessionId: 'live_1', turns: turns('person', 'Hello') });
    expect(useVoiceCallStore.getState().ready).toBe(false);
    main.words({ sessionId: 'live_1', turns: turns('voice', "Hey, what's going on?") });
    expect(useVoiceCallStore.getState().ready).toBe(true);
    main.words({ sessionId: 'live_1', turns: [...turns('voice', 'Again'), { seq: 2, speaker: 'voice', at: 2, text: 'More' }] });
    await vi.advanceTimersByTimeAsync(READY_FALLBACK_MS * 2);
    expect(chime.play).toHaveBeenCalledTimes(1);
  });

  it('is ready after the fallback when the voice says nothing, once', async () => {
    await live();
    await vi.advanceTimersByTimeAsync(READY_FALLBACK_MS - 100); // live() already let up to 50 ms pass
    expect(useVoiceCallStore.getState().ready).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(useVoiceCallStore.getState().ready).toBe(true);
    expect(chime.play).toHaveBeenCalledTimes(1);
  });

  it('makes no chime when it is turned off, and remembers the choice', async () => {
    const main = await live();
    voiceCall.setChime(false);
    expect(chime.enabled).toBe(false);
    main.words({ sessionId: 'live_1', turns: turns('voice', 'Hi') });
    expect(useVoiceCallStore.getState().ready).toBe(true);
    expect(chime.play).not.toHaveBeenCalled();
  });

  it('makes no chime while the call is muted', async () => {
    const main = await live();
    voiceCall.setMuted(true);
    main.words({ sessionId: 'live_1', turns: turns('voice', 'Hi') });
    expect(chime.play).not.toHaveBeenCalled();
  });

  it('starts over for the next call, and is not ready once the call ends', async () => {
    const main = await live();
    main.words({ sessionId: 'live_1', turns: turns('voice', 'Hi') });
    voiceCall.hangUp();
    await vi.advanceTimersByTimeAsync(50);
    expect(useVoiceCallStore.getState().ready).toBe(false);
    await vi.advanceTimersByTimeAsync(READY_FALLBACK_MS * 2);
    expect(chime.play).toHaveBeenCalledTimes(1);
  });
});
