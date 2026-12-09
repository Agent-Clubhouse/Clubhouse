import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  appEvents: new (require('node:events').EventEmitter)(),
  quit: vi.fn(),
  showMessageBox: vi.fn(),
  fromWebContents: vi.fn(),
  mainId: 1 as number | undefined,
}));
vi.mock('electron', () => ({
  app: Object.assign(h.appEvents, { quit: h.quit }),
  dialog: { showMessageBox: h.showMessageBox },
  BrowserWindow: { fromWebContents: h.fromWebContents },
}));
vi.mock('./services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('./telemetry/renderer-bridge', () => ({
  windowKindFor: (wc: { id: number }) => (wc.id === h.mainId ? 'main' : 'popout'),
}));

import { appLog } from './services/log-service';
import { _resetBreadcrumbsForTests, recentBreadcrumbs } from './services/breadcrumbs';
import {
  MAX_RELOADS, RELOAD_WINDOW_MS, _resetRendererRecoveryForTests, installRendererRecovery, takeRendererRecoveryNotice,
} from './renderer-recovery';

function fakeWc(id: number, type = 'window') {
  return { id, getType: () => type, isDestroyed: () => false, reload: vi.fn() };
}
const gone = (wc: unknown, reason: string, exitCode = 1) => h.appEvents.emit('render-process-gone', {}, wc, { reason, exitCode });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T00:00:00Z'));
  vi.mocked(appLog).mockClear();
  h.quit.mockClear();
  h.showMessageBox.mockReset();
  h.fromWebContents.mockReset().mockReturnValue(null);
  _resetBreadcrumbsForTests();
  installRendererRecovery();
});

afterEach(() => {
  vi.useRealTimers();
  h.appEvents.removeAllListeners();
  _resetRendererRecoveryForTests();
});

describe('renderer recovery (#4507)', () => {
  it.each(['crashed', 'oom', 'killed', 'abnormal-exit', 'launch-failed', 'integrity-failure', 'memory-eviction', 'clean-exit'])(
    'logs one core:process line for reason %s',
    (reason) => {
      gone(fakeWc(1), reason, 9);
      const lines = vi.mocked(appLog).mock.calls.filter((c) => c[2] === 'Renderer process gone');
      expect(lines).toHaveLength(1);
      expect(lines[0][0]).toBe('core:process');
      expect(lines[0][1]).toBe(reason === 'clean-exit' ? 'info' : 'error');
      expect(lines[0][3]).toEqual({ meta: { reason, exitCode: 9, windowKind: 'main' } });
    },
  );

  it('records one feedback breadcrumb for a crash', () => {
    gone(fakeWc(1), 'oom', 5);
    const crumbs = recentBreadcrumbs().filter((b) => b.code.startsWith('renderer.gone'));
    expect(crumbs).toEqual([expect.objectContaining({ kind: 'error', code: 'renderer.gone.oom', value: 5 })]);
  });

  it.each(['crashed', 'oom', 'killed'])('reloads the main window after %s and queues the notice once', (reason) => {
    const wc = fakeWc(1);
    gone(wc, reason);
    expect(wc.reload).toHaveBeenCalledTimes(1);
    expect(takeRendererRecoveryNotice(1)).toBe(true);
    expect(takeRendererRecoveryNotice(1)).toBe(false);
  });

  it('reloads a pop-out window without queueing a notice', () => {
    const wc = fakeWc(2);
    gone(wc, 'crashed');
    expect(wc.reload).toHaveBeenCalledTimes(1);
    expect(takeRendererRecoveryNotice(2)).toBe(false);
  });

  it('does nothing beyond the log line on clean-exit', () => {
    const wc = fakeWc(1);
    gone(wc, 'clean-exit', 0);
    expect(wc.reload).not.toHaveBeenCalled();
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(takeRendererRecoveryNotice(1)).toBe(false);
    expect(recentBreadcrumbs().filter((b) => b.code.startsWith('renderer.gone'))).toEqual([]);
  });

  it('logs but never reloads a webview guest', () => {
    const wc = fakeWc(7, 'webview');
    gone(wc, 'crashed');
    expect(wc.reload).not.toHaveBeenCalled();
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(vi.mocked(appLog).mock.calls.some((c) => c[2] === 'Renderer process gone')).toBe(true);
  });

  it('asks Reload or Quit instead of reloading past the cap', async () => {
    h.showMessageBox.mockResolvedValue({ response: 0 });
    const wc = fakeWc(1);
    for (let i = 0; i < MAX_RELOADS; i++) gone(wc, 'crashed');
    expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS);
    expect(h.showMessageBox).not.toHaveBeenCalled();

    gone(wc, 'crashed');
    expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS);
    expect(h.showMessageBox).toHaveBeenCalledTimes(1);
    await flush();
    // Choosing Reload reloads once and starts the count again.
    expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS + 1);
    expect(h.quit).not.toHaveBeenCalled();
    gone(wc, 'crashed');
    expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS + 2);
  });

  it('quits when the person chooses Quit', async () => {
    h.showMessageBox.mockResolvedValue({ response: 1 });
    const wc = fakeWc(1);
    for (let i = 0; i <= MAX_RELOADS; i++) gone(wc, 'oom');
    await flush();
    expect(h.quit).toHaveBeenCalledTimes(1);
    expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS);
  });

  it('shows one dialog at a time', async () => {
    let resolve!: (v: { response: number }) => void;
    h.showMessageBox.mockReturnValue(new Promise((r) => { resolve = r; }));
    const wc = fakeWc(1);
    for (let i = 0; i < MAX_RELOADS + 3; i++) gone(wc, 'crashed');
    expect(h.showMessageBox).toHaveBeenCalledTimes(1);
    resolve({ response: 1 });
    await flush();
  });

  it('counts crashes per window and forgets ones older than the window', () => {
    const wc = fakeWc(1);
    const other = fakeWc(2);
    for (let i = 0; i < MAX_RELOADS; i++) gone(wc, 'crashed');
    gone(other, 'crashed');
    expect(other.reload).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + RELOAD_WINDOW_MS + 1);
    gone(wc, 'crashed');
    expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS + 1);
    expect(h.showMessageBox).not.toHaveBeenCalled();
  });

  it('keeps going when reload throws', () => {
    const wc = fakeWc(1);
    wc.reload.mockImplementation(() => { throw new Error('gone'); });
    expect(() => gone(wc, 'crashed')).not.toThrow();
    expect(takeRendererRecoveryNotice(1)).toBe(false);
  });
});
