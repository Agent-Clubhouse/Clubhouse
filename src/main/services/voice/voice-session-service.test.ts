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
const flags = vi.hoisted(() => ({ voice: true }));
vi.mock('./voice-credentials', () => ({ isVoiceEnabled: () => flags.voice }));

import {
  VOICE_INSTRUCTIONS, VoiceServiceError, isVoiceSessionActive, onVoiceSessionEnded, onVoiceSettingsChanged,
  startVoiceSession, stopVoiceSession,
} from './voice-session-service';

const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';

function fakeSession(attach = vi.fn(async () => undefined)) {
  return {
    id: 'live_1', answerSdp: 'v=0\r\nanswer', attach,
    close: vi.fn(async () => ({ reason: 'close_requested' })),
    onClosed: (l: (c: { reason: string }) => void) => { live.closedListeners.push(l); return () => undefined; },
  };
}

beforeEach(async () => {
  await stopVoiceSession();
  port.available.mockReturnValue(true);
  flags.voice = true;
  live.create.mockReset();
  live.closedListeners = [];
  bridges.length = 0;
});

describe('startVoiceSession', () => {
  it('takes only the offer from the caller: no endpoint, fetch, socket or key can be passed in', async () => {
    live.create.mockResolvedValue(fakeSession());
    const started = await startVoiceSession(OFFER);
    expect(started).toEqual({ sessionId: 'live_1', answerSdp: 'v=0\r\nanswer' });
    expect(startVoiceSession.length).toBe(1);
    expect(live.create).toHaveBeenCalledTimes(1);
    expect(live.create.mock.calls[0]).toEqual([OFFER, { instructions: VOICE_INSTRUCTIONS }]);
  });

  it('passes a renderer object through as an invalid offer, never as settings', async () => {
    live.create.mockResolvedValue(fakeSession());
    const smuggled = { sdp: OFFER, baseUrl: 'http://127.0.0.1:1', deps: { baseUrl: 'http://evil' } };
    await startVoiceSession(smuggled);
    // createLiveSession rejects a non-string offer; it receives nothing else from the caller.
    expect(live.create.mock.calls[0]).toEqual([smuggled, { instructions: VOICE_INSTRUCTIONS }]);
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
