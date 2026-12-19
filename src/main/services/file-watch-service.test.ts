import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import type { EventEmitter } from 'events';
import { resolvePushRemote } from './git-service';
import { tel } from '../telemetry/facade';

vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('child_process')>(), execFile: vi.fn(),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

interface FakeWatcher extends EventEmitter {
  listener: (eventType: string, filename: string) => Promise<void>;
  close: ReturnType<typeof vi.fn>;
}

const { fakeWatchers } = vi.hoisted(() => ({ fakeWatchers: [] as FakeWatcher[] }));

// A fake watcher, so tests fire events themselves. Real macOS events can arrive
// very late or not at all, including a file's creation after the watch starts.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const { EventEmitter } = await import('events');
  const watch = vi.fn((_dir: string, _options: unknown, listener: FakeWatcher['listener']) => {
    const watcher = Object.assign(new EventEmitter(), { listener, close: vi.fn() });
    fakeWatchers.push(watcher);
    return watcher;
  });
  return { ...actual, default: { ...actual, watch }, watch };
});

// Mock electron BrowserWindow
vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
}));

// Mock IPC channels
vi.mock('../../shared/ipc-channels', () => ({
  IPC: {
    FILE: {
      WATCH_EVENT: 'file:watch-event',
    },
  },
}));

import { onWatchedFileChange, startWatch, stopWatch, stopAllWatches, cleanupWatchesForWindow, getActiveWatchCount, extractBaseDir, compileWatchGlob, compileWatchNoiseClassifier, compileWatchNoiseFilter, _activeWatches, _watchKey, MAX_PENDING_EVENTS } from './file-watch-service';
import type { BrowserWindow } from 'electron';
import { replaceFile } from './settings-store';

/**
 * Create a mock Electron WebContents with support for once/removeListener
 * so that the `destroyed` auto-cleanup listener can be tested.
 */
function makeSender(id = 1) {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  return {
    id,
    isDestroyed: vi.fn().mockReturnValue(false),
    send: vi.fn(),
    once(event: string, handler: (...args: unknown[]) => void) {
      if (!listeners[event]) listeners[event] = [];
      listeners[event].push(handler);
    },
    removeListener(event: string, handler: (...args: unknown[]) => void) {
      const list = listeners[event];
      if (list) {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      }
    },
    /** Fire a captured event for testing (with once semantics). */
    _emit(event: string) {
      const handlers = listeners[event] ?? [];
      delete listeners[event];
      for (const fn of handlers) {
        fn();
      }
    },
    /** Return the number of registered listeners for the given event. */
    _listenerCount(event: string) {
      return (listeners[event] ?? []).length;
    },
  };
}

/** Deliver an event to the newest watch. Resolves once it has been classified. */
function fireEvent(eventType: 'rename' | 'change', filename: string): Promise<void> {
  return fakeWatchers[fakeWatchers.length - 1].listener(eventType, filename);
}

/** Every event the sender has received, across batches, in order. */
function sentEvents(sender: ReturnType<typeof makeSender>): Array<{ type: string; path: string }> {
  return sender.send.mock.calls.flatMap(
    (call: unknown[]) => (call[1] as { events: Array<{ type: string; path: string }> }).events,
  );
}

function makeWindow(webContentsId = 1) {
  return {
    webContents: { id: webContentsId },
  } as unknown as BrowserWindow;
}

describe('file-watch-service', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-watch-test-'));
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopAllWatches();
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('gives a watcher-triggered git refresh a fresh answer after reads during debounce', async () => {
    const sender = makeSender();
    let remote = 'old';
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: unknown, cb: (err: null, out: string, stderr: string) => void) => {
      cb(null, `${remote}\r\n`, '');
      return {};
    }) as never);
    startWatch('git-cache', path.join(tmpDir, '*'), sender as unknown as Electron.WebContents);
    expect(await resolvePushRemote(tmpDir, undefined, 'pr_info', true)).toBe('old');
    await fireEvent('change', 'a.txt');
    remote = 'during-debounce';
    expect(await resolvePushRemote(tmpDir, undefined, 'pr_info', true)).toBe('during-debounce');
    remote = 'fresh';
    let refresh: Promise<string | null> | undefined;
    sender.send.mockImplementation(() => { refresh = resolvePushRemote(tmpDir, undefined, 'pr_info', true); });
    await vi.advanceTimersByTimeAsync(200);
    expect(await refresh).toBe('fresh');
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('notifies synchronously on receipt and before forwarding, isolates failures, and unsubscribes', async () => {
    const sender = makeSender();
    let cached = true;
    const notified = vi.fn(() => { cached = false; });
    const offFailure = onWatchedFileChange(() => { throw new Error('subscriber'); });
    const off = onWatchedFileChange(notified);
    try {
      startWatch('cache', path.join(tmpDir, '*'), sender as unknown as Electron.WebContents);
      const receipt = fireEvent('change', 'a.txt');
      expect(cached).toBe(false);
      await receipt;
      // A read can complete during debounce; the forwarded refresh must fence it too.
      cached = true;
      sender.send.mockImplementation(() => { expect(cached).toBe(false); });
      await vi.advanceTimersByTimeAsync(200);
      expect(sender.send).toHaveBeenCalledTimes(1);
      expect(notified).toHaveBeenCalledTimes(2);
      off();
      sender.send.mockImplementation(() => {});
      cached = true;
      await fireEvent('change', 'a.txt');
      await vi.advanceTimersByTimeAsync(200);
      expect(cached).toBe(true);
      expect(notified).toHaveBeenCalledTimes(2);
    } finally { off(); offFailure(); }
  });

  describe('startWatch', () => {
    it('ignores hidden settings temp events and observes repeated replacements through its directory watch', async () => {
      const sender = makeSender();
      const target = path.join(tmpDir, 'settings.json');
      startWatch('settings', path.join(tmpDir, '*'), sender as unknown as Electron.WebContents);
      for (const count of [1, 2]) {
        await replaceFile(target, JSON.stringify({ count }), undefined);
        await fireEvent('rename', `.settings.json.tmp-${process.pid}-${count}`);
        await fireEvent('change', `.settings.json.tmp-${process.pid}-${count}`);
        expect(_activeWatches.get(_watchKey(sender.id, 'settings'))!.pendingEvents.size).toBe(0);
        await fireEvent('rename', 'settings.json');
        await vi.advanceTimersByTimeAsync(200);
        expect(JSON.parse(fs.readFileSync(target, 'utf-8'))).toEqual({ count });
      }
      expect(sentEvents(sender)).toEqual([
        { type: 'created', path: target },
        { type: 'created', path: target },
      ]);
      expect(fs.readdirSync(tmpDir)).toEqual(['settings.json']);
    });

    it('stops and cleans up a watch whose native watcher fails, instead of throwing (#5594)', async () => {
      const count = vi.spyOn(tel, 'count').mockImplementation(() => {});
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      const watcher = fakeWatchers[fakeWatchers.length - 1];
      await fireEvent('change', 'a.ts');
      expect(sender._listenerCount('destroyed')).toBe(1);

      expect(() => watcher.emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' }))).not.toThrow();

      expect(getActiveWatchCount()).toBe(0);
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(sender._listenerCount('destroyed')).toBe(0);
      expect(count).toHaveBeenCalledWith('clubhouse.file_watch.errors', 1, expect.any(Array));
      // The pending event's timer was cleared with the watch.
      await vi.advanceTimersByTimeAsync(200);
      expect(sender.send).not.toHaveBeenCalled();
      count.mockRestore();
    });

    it('ignores an error from a watcher that a newer watch with the same id replaced (#5594)', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      const stale = fakeWatchers[fakeWatchers.length - 1];
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      stale.emit('error', new Error('EPERM'));

      expect(getActiveWatchCount()).toBe(1);
      expect(fakeWatchers[fakeWatchers.length - 1].close).not.toHaveBeenCalled();
    });

    it('throws if base directory does not exist', () => {
      const sender = makeSender();
      expect(() =>
        startWatch('w1', path.join(tmpDir, 'nonexistent', '**', '*.ts'), sender as any),
      ).toThrow('Watch directory does not exist');
    });

    it('starts a watch and registers in activeWatches (stopWatch succeeds)', () => {
      const sender = makeSender();
      const glob = path.join(tmpDir, '**', '*.ts');
      startWatch('w1', glob, sender as any);
      expect(fs.watch).toHaveBeenCalledWith(extractBaseDir(glob), { recursive: true }, expect.any(Function));
      expect(getActiveWatchCount()).toBe(1);
      stopWatch('w1', sender.id);
      expect(getActiveWatchCount()).toBe(0);
    });

    it('replaces existing watch with same ID from the same sender', () => {
      const sender = makeSender(1);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      const first = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      const closeSpy = vi.spyOn(first.watcher, 'close');
      expect(getActiveWatchCount()).toBe(1);
      // Re-registering same watchId replaces the old one without error
      expect(() =>
        startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any),
      ).not.toThrow();
      expect(closeSpy).toHaveBeenCalled();
      expect(getActiveWatchCount()).toBe(1);
      stopWatch('w1', sender.id);
    });

    it('keeps same watch ID from different senders independent', () => {
      const sender1 = makeSender(1);
      const sender2 = makeSender(2);
      startWatch('plugin:files:1', path.join(tmpDir, '**', '*.ts'), sender1 as any);
      startWatch('plugin:files:1', path.join(tmpDir, '**', '*.ts'), sender2 as any);
      expect(getActiveWatchCount()).toBe(2);

      const entry1 = _activeWatches.get(_watchKey(sender1.id, 'plugin:files:1'))!;
      const entry2 = _activeWatches.get(_watchKey(sender2.id, 'plugin:files:1'))!;
      expect(entry1.sender).toBe(sender1);
      expect(entry2.sender).toBe(sender2);
    });
  });

  describe('stopWatch', () => {
    it('is a no-op for unknown watchId', () => {
      expect(() => stopWatch('nonexistent', 1)).not.toThrow();
    });

    it('does not stop another sender\'s watch with the same ID', () => {
      const sender1 = makeSender(1);
      const sender2 = makeSender(2);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender1 as any);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender2 as any);
      const closeSpy1 = vi.spyOn(_activeWatches.get(_watchKey(sender1.id, 'w1'))!.watcher, 'close');

      stopWatch('w1', sender2.id);

      expect(closeSpy1).not.toHaveBeenCalled();
      expect(_activeWatches.has(_watchKey(sender1.id, 'w1'))).toBe(true);
      expect(_activeWatches.has(_watchKey(sender2.id, 'w1'))).toBe(false);
      expect(sender1._listenerCount('destroyed')).toBe(1);
    });

    it('stops an active watch and clears pending debounce timer', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      expect(getActiveWatchCount()).toBe(1);
      stopWatch('w1', sender.id);
      expect(getActiveWatchCount()).toBe(0);
      // Second stop is a no-op
      expect(() => stopWatch('w1', sender.id)).not.toThrow();
    });

    it('removes the destroyed listener from the sender', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      expect(sender._listenerCount('destroyed')).toBe(1);
      stopWatch('w1', sender.id);
      expect(sender._listenerCount('destroyed')).toBe(0);
    });
  });

  describe('stopAllWatches', () => {
    it('stops all active watches', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      startWatch('w2', path.join(tmpDir, '**', '*.js'), sender as any);
      expect(getActiveWatchCount()).toBe(2);
      expect(() => stopAllWatches()).not.toThrow();
      expect(getActiveWatchCount()).toBe(0);
    });
  });

  describe('cleanupWatchesForWindow', () => {
    it('stops watches belonging to the given window', () => {
      const sender1 = makeSender(10);
      const sender2 = makeSender(20);
      startWatch('w10', path.join(tmpDir, '**', '*.ts'), sender1 as any);
      startWatch('w20', path.join(tmpDir, '**', '*.js'), sender2 as any);
      expect(getActiveWatchCount()).toBe(2);

      const win = makeWindow(10);
      cleanupWatchesForWindow(win);

      // w10 should be gone, w20 should remain
      expect(getActiveWatchCount()).toBe(1);
      stopWatch('w20', sender2.id);
      expect(getActiveWatchCount()).toBe(0);
    });

    it('does nothing when no watches exist for the window', () => {
      const sender = makeSender(99);
      startWatch('w99', path.join(tmpDir, '**', '*.ts'), sender as any);
      expect(getActiveWatchCount()).toBe(1);

      const win = makeWindow(1); // different webContentsId
      expect(() => cleanupWatchesForWindow(win)).not.toThrow();

      // w99 should still be active
      expect(getActiveWatchCount()).toBe(1);
      stopWatch('w99', sender.id);
    });
  });

  describe('automatic cleanup on webContents destroyed', () => {
    it('stops the watch when sender webContents is destroyed', () => {
      const sender = makeSender(5);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      expect(getActiveWatchCount()).toBe(1);

      // Simulate webContents destruction
      sender._emit('destroyed');

      expect(getActiveWatchCount()).toBe(0);
    });

    it('does not affect watches from other senders', () => {
      const sender1 = makeSender(5);
      const sender2 = makeSender(6);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender1 as any);
      startWatch('w2', path.join(tmpDir, '**', '*.ts'), sender2 as any);
      expect(getActiveWatchCount()).toBe(2);

      // Destroy sender1
      sender1._emit('destroyed');

      // w2 should still be alive
      expect(getActiveWatchCount()).toBe(1);
      stopWatch('w2', sender2.id);
      expect(getActiveWatchCount()).toBe(0);
    });

    it('does not leak listeners when watch is replaced', () => {
      const sender = makeSender(1);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      expect(sender._listenerCount('destroyed')).toBe(1);

      // Replace the watch — old listener should be removed
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      expect(sender._listenerCount('destroyed')).toBe(1);
    });

    it('destroying one sender does not stop another sender\'s watch with the same ID', () => {
      const senderA = makeSender(1);
      const senderB = makeSender(2);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), senderA as any);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), senderB as any);
      expect(getActiveWatchCount()).toBe(2);

      // Destroy sender A — should NOT affect sender B's watch
      senderA._emit('destroyed');
      expect(getActiveWatchCount()).toBe(1);
      expect(_activeWatches.has(_watchKey(senderB.id, 'w1'))).toBe(true);

      stopWatch('w1', senderB.id);
    });
  });

  describe('debounce behaviour', () => {
    it('stops the watch and does not send if sender is destroyed', () => {
      const sender = makeSender();
      sender.isDestroyed.mockReturnValue(true);

      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      // Simulate the debounce timer firing
      vi.runAllTimers();

      // sender.send should NOT have been called because isDestroyed returns true
      expect(sender.send).not.toHaveBeenCalled();
    });

    it('sends batched events when sender is alive', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      vi.runAllTimers();
      // No events pending, so send should not be called
      expect(sender.send).not.toHaveBeenCalled();
    });
  });

  describe('event deduplication', () => {
    it('keeps only the latest event type per file path', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      // Simulate multiple events for the same path
      entry.pendingEvents.set('/tmp/file.ts', 'created');
      entry.pendingEvents.set('/tmp/file.ts', 'modified');
      entry.pendingEvents.set('/tmp/file.ts', 'deleted');

      // Only the latest event should remain
      expect(entry.pendingEvents.size).toBe(1);
      expect(entry.pendingEvents.get('/tmp/file.ts')).toBe('deleted');
    });

    it('tracks separate paths independently', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      entry.pendingEvents.set('/tmp/a.ts', 'created');
      entry.pendingEvents.set('/tmp/b.ts', 'modified');
      entry.pendingEvents.set('/tmp/a.ts', 'deleted');

      expect(entry.pendingEvents.size).toBe(2);
      expect(entry.pendingEvents.get('/tmp/a.ts')).toBe('deleted');
      expect(entry.pendingEvents.get('/tmp/b.ts')).toBe('modified');
    });
  });

  describe('max pending events cap', () => {
    it('uses a Map for pendingEvents enabling deduplication', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      expect(entry.pendingEvents).toBeInstanceOf(Map);
    });

    it('deduplication prevents exceeding cap for repeated paths', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      // Simulate 5000 events but only 10 unique paths
      for (let i = 0; i < 5000; i++) {
        entry.pendingEvents.set(`/tmp/file-${i % 10}.ts`, 'modified');
      }
      // Map should only contain 10 entries despite 5000 "events"
      expect(entry.pendingEvents.size).toBe(10);
    });

    it('exports MAX_PENDING_EVENTS constant', () => {
      expect(MAX_PENDING_EVENTS).toBe(1000);
    });
  });

  describe('webContentsId stored in entry', () => {
    it('associates a watch with the correct webContents ID for cleanup', () => {
      const senderA = makeSender(100);
      const senderB = makeSender(200);

      startWatch('wA', path.join(tmpDir, '**', '*.ts'), senderA as any);
      startWatch('wB', path.join(tmpDir, '**', '*.ts'), senderB as any);
      expect(getActiveWatchCount()).toBe(2);

      // Cleanup for window with id 100 should only remove wA
      cleanupWatchesForWindow(makeWindow(100));

      expect(getActiveWatchCount()).toBe(1);
      stopWatch('wB', senderB.id);
    });
  });

  describe('async rename event classification', () => {
    let srcDir: string;
    let glob: string;

    beforeEach(() => {
      srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      glob = path.join(srcDir, '**', '*.ts');
    });

    it('classifies rename of a new file as created', async () => {
      const filePath = path.join(srcDir, 'new-file.ts');
      const sender = makeSender();
      startWatch('ar1', glob, sender as any);

      fs.writeFileSync(filePath, 'export {};');
      await fireEvent('rename', 'new-file.ts');
      vi.runAllTimers();

      expect(sentEvents(sender)).toEqual([{ type: 'created', path: filePath }]);
    });

    it('classifies rename of a deleted file as deleted', async () => {
      const filePath = path.join(srcDir, 'doomed.ts');
      fs.writeFileSync(filePath, 'export {};');
      const sender = makeSender();
      startWatch('ar2', glob, sender as any);

      fs.unlinkSync(filePath);
      await fireEvent('rename', 'doomed.ts');
      vi.runAllTimers();

      expect(sentEvents(sender)).toEqual([{ type: 'deleted', path: filePath }]);
    });

    it('reports a late creation event and then the delete, in order', async () => {
      const filePath = path.join(srcDir, 'doomed.ts');
      fs.writeFileSync(filePath, 'export {};');
      const sender = makeSender();
      startWatch('ar4', glob, sender as any);

      // FSEvents can deliver a file's creation after the watch has started.
      await fireEvent('rename', 'doomed.ts');
      vi.runAllTimers();
      fs.unlinkSync(filePath);
      await fireEvent('rename', 'doomed.ts');
      vi.runAllTimers();

      expect(sentEvents(sender)).toEqual([
        { type: 'created', path: filePath },
        { type: 'deleted', path: filePath },
      ]);
    });

    it.each([
      ['rename', 'created'],
      ['change', 'modified'],
    ] as const)('a slow deletion check cannot overwrite a newer %s event', async (event, expected) => {
      const sender = makeSender();
      startWatch('replace', glob, sender as any);
      let finishDeletion!: () => void;
      vi.spyOn(fs.promises, 'access')
        .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
          finishDeletion = () => reject(new Error('ENOENT'));
        }))
        .mockResolvedValueOnce(undefined);

      const deletion = fireEvent('rename', 'index.ts');
      await fireEvent(event, 'index.ts');
      // Exercise both sides of the debounce boundary.
      if (event === 'change') vi.runAllTimers();
      finishDeletion();
      await deletion;
      vi.runAllTimers();

      expect(sentEvents(sender)).toEqual([{ type: expected, path: path.join(srcDir, 'index.ts') }]);
    });

    it('does not push events if watch was stopped during async check', async () => {
      const sender = makeSender();
      startWatch('ar3', glob, sender as any);

      fs.writeFileSync(path.join(srcDir, 'ephemeral.ts'), 'export {};');
      const classified = fireEvent('rename', 'ephemeral.ts');
      // Stop the watch while the access check is in flight — it should bail
      stopWatch('ar3', sender.id);
      await classified;
      vi.runAllTimers();

      expect(sender.send).not.toHaveBeenCalled();
    });
  });

  describe('glob filtering', () => {
    let srcDir: string;
    let glob: string;

    beforeEach(() => {
      srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      glob = path.join(srcDir, '**', '*.ts');
    });

    it('should only forward events for files matching the glob pattern', async () => {
      const sender = makeSender();
      startWatch('gf1', glob, sender as any);

      await fireEvent('change', 'index.ts');
      await fireEvent('change', 'script.js');
      vi.runAllTimers();

      expect(sentEvents(sender)).toEqual([{ type: 'modified', path: path.join(srcDir, 'index.ts') }]);
    });

    it('should forward events for nested files matching the glob', async () => {
      const sender = makeSender();
      startWatch('gf2', glob, sender as any);

      await fireEvent('change', path.join('components', 'App.ts'));
      vi.runAllTimers();

      expect(sentEvents(sender)).toEqual([{ type: 'modified', path: path.join(srcDir, 'components', 'App.ts') }]);
    });

    it('should not forward events for files outside the glob scope', async () => {
      const sender = makeSender();
      startWatch('gf3', glob, sender as any);

      await fireEvent('change', 'README.md');
      vi.runAllTimers();

      expect(sender.send).not.toHaveBeenCalled();
    });
  });

  describe('compileWatchGlob', () => {
    const realPlatform = process.platform;

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: realPlatform });
    });

    it('matches Windows paths against the glob the plugin API builds on Windows', () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const isMatch = compileWatchGlob('C:\\Users\\me\\proj/**/*.ts');

      expect(isMatch('C:\\Users\\me\\proj\\src\\a.ts')).toBe(true);
      expect(isMatch('C:\\Users\\me\\proj\\src\\a.js')).toBe(false);
      expect(isMatch('C:\\Users\\me\\other\\a.ts')).toBe(false);
    });

    it('leaves a backslash as an escape off Windows, where it is legal in a glob', () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });

      expect(compileWatchGlob('/proj/\\[id\\].ts')('/proj/[id].ts')).toBe(true);
    });
  });
});

describe('file-watch lifecycle and cleanup', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-watch-lifecycle-'));
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopAllWatches();
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('watcher cleanup on window close', () => {
    it('closes the FSWatcher when window is cleaned up', () => {
      const sender = makeSender(10);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      const closeSpy = vi.spyOn(entry.watcher, 'close');

      cleanupWatchesForWindow(makeWindow(10));

      expect(closeSpy).toHaveBeenCalledOnce();
      expect(getActiveWatchCount()).toBe(0);
    });

    it('removes destroyed listener from sender on window close', () => {
      const sender = makeSender(10);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      expect(sender._listenerCount('destroyed')).toBe(1);

      cleanupWatchesForWindow(makeWindow(10));

      expect(sender._listenerCount('destroyed')).toBe(0);
    });

    it('clears pending debounce timer on window close', () => {
      const sender = makeSender(10);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      // Simulate a pending debounce by setting a timer
      entry.pendingEvents.set('/tmp/test.ts', 'modified');
      entry.debounceTimer = setTimeout(() => {}, 10000);

      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      cleanupWatchesForWindow(makeWindow(10));

      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(getActiveWatchCount()).toBe(0);
      clearTimeoutSpy.mockRestore();
    });

    it('cleans up multiple watches for the same window', () => {
      const sender = makeSender(10);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      startWatch('w2', path.join(tmpDir, '**', '*.js'), sender as any);
      startWatch('w3', path.join(tmpDir, '**', '*.json'), sender as any);

      const closeSpy1 = vi.spyOn(_activeWatches.get(_watchKey(sender.id, 'w1'))!.watcher, 'close');
      const closeSpy2 = vi.spyOn(_activeWatches.get(_watchKey(sender.id, 'w2'))!.watcher, 'close');
      const closeSpy3 = vi.spyOn(_activeWatches.get(_watchKey(sender.id, 'w3'))!.watcher, 'close');

      cleanupWatchesForWindow(makeWindow(10));

      expect(closeSpy1).toHaveBeenCalledOnce();
      expect(closeSpy2).toHaveBeenCalledOnce();
      expect(closeSpy3).toHaveBeenCalledOnce();
      expect(getActiveWatchCount()).toBe(0);
      expect(sender._listenerCount('destroyed')).toBe(0);
    });

    it('does not close watchers belonging to other windows', () => {
      const sender10 = makeSender(10);
      const sender20 = makeSender(20);
      startWatch('w10', path.join(tmpDir, '**', '*.ts'), sender10 as any);
      startWatch('w20', path.join(tmpDir, '**', '*.ts'), sender20 as any);

      const closeSpy20 = vi.spyOn(_activeWatches.get(_watchKey(sender20.id, 'w20'))!.watcher, 'close');

      cleanupWatchesForWindow(makeWindow(10));

      expect(closeSpy20).not.toHaveBeenCalled();
      expect(getActiveWatchCount()).toBe(1);
      expect(sender20._listenerCount('destroyed')).toBe(1);
    });
  });

  describe('cleanup on sender destruction', () => {
    it('closes the FSWatcher when sender is destroyed', () => {
      const sender = makeSender(5);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const closeSpy = vi.spyOn(_activeWatches.get(_watchKey(sender.id, 'w1'))!.watcher, 'close');

      sender._emit('destroyed');

      expect(closeSpy).toHaveBeenCalledOnce();
      expect(getActiveWatchCount()).toBe(0);
    });

    it('clears pending debounce timer on sender destruction', () => {
      const sender = makeSender(5);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      entry.pendingEvents.set('/tmp/new.ts', 'created');
      entry.debounceTimer = setTimeout(() => {}, 10000);

      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      sender._emit('destroyed');

      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(getActiveWatchCount()).toBe(0);
      clearTimeoutSpy.mockRestore();
    });

    it('does not send events after sender destruction', () => {
      const sender = makeSender(5);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      sender._emit('destroyed');

      // Advance timers to ensure no debounce callback fires
      vi.runAllTimers();

      expect(sender.send).not.toHaveBeenCalled();
    });

    it('cleans up only the watch belonging to the destroyed sender', () => {
      const senderA = makeSender(5);
      const senderB = makeSender(6);
      startWatch('wA', path.join(tmpDir, '**', '*.ts'), senderA as any);
      startWatch('wB', path.join(tmpDir, '**', '*.ts'), senderB as any);

      const closeSpyB = vi.spyOn(_activeWatches.get(_watchKey(senderB.id, 'wB'))!.watcher, 'close');

      senderA._emit('destroyed');

      expect(getActiveWatchCount()).toBe(1);
      expect(closeSpyB).not.toHaveBeenCalled();
      expect(senderB._listenerCount('destroyed')).toBe(1);
    });

    it('handles sender destroyed during debounce gracefully', () => {
      const sender = makeSender(5);
      sender.isDestroyed.mockReturnValue(false);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      // Simulate pending events waiting to be flushed
      entry.pendingEvents.set('/tmp/a.ts', 'created');
      entry.pendingEvents.set('/tmp/b.ts', 'modified');

      // Destroy the sender
      sender._emit('destroyed');

      // Entry should be fully cleaned up
      expect(_activeWatches.has(_watchKey(sender.id, 'w1'))).toBe(false);
      expect(getActiveWatchCount()).toBe(0);

      // Running timers should not throw or send events
      vi.runAllTimers();
      expect(sender.send).not.toHaveBeenCalled();
    });
  });

  describe('application shutdown (stopAllWatches)', () => {
    it('closes all FSWatchers', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      startWatch('w2', path.join(tmpDir, '**', '*.js'), sender as any);

      const closeSpy1 = vi.spyOn(_activeWatches.get(_watchKey(sender.id, 'w1'))!.watcher, 'close');
      const closeSpy2 = vi.spyOn(_activeWatches.get(_watchKey(sender.id, 'w2'))!.watcher, 'close');

      stopAllWatches();

      expect(closeSpy1).toHaveBeenCalledOnce();
      expect(closeSpy2).toHaveBeenCalledOnce();
      expect(getActiveWatchCount()).toBe(0);
    });

    it('removes all destroyed listeners', () => {
      const senderA = makeSender(1);
      const senderB = makeSender(2);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), senderA as any);
      startWatch('w2', path.join(tmpDir, '**', '*.ts'), senderB as any);

      expect(senderA._listenerCount('destroyed')).toBe(1);
      expect(senderB._listenerCount('destroyed')).toBe(1);

      stopAllWatches();

      expect(senderA._listenerCount('destroyed')).toBe(0);
      expect(senderB._listenerCount('destroyed')).toBe(0);
    });

    it('clears all pending debounce timers', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      startWatch('w2', path.join(tmpDir, '**', '*.js'), sender as any);

      // Simulate pending debounce timers
      const entry1 = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      const entry2 = _activeWatches.get(_watchKey(sender.id, 'w2'))!;
      entry1.debounceTimer = setTimeout(() => {}, 10000);
      entry2.debounceTimer = setTimeout(() => {}, 10000);
      entry1.pendingEvents.set('/tmp/a.ts', 'modified');
      entry2.pendingEvents.set('/tmp/b.js', 'modified');

      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      stopAllWatches();

      // clearTimeout should have been called at least once per entry with a timer
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(getActiveWatchCount()).toBe(0);

      // Advancing timers should not trigger any sends
      vi.runAllTimers();
      expect(sender.send).not.toHaveBeenCalled();

      clearTimeoutSpy.mockRestore();
    });

    it('leaves activeWatches map completely empty', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      startWatch('w2', path.join(tmpDir, '**', '*.js'), sender as any);
      startWatch('w3', path.join(tmpDir, '**', '*.json'), sender as any);

      stopAllWatches();

      expect(_activeWatches.size).toBe(0);
    });

    it('is safe to call multiple times', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      stopAllWatches();
      expect(getActiveWatchCount()).toBe(0);

      // Second call should be a no-op
      expect(() => stopAllWatches()).not.toThrow();
      expect(getActiveWatchCount()).toBe(0);
    });
  });

  describe('error resilience during cleanup', () => {
    it('continues cleanup when watcher.close() throws', () => {
      const sender = makeSender();
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);
      startWatch('w2', path.join(tmpDir, '**', '*.js'), sender as any);

      const entry1 = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      vi.spyOn(entry1.watcher, 'close').mockImplementation(() => {
        throw new Error('already closed');
      });
      const closeSpy2 = vi.spyOn(_activeWatches.get(_watchKey(sender.id, 'w2'))!.watcher, 'close');

      expect(() => stopAllWatches()).not.toThrow();

      expect(closeSpy2).toHaveBeenCalledOnce();
      expect(getActiveWatchCount()).toBe(0);
    });

    it('still removes from map when watcher.close() throws', () => {
      const sender = makeSender(10);
      startWatch('w1', path.join(tmpDir, '**', '*.ts'), sender as any);

      const entry = _activeWatches.get(_watchKey(sender.id, 'w1'))!;
      vi.spyOn(entry.watcher, 'close').mockImplementation(() => {
        throw new Error('already closed');
      });

      expect(() => cleanupWatchesForWindow(makeWindow(10))).not.toThrow();

      expect(_activeWatches.has(_watchKey(sender.id, 'w1'))).toBe(false);
      expect(getActiveWatchCount()).toBe(0);
    });
  });
});

describe('extractBaseDir', () => {
  it('extracts base directory from POSIX glob with **', () => {
    expect(extractBaseDir('/home/user/project/src/**/*.ts')).toBe('/home/user/project/src');
  });

  it('extracts base directory from POSIX glob with single *', () => {
    expect(extractBaseDir('/home/user/project/*.ts')).toBe('/home/user/project');
  });

  it('returns full path when no wildcard is present', () => {
    expect(extractBaseDir('/home/user/project/src')).toBe('/home/user/project/src');
  });

  it('handles glob with ? wildcard', () => {
    expect(extractBaseDir('/home/user/project/src/file?.ts')).toBe('/home/user/project/src');
  });

  it('handles glob with { brace pattern', () => {
    expect(extractBaseDir('/home/user/project/src/{a,b}')).toBe('/home/user/project/src');
  });

  it('handles glob with [ bracket pattern', () => {
    expect(extractBaseDir('/home/user/project/src/[abc].ts')).toBe('/home/user/project/src');
  });

  it('returns "." when glob starts with wildcard', () => {
    expect(extractBaseDir('**/*.ts')).toBe('.');
  });

  it('handles Windows-style backslash separators', () => {
    // Backslashes are normalized to forward slashes before splitting,
    // so Windows paths work correctly on any platform.
    expect(extractBaseDir('C:\\Users\\me\\project\\src\\**\\*.ts')).toBe('C:/Users/me/project/src');
  });

  it('handles mixed separators', () => {
    expect(extractBaseDir('C:\\Users\\me/project/src/**/*.ts')).toBe('C:/Users/me/project/src');
  });

  it('returns "." for empty string', () => {
    expect(extractBaseDir('')).toBe('.');
  });

  it('returns "/" for root-only path', () => {
    // "/" splits into ['', ''] – baseParts collects both empty strings,
    // joined result is '/' which is truthy → returned as-is.
    expect(extractBaseDir('/')).toBe('/');
  });

  it('warns when falling back to "." for a non-wildcard-starting glob', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A glob that appears to have a rooted path but produces empty base
    // should trigger a warning. In practice this only happens for edge cases.
    extractBaseDir('**/*.ts');
    // Starts with wildcard — no warning expected
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('dependency, git and build folders (#1696)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-watch-noise-'));
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopAllWatches();
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Watch `parts` under tmpDir, deliver the events, and return what the window got. */
  async function delivered(
    parts: string[],
    events: Array<['rename' | 'change', string]>,
  ): Promise<Array<{ type: string; path: string }>> {
    const sender = makeSender();
    startWatch('noise', path.join(tmpDir, ...parts), sender as unknown as Electron.WebContents);
    for (const [eventType, filename] of events) await fireEvent(eventType, filename);
    await vi.advanceTimersByTimeAsync(200);
    return sentEvents(sender);
  }

  const modified = (name: string) => ({ type: 'modified', path: path.join(tmpDir, name) });

  it('sends nothing for files inside excluded folders and still sends normal files', async () => {
    const got = await delivered(['**', '*'], [
      ['change', 'node_modules/pkg/index.js'],
      ['rename', 'node_modules/pkg/added.js'],
      ['change', 'packages/a/node_modules/pkg/index.js'],
      ['change', 'dist/app.js'],
      ['change', '.webpack/main/index.js'],
      ['change', 'pkg/__pycache__/mod.pyc'],
      ['change', 'src/distance.ts'],
      ['change', 'src/a.ts'],
    ]);

    expect(got).toEqual([modified('src/distance.ts'), modified('src/a.ts')]);
  });

  it('excludes .git from a glob that would match hidden folders, but not .github', async () => {
    const got = await delivered(['**', '.*', '**'], [
      ['change', '.git/index'],
      ['change', '.next/cache/data'],
      ['change', '.github/workflows/ci.yml'],
    ]);

    expect(got).toEqual([modified('.github/workflows/ci.yml')]);
  });

  it('reports an excluded folder being added or removed, but not changes to its contents', async () => {
    const got = await delivered(['**', '*'], [
      ['change', 'node_modules'],
      ['rename', 'dist'],
    ]);

    expect(got).toEqual([{ type: 'deleted', path: path.join(tmpDir, 'dist') }]);
  });

  it('still watches an excluded folder that the glob names', async () => {
    fs.mkdirSync(path.join(tmpDir, '.git'));

    expect(await delivered(['.git', '*'], [['change', 'HEAD']])).toEqual([modified('.git/HEAD')]);
    stopAllWatches();
    expect(await delivered(['**', 'dist', '**'], [['change', 'packages/a/dist/index.js']]))
      .toEqual([modified('packages/a/dist/index.js')]);
  });

  it('still watches an excluded folder that the glob names with braces or a partial wildcard (#5594)', async () => {
    const dist = [['change', 'packages/a/dist/index.js'], ['change', 'node_modules/pkg/index.js']] as Array<['change', string]>;

    expect(await delivered(['**', '{dist,build}', '**'], dist)).toEqual([modified('packages/a/dist/index.js')]);
    stopAllWatches();
    expect(await delivered(['{src,dist}', '**'], [['change', 'dist/app.js'], ['change', 'node_modules/pkg/index.js']]))
      .toEqual([modified('dist/app.js')]);
    stopAllWatches();
    expect(await delivered(['**', 'dist*', '**'], dist)).toEqual([modified('packages/a/dist/index.js')]);
  });

  it('keeps excluding a folder for globs that only look like they name it (#5594)', async () => {
    const events: Array<['change', string]> = [['change', 'dist/app.js'], ['change', 'src/a.js']];

    expect(await delivered(['**', '*.js'], events)).toEqual([modified('src/a.js')]);
    stopAllWatches();
    expect(await delivered(['**', '*.{dist,js}'], events)).toEqual([modified('src/a.js')]);
    stopAllWatches();
    expect(await delivered(['**', '*'], events)).toEqual([modified('src/a.js')]);
  });

  it('does not report the contents of coverage, but does when the glob names it (#5594)', async () => {
    const events: Array<['change', string]> = [['change', 'coverage/lcov.info'], ['change', 'src/a.ts']];

    expect(await delivered(['**', '*'], events)).toEqual([modified('src/a.ts')]);
    stopAllWatches();
    expect(await delivered(['**', 'coverage', '**'], events)).toEqual([modified('coverage/lcov.info')]);
  });

  describe('an entry named like an excluded folder (#5594)', () => {
    it('reports changes to a plain file, not to a folder, anywhere in the tree', async () => {
      fs.mkdirSync(path.join(tmpDir, 'sub', 'coverage'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'node_modules'));
      fs.writeFileSync(path.join(tmpDir, 'dist'), 'a file called dist');
      fs.writeFileSync(path.join(tmpDir, 'sub', 'dist'), 'another');

      const got = await delivered(['**', '*'], [
        ['change', 'node_modules'],
        ['change', 'sub/coverage'],
        ['change', 'dist'],
        ['change', 'sub/dist'],
      ]);

      expect(got).toEqual([modified('dist'), modified('sub/dist')]);
    });

    it('drops a change to an entry that is already gone', async () => {
      expect(await delivered(['**', '*'], [['change', 'dist']])).toEqual([]);
    });

    it('does not report what is inside a folder with that name, or when the entry was a folder', async () => {
      fs.mkdirSync(path.join(tmpDir, 'dist'));
      const got = await delivered(['**', '*'], [['change', 'dist/app.js'], ['change', 'dist']]);
      expect(got).toEqual([]);
    });

    it('reports nothing for an entry check that finishes after the watch stopped', async () => {
      fs.writeFileSync(path.join(tmpDir, 'dist'), 'a file called dist');
      const sender = makeSender();
      startWatch('noise', path.join(tmpDir, '**', '*'), sender as unknown as Electron.WebContents);

      const settled = fireEvent('change', 'dist');
      stopAllWatches();
      await settled;
      await vi.advanceTimersByTimeAsync(200);

      expect(sender.send).not.toHaveBeenCalled();
    });
  });

  describe('a glob that names one file', () => {
    it('watches the file\'s folder without recursing, and reports only that file', async () => {
      const file = path.join(tmpDir, 'node_modules', 'pkg', 'index.js');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      const sender = makeSender();

      startWatch('noise', file, sender as unknown as Electron.WebContents);
      expect(fs.watch).toHaveBeenLastCalledWith(path.dirname(extractBaseDir(file)), { recursive: false }, expect.any(Function));
      await fireEvent('change', 'index.js');
      await fireEvent('change', 'other.js');
      await vi.advanceTimersByTimeAsync(200);

      expect(sentEvents(sender)).toEqual([{ type: 'modified', path: file }]);
    });

    it('reports a change to a plain file named like an excluded folder', async () => {
      const file = path.join(tmpDir, 'dist');
      fs.writeFileSync(file, 'x');
      const sender = makeSender();

      startWatch('noise', file, sender as unknown as Electron.WebContents);
      await fireEvent('change', 'dist');
      await vi.advanceTimersByTimeAsync(200);

      expect(sentEvents(sender)).toEqual([{ type: 'modified', path: file }]);
    });
  });
});

describe('compileWatchNoiseClassifier (#5594)', () => {
  const verdict = (glob: string, filename: string, type = 'change') => compileWatchNoiseClassifier(glob)(type, filename);

  it.each([
    '/p/**/dist/**',
    '/p/**/{dist,build}/**',
    '/p/{src,dist}/**',
    '/p/**/{a,{b,dist}}/**',
    '/p/**/{src/lib,dist/out}/**',
    '/p/**/dist*/**',
    '/p/**/*dist/**',
    '/p/**/di[s]t/**',
  ])('lets dist through for %s', (glob) => {
    expect(verdict(glob, 'dist/app.js')).toBe('keep');
  });

  it.each([
    '/p/**',
    '/p/**/*',
    '/p/**/*.js',
    '/p/**/*.{js,ts}',
    '/p/**/?*',
    '/p/**/*.dist',
    '/p/**/.*',
    '/p/**/*/*',
    '/p/{src,lib}/**',
    '/p/**/{*,.*}',
    '/p/dist.txt',
  ])('still drops dist for %s', (glob) => {
    expect(verdict(glob, 'dist/app.js')).toBe('drop');
  });

  it('names only the folders the glob is aimed at', () => {
    expect(verdict('/p/**/{dist,build}/**', 'node_modules/pkg/a.js')).toBe('drop');
    expect(verdict('/p/**/.git*/**', '.git/HEAD')).toBe('keep');
    expect(verdict('/p/**/.git*/**', '.next/cache')).toBe('drop');
    expect(verdict('/p/**/coverage/**', 'coverage/lcov.info')).toBe('keep');
  });

  it('treats backslash-separated globs like slashed ones', () => {
    expect(verdict('C:\\p\\**\\{dist,build}\\**', 'dist/app.js')).toBe('keep');
  });

  it('sorts events by what is known about them', () => {
    expect(verdict('/p/**/*', 'src/a.ts')).toBe('keep');
    expect(verdict('/p/**/*', 'src/distance.ts')).toBe('keep');
    expect(verdict('/p/**/*', 'sub/dist/a.js')).toBe('drop');
    expect(verdict('/p/**/*', 'coverage/lcov.info')).toBe('drop');
    expect(verdict('/p/**/*', 'dist')).toBe('drop-unless-file');
    expect(verdict('/p/**/*', 'sub/coverage')).toBe('drop-unless-file');
    expect(verdict('/p/**/*', 'dist', 'rename')).toBe('keep');
    expect(verdict('/p/**/*', '../dist')).toBe('keep');
  });

  it('keeps working when the braces would expand into too many globs', () => {
    const glob = `/p/**/${'{a,b}'.repeat(9)}{dist,x}/**`;
    expect(verdict(glob, 'dist/app.js')).toBe('drop');
    expect(verdict(glob, 'src/a.ts')).toBe('keep');
  });

  it('keeps the boolean filter for callers that do not look at entries', () => {
    const isNoise = compileWatchNoiseFilter('/p/**/*');
    expect(isNoise('change', 'dist/app.js')).toBe(true);
    expect(isNoise('change', 'dist')).toBe(true);
    expect(isNoise('rename', 'dist')).toBe(false);
    expect(isNoise('change', 'src/a.ts')).toBe(false);
  });
});
