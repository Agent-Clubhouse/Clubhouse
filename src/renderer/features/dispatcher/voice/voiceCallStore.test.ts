/**
 * Unit tests for `voiceCallStore`: app-level host ownership, provider-aware
 * disclosure gating, call lifecycle timestamps, screen & view-slot transitions,
 * ready/chime state, cross-call exclusion, and selectors.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceDisclosureBinding, VoiceDisclosurePrompt } from '../../../../shared/voice';
import { IDLE_CALL } from './voice-call';
import type { VoiceDisclosureStore } from './VoiceDisclosure';
import { FAKE_ANSWER, fakeDisclosurePrompt, fakeMain } from './__tests__/voice-fakes';
import {
  READY_FALLBACK_MS,
  attachVoiceCall,
  callScreenShowing,
  localCallOn,
  resetVoiceCallStoreForTests,
  setOtherVoiceCallActiveCheck,
  useVoiceAvailable,
  useVoiceCallStore,
  voiceCall,
} from './voiceCallStore';

const CHIME_STORAGE_KEY = 'clubhouse.voice.readyChime';

async function flushMicrotasks(ticks = 16): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function makeDisclosure(overrides: Partial<VoiceDisclosureStore> = {}): VoiceDisclosureStore {
  return {
    getPrompt: vi.fn(async () => fakeDisclosurePrompt(true)),
    accept: vi.fn(async (_binding: VoiceDisclosureBinding) => undefined),
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  resetVoiceCallStoreForTests();
  setOtherVoiceCallActiveCheck(() => false);
  localStorage.clear();
  vi.stubGlobal('AudioContext', undefined);
});

afterEach(() => {
  cleanup();
  resetVoiceCallStoreForTests();
  setOtherVoiceCallActiveCheck(() => false);
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('voiceCallStore initial state & selectors', () => {
  it('starts in a clean idle/unhosted state', () => {
    const s = useVoiceCallStore.getState();
    expect(s).toEqual({
      call: IDLE_CALL,
      screen: 'closed',
      since: 0,
      connectedAt: null,
      endedAt: null,
      asking: false,
      disclosurePrompt: null,
      disclosureError: null,
      flag: null,
      hosted: false,
      views: 0,
      focusPill: false,
      ready: false,
      chime: true,
    });
    expect(localCallOn(s)).toBe(false);
    expect(callScreenShowing(s)).toBe(false);
  });

  it('localCallOn is true while starting or live and false when idle', () => {
    const base = useVoiceCallStore.getState();
    expect(localCallOn({ ...base, call: { ...IDLE_CALL, phase: 'idle' } })).toBe(false);
    expect(localCallOn({ ...base, call: { ...IDLE_CALL, phase: 'starting' } })).toBe(true);
    expect(localCallOn({ ...base, call: { ...IDLE_CALL, phase: 'live' } })).toBe(true);
  });

  it('callScreenShowing requires at least one mounted view and screen shown or ended', () => {
    const base = useVoiceCallStore.getState();
    expect(callScreenShowing({ ...base, views: 0, screen: 'shown' })).toBe(false);
    expect(callScreenShowing({ ...base, views: 0, screen: 'ended' })).toBe(false);
    expect(callScreenShowing({ ...base, views: 1, screen: 'closed' })).toBe(false);
    expect(callScreenShowing({ ...base, views: 1, screen: 'hidden' })).toBe(false);
    expect(callScreenShowing({ ...base, views: 1, screen: 'shown' })).toBe(true);
    expect(callScreenShowing({ ...base, views: 2, screen: 'ended' })).toBe(true);
  });

  it('useVoiceAvailable is true only when both hosted and flag === true', () => {
    const { result } = renderHook(() => useVoiceAvailable());
    expect(result.current).toBe(false);

    act(() => { voiceCall.setFlag(true); });
    expect(result.current).toBe(false);

    let detach!: () => void;
    act(() => { detach = attachVoiceCall(fakeMain().deps, makeDisclosure()); });
    expect(result.current).toBe(true);

    act(() => { voiceCall.setFlag(false); });
    expect(result.current).toBe(false);

    act(() => { voiceCall.setFlag(null); });
    expect(result.current).toBe(false);

    act(() => { voiceCall.setFlag(true); });
    expect(result.current).toBe(true);

    act(() => { detach(); });
    expect(result.current).toBe(false);
  });
});

describe('attachVoiceCall host ownership & detachment', () => {
  it('marks hosted, hydrates chime from localStorage, and preserves flag/views/chime on detach', () => {
    localStorage.setItem(CHIME_STORAGE_KEY, 'off');
    voiceCall.setFlag(true);
    const unview = voiceCall.attachView();

    const detach = attachVoiceCall(fakeMain().deps, makeDisclosure());
    expect(useVoiceCallStore.getState()).toMatchObject({
      hosted: true,
      chime: false,
      flag: true,
      views: 1,
    });

    detach();
    expect(useVoiceCallStore.getState()).toMatchObject({
      hosted: false,
      chime: false,
      flag: true,
      views: 1,
      screen: 'closed',
      call: IDLE_CALL,
    });

    unview();
    expect(useVoiceCallStore.getState().views).toBe(0);
  });

  it('re-attaching disposes the prior owner, and a stale detach is ignored', async () => {
    const main1 = fakeMain({ ok: true, sessionId: 'live_1', answerSdp: FAKE_ANSWER });
    const main2 = fakeMain({ ok: true, sessionId: 'live_2', answerSdp: FAKE_ANSWER });

    const detach1 = attachVoiceCall(main1.deps, makeDisclosure());
    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().call.phase).toBe('live');

    // Re-attaching disposes the first call (stops session & mic) and installs main2.
    const detach2 = attachVoiceCall(main2.deps, makeDisclosure());
    expect(main1.stopSession).toHaveBeenCalledWith('live_1');
    expect(main1.tracks().every((t) => t.readyState === 'ended')).toBe(true);
    expect(useVoiceCallStore.getState()).toMatchObject({ hosted: true, screen: 'closed', call: IDLE_CALL });

    // Stale detach1 must not tear down main2.
    detach1();
    expect(useVoiceCallStore.getState().hosted).toBe(true);

    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().call.phase).toBe('live');
    expect(main2.startSession).toHaveBeenCalledTimes(1);

    detach2();
    expect(main2.stopSession).toHaveBeenCalledWith('live_2');
    expect(useVoiceCallStore.getState().hosted).toBe(false);
  });

  it('detaching during a live call ends it silently without showing the ended screen', async () => {
    const main = fakeMain();
    const detach = attachVoiceCall(main.deps, makeDisclosure());
    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().screen).toBe('shown');

    detach();
    expect(main.stopSession).toHaveBeenCalledWith('live_1');
    expect(useVoiceCallStore.getState().screen).toBe('closed');
    expect(useVoiceCallStore.getState().call.phase).toBe('idle');
  });
});

describe('voiceCall.begin, disclosure flow, and guards', () => {
  it('is a no-op when unhosted, when already in a local call, or when another call is active', async () => {
    // Unhosted: no-op
    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().call.phase).toBe('idle');

    const main = fakeMain();
    const disclosure = makeDisclosure();
    attachVoiceCall(main.deps, disclosure);

    // Other call active (e.g. remote voice call): blocked
    setOtherVoiceCallActiveCheck(() => true);
    voiceCall.begin();
    await flushMicrotasks();
    expect(disclosure.getPrompt).not.toHaveBeenCalled();
    expect(main.startSession).not.toHaveBeenCalled();

    // Clear external guard and start a local call
    setOtherVoiceCallActiveCheck(() => false);
    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().call.phase).toBe('live');

    // Second begin while already live: no-op
    voiceCall.begin();
    await flushMicrotasks();
    expect(disclosure.getPrompt).toHaveBeenCalledTimes(1);
    expect(main.startSession).toHaveBeenCalledTimes(1);
  });

  it('refuses when prompt.needsConfig is true or intendedHost is empty', async () => {
    const main = fakeMain();
    const basePrompt = fakeDisclosurePrompt(false);
    const getPrompt = vi.fn<() => Promise<VoiceDisclosurePrompt>>();
    attachVoiceCall(main.deps, makeDisclosure({ getPrompt }));

    getPrompt.mockResolvedValueOnce({ ...basePrompt, needsConfig: true });
    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState()).toMatchObject({
      asking: false,
      disclosurePrompt: null,
      disclosureError: 'Set your Azure resource endpoint in Dispatcher settings > Voice before starting voice.',
    });
    expect(main.startSession).not.toHaveBeenCalled();

    // Empty intendedHost triggers the same config error and clears/replaces prior error
    getPrompt.mockResolvedValueOnce({ ...basePrompt, accepted: true, intendedHost: '' });
    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState()).toMatchObject({
      asking: false,
      disclosurePrompt: null,
      disclosureError: 'Set your Azure resource endpoint in Dispatcher settings > Voice before starting voice.',
    });
    expect(main.startSession).not.toHaveBeenCalled();
  });

  it('refuses with a load error when getPrompt rejects and never opens a default modal', async () => {
    const main = fakeMain();
    const disclosure = makeDisclosure({
      getPrompt: vi.fn(async () => { throw new Error('ipc down'); }),
    });
    attachVoiceCall(main.deps, disclosure);

    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState()).toMatchObject({
      asking: false,
      disclosurePrompt: null,
      disclosureError: "Voice couldn't load the disclosure for this provider. Try again.",
    });
    expect(main.startSession).not.toHaveBeenCalled();
  });

  it('opens disclosure when unaccepted, supports cancelDisclosure, and starts on accept', async () => {
    const main = fakeMain();
    const prompt = fakeDisclosurePrompt(false);
    const disclosure = makeDisclosure({
      getPrompt: vi.fn(async () => prompt),
    });
    attachVoiceCall(main.deps, disclosure);

    // First attempt: opens disclosure, user cancels
    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState()).toMatchObject({
      asking: true,
      disclosurePrompt: prompt,
      disclosureError: null,
    });
    expect(main.startSession).not.toHaveBeenCalled();

    voiceCall.cancelDisclosure();
    expect(useVoiceCallStore.getState()).toMatchObject({
      asking: false,
      disclosurePrompt: null,
    });

    // accept() when no prompt is shown is a no-op
    voiceCall.accept();
    await flushMicrotasks();
    expect(disclosure.accept).not.toHaveBeenCalled();

    // Second attempt: opens disclosure, user accepts -> records binding and starts call
    voiceCall.begin();
    await flushMicrotasks();
    voiceCall.accept();
    expect(useVoiceCallStore.getState()).toMatchObject({ asking: false, disclosurePrompt: null });
    await flushMicrotasks();
    expect(disclosure.accept).toHaveBeenCalledWith(prompt);
    expect(main.startSession).toHaveBeenCalledTimes(1);
    expect(useVoiceCallStore.getState().call.phase).toBe('live');
  });

  it('reports disclosureError when disclosure.accept rejects and clears it on next begin', async () => {
    const main = fakeMain();
    const prompt = fakeDisclosurePrompt(false);
    const accept = vi.fn<VoiceDisclosureStore['accept']>().mockRejectedValueOnce(new Error('disk full'));
    const getPrompt = vi.fn(async () => prompt);
    attachVoiceCall(main.deps, { getPrompt, accept });

    voiceCall.begin();
    await flushMicrotasks();
    voiceCall.accept();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().disclosureError).toBe("Voice couldn't save your answer. Try again.");
    expect(main.startSession).not.toHaveBeenCalled();

    // Next begin clears prior disclosureError immediately
    getPrompt.mockResolvedValueOnce(fakeDisclosurePrompt(true));
    voiceCall.begin();
    expect(useVoiceCallStore.getState().disclosureError).toBeNull();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().call.phase).toBe('live');
  });

  it('ignores stale getPrompt and accept settlements if the host detached in flight', async () => {
    const main1 = fakeMain();
    const promptDef = deferred<VoiceDisclosurePrompt>();
    const detach1 = attachVoiceCall(main1.deps, makeDisclosure({ getPrompt: () => promptDef.promise }));

    voiceCall.begin();
    detach1();
    promptDef.resolve(fakeDisclosurePrompt(false));
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().asking).toBe(false);
    expect(main1.startSession).not.toHaveBeenCalled();

    // Stale getPrompt rejection is also ignored after detach
    const main2 = fakeMain();
    const rejectDef = deferred<VoiceDisclosurePrompt>();
    const detach2 = attachVoiceCall(main2.deps, makeDisclosure({ getPrompt: () => rejectDef.promise }));
    voiceCall.begin();
    detach2();
    rejectDef.reject(new Error('late error'));
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().disclosureError).toBeNull();

    // Stale accept resolution/rejection is ignored after detach
    const main3 = fakeMain();
    const acceptDef = deferred<void>();
    const detach3 = attachVoiceCall(main3.deps, makeDisclosure({
      getPrompt: async () => fakeDisclosurePrompt(false),
      accept: () => acceptDef.promise,
    }));
    voiceCall.begin();
    await flushMicrotasks();
    voiceCall.accept();
    detach3();
    acceptDef.resolve();
    await flushMicrotasks();
    expect(main3.startSession).not.toHaveBeenCalled();
  });
});

describe('call lifecycle timestamps, ending reasons, and screen/view controls', () => {
  it('records since, connectedAt, and endedAt from the injected clock across start -> live -> hangUp', async () => {
    let clock = 50_000;
    const main = fakeMain();
    const startGate = deferred<{ ok: true; sessionId: string; answerSdp: string }>();
    main.startSession.mockImplementationOnce(() => startGate.promise);

    attachVoiceCall(main.deps, makeDisclosure(), () => clock);
    voiceCall.begin();
    await flushMicrotasks();

    // Starting phase: since = clock - 1_000, screen = 'shown', connectedAt/endedAt = null
    expect(useVoiceCallStore.getState()).toMatchObject({
      since: 49_000,
      connectedAt: null,
      endedAt: null,
      screen: 'shown',
    });
    expect(useVoiceCallStore.getState().call.phase).toBe('starting');

    // Live phase: connectedAt = clock
    clock = 52_500;
    startGate.resolve({ ok: true, sessionId: 'live_clock', answerSdp: FAKE_ANSWER });
    await flushMicrotasks();
    expect(useVoiceCallStore.getState()).toMatchObject({
      connectedAt: 52_500,
      endedAt: null,
      screen: 'shown',
      ready: false,
    });
    expect(useVoiceCallStore.getState().call.phase).toBe('live');

    // Hang up by person: endedAt = clock, screen = 'closed' (not 'ended')
    clock = 60_000;
    voiceCall.hangUp();
    expect(useVoiceCallStore.getState()).toMatchObject({
      endedAt: 60_000,
      screen: 'closed',
      ready: false,
    });
    expect(main.stopSession).toHaveBeenCalledWith('live_clock');
  });

  it('transitions to screen=ended when turnedOff, dispatcherStopped, or main ends the session', async () => {
    const main = fakeMain();
    attachVoiceCall(main.deps, makeDisclosure());

    // turnedOff and dispatcherStopped are no-ops while idle
    voiceCall.turnedOff();
    voiceCall.dispatcherStopped();
    expect(main.stopSession).not.toHaveBeenCalled();

    // 1. turnedOff while live
    voiceCall.begin();
    await flushMicrotasks();
    voiceCall.turnedOff();
    expect(useVoiceCallStore.getState().screen).toBe('ended');
    expect(useVoiceCallStore.getState().call.error).toBe('Voice ended because it or the Dispatcher was turned off.');
    voiceCall.close();
    expect(useVoiceCallStore.getState().screen).toBe('closed');

    // 2. dispatcherStopped while hidden still moves to ended so the person sees why
    voiceCall.begin();
    await flushMicrotasks();
    voiceCall.hide();
    expect(useVoiceCallStore.getState()).toMatchObject({ screen: 'hidden', focusPill: true });
    voiceCall.dispatcherStopped();
    expect(useVoiceCallStore.getState().screen).toBe('ended');
    expect(useVoiceCallStore.getState().call.error).toBe('Voice ended because the Dispatcher stopped.');

    // 3. main-initiated end while shown moves to ended
    voiceCall.close();
    voiceCall.begin();
    await flushMicrotasks();
    main.end({ sessionId: 'live_1', reason: 'connection_lost' });
    expect(useVoiceCallStore.getState().screen).toBe('ended');
    expect(useVoiceCallStore.getState().call.error).toBe('Voice lost its connection.');
  });

  it('keeps screen closed when a non-hangUp end happens while screen is already closed', async () => {
    const main = fakeMain();
    attachVoiceCall(main.deps, makeDisclosure());
    voiceCall.begin();
    await flushMicrotasks();

    // Force screen to 'closed' before main ends the call
    useVoiceCallStore.setState({ screen: 'closed' });
    main.end({ sessionId: 'live_1', reason: 'expired' });
    expect(useVoiceCallStore.getState().screen).toBe('closed');
  });

  it('handles hide, show, close, pillFocused, setMuted, setChime, and attachView safely across states', async () => {
    // Without owner, hangUp / setMuted / turnedOff / dispatcherStopped are safe no-ops
    expect(() => {
      voiceCall.hangUp();
      voiceCall.setMuted(true);
      voiceCall.turnedOff();
      voiceCall.dispatcherStopped();
    }).not.toThrow();

    // While idle: hide/show/close are no-ops
    voiceCall.hide();
    voiceCall.show();
    voiceCall.close();
    expect(useVoiceCallStore.getState()).toMatchObject({ screen: 'closed', focusPill: false });

    const main = fakeMain();
    attachVoiceCall(main.deps, makeDisclosure());
    voiceCall.begin();
    await flushMicrotasks();

    // hide only works from 'shown'
    voiceCall.hide();
    expect(useVoiceCallStore.getState()).toMatchObject({ screen: 'hidden', focusPill: true });
    voiceCall.pillFocused();
    expect(useVoiceCallStore.getState().focusPill).toBe(false);
    // calling hide again while already hidden does not re-arm focusPill
    voiceCall.hide();
    expect(useVoiceCallStore.getState().focusPill).toBe(false);

    // close is a no-op while hidden or shown
    voiceCall.close();
    expect(useVoiceCallStore.getState().screen).toBe('hidden');

    // show brings back screen and clears focusPill
    useVoiceCallStore.setState({ focusPill: true });
    voiceCall.show();
    expect(useVoiceCallStore.getState()).toMatchObject({ screen: 'shown', focusPill: false });

    // setMuted updates call.muted and audio track enabled state
    voiceCall.setMuted(true);
    expect(useVoiceCallStore.getState().call.muted).toBe(true);
    expect(main.tracks()[0].enabled).toBe(false);
    voiceCall.setMuted(false);
    expect(useVoiceCallStore.getState().call.muted).toBe(false);
    expect(main.tracks()[0].enabled).toBe(true);

    // setChime persists to localStorage and updates store
    voiceCall.setChime(false);
    expect(useVoiceCallStore.getState().chime).toBe(false);
    expect(localStorage.getItem(CHIME_STORAGE_KEY)).toBe('off');
    voiceCall.setChime(true);
    expect(useVoiceCallStore.getState().chime).toBe(true);
    expect(localStorage.getItem(CHIME_STORAGE_KEY)).toBe('on');

    // attachView increments/decrements and clamps at 0 even on double-unmount
    const u1 = voiceCall.attachView();
    const u2 = voiceCall.attachView();
    expect(useVoiceCallStore.getState().views).toBe(2);
    u1();
    expect(useVoiceCallStore.getState().views).toBe(1);
    u2();
    expect(useVoiceCallStore.getState().views).toBe(0);
    u2();
    expect(useVoiceCallStore.getState().views).toBe(0);
  });

  it('marks ready after READY_FALLBACK_MS and clears the fallback timer on detach or reset', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const main = fakeMain();
    const detach = attachVoiceCall(main.deps, makeDisclosure());

    voiceCall.begin();
    await flushMicrotasks();
    expect(useVoiceCallStore.getState().call.phase).toBe('live');
    expect(useVoiceCallStore.getState().ready).toBe(false);

    // Detach before READY_FALLBACK_MS cancels the timer cleanly
    detach();
    await vi.advanceTimersByTimeAsync(READY_FALLBACK_MS * 2);
    expect(useVoiceCallStore.getState().ready).toBe(false);

    // Re-attach and let fallback timer fire
    const main2 = fakeMain();
    attachVoiceCall(main2.deps, makeDisclosure());
    voiceCall.begin();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(READY_FALLBACK_MS - 1);
    expect(useVoiceCallStore.getState().ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(useVoiceCallStore.getState().ready).toBe(true);
  });
});
