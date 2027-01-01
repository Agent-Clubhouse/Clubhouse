import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/clubhouse-test', getVersion: () => '0.42.0' },
  net: { isOnline: () => true },
  safeStorage: {},
  Menu: { getApplicationMenu: () => menu.current },
}));
const menu = vi.hoisted(() => ({ current: null as null | { getMenuItemById: (id: string) => { enabled: boolean } | null } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const broadcast = vi.hoisted(() => vi.fn());
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: broadcast }));

const created = vi.hoisted(() => [] as Array<{ shutdown: ReturnType<typeof vi.fn>; listeners: Array<(s: unknown) => void>; deps: Record<string, unknown> }>);
const fake = vi.hoisted(() => ({
  connected: false,
  exportValue: { host: 'h', options: () => ({ url: 'https://h/x', headers: async () => ({}) }), sessionId: 's' },
}));
vi.mock('./feedback-service', () => ({
  FeedbackService: class {
    listeners: Array<(s: unknown) => void> = [];
    shutdown = vi.fn(async () => {});
    start = vi.fn(async () => {});
    deps: Record<string, unknown>;
    constructor(deps: Record<string, unknown>) { this.deps = deps; created.push(this as never); }
    get telemetryConnected() { return fake.connected; }
    telemetryExport() { return fake.connected ? fake.exportValue : null; }
    onChange(fn: (s: unknown) => void) { this.listeners.push(fn); return () => {}; }
  },
}));

import { IPC } from '../../../shared/ipc-channels';
import { getFeedbackService, getLoadedFeedbackService, isFeedbackEnabled, resetFeedbackService, shutdownFeedback, startFeedback } from './index';
import { getFramebriarTelemetrySource, onFramebriarConnectionChanged, setFramebriarTelemetrySource } from '../../telemetry/destinations/framebriar-source';

beforeEach(() => {
  resetFeedbackService();
  created.length = 0;
  broadcast.mockClear();
  fake.connected = false;
  setFramebriarTelemetrySource(null);
});

describe('feedback wiring', () => {
  it('is always available until quit, with no switch', () => {
    expect(isFeedbackEnabled()).toBe(true);
  });

  it('starts with the app', async () => {
    expect(getLoadedFeedbackService()).toBeNull();
    startFeedback();
    await vi.waitFor(() => {
      expect(created).toHaveLength(1);
      expect((created[0] as unknown as { start: ReturnType<typeof vi.fn> }).start).toHaveBeenCalledTimes(1);
    });
    expect(getLoadedFeedbackService()).toBe(created[0]);
  });

  it('does not call start() if shutdownFeedback runs before the start continuation fires', async () => {
    startFeedback();
    await shutdownFeedback();
    // Flush any queued microtasks from startFeedback's .then continuation.
    await Promise.resolve();
    await Promise.resolve();
    for (const inst of created) {
      expect((inst as unknown as { start: ReturnType<typeof vi.fn> }).start).not.toHaveBeenCalled();
    }
    expect(getLoadedFeedbackService()).toBeNull();
  });

  it('deduplicates concurrent getFeedbackService() calls to a single instance', async () => {
    const [a, b] = await Promise.all([getFeedbackService(), getFeedbackService()]);
    expect(a).toBe(b);
    expect(created).toHaveLength(1);
  });

  it('does not turn report.diagnostics on: the app wiring passes no reportDiagnosticsField', async () => {
    await getFeedbackService();
    expect(created).toHaveLength(1);
    // The diagnostics excerpt source is wired; only the frozen report field stays off (feedback-diagnostics-v1.ts).
    expect(created[0].deps).toMatchObject({ diagnostics: expect.any(Function) });
    expect(created[0].deps).not.toHaveProperty('reportDiagnosticsField');
  });

  it('broadcasts status changes to every window', async () => {
    await getFeedbackService();
    created[0].listeners[0]({ connected: true });
    expect(broadcast).toHaveBeenCalledWith(IPC.FEEDBACK.STATUS_CHANGED, { connected: true });
  });

  it('enables the capture shortcut menu item exactly when feedback can capture, and disables it at quit (#2101)', async () => {
    const item = { enabled: false };
    menu.current = { getMenuItemById: (id: string) => (id === 'feedback-capture' ? item : null) };
    try {
      await getFeedbackService();
      const notify = (status: unknown) => created[0].listeners.forEach((l) => l(status));
      notify({ canCapture: true });
      expect(item.enabled).toBe(true);
      notify({ canCapture: false });
      expect(item.enabled).toBe(false);
      notify({ canCapture: true });
      await shutdownFeedback();
      expect(item.enabled).toBe(false);
    } finally {
      menu.current = null;
    }
  });

  it('cannot be started again after quit', async () => {
    await getFeedbackService();
    await shutdownFeedback();
    expect(created[0].shutdown).toHaveBeenCalledTimes(1);
    expect(isFeedbackEnabled()).toBe(false);
    await expect(getFeedbackService()).rejects.toThrow(/quitting/);
  });

  it('cancels an in-flight load if quit begins while the chunk is loading', async () => {
    const loading = getFeedbackService();
    const shuttingDown = shutdownFeedback();
    await expect(loading).rejects.toThrow(/quitting/);
    await shuttingDown;
    expect(created).toHaveLength(0);
  });

  it('gives telemetry a Framebriar source and announces connection changes once each', async () => {
    await getFeedbackService();
    const source = getFramebriarTelemetrySource()!;
    expect(source()).toBeNull();
    const changed = vi.fn();
    const off = onFramebriarConnectionChanged(changed);
    const fire = () => created[0].listeners.forEach((fn) => fn({}));
    fire();
    expect(changed).not.toHaveBeenCalled();
    fake.connected = true;
    fire();
    fire();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(source()).toBe(fake.exportValue);
    fake.connected = false;
    fire();
    expect(changed).toHaveBeenCalledTimes(2);
    off();
  });

  it('drops the telemetry source when Feedback stops at quit, and tells telemetry', async () => {
    await getFeedbackService();
    fake.connected = true;
    const changed = vi.fn();
    const off = onFramebriarConnectionChanged(changed);
    await shutdownFeedback();
    expect(getFramebriarTelemetrySource()).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
    off();
  });
});

