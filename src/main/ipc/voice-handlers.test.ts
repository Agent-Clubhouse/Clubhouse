/**
 * Voice session IPC: only the offer SDP reaches the session service, the
 * window gets back only the SDP answer and a session id (or a code and a
 * scrubbed message), and the window that started a session hears when it ends
 * and ends it by closing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const svc = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(async () => undefined),
  playbackDrained: vi.fn(),
  endedListeners: new Set<(e: { sessionId: string; reason: string }) => void>(),
  endingListeners: new Set<(e: { sessionId: string }) => void>(),
  modeListeners: new Set<(e: { sessionId: string; mode: string }) => void>(),
  usage: vi.fn(() => ({ minutes: 3, dollars: 0.15 })),
}));
const gates = vi.hoisted(() => ({ voice: true, disclosure: true }));
const group = vi.hoisted(() => ({
  noteHandedOverDataPort: vi.fn(),
  lookup: null as ((sessionId: string) => number | null) | null,
}));
const os = vi.hoisted(() => ({ getMediaAccessStatus: vi.fn((_media: string): string => 'granted') }));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  systemPreferences: { getMediaAccessStatus: os.getMediaAccessStatus },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('./voice-group-handlers', () => ({
  noteHandedOverDataPort: group.noteHandedOverDataPort,
  setOneToOneOwnerLookup: (fn: (sessionId: string) => number | null) => { group.lookup = fn; },
}));
vi.mock('../services/voice/voice-credentials', () => ({ getVoiceKeyStatus: vi.fn(), checkVoiceKeyAgain: vi.fn(), isVoiceEnabled: () => gates.voice, isVoiceAzureEnabled: () => false }));
vi.mock('../services/voice/disclosure', () => ({ isVoiceDisclosureAccepted: () => gates.disclosure, acceptVoiceDisclosure: vi.fn() }));
vi.mock('../services/voice/voice-session-service', () => ({
  startVoiceSession: svc.start,
  stopVoiceSession: svc.stop,
  notifyVoicePlaybackDrained: svc.playbackDrained,
  getVoiceUsageToday: svc.usage,
  onVoiceSessionEnded: (l: (e: { sessionId: string; reason: string }) => void) => { svc.endedListeners.add(l); return () => { svc.endedListeners.delete(l); }; },
  onVoiceSessionEnding: (l: (e: { sessionId: string }) => void) => { svc.endingListeners.add(l); return () => { svc.endingListeners.delete(l); }; },
  onVoiceSessionMode: (l: (e: { sessionId: string; mode: string }) => void) => { svc.modeListeners.add(l); return () => { svc.modeListeners.delete(l); }; },
}));

import { ipcMain } from 'electron';
import * as loaders from '../services/voice-loaders';
import { _setVoiceCallLogDepsForTesting, followCall } from '../services/voice/voice-call-log';
import { IPC } from '../../shared/ipc-channels';
import { isVoiceStartResult } from '../../shared/voice';
import { _resetVoiceOwnerForTesting, registerVoiceHandlers, systemMicAccess } from './voice-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { _resetMicTokensForTesting, hasMicToken, noteMicDecision } from '../services/voice/mic-token';

/** SESSION_ENDED is sent on the next turn. */
const nextTurn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=ice-pwd:offerpwd\r\n';
const MEDIA = { transport: 'webrtc', offerSdp: OFFER };
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\na=ice-pwd:answerpwd\r\n';
const KEY = 'sk-test-HANDLERSENTINEL-0123456789';

installTestHostEntryUrl();
vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: Handler) => { handlers.set(channel, handler); }) as never);
registerVoiceHandlers();

function emitEnded(sessionId: string, reason: string) {
  for (const l of [...svc.endedListeners]) l({ sessionId, reason });
}

function emitMode(sessionId: string, mode: string) {
  for (const l of [...svc.modeListeners]) l({ sessionId, mode });
}

function senderEvent() {
  const event = createMockHostEvent();
  const send = vi.fn();
  Object.assign(event.sender, { send });
  return { event, send, sender: event.sender as unknown as NodeJS.EventEmitter };
}

beforeEach(() => {
  svc.start.mockReset();
  svc.stop.mockClear();
  svc.playbackDrained.mockClear();
  svc.endedListeners.clear();
  svc.endingListeners.clear();
  svc.modeListeners.clear();
  _resetVoiceOwnerForTesting();
  _resetMicTokensForTesting();
  gates.voice = true;
  gates.disclosure = true;
});

describe('voice:prepare', () => {
  it('lets the asking window ask for the microphone once, with voice on and the disclosure accepted', async () => {
    const event = createMockHostEvent({ id: 41 });
    expect(await handlers.get(IPC.VOICE.PREPARE)!(event, 'ignored', { id: 99 })).toEqual({ ok: true });
    expect(hasMicToken(99, false)).toBe(false);
    expect(hasMicToken(41, true)).toBe(true);
    expect(hasMicToken(41, true)).toBe(false);
  });

  it.each([
    ['a reload or navigation to another document', (s: NodeJS.EventEmitter) => s.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
    ['the window closing', (s: NodeJS.EventEmitter) => s.emit('destroyed')],
    ['its renderer going away', (s: NodeJS.EventEmitter) => s.emit('render-process-gone', {}, { reason: 'crashed' })],
  ])('drops the token on %s, and the next page must prepare again', async (_name, leave) => {
    const { event, sender } = senderEvent();
    const id = (event.sender as unknown as { id: number }).id;
    await handlers.get(IPC.VOICE.PREPARE)!(event);
    noteMicDecision(id, false);
    leave(sender);
    expect(hasMicToken(id, false)).toBe(false);
    expect(sender.listenerCount('did-start-navigation')).toBe(0);
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(sender.listenerCount('render-process-gone')).toBe(0);
    expect(await handlers.get(IPC.VOICE.MIC_STATUS)!(event)).toMatchObject({ clubhouse: 'none' });
    await handlers.get(IPC.VOICE.PREPARE)!(event);
    expect(hasMicToken(id, false)).toBe(true);
  });

  it('keeps the token through a same-document navigation, and watches each page once', async () => {
    const { event, sender } = senderEvent();
    const id = (event.sender as unknown as { id: number }).id;
    await handlers.get(IPC.VOICE.PREPARE)!(event);
    await handlers.get(IPC.VOICE.PREPARE)!(event);
    expect(sender.listenerCount('did-start-navigation')).toBe(1);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    expect(hasMicToken(id, false)).toBe(true);
  });

  it.each([
    ['voice is off', () => { gates.voice = false; }, 'off'],
    ['the disclosure is not accepted', () => { gates.disclosure = false; }, 'disclosure'],
  ] as const)('grants nothing when %s', async (_name, set, code) => {
    set();
    const result = await handlers.get(IPC.VOICE.PREPARE)!(createMockHostEvent({ id: 41 }));
    expect(result).toMatchObject({ ok: false, code });
    expect(hasMicToken(41, false)).toBe(false);
  });

  it('refuses a sender that is not the app window, granting nothing', async () => {
    const stranger = createMockHostEvent({ id: 41, url: 'https://example.com/' });
    await expect(Promise.resolve().then(() => handlers.get(IPC.VOICE.PREPARE)!(stranger))).rejects.toThrow();
    expect(hasMicToken(41, false)).toBe(false);
  });
});

describe('voice:mic-status', () => {
  beforeEach(() => { os.getMediaAccessStatus.mockReset(); os.getMediaAccessStatus.mockReturnValue('granted'); });

  it("answers Clubhouse's last decision for that window since prepare, and the platform", async () => {
    const event = createMockHostEvent({ id: 41 });
    const status = () => handlers.get(IPC.VOICE.MIC_STATUS)!(event) as { clubhouse: string; platform: string };
    expect((await status()).clubhouse).toBe('none');
    noteMicDecision(41, false);
    noteMicDecision(42, true);
    expect((await status()).clubhouse).toBe('refused');
    await handlers.get(IPC.VOICE.PREPARE)!(event);
    expect((await status()).clubhouse).toBe('none');
    noteMicDecision(41, true);
    expect((await status()).clubhouse).toBe('granted');
    expect(['darwin', 'win32', 'linux', 'other']).toContain((await status()).platform);
  });

  it.each([
    ['darwin', 'denied', 'denied'],
    ['darwin', 'restricted', 'restricted'],
    ['darwin', 'not-determined', 'not-determined'],
    ['win32', 'denied', 'denied'],
    ['win32', 'granted', 'granted'],
    ['win32', 'something-new', 'unknown'],
  ])('reads the system microphone access on %s (%s)', (platform, reported, expected) => {
    os.getMediaAccessStatus.mockReturnValue(reported);
    expect(systemMicAccess(platform)).toBe(expected);
    expect(os.getMediaAccessStatus).toHaveBeenCalledWith('microphone');
  });

  it('never asks the system on Linux, where Clubhouse is the only gate', () => {
    expect(systemMicAccess('linux')).toBe('unknown');
    expect(systemMicAccess('freebsd')).toBe('unknown');
    expect(os.getMediaAccessStatus).not.toHaveBeenCalled();
  });

  it('a status call that throws is unknown', () => {
    os.getMediaAccessStatus.mockImplementation(() => { throw new Error('unsupported'); });
    expect(systemMicAccess('darwin')).toBe('unknown');
  });
});

describe('voice:get-usage', () => {
  it("answers today's minutes and estimated cost", async () => {
    expect(await handlers.get(IPC.VOICE.GET_USAGE)!(createMockHostEvent())).toEqual({ minutes: 3, dollars: 0.15 });
  });
});

describe('voice:start-session', () => {
  it('releases the owner after a rejected load so another window can retry', async () => {
    const load = vi.spyOn(loaders, 'loadVoiceSession').mockRejectedValueOnce(new Error('chunk unavailable'));
    const start = handlers.get(IPC.VOICE.START_SESSION)!;
    try {
      const first = createMockHostEvent({ id: 31 });
      expect(await start(first, MEDIA)).toEqual({ ok: false, code: 'failed', message: "Voice couldn't start." });
      expect(svc.start).not.toHaveBeenCalled();
      svc.start.mockResolvedValue({ sessionId: 'retry', answerSdp: ANSWER });
      expect(await start(createMockHostEvent({ id: 32 }), MEDIA)).toEqual({ ok: true, sessionId: 'retry', answerSdp: ANSWER });
      expect(group.lookup?.('retry')).toBe(32);
      expect(svc.start).toHaveBeenCalledTimes(1);
      emitEnded('retry', 'stopped');
    } finally {
      load.mockRestore();
    }
  });

  it('passes the offer alone to the service and answers only the SDP answer and session id', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER, extra: KEY });
    const { event } = senderEvent();
    const result = await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA, { baseUrl: 'http://127.0.0.1:1' }, { fetch: 'x' });
    expect(svc.start).toHaveBeenCalledTimes(1);
    expect(svc.start.mock.calls[0]).toEqual([MEDIA]);
    // A copy made in main, not the object that came over IPC.
    expect(svc.start.mock.calls[0][0]).not.toBe(MEDIA);
    expect(result).toEqual({ ok: true, sessionId: 'live_1', answerSdp: ANSWER });
    expect(isVoiceStartResult(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('HANDLERSENTINEL');
  });

  it.each([
    ['a bare SDP string', OFFER],
    ['an object of another shape', { sdp: OFFER, baseUrl: 'http://evil' }],
    ['a media offer with an extra field', { ...MEDIA, baseUrl: 'http://evil' }],
    ['another transport', { transport: 'websocket', offerSdp: OFFER }],
    ['a number', 42],
    ['an array', [MEDIA]],
    ['an empty offer', { transport: 'webrtc', offerSdp: '' }],
    ['an offer that is not SDP', { transport: 'webrtc', offerSdp: 'hello' }],
    ['an offer over the limit', { transport: 'webrtc', offerSdp: `v=0\r\n${'a'.repeat(70_000)}` }],
  ])('refuses %s before reaching the service', async (_name, offer) => {
    const { event } = senderEvent();
    await expect(Promise.resolve().then(() => handlers.get(IPC.VOICE.START_SESSION)!(event, offer))).rejects.toThrow();
    expect(svc.start).not.toHaveBeenCalled();
  });

  it('refuses a sender that is not the app window', async () => {
    const stranger = createMockHostEvent({ url: 'https://example.com/' });
    await expect(Promise.resolve().then(() => handlers.get(IPC.VOICE.START_SESSION)!(stranger, MEDIA))).rejects.toThrow();
    expect(svc.start).not.toHaveBeenCalled();
  });

  it('answers a known failure with its code and message', async () => {
    const err = Object.assign(new Error('Turn on the Dispatcher to talk with it.'), { name: 'VoiceServiceError', code: 'dispatcher_off' });
    svc.start.mockRejectedValue(err);
    const { event } = senderEvent();
    expect(await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA)).toEqual({ ok: false, code: 'dispatcher_off', message: 'Turn on the Dispatcher to talk with it.' });
  });

  it('passes on nothing from an unexpected error', async () => {
    svc.start.mockRejectedValue(new Error(`boom with ${KEY} and ${OFFER}`));
    const { event } = senderEvent();
    const result = await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    expect(result).toEqual({ ok: false, code: 'failed', message: "Voice couldn't start." });
  });

  it('tells the starting window when its session ends, once', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, send } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    emitEnded('live_other', 'expired');
    expect(send).not.toHaveBeenCalled();
    emitEnded('live_1', 'expired');
    emitEnded('live_1', 'expired');
    // Not from inside the end itself, which can be a navigation event of this window.
    expect(send).not.toHaveBeenCalled();
    await nextTurn();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(IPC.VOICE.SESSION_ENDED, { sessionId: 'live_1', reason: 'expired' });
  });

  it('sends active and standby to the starting window only, for its own session only', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const owner = senderEvent();
    const other = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(owner.event, MEDIA);
    emitMode('live_1', 'standby');
    emitMode('live_other', 'active');
    emitMode('live_1', 'active');
    expect(owner.send.mock.calls).toEqual([
      [IPC.VOICE.MODE_CHANGED, { sessionId: 'live_1', mode: 'standby' }],
      [IPC.VOICE.MODE_CHANGED, { sessionId: 'live_1', mode: 'active' }],
    ]);
    expect(other.send).not.toHaveBeenCalled();
  });

  it('sends no mode once the session has ended, or after its window left', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, send } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    emitEnded('live_1', 'expired');
    emitMode('live_1', 'standby');
    await nextTurn();
    expect(send.mock.calls.map((c) => c[0])).toEqual([IPC.VOICE.SESSION_ENDED]);
    expect(svc.modeListeners.size).toBe(0);

    svc.start.mockResolvedValue({ sessionId: 'live_2', answerSdp: ANSWER });
    const second = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(second.event, MEDIA);
    second.sender.emit('destroyed');
    emitMode('live_2', 'standby');
    expect(second.send).not.toHaveBeenCalled();
    expect(svc.modeListeners.size).toBe(0);
  });

  it("sends the call's words to the starting window only, the last of them ahead of the end", async () => {
    _setVoiceCallLogDepsForTesting({ enabled: () => true, now: () => new Date('2026-12-07T14:00:00Z') });
    try {
      const call = followCall('live_words');
      svc.start.mockResolvedValue({ sessionId: 'live_words', answerSdp: ANSWER });
      const owner = senderEvent();
      const other = senderEvent();
      await handlers.get(IPC.VOICE.START_SESSION)!(owner.event, MEDIA);
      call.onEvent({ type: 'transcript', speaker: 'person', delta: 'Hello.' });
      call.onEnded('stopped');
      emitEnded('live_words', 'expired');
      expect(owner.send).not.toHaveBeenCalled();
      await nextTurn();
      expect(owner.send.mock.calls).toEqual([
        [IPC.VOICE.TRANSCRIPT_CHANGED, { sessionId: 'live_words', turns: [{ seq: 0, speaker: 'person', at: Date.parse('2026-12-07T14:00:00Z'), text: 'Hello.' }] }],
        [IPC.VOICE.SESSION_ENDED, { sessionId: 'live_words', reason: 'expired' }],
      ]);
      expect(other.send).not.toHaveBeenCalled();
    } finally {
      _setVoiceCallLogDepsForTesting(null);
    }
  });

  it("sends no words to a window that left", async () => {
    _setVoiceCallLogDepsForTesting({ enabled: () => true });
    try {
      const call = followCall('live_left');
      svc.start.mockResolvedValue({ sessionId: 'live_left', answerSdp: ANSWER });
      const { event, send, sender } = senderEvent();
      await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
      call.onEvent({ type: 'transcript', speaker: 'person', delta: 'Hello.' });
      sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      call.onEnded('window_closed');
      await nextTurn();
      expect(send).not.toHaveBeenCalled();
    } finally {
      _setVoiceCallLogDepsForTesting(null);
    }
  });

  it('sends nothing to a window destroyed before the deferred send', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, send, sender } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    emitEnded('live_1', 'expired');
    Object.assign(sender, { isDestroyed: () => true });
    await nextTurn();
    expect(send).not.toHaveBeenCalled();
  });

  it('ends the session when the window that started it closes', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, sender } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    sender.emit('destroyed');
    expect(svc.stop).toHaveBeenCalledWith('window_closed', 'live_1');
  });

  it('ends the session when its window closed while main was starting it', async () => {
    const { event, sender } = senderEvent();
    svc.start.mockImplementation(async () => {
      Object.assign(sender, { isDestroyed: () => true });
      return { sessionId: 'live_1', answerSdp: ANSWER };
    });
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    expect(svc.stop).toHaveBeenCalledWith('window_closed', 'live_1');
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it.each([
    ['a reload', { isMainFrame: true, isSameDocument: false }, []],
    ['a reload, as older Electron reports it', {}, ['app://-/index.html', false, true]],
  ] as const)('ends the session and frees its owner on %s of the same window', async (_name, details, legacy) => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, sender } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    sender.emit('did-start-navigation', details, ...legacy);
    expect(svc.stop).toHaveBeenCalledWith('window_closed', 'live_1');
    expect(sender.listenerCount('did-start-navigation')).toBe(0);
    // Another window can own the next session.
    svc.stop.mockClear();
    svc.start.mockResolvedValue({ sessionId: 'live_2', answerSdp: ANSWER });
    await handlers.get(IPC.VOICE.START_SESSION)!(createMockHostEvent({ id: 7 }), MEDIA);
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 7 }));
    expect(svc.stop).toHaveBeenCalledWith('stopped', 'live_2');
  });

  it('ends the session when the window\'s renderer dies', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, sender } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    sender.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(svc.stop).toHaveBeenCalledWith('window_closed', 'live_1');
  });

  it.each([
    ['a same-document navigation', { isMainFrame: true, isSameDocument: true }],
    ['a subframe navigation', { isMainFrame: false, isSameDocument: false }],
  ])('keeps the session through %s', async (_name, details) => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, sender } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    sender.emit('did-start-navigation', details);
    expect(svc.stop).not.toHaveBeenCalled();
  });

  it('a page that reloads while its session starts cancels it and ends what started', async () => {
    let finish: (v: unknown) => void = () => undefined;
    svc.start.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { event, sender, send } = senderEvent();
    const started = handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    await vi.waitFor(() => expect(svc.start).toHaveBeenCalled());
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await vi.waitFor(() => expect(svc.stop).toHaveBeenCalledWith('window_closed'));
    finish({ sessionId: 'live_1', answerSdp: ANSWER });
    expect(await started).toEqual({ ok: false, code: 'cancelled', message: 'Voice was stopped while it started.' });
    expect(svc.stop).toHaveBeenCalledWith('window_closed', 'live_1');
    expect(sender.listenerCount('did-start-navigation')).toBe(0);
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(svc.endedListeners.size).toBe(0);
    emitEnded('live_1', 'window_closed');
    await nextTurn();
    expect(send).not.toHaveBeenCalled();
  });

  it('stops listening to a closed window once its session has ended', async () => {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    const { event, sender } = senderEvent();
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);
    emitEnded('live_1', 'stopped');
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(sender.listenerCount('render-process-gone')).toBe(0);
    expect(sender.listenerCount('did-start-navigation')).toBe(0);
    expect(svc.endedListeners.size).toBe(0);
  });
});

describe('voice:stop-session', () => {
  async function startFrom(id: number) {
    svc.start.mockResolvedValue({ sessionId: 'live_1', answerSdp: ANSWER });
    await handlers.get(IPC.VOICE.START_SESSION)!(createMockHostEvent({ id }), MEDIA);
  }

  it('stops the session its own window started, by its id', async () => {
    await startFrom(1);
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 1 }), 'live_1');
    expect(svc.stop).toHaveBeenCalledWith('stopped', 'live_1');
  });

  it('stops the owner\'s session when its window gives no id', async () => {
    await startFrom(1);
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 1 }));
    expect(svc.stop).toHaveBeenCalledWith('stopped', 'live_1');
  });

  it('ignores another window, and an id that isn\'t the session\'s', async () => {
    await startFrom(1);
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 2 }), 'live_1');
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 2 }));
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 1 }), 'live_other');
    expect(svc.stop).not.toHaveBeenCalled();
  });

  it('does nothing with no session, and nothing after the session ended', async () => {
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 1 }));
    await startFrom(1);
    emitEnded('live_1', 'expired');
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 1 }));
    expect(svc.stop).not.toHaveBeenCalled();
  });

  it('cancels a start still in progress from the window that began it, and only from it', async () => {
    let finish: (v: unknown) => void = () => undefined;
    svc.start.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const started = handlers.get(IPC.VOICE.START_SESSION)!(createMockHostEvent({ id: 1 }), MEDIA);
    await vi.waitFor(() => expect(svc.start).toHaveBeenCalled());
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 2 }));
    expect(svc.stop).not.toHaveBeenCalled();
    await handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 1 }));
    expect(svc.stop).toHaveBeenCalledWith('stopped', undefined);
    finish({ sessionId: 'live_1', answerSdp: ANSWER });
    await started;
  });

  it('refuses a session id that isn\'t a short string', async () => {
    await startFrom(1);
    await expect(Promise.resolve().then(() => handlers.get(IPC.VOICE.STOP_SESSION)!(createMockHostEvent({ id: 1 }), { id: 'live_1' }))).rejects.toThrow();
    expect(svc.stop).not.toHaveBeenCalled();
  });

  it('forwards SESSION_ENDING to the owning window and accepts PLAYBACK_DRAINED only from it for the active session (#5254)', async () => {
    const { event, send } = senderEvent();
    const id = (event.sender as unknown as { id: number }).id;
    svc.start.mockResolvedValueOnce({ sessionId: 'live_1', answerSdp: ANSWER });
    await handlers.get(IPC.VOICE.START_SESSION)!(event, MEDIA);

    for (const l of [...svc.endingListeners]) l({ sessionId: 'live_other' });
    expect(send).not.toHaveBeenCalledWith(IPC.VOICE.SESSION_ENDING, expect.anything());
    for (const l of [...svc.endingListeners]) l({ sessionId: 'live_1' });
    expect(send).toHaveBeenCalledWith(IPC.VOICE.SESSION_ENDING, { sessionId: 'live_1' });

    // Another window or another session id is ignored.
    await handlers.get(IPC.VOICE.PLAYBACK_DRAINED)!(createMockHostEvent({ id: id + 1 }), 'live_1');
    await handlers.get(IPC.VOICE.PLAYBACK_DRAINED)!(createMockHostEvent({ id }), 'live_other');
    expect(svc.playbackDrained).not.toHaveBeenCalled();

    // The owning window with the matching session id reaches the service.
    await handlers.get(IPC.VOICE.PLAYBACK_DRAINED)!(createMockHostEvent({ id }), 'live_1');
    expect(svc.playbackDrained).toHaveBeenCalledWith('live_1');
  });
});

describe('accepting the disclosure', () => {
  it('writes it with Voice on, and nothing with Voice off', async () => {
    const { acceptVoiceDisclosure } = await import('../services/voice/disclosure');
    vi.mocked(acceptVoiceDisclosure).mockClear();
    const accept = handlers.get(IPC.VOICE.ACCEPT_DISCLOSURE)!;
    gates.voice = false;
    await accept(createMockHostEvent());
    expect(acceptVoiceDisclosure).not.toHaveBeenCalled();
    gates.voice = true;
    await accept(createMockHostEvent());
    expect(acceptVoiceDisclosure).toHaveBeenCalledTimes(1);
  });
});

describe('handing a 1:1 call over to a group call (#5189, review of #5405)', () => {
  it('M12: the real wiring passes the window\'s data port on, and the window stops owning the call', async () => {
    const { createVoiceDataPort, _resetVoiceDataPortsForTesting } = await import('../services/voice/voice-data-port');
    const { notifyVoiceSessionHandedOver } = await import('../services/voice/voice-handover');
    _resetVoiceDataPortsForTesting();
    group.noteHandedOverDataPort.mockClear();
    const event = createMockHostEvent({ id: 7 });
    const { portId } = createVoiceDataPort({ senderId: 7, windowId: 0, isDestroyed: () => false, sendFrame: () => undefined, sendClose: () => undefined });
    svc.start.mockResolvedValue({ sessionId: 'live_h', answerSdp: ANSWER });
    expect(isVoiceStartResult(await handlers.get(IPC.VOICE.START_SESSION)!(event, { ...MEDIA, dataPortId: portId }))).toBe(true);
    await nextTurn();
    // Item 4's lookup: this window owns the 1:1 call.
    expect(group.lookup?.('live_h')).toBe(7);
    notifyVoiceSessionHandedOver('live_h');
    expect(group.noteHandedOverDataPort).toHaveBeenCalledWith('live_h', portId);
    expect(group.lookup?.('live_h')).toBeNull();
    // Its end is no longer this window's to hear: no SESSION_ENDED for a call the group took over.
    const sent: string[] = [];
    (event.sender as unknown as { send: (c: string) => void }).send = (c) => { sent.push(c); };
    for (const l of svc.endedListeners) l({ sessionId: 'live_h', reason: 'stopped' });
    await nextTurn();
    expect(sent).not.toContain(IPC.VOICE.SESSION_ENDED);
  });
});

