/**
 * Remote voice IPC: a call belongs to the window that started it, and that
 * window's page going away hangs up and stops the heartbeat.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { RemoteVoiceCaller, type RemoteVoiceDeps, type RemoteVoiceRequest } from '../services/annex-voice-remote';
import { _resetVoiceRemoteHandlersForTesting, registerVoiceRemoteHandlers } from './voice-remote-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const OFFER = 'v=0\r\no=- 1 2 IN IP4 192.168.1.20\r\na=ice-pwd:OFFERSECRETPWD\r\n';
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 10.0.0.9\r\na=ice-pwd:ANSWERSECRETPWD\r\n';
const SID = `vb_${'a'.repeat(32)}`;

installTestHostEntryUrl();

let requests: RemoteVoiceRequest[];
let frames: unknown[];
let log: ReturnType<typeof vi.fn<RemoteVoiceDeps['log']>>;
let deps: RemoteVoiceDeps;

beforeEach(() => {
  vi.useFakeTimers();
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: Handler) => { handlers.set(channel, handler); }) as never);
  requests = [];
  frames = [];
  log = vi.fn<RemoteVoiceDeps['log']>();
  _resetVoiceRemoteHandlersForTesting();
  deps = {
    request: async (_machine, input) => {
      requests.push(input);
      const body = input.method === 'POST' ? { sessionId: SID, answerSdp: ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' } : { ended: true };
      return { status: 200, body: Buffer.from(JSON.stringify(body)) };
    },
    peerState: () => 'connected',
    isVoiceEnabled: () => true,
    isDisclosureAccepted: () => true,
    supportsPut: false,
    log,
    sendFrame: (_machine, frame) => { frames.push(frame); },
  };
  registerVoiceRemoteHandlers(new RemoteVoiceCaller(deps));
});
afterEach(() => { vi.useRealTimers(); });

async function startCall() {
  const event = createMockHostEvent({ id: 41 });
  const result = await handlers.get(IPC.VOICE_REMOTE.START)!(event, 'macmini', { transport: 'webrtc', offerSdp: OFFER });
  expect(result).toMatchObject({ ok: true, sessionId: SID });
  return { event, sender: event.sender as unknown as NodeJS.EventEmitter };
}

describe('remote voice IPC', () => {
  it('a page leaving before caller setup finishes never sends a start', async () => {
    const event = createMockHostEvent({ id: 41 });
    const pending = handlers.get(IPC.VOICE_REMOTE.START)!(event, 'macmini', { transport: 'webrtc', offerSdp: OFFER });
    (event.sender as unknown as NodeJS.EventEmitter).emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(await pending).toEqual({ ok: false, code: 'cancelled' });
    expect(requests).toEqual([]);
    expect(frames).toEqual([]);
  });

  it('a new page starting a call cannot claim the previous page\'s pending start', async () => {
    let answer!: (response: { status: number; body: Buffer }) => void;
    vi.spyOn(deps, 'request')
      .mockImplementationOnce(async (_machine, input) => {
        requests.push(input);
        return new Promise((resolve) => { answer = resolve; });
      })
      .mockResolvedValueOnce({ status: 409, body: Buffer.from(JSON.stringify({ code: 'busy' })) });
    const event = createMockHostEvent({ id: 41 });
    const sender = event.sender as unknown as NodeJS.EventEmitter;
    const start = handlers.get(IPC.VOICE_REMOTE.START)!;
    const pending = start(event, 'macmini', { transport: 'webrtc', offerSdp: OFFER });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(await start(event, 'macmini', { transport: 'webrtc', offerSdp: OFFER })).toEqual({ ok: false, code: 'busy' });
    answer({ status: 200, body: Buffer.from(JSON.stringify({ sessionId: SID, answerSdp: ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' })) });
    expect(await pending).toEqual({ ok: false, code: 'cancelled' });
    expect(requests.filter((r) => r.method === 'DELETE')).toEqual([
      expect.objectContaining({ path: `/api/v1/mobile/voice/session/${SID}`, timeoutMs: 10_000 }),
    ]);
    const beats = frames.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(frames).toHaveLength(beats);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['the window closing', (s: NodeJS.EventEmitter) => s.emit('destroyed')],
    ['its renderer going away', (s: NodeJS.EventEmitter) => s.emit('render-process-gone', {}, { reason: 'crashed' })],
    ['a reload or navigation', (s: NodeJS.EventEmitter) => s.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
  ])('%s hangs up and stops the heartbeat', async (_label, leave) => {
    const { sender } = await startCall();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(frames).toHaveLength(2);
    leave(sender);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.filter((r) => r.method === 'DELETE').map((r) => r.path)).toEqual([`/api/v1/mobile/voice/session/${SID}`]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(frames).toHaveLength(2);
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it('hang-up from the window stops the heartbeat; another window can\'t', async () => {
    await startCall();
    await handlers.get(IPC.VOICE_REMOTE.STOP)!(createMockHostEvent({ id: 99 }), SID);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(frames).toHaveLength(2);
    await handlers.get(IPC.VOICE_REMOTE.STOP)!(createMockHostEvent({ id: 41 }), SID);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(frames).toHaveLength(2);
    expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  it('no SDP or IP reaches a frame or a log line', async () => {
    const { sender } = await startCall();
    await vi.advanceTimersByTimeAsync(30_000);
    sender.emit('destroyed');
    await vi.advanceTimersByTimeAsync(0);
    const text = JSON.stringify([frames, log.mock.calls]);
    for (const leak of ['v=0', 'ice-pwd', 'OFFERSECRETPWD', 'ANSWERSECRETPWD', '192.168.1.20', '10.0.0.9']) expect(text).not.toContain(leak);
  });

  it('only the owning window can report playbackDrained, and never after stop', async () => {
    await startCall();
    expect(frames).toEqual([{ type: 'voice.heartbeat', sessionId: SID, seq: 1 }]);
    const drainHandler = handlers.get(IPC.VOICE_REMOTE.PLAYBACK_DRAINED);
    expect(drainHandler).toBeTypeOf('function');
    // Another window cannot trigger drain.
    await drainHandler!(createMockHostEvent({ id: 99 }), SID);
    expect(frames).toHaveLength(1);
    // Stop / DELETE prevents drain.
    await handlers.get(IPC.VOICE_REMOTE.STOP)!(createMockHostEvent({ id: 41 }), SID);
    await drainHandler!(createMockHostEvent({ id: 41 }), SID);
    expect(frames).toHaveLength(1);
  });
});
