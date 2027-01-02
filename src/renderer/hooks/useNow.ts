import { useCallback, useSyncExternalStore } from 'react';

interface ClockBucket {
  timer: ReturnType<typeof setInterval>;
  tick: number;
  listeners: Set<() => void>;
}

const clocks = new Map<number, ClockBucket>();
const noop = () => {};
let visibilityAttached = false;

function handleVisibilityChange(): void {
  if (typeof document === 'undefined' || document.hidden) return;
  for (const bucket of clocks.values()) {
    bucket.tick += 1;
    for (const notify of bucket.listeners) notify();
  }
}

function syncVisibilityListener(): void {
  if (typeof document === 'undefined') return;
  if (clocks.size > 0 && !visibilityAttached) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    visibilityAttached = true;
  } else if (clocks.size === 0 && visibilityAttached) {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    visibilityAttached = false;
  }
}

function subscribeClock(everyMs: number, listener: () => void): () => void {
  if (!Number.isFinite(everyMs) || everyMs <= 0) return noop;
  let bucket = clocks.get(everyMs);
  if (!bucket) {
    const created: ClockBucket = {
      tick: 0,
      listeners: new Set(),
      timer: setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        created.tick += 1;
        for (const notify of created.listeners) notify();
      }, everyMs),
    };
    clocks.set(everyMs, created);
    syncVisibilityListener();
    bucket = created;
  }
  bucket.listeners.add(listener);
  return () => {
    const current = clocks.get(everyMs);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      clearInterval(current.timer);
      clocks.delete(everyMs);
      syncVisibilityListener();
    }
  };
}

function getClockTick(everyMs: number): number {
  return clocks.get(everyMs)?.tick ?? 0;
}

/**
 * The time, read again every `everyMs` while `active`, for elapsed and relative times.
 * Active callers sharing an interval share one timer, and changing `since` reads the
 * current time without restarting timers. View-only: never polls the host or keeps a
 * hidden view alive.
 */
export function useNow(active: boolean, everyMs = 30_000, _since?: unknown): number {
  const subscribe = useCallback(
    (listener: () => void) => (active ? subscribeClock(everyMs, listener) : noop),
    [active, everyMs],
  );
  const getSnapshot = useCallback(
    () => (active ? getClockTick(everyMs) : 0),
    [active, everyMs],
  );
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return Date.now();
}
