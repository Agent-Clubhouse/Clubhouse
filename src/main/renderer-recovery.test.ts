import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  appEvents: new (require('node:events').EventEmitter)(),
  quit: vi.fn(),
  showMessageBox: vi.fn(),
  fromWebContents: vi.fn(),
  mainId: 1 as number | undefined,
  existing: [] as unknown[],
}));
vi.mock('electron', () => ({
  app: Object.assign(h.appEvents, { quit: h.quit }),
  dialog: { showMessageBox: h.showMessageBox },
  BrowserWindow: { fromWebContents: h.fromWebContents, getAllWindows: () => h.existing },
}));
vi.mock('./services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('./telemetry/renderer-bridge', () => ({
  windowKindFor: (wc: { id: number }) => (wc.id === h.mainId ? 'main' : 'popout'),
}));

vi.mock('./services/one-time-notices', () => {
  const pending = new Map<number, import('../shared/one-time-notices').AppNotice>();
  return {
    postNotice: vi.fn((notice: import('../shared/one-time-notices').AppNotice, id: number) => { pending.set(id, notice); }),
    notices: {
      pauseWindow: vi.fn(),
      forgetWindow: (id: number) => { pending.delete(id); },
      takePendingNotices: (id: number) => {
        const notice = pending.get(id);
        pending.delete(id);
        return notice ? [notice] : [];
      },
    },
  };
});
import { notices, postNotice } from './services/one-time-notices';
const takeRecoveryNotice = (id: number) => notices.takePendingNotices(id, true).some(notice => notice.id === 'renderer-recovery');
import { appLog } from './services/log-service';
import { _resetBreadcrumbsForTests, recentBreadcrumbs } from './services/breadcrumbs';
import {
  MAX_RELOADS, RELOAD_WINDOW_MS, _resetRendererRecoveryForTests, clearWindowClosing, installRendererRecovery,
  markAppQuitting,
} from './renderer-recovery';

const { EventEmitter } = require('node:events') as typeof import('node:events');

type FakeWc = InstanceType<typeof EventEmitter> & { id: number; getType: () => string; isDestroyed: () => boolean; reload: ReturnType<typeof vi.fn>; destroyed: boolean };
type FakeWin = InstanceType<typeof EventEmitter> & { webContents: FakeWc; isDestroyed: () => boolean; gone: boolean };
const wins = new Map<number, FakeWin>();

/** A fake webContents with an owning fake window (not for guests), announced as `browser-window-created`. */
function fakeWc(id: number, type = 'window', announce = true): FakeWc {
  const wc = Object.assign(new EventEmitter(), {
    id, getType: () => type, isDestroyed: () => wc.destroyed, reload: vi.fn(), destroyed: false,
  }) as FakeWc;
  if (type === 'window') {
    const win = Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => win.gone, gone: false }) as FakeWin;
    wins.set(id, win);
    if (announce) h.appEvents.emit('browser-window-created', {}, win);
  }
  return wc;
}
/** The window is destroyed: gone, then its webContents emits `destroyed`. */
function destroy(wc: FakeWc): void {
  const win = wins.get(wc.id);
  if (win) win.gone = true;
  wc.destroyed = true;
  wc.emit('destroyed');
}
const gone = (wc: unknown, reason: string, exitCode = 1) => h.appEvents.emit('render-process-gone', {}, wc, { reason, exitCode });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

beforeEach(() => {
  vi.mocked(postNotice).mockClear();
  notices.forgetWindow(1);
  notices.forgetWindow(2);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T00:00:00Z'));
  vi.mocked(appLog).mockClear();
  h.quit.mockClear();
  h.showMessageBox.mockReset();
  wins.clear();
  h.existing = [];
  h.fromWebContents.mockReset().mockImplementation((wc: { id: number }) => wins.get(wc.id) ?? null);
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
    expect(postNotice).toHaveBeenCalledWith(expect.objectContaining({ text: 'The window was reloaded after a crash. Your agents kept running.', kind: 'info', once: false, mainOnly: true }), 1);
    expect(takeRecoveryNotice(1)).toBe(true);
    expect(takeRecoveryNotice(1)).toBe(false);
  });

  it('reloads a pop-out window without queueing a notice', () => {
    const wc = fakeWc(2);
    gone(wc, 'crashed');
    expect(wc.reload).toHaveBeenCalledTimes(1);
    expect(takeRecoveryNotice(2)).toBe(false);
  });

  it('does nothing beyond the log line on clean-exit', () => {
    const wc = fakeWc(1);
    gone(wc, 'clean-exit', 0);
    expect(wc.reload).not.toHaveBeenCalled();
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(takeRecoveryNotice(1)).toBe(false);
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
    expect(takeRecoveryNotice(1)).toBe(false);
  });

  describe('shutdown, closing and destroyed windows', () => {
    it('keeps recovering after a before-quit that was cancelled', () => {
      const wc = fakeWc(1);
      h.appEvents.emit('before-quit', { preventDefault: vi.fn() });
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(1);
    });

    it('recovers a window again once its cancelled close is cleared', () => {
      const wc = fakeWc(1);
      wins.get(1)!.emit('close', { defaultPrevented: false });
      gone(wc, 'crashed');
      expect(wc.reload).not.toHaveBeenCalled();
      clearWindowClosing(1);
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(1);
    });

    it('does not reload a crash once the quit is committed, but still logs it', () => {
      const wc = fakeWc(1);
      markAppQuitting();
      gone(wc, 'crashed');
      expect(wc.reload).not.toHaveBeenCalled();
      expect(h.showMessageBox).not.toHaveBeenCalled();
      expect(takeRecoveryNotice(1)).toBe(false);
      expect(vi.mocked(appLog).mock.calls.some((c) => c[2] === 'Renderer process gone')).toBe(true);
    });

    it('does not show the cap dialog during shutdown (will-quit)', () => {
      const wc = fakeWc(1);
      for (let i = 0; i < MAX_RELOADS; i++) gone(wc, 'crashed');
      h.appEvents.emit('will-quit');
      gone(wc, 'crashed');
      expect(h.showMessageBox).not.toHaveBeenCalled();
      expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS);
    });

    it('ignores a pending dialog answered after the quit is committed', async () => {
      let resolve!: (v: { response: number }) => void;
      h.showMessageBox.mockReturnValue(new Promise((r) => { resolve = r; }));
      const wc = fakeWc(1);
      for (let i = 0; i <= MAX_RELOADS; i++) gone(wc, 'crashed');
      expect(h.showMessageBox).toHaveBeenCalledTimes(1);
      expect(takeRecoveryNotice(1)).toBe(true); // from the three earlier reloads
      markAppQuitting();
      resolve({ response: 0 });
      await flush();
      expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS);
      expect(takeRecoveryNotice(1)).toBe(false);
    });

    it('ignores a Quit answer that arrives after the window was destroyed', async () => {
      let resolve!: (v: { response: number }) => void;
      h.showMessageBox.mockReturnValue(new Promise((r) => { resolve = r; }));
      const wc = fakeWc(1);
      for (let i = 0; i <= MAX_RELOADS; i++) gone(wc, 'crashed');
      destroy(wc);
      resolve({ response: 1 });
      await flush();
      expect(h.quit).not.toHaveBeenCalled();
    });

    it('lets a Reload answer that arrives after the window was destroyed touch nothing', async () => {
      let resolve!: (v: { response: number }) => void;
      h.showMessageBox.mockReturnValue(new Promise((r) => { resolve = r; }));
      const wc = fakeWc(1);
      for (let i = 0; i <= MAX_RELOADS; i++) gone(wc, 'crashed');
      destroy(wc);
      resolve({ response: 0 });
      await flush();
      expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS);
      expect(takeRecoveryNotice(1)).toBe(false);
      expect(h.quit).not.toHaveBeenCalled();
      // The count was not reset by the stale answer: a window reusing the id starts clean either way.
      const next = fakeWc(1);
      gone(next, 'crashed');
      expect(next.reload).toHaveBeenCalledTimes(1);
    });

    it('recovers a window whose close was prevented by a later handler', async () => {
      const wc = fakeWc(1);
      const win = wins.get(1)!;
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      win.on('close', (e: typeof event) => e.preventDefault());
      win.emit('close', event);
      await flush();
      expect(event.defaultPrevented).toBe(true);
      expect(win.isDestroyed()).toBe(false);
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(1);
      expect(takeRecoveryNotice(1)).toBe(true);
    });

    it('stops recovering once a later close attempt goes through', () => {
      const wc = fakeWc(1);
      const win = wins.get(1)!;
      win.emit('close', { defaultPrevented: true });
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(1);
      win.emit('close', { defaultPrevented: false });
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(1);
    });

    it('tracks a window created before install: closing blocks recovery, destroy cleans up', () => {
      h.appEvents.removeAllListeners();
      _resetRendererRecoveryForTests();
      const wc = fakeWc(1, 'window', false);
      h.existing = [wins.get(1)];
      installRendererRecovery();
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(1);
      wins.get(1)!.emit('close', { defaultPrevented: false });
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(1);
      destroy(wc);
      expect(takeRecoveryNotice(1)).toBe(false);
    });

    it('does not reload a window that is closing', () => {
      const wc = fakeWc(1);
      wins.get(1)!.emit('close', { defaultPrevented: false });
      gone(wc, 'killed');
      expect(wc.reload).not.toHaveBeenCalled();
      expect(takeRecoveryNotice(1)).toBe(false);
    });

    it('does not reload or show a dialog for destroyed contents', () => {
      const wc = fakeWc(1);
      for (let i = 0; i < MAX_RELOADS; i++) gone(wc, 'crashed');
      wc.destroyed = true;
      gone(wc, 'crashed');
      expect(wc.reload).toHaveBeenCalledTimes(MAX_RELOADS);
      expect(h.showMessageBox).not.toHaveBeenCalled();
    });

    it('shows no dialog and does not use an unparented one when the window is gone', () => {
      const wc = fakeWc(1);
      for (let i = 0; i < MAX_RELOADS; i++) gone(wc, 'crashed');
      wins.get(1)!.gone = true;
      gone(wc, 'crashed');
      wins.delete(1);
      gone(wc, 'crashed');
      expect(h.showMessageBox).not.toHaveBeenCalled();
    });

    it('drops crash counts and the unread notice when the window is destroyed', () => {
      const wc = fakeWc(1);
      for (let i = 0; i < MAX_RELOADS; i++) gone(wc, 'crashed');
      destroy(wc);
      expect(takeRecoveryNotice(1)).toBe(false);
      // A new window reusing the id starts with a clean count.
      const next = fakeWc(1);
      gone(next, 'crashed');
      expect(next.reload).toHaveBeenCalledTimes(1);
      expect(h.showMessageBox).not.toHaveBeenCalled();
    });
  });
});
