import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { fsWatch, watchWithBackstop, type BackstopWatch, type WatchFn, type WatchWithBackstopOptions } from './watch-with-backstop';

const INTERVAL_MS = 1_000;

interface FakeWatcher {
  dir: string;
  recursive: boolean;
  closed: number;
  emitter: EventEmitter;
  fire: (filename?: string | null) => void;
}

let watchers: FakeWatcher[];
/** Thrown by the next opens, as `fs.watch` throws for a folder that isn't there. */
let openError: Error | undefined;
let handles: BackstopWatch[];

const fakeWatch: WatchFn = (dir, onChange, opts) => {
  if (openError) throw openError;
  const watcher: FakeWatcher = { dir, recursive: opts?.recursive ?? false, closed: 0, emitter: new EventEmitter(), fire: onChange };
  watchers.push(watcher);
  return Object.assign(watcher.emitter, { close: () => { watcher.closed++; } });
};

function start(onChange: (filename: string | null) => void, options: WatchWithBackstopOptions = {}): BackstopWatch {
  const handle = watchWithBackstop('/watched', onChange, { intervalMs: INTERVAL_MS, watchFn: fakeWatch, ...options });
  handles.push(handle);
  return handle;
}

beforeEach(() => {
  vi.useFakeTimers();
  watchers = [];
  openError = undefined;
  handles = [];
});

afterEach(() => {
  for (const handle of handles) handle.stop();
  vi.useRealTimers();
});

describe('watchWithBackstop', () => {
  it('passes on a watch event whose name the filter accepts, and no other', () => {
    const onChange = vi.fn();
    start(onChange, { filter: (name) => name === 'agents.json' });

    watchers[0].fire('other.json');
    watchers[0].fire(null);
    expect(onChange).not.toHaveBeenCalled();
    watchers[0].fire('agents.json');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('agents.json');
  });

  it('finds a change on the periodic check when no watch event arrives', async () => {
    const onChange = vi.fn();
    let onDisk = 'first';
    let seen = 'first';
    start(onChange, { onBackstop: () => { if (onDisk !== seen) { seen = onDisk; onChange('by-check'); } } });

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(onChange).not.toHaveBeenCalled();
    onDisk = 'second';
    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('by-check');
  });

  it('opens the watcher on a later tick for a folder created after the start', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-with-backstop-'));
    const dir = path.join(root, 'later');
    const onArmError = vi.fn();
    // The real fs.watch; no event is relied on.
    const handle = watchWithBackstop(dir, () => {}, { intervalMs: INTERVAL_MS, onArmError });
    try {
      expect(handle.isArmed()).toBe(false);
      vi.advanceTimersByTime(INTERVAL_MS * 3);
      expect(handle.isArmed()).toBe(false);
      // The start is reported; the timer's retries are not.
      expect(onArmError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'ENOENT' }));

      fs.mkdirSync(dir);
      vi.advanceTimersByTime(INTERVAL_MS);
      expect(handle.isArmed()).toBe(true);
    } finally {
      handle.stop();
      removeTestTempDirSync(root);
    }
  });

  it('closes a watcher that errors and opens a new one on the next tick', () => {
    const onChange = vi.fn();
    const onWatchError = vi.fn();
    const handle = start(onChange, { onWatchError });
    const error = new Error('watch failed');

    watchers[0].emitter.emit('error', error);
    expect(watchers[0].closed).toBe(1);
    expect(handle.isArmed()).toBe(false);
    expect(onWatchError).toHaveBeenCalledExactlyOnceWith(error);

    vi.advanceTimersByTime(INTERVAL_MS);
    expect(watchers).toHaveLength(2);
    expect(handle.isArmed()).toBe(true);

    // The closed watcher's late event and error reach nobody.
    watchers[0].fire('late');
    watchers[0].emitter.emit('error', error);
    expect(onChange).not.toHaveBeenCalled();
    expect(onWatchError).toHaveBeenCalledOnce();
    expect(watchers[1].closed).toBe(0);
    watchers[1].fire('name');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('name');
  });

  it('opens on request, without waiting for a tick, and reports a failure', () => {
    const onArmError = vi.fn();
    openError = new Error('not there');
    const handle = start(() => {}, { onArmError });
    expect(handle.arm()).toBe(false);
    expect(onArmError).toHaveBeenCalledTimes(2);

    openError = undefined;
    expect(handle.arm()).toBe(true);
    expect(handle.arm()).toBe(true);
    expect(watchers).toHaveLength(1);
  });

  it('runs one periodic check at a time', async () => {
    let finish: () => void = () => {};
    const onBackstop = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    start(() => {}, { onBackstop });

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 4);
    expect(onBackstop).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(onBackstop).toHaveBeenCalledTimes(2);
    finish();
  });

  it('gathers events for the debounce and passes on the last name', () => {
    const onChange = vi.fn();
    start(onChange, { debounceMs: 50 });

    watchers[0].fire('a');
    vi.advanceTimersByTime(49);
    watchers[0].fire('b');
    vi.advanceTimersByTime(49);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('asks for a recursive watch only when told to, and has no timer without an interval', () => {
    start(() => {}, { intervalMs: undefined });
    start(() => {}, { intervalMs: undefined, recursive: true });
    expect(watchers.map((w) => w.recursive)).toEqual([false, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes the watcher and clears every timer on stop, which can be called again', () => {
    const onChange = vi.fn();
    const onBackstop = vi.fn();
    const handle = start(onChange, { debounceMs: 50, onBackstop });
    watchers[0].fire('a');
    expect(vi.getTimerCount()).toBe(2);

    handle.stop();
    handle.stop();
    expect(watchers[0].closed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    watchers[0].fire('b');
    expect(handle.arm()).toBe(false);
    vi.advanceTimersByTime(INTERVAL_MS * 2);
    expect(watchers).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(onBackstop).not.toHaveBeenCalled();
  });
});

describe('fsWatch', () => {
  it('throws for a folder that is not there', () => {
    const missing = path.join(os.tmpdir(), 'watch-with-backstop-missing', 'folder');
    expect(() => fsWatch(missing, () => {})).toThrow();
  });
});
