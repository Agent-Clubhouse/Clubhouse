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

import { VOICE_STANDBY_AFTER_S, VOICE_STANDBY_END_MINUTES } from '../../../shared/voice';
import { localDay, type VoiceDayUsage } from './usage';
import {
  VOICE_INSTRUCTIONS, VoiceServiceError, _setVoiceUsageDepsForTesting, getVoiceUsageToday, isVoiceSessionActive, onVoiceSessionEnded,
  onVoiceSettingsChanged, startVoiceSession, stopVoiceSession,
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
    id: 'live_1', answerSdp: 'v=0\r\nanswer', attach, status: 'attached' as string,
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
  _setVoiceUsageDepsForTesting({
    now: () => clock.now,
    elapsed: () => clock.now,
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

  it('starts however much was used today: there are no spending limits', async () => {
    clock.saved = { day: localDay(START_MS), activeSeconds: 24 * 60 * 60, standbySeconds: 0 };
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await expect(startVoiceSession(OFFER)).resolves.toMatchObject({ sessionId: 'live_1' });
    const { ends, off } = collectEnds();
    advance(3 * 60 * 60_000);
    expect(isVoiceSessionActive()).toBe(true);
    expect(ends).toEqual([]);
    off();
  });

  it('counts standby at its own rate and ends a call left in standby with idle', async () => {
    const standbyEndMs = VOICE_STANDBY_END_MINUTES * 60_000;
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    advance(60_000);
    serverEvent('session.paused');
    advance(standbyEndMs - 1_000);
    serverEvent('session.resumed');
    serverEvent('session.paused');
    // Talking again starts standby over.
    advance(standbyEndMs - 1_000);
    expect(ends).toEqual([]);
    advance(1_000);
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'idle' }]);
    expect(clock.saved?.activeSeconds).toBe(60);
    expect(clock.saved?.standbySeconds).toBe((standbyEndMs * 2 - 1_000) / 1000);
    off();
  });

  it('meters from the session\'s creation, and a failed attach still counts its seconds', async () => {
    live.create.mockResolvedValue(fakeSession(vi.fn(async () => { advance(4_000); throw new Error('attach failed'); })));
    await expect(startVoiceSession(OFFER)).rejects.toThrow('attach failed');
    expect(clock.saved).toMatchObject({ activeSeconds: 4 });
    expect(clock.timers.filter((t) => t.live)).toHaveLength(0);
  });

  it('reports today\'s use, including a call in progress', async () => {
    clock.saved = { day: localDay(START_MS), activeSeconds: 600, standbySeconds: 0 };
    expect(getVoiceUsageToday()).toEqual({ minutes: 10, dollars: expect.closeTo(0.5, 6) });
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    advance(120_000);
    expect(getVoiceUsageToday()).toEqual({ minutes: 12, dollars: expect.closeTo(0.6, 6) });
  });

  it('Stop saves the call’s seconds and stops metering', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    advance(90_000);
    await stopVoiceSession();
    expect(clock.saved).toMatchObject({ activeSeconds: 90, standbySeconds: 0 });
    expect(clock.timers.filter((t) => t.live)).toHaveLength(0);
    advance(60 * 60_000);
    expect(clock.saved).toMatchObject({ activeSeconds: 90 });
  });
});

describe('a session that ends before start answers', () => {
  function collectEnds() {
    const ends: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ends.push(e));
    return { ends, off };
  }

  it('closed between attach and the answer: start refuses instead of answering ok, and ends it once', async () => {
    const session = fakeSession();
    session.attach = vi.fn(async () => { session.status = 'closed'; });
    live.create.mockResolvedValue(session);
    const { ends, off } = collectEnds();
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect((err as VoiceServiceError).code).toBe('cancelled');
    expect(isVoiceSessionActive()).toBe(false);
    expect(bridges[0].stop).toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'connection_lost' }]);
    expect(clock.timers.filter((t) => t.live)).toHaveLength(0);
    off();
  });
});
