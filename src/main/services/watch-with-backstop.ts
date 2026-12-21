/**
 * Watch a folder with `fs.watch` and keep a slow periodic check behind it,
 * because watch events can be late or missing (#5488).
 */
import { watch } from 'fs';
import { every } from './timing';

/** What the watcher needs from a directory watch: an fs.FSWatcher, or a fake in tests. */
export interface DirWatcher {
  close(): void;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** `filename` is relative to the watched dir, when the platform says. */
export type WatchFn = (dir: string, onChange: (filename?: string | null) => void, opts?: { recursive?: boolean }) => DirWatcher;

/** `fs.watch` as a WatchFn. Without options, Node's defaults apply. */
export function fsWatch(
  dir: string,
  onChange: (filename?: string | null) => void,
  options?: { recursive?: boolean; persistent?: boolean },
): DirWatcher {
  const listener = (_event: string, filename: unknown): void => onChange(filename == null ? null : String(filename));
  return options ? watch(dir, options, listener) : watch(dir, listener);
}

export interface WatchWithBackstopOptions {
  /** How often to retry a watcher that isn't open and run `onBackstop`. Omit for no timer. */
  intervalMs?: number;
  /** The periodic check. A tick skips it while the previous one is still running. */
  onBackstop?: () => void | Promise<unknown>;
  /** Only the names this accepts reach `onChange`. */
  filter?: (filename: string | null) => boolean;
  /** Gather events for this long, then call `onChange` once with the last name. */
  debounceMs?: number;
  recursive?: boolean;
  /** False keeps the timers referenced. */
  unref?: boolean;
  watchFn?: WatchFn;
  /**
   * The watcher couldn't be opened, at the start or on `arm()`. The timer's own
   * retries stay quiet. At the start this runs before the handle is returned.
   */
  onArmError?: (err: unknown) => void;
  /** The open watcher failed. It is already closed. */
  onWatchError?: (err: Error) => void;
}

export interface BackstopWatch {
  /** Open the watcher if none is open. True when one is open afterwards. */
  arm(): boolean;
  isArmed(): boolean;
  /** Close the watcher and clear every timer. Safe to call again. */
  stop(): void;
}

/**
 * Starts watching `dir` at once. A folder that isn't there yet, or a watcher
 * that fails, is tried again on each tick until `stop()`. An owner that wants
 * to give up instead calls `stop()` when `isArmed()` is false.
 */
export function watchWithBackstop(
  dir: string,
  onChange: (filename: string | null) => void,
  options: WatchWithBackstopOptions = {},
): BackstopWatch {
  const watchFn: WatchFn = options.watchFn ?? fsWatch;
  let watcher: DirWatcher | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  /** Moves on every open and close, so a closed watcher's late events are ignored. */
  let generation = 0;
  let checking = false;
  let stopped = false;

  const disarm = (): void => {
    generation++;
    watcher?.close();
    watcher = undefined;
  };

  const changed = (filename: string | null): void => {
    if (options.filter && !options.filter(filename)) return;
    if (options.debounceMs === undefined) {
      onChange(filename);
      return;
    }
    clearTimeout(debounce);
    debounce = setTimeout(() => onChange(filename), options.debounceMs);
    if (options.unref !== false) debounce.unref?.();
  };

  const open = (report: boolean): boolean => {
    if (stopped) return false;
    if (watcher) return true;
    const opened = ++generation;
    const listener = (filename?: string | null): void => {
      if (opened === generation) changed(filename ?? null);
    };
    try {
      const next = options.recursive ? watchFn(dir, listener, { recursive: true }) : watchFn(dir, listener);
      next.on('error', (err) => {
        if (opened !== generation) return;
        disarm();
        options.onWatchError?.(err);
      });
      watcher = next;
      return true;
    } catch (err) {
      // telemetry-exempt: the owner reports it through onArmError; a later arm or tick tries again
      if (report) options.onArmError?.(err);
      return false;
    }
  };

  const tick = (): Promise<unknown> | void => {
    open(false);
    if (checking) return;
    const result = options.onBackstop?.();
    if (result && typeof result.then === 'function') {
      checking = true;
      return Promise.resolve(result).finally(() => { checking = false; });
    }
  };

  const timer = options.intervalMs === undefined ? undefined : every(tick, options.intervalMs, { unref: options.unref });
  open(true);
  if (!stopped) timer?.start();

  return {
    arm: () => open(true),
    isArmed: () => watcher !== undefined,
    stop(): void {
      stopped = true;
      timer?.stop();
      clearTimeout(debounce);
      disarm();
    },
  };
}
