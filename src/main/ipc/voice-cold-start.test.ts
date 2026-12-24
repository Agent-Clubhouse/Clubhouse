import { expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { registerVoiceRemoteHandlers } from './voice-remote-handlers';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  evaluated: vi.fn(),
  wire: vi.fn(),
  consent: vi.fn(() => true),
  request: vi.fn(async (machine: string) => ({
    status: 200,
    body: Buffer.from(JSON.stringify({
      sessionId: 'vb_' + machine.repeat(32), answerSdp: 'v=0\r\nanswer', expiresAt: '2099-01-01T00:00:00.000Z',
    })),
  })),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/voice/voice-credentials', () => ({ isVoiceEnabled: () => true }));
vi.mock('../services/voice/disclosure', () => ({ isVoiceDisclosureAccepted: h.consent }));
vi.mock('../services/annex-client', () => ({
  remoteVoicePeerState: () => 'connected',
  requestRemoteVoice: h.request,
  sendRemoteVoiceFrame: vi.fn(),
  setRemoteVoiceFrameHandler: h.wire,
}));
vi.mock('../services/annex-voice-remote', async (original) => {
  h.evaluated();
  return original<typeof import('../services/annex-voice-remote')>();
});

it('registers cold and admits concurrent first calls to two peers through one caller', async () => {
  installTestHostEntryUrl();
  registerVoiceRemoteHandlers();
  expect(h.evaluated).not.toHaveBeenCalled();
  expect(h.wire).not.toHaveBeenCalled();
  const start = h.handlers.get(IPC.VOICE_REMOTE.START)!;
  const offer = { transport: 'webrtc', offerSdp: 'v=0\r\noffer' };
  const results = await Promise.all(['a', 'b'].map((machine, i) =>
    start(createMockHostEvent({ id: i + 1 }), machine, offer)));
  const stop = h.handlers.get(IPC.VOICE_REMOTE.STOP)!;
  try {
    expect(results).toMatchObject(['a', 'b'].map(machine => ({ ok: true, sessionId: 'vb_' + machine.repeat(32) })));
    expect(h.evaluated).toHaveBeenCalledTimes(1);
    expect(h.wire).toHaveBeenCalledTimes(1);
    expect(h.consent).toHaveBeenCalledTimes(2);
    expect(h.request).toHaveBeenCalledTimes(2);
    h.consent.mockReturnValue(false);
    expect(await start(createMockHostEvent({ id: 3 }), 'c', offer)).toMatchObject({ ok: false, code: 'disclosure' });
    expect(h.request).toHaveBeenCalledTimes(2);
  } finally {
    await stop(createMockHostEvent({ id: 1 }), 'vb_' + 'a'.repeat(32));
    await stop(createMockHostEvent({ id: 2 }), 'vb_' + 'b'.repeat(32));
  }
});
