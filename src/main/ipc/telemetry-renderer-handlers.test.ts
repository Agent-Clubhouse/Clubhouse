import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { fromWebContents, onHandlers, handleHandlers } = vi.hoisted(() => ({
  fromWebContents: vi.fn(),
  onHandlers: new Map<string, (...args: unknown[]) => void>(),
  handleHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents,
  },
  ipcMain: {
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      onHandlers.set(channel, listener);
    }),
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handleHandlers.set(channel, handler);
    }),
  },
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

const {
  initRendererBridge,
  handleRendererEmit,
  handleRendererReady,
  getTelemetryState,
} = vi.hoisted(() => ({
  initRendererBridge: vi.fn(),
  handleRendererEmit: vi.fn(),
  handleRendererReady: vi.fn(),
  getTelemetryState: vi.fn(() => ({ enabled: false, level: null })),
}));

vi.mock('../telemetry/renderer-bridge', () => ({
  initRendererBridge,
  handleRendererEmit,
  handleRendererReady,
  getTelemetryState,
}));

import { IPC } from '../../shared/ipc-channels';
import { appLog } from '../services/log-service';
import { HOST_SENDER_REFUSED_ERROR, setHostEntryUrl } from './host-sender';
import { registerTelemetryRendererHandlers } from './telemetry-renderer-handlers';
import { createMockHostEvent, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';

describe('registerTelemetryRendererHandlers (#4991)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    onHandlers.clear();
    handleHandlers.clear();
    setHostEntryUrl(TEST_HOST_ENTRY_URL);
    fromWebContents.mockReturnValue({ isDestroyed: () => false });
    registerTelemetryRendererHandlers({
      getMainWebContentsId: () => 1,
      getConfiguredLevel: () => 'standard',
    });
  });

  afterEach(() => {
    setHostEntryUrl(null);
  });

  it('forwards valid host events to the renderer telemetry bridge', () => {
    const hostEvent = createMockHostEvent();
    const batch = { v: 1, items: [] };
    const marks = { firstPaintMs: 42 };

    onHandlers.get(IPC.TELEMETRY.EMIT)!(hostEvent, batch);
    expect(handleRendererEmit).toHaveBeenCalledWith(hostEvent.sender, batch);

    onHandlers.get(IPC.TELEMETRY.RENDERER_READY)!(hostEvent, marks);
    expect(handleRendererReady).toHaveBeenCalledWith(hostEvent.sender, marks);

    expect(handleHandlers.get(IPC.TELEMETRY.GET_STATE)!(hostEvent)).toEqual({ enabled: false, level: null });
    expect(getTelemetryState).toHaveBeenCalledTimes(1);
    expect(appLog).not.toHaveBeenCalled();
  });

  it.each([
    [IPC.TELEMETRY.EMIT, 'destroyed_or_missing_sender', () => createMockHostEvent({ destroyed: true })],
    [IPC.TELEMETRY.EMIT, 'null_sender_frame', () => createMockHostEvent({ nullSenderFrame: true })],
    [IPC.TELEMETRY.RENDERER_READY, 'destroyed_or_missing_sender', () => createMockHostEvent({ destroyed: true })],
    [IPC.TELEMETRY.RENDERER_READY, 'null_sender_frame', () => createMockHostEvent({ nullSenderFrame: true })],
  ] as const)(
    'refuses closing-window teardown on %s (%s) without emitting a core:security warn',
    (channel, reason, makeEvent) => {
      const listener = onHandlers.get(channel)!;
      expect(() => listener(makeEvent(), { v: 1, items: [] })).not.toThrow();

      expect(handleRendererEmit).not.toHaveBeenCalled();
      expect(handleRendererReady).not.toHaveBeenCalled();
      expect(appLog).toHaveBeenCalledWith(
        'core:security',
        'debug',
        'Blocked IPC request from non-host sender',
        expect.objectContaining({ meta: { channel, reason } }),
      );
      expect(appLog).not.toHaveBeenCalledWith('core:security', 'warn', expect.anything(), expect.anything());
    },
  );

  it.each([IPC.TELEMETRY.EMIT, IPC.TELEMETRY.RENDERER_READY] as const)(
    'still logs core:security warn for untrusted non-teardown senders on %s',
    (channel) => {
      const listener = onHandlers.get(channel)!;
      const untrustedCases = [
        ['subframe_sender', () => createMockHostEvent({ subframeUrl: 'https://frame.example/page.html' })],
        ['non_window_sender', () => createMockHostEvent({ type: 'webview', url: 'https://example.com/' })],
        ['disallowed_entry_url', () => createMockHostEvent({ url: 'https://evil.example/' })],
        ['no_browser_window', () => {
          fromWebContents.mockReturnValueOnce(null);
          return createMockHostEvent({ url: TEST_HOST_ENTRY_URL });
        }],
      ] as const;

      for (const [reason, makeEvent] of untrustedCases) {
        vi.mocked(appLog).mockClear();
        expect(() => listener(makeEvent(), { v: 1, items: [] })).not.toThrow();
        expect(handleRendererEmit).not.toHaveBeenCalled();
        expect(handleRendererReady).not.toHaveBeenCalled();
        expect(appLog).toHaveBeenCalledWith(
          'core:security',
          'warn',
          'Blocked IPC request from non-host sender',
          expect.objectContaining({ meta: { channel, reason } }),
        );
      }
    },
  );

  it('keeps warn logging and refusal error on GET_STATE invoke handler', () => {
    const handler = handleHandlers.get(IPC.TELEMETRY.GET_STATE)!;
    const destroyedEvent = createMockHostEvent({ destroyed: true });

    expect(() => handler(destroyedEvent)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(getTelemetryState).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: IPC.TELEMETRY.GET_STATE, reason: 'destroyed_or_missing_sender' } }),
    );
  });
});
