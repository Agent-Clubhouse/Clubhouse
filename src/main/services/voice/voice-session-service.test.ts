import { describe, it, expect, vi, beforeEach } from 'vitest';

const port = vi.hoisted(() => ({ available: vi.fn(() => true) }));
const live = vi.hoisted(() => ({
  create: vi.fn(),
  closedListeners: [] as Array<(c: { reason: string }) => void>,
}));
const bridges = vi.hoisted(() => [] as Array<{ stop: ReturnType<typeof vi.fn> }>);

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => port }));
vi.mock('./dispatcher-bridge', () => ({
  VoiceDispatcherBridge: class { stop = vi.fn(async () => undefined); constructor() { bridges.push(this); } },
}));
vi.mock('./live-session', () => ({ createLiveSession: live.create }));
const flags = vi.hoisted(() => ({ voice: true, disclosure: true }));
vi.mock('./voice-credentials', () => ({ isVoiceEnabled: () => flags.voice }));
vi.mock('./disclosure', () => ({ isVoiceDisclosureAccepted: () => flags.disclosure }));

import { VOICE_CAP_DEFAULTS, VOICE_STANDBY_AFTER_S } from '../../../shared/voice';
import { localDay, type VoiceDayUsage } from './caps';
import {
  VOICE_INSTRUCTIONS, VoiceServiceError, _setVoiceCapDepsForTesting, isVoiceSessionActive, onVoiceSessionEnded, onVoiceSettingsChanged,
  startVoiceSession, stopVoiceSession,
} from './voice-session-service';

const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
const CREATE_OPTIONS = { instructions: VOICE_INSTRUCTIONS, idleTimeoutS: VOICE_STANDBY_AFTER_S };
const START_MS = new Date(2026, 11, 7, 12, 0, 0).getTime();

/** A clock, timers and an in-memory usage store for the meter. */
const clock = { now: START_MS, timers: [] as Array<{ at: number; fn: () => void; live: boolean }>, saved: null as VoiceDayUsage | null };
function advance(ms: number) {
  const until = clock.now + ms;
  for (;;) {
    const next = clock.timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    clock.now = next.at;
    next.live = false;
    next.fn();
  }
  clock.now = until;
}

const events = vi.hoisted(() => ({ listeners: [] as Array<(e: { type: string }) => void> }));
function serverEvent(type: string) {
  for (const l of events.listeners) l({ type });
}

function fakeSession(attach = vi.fn(async () => undefined)) {
  return {
    id: 'live_1', answerSdp: 'v=0\r\nanswer', attach,
    close: vi.fn(async () => ({ reason: 'close_requested' })),
    onClosed: (l: (c: { reason: string }) => void) => { live.closedListeners.push(l); return () => undefined; },
    onEvent: (l: (e: { type: string }) => void) => { events.listeners.push(l); return () => undefined; },
  };
}

beforeEach(async () => {
  await stopVoiceSession();
  port.available.mockReturnValue(true);
  flags.voice = true;
  flags.disclosure = true;
  live.create.mockReset();
  live.closedListeners = [];
  events.listeners = [];
  bridges.length = 0;
  clock.now = START_MS;
  clock.timers = [];
  clock.saved = null;
  _setVoiceCapDepsForTesting({
    now: () => clock.now,
    setTimer: (fn, ms) => { const t = { at: clock.now + ms, fn, live: true }; clock.timers.push(t); return t; },
    clearTimer: (t) => { (t as { live: boolean }).live = false; },
    store: { get: () => clock.saved ?? { day: '', activeSeconds: 0, standbySeconds: 0 }, save: (u) => { clock.saved = { ...u }; } },
  });
});

describe('startVoiceSession', () => {
  it('takes only the offer from the caller: no endpoint, fetch, socket or key can be passed in', async () => {
    live.create.mockResolvedValue(fakeSession());
    const started = await startVoiceSession(OFFER);
    expect(started).toEqual({ sessionId: 'live_1', answerSdp: 'v=0\r\nanswer' });
    expect(startVoiceSession.length).toBe(1);
    expect(live.create).toHaveBeenCalledTimes(1);
    expect(live.create.mock.calls[0]).toEqual([OFFER, CREATE_OPTIONS]);
  });

  it('passes a renderer object through as an invalid offer, never as settings', async () => {
    live.create.mockResolvedValue(fakeSession());
    const smuggled = { sdp: OFFER, baseUrl: 'http://127.0.0.1:1', deps: { baseUrl: 'http://evil' } };
    await startVoiceSession(smuggled);
    // createLiveSession rejects a non-string offer; it receives nothing else from the caller.
    expect(live.create.mock.calls[0]).toEqual([smuggled, CREATE_OPTIONS]);
    expect(live.create.mock.calls[0]).toHaveLength(2);
  });

  it('refuses when the Dispatcher is off, before any request', async () => {
    port.available.mockReturnValue(false);
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect(err).toBeInstanceOf(VoiceServiceError);
    expect((err as VoiceServiceError).code).toBe('dispatcher_off');
    expect(live.create).not.toHaveBeenCalled();
  });

  it('runs one session at a time', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect((err as VoiceServiceError).code).toBe('busy');
    expect(live.create).toHaveBeenCalledTimes(1);
  });

  it('closes the session when attach fails and starts no bridge', async () => {
    const session = fakeSession(vi.fn(async () => { throw new Error('attach failed'); }));
    live.create.mockResolvedValue(session);
    await expect(startVoiceSession(OFFER)).rejects.toThrow('attach failed');
    expect(session.close).toHaveBeenCalled();
    expect(bridges).toHaveLength(0);
    expect(isVoiceSessionActive()).toBe(false);
  });

  it('stop ends the bridge and the session; a server-side end clears it too', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    expect(isVoiceSessionActive()).toBe(true);
    await stopVoiceSession();
    expect(bridges[0].stop).toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
    expect(isVoiceSessionActive()).toBe(false);

    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    for (const l of live.closedListeners) l({ reason: 'expired' });
    expect(isVoiceSessionActive()).toBe(false);
  });
});

describe('Stop while starting', () => {
  it.each(['while OpenAI creates the session', 'while it attaches'] as const)('ends the new session %s and starts no bridge', async (when) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const session = fakeSession(when === 'while it attaches' ? vi.fn(async () => { await gate; }) : undefined);
    live.create.mockImplementation(async () => { if (when === 'while OpenAI creates the session') await gate; return session; });
    const started = startVoiceSession(OFFER).catch((e) => e);
    await vi.waitFor(() => expect(live.create).toHaveBeenCalled());
    await stopVoiceSession();
    release();
    const err = await started;
    expect((err as VoiceServiceError).code).toBe('cancelled');
    expect(session.close).toHaveBeenCalled();
    expect(bridges).toHaveLength(0);
    expect(isVoiceSessionActive()).toBe(false);
  });
});

describe('the end of a session', () => {
  function collectEnds() {
    const ends: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ends.push(e));
    return { ends, off };
  }

  it('reports Stop once, even when the session then closes', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    await stopVoiceSession();
    for (const l of live.closedListeners) l({ reason: 'close_requested' });
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'stopped' }]);
    off();
  });

  it('reports a server-side end with its reason', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    for (const l of live.closedListeners) l({ reason: 'expired' });
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'expired' }]);
    off();
  });

  it('stops only the named session', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    await stopVoiceSession('window_closed', 'live_other');
    expect(isVoiceSessionActive()).toBe(true);
    await stopVoiceSession('window_closed', 'live_1');
    expect(isVoiceSessionActive()).toBe(false);
  });

  it.each([
    ['the voice flag', () => { flags.voice = false; }],
    ['the Dispatcher', () => { port.available.mockReturnValue(false); }],
  ])('ends voice when %s is turned off', async (_name, turnOff) => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    await onVoiceSettingsChanged();
    expect(isVoiceSessionActive()).toBe(true);
    turnOff();
    await onVoiceSettingsChanged();
    expect(isVoiceSessionActive()).toBe(false);
    expect(session.close).toHaveBeenCalled();
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'turned_off' }]);
    off();
  });
});

describe('Turned off while starting', () => {
  it('cancels the start when the flag goes off before the session exists', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const session = fakeSession();
    live.create.mockImplementation(async () => { await gate; return session; });
    const started = startVoiceSession(OFFER).catch((e) => e);
    await vi.waitFor(() => expect(live.create).toHaveBeenCalled());
    flags.voice = false;
    await onVoiceSettingsChanged();
    release();
    expect(((await started) as VoiceServiceError).code).toBe('cancelled');
    expect(session.close).toHaveBeenCalled();
    expect(isVoiceSessionActive()).toBe(false);
  });
});

describe('disclosure and limits', () => {
  function collectEnds() {
    const ends: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ends.push(e));
    return { ends, off };
  }

  it('refuses before any request until the disclosure is accepted', async () => {
    flags.disclosure = false;
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect((err as VoiceServiceError).code).toBe('disclosure');
    expect(live.create).not.toHaveBeenCalled();
  });

  it("refuses before any request once today's limit is used up", async () => {
    clock.saved = { day: localDay(START_MS), activeSeconds: VOICE_CAP_DEFAULTS.dayMinutes * 60, standbySeconds: 0 };
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect((err as VoiceServiceError).code).toBe('day_cap');
    expect(err.message).toBe("Today's voice limit is reached. It resets tomorrow.");
    expect(live.create).not.toHaveBeenCalled();
  });

  it("yesterday's use doesn't count today", async () => {
    clock.saved = { day: localDay(START_MS - 86_400_000), activeSeconds: 99_999, standbySeconds: 0 };
    live.create.mockResolvedValue(fakeSession());
    await expect(startVoiceSession(OFFER)).resolves.toMatchObject({ sessionId: 'live_1' });
  });

  it('ends a call at the session limit, closes it and reports session_cap once', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    advance(VOICE_CAP_DEFAULTS.sessionMinutes * 60_000 - 1_000);
    expect(isVoiceSessionActive()).toBe(true);
    advance(1_000);
    expect(isVoiceSessionActive()).toBe(false);
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'session_cap' }]);
    await vi.waitFor(() => expect(session.close).toHaveBeenCalled());
    expect(bridges[0].stop).toHaveBeenCalled();
    expect(clock.saved).toMatchObject({ day: localDay(START_MS), activeSeconds: VOICE_CAP_DEFAULTS.sessionMinutes * 60, standbySeconds: 0 });
    off();
  });

  it('ends a call that reaches the day limit with day_cap', async () => {
    const used = VOICE_CAP_DEFAULTS.dayMinutes * 60 - 120;
    clock.saved = { day: localDay(START_MS), activeSeconds: used, standbySeconds: 0 };
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    advance(120_000);
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'day_cap' }]);
    off();
  });

  it('counts standby at its own rate and ends a call left in standby with idle', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    advance(60_000);
    serverEvent('session.paused');
    advance(VOICE_CAP_DEFAULTS.standbyMinutes * 60_000 - 1_000);
    serverEvent('session.resumed');
    serverEvent('session.paused');
    // Talking again starts standby over.
    advance(VOICE_CAP_DEFAULTS.standbyMinutes * 60_000 - 1_000);
    expect(ends).toEqual([]);
    advance(1_000);
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'idle' }]);
    expect(clock.saved?.activeSeconds).toBe(60);
    expect(clock.saved?.standbySeconds).toBe((VOICE_CAP_DEFAULTS.standbyMinutes * 60_000 * 2 - 1_000) / 1000);
    off();
  });

  it('Stop saves the call’s seconds and stops metering', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    advance(90_000);
    await stopVoiceSession();
    expect(clock.saved).toMatchObject({ activeSeconds: 90, standbySeconds: 0 });
    expect(clock.timers.filter((t) => t.live)).toHaveLength(0);
    advance(VOICE_CAP_DEFAULTS.sessionMinutes * 60_000);
    expect(clock.saved).toMatchObject({ activeSeconds: 90 });
  });
});
