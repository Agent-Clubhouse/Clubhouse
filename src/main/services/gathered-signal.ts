/**
 * Tells listeners that something changed, a burst at a time (#5470). A leaf
 * module, so whatever marks a change needn't load whatever listens for it.
 */
import { AsyncResource } from 'async_hooks';
import { listenerSet } from '../util/listener-set';

/** How long a burst is gathered before it is told. */
const GATHER_MS = 100;

/** Marks come from inside writes. Listeners run outside them, so a read there never carries a finished write's scope. */
const outside = new AsyncResource('gathered-signal');

/** What changed. Null: anything may have. */
type Changed = string[] | null;

/** The first change is told after GATHER_MS; under a stream of them, one telling per interval, and always a last one. */
export function gathered(intervalMs: number) {
  const listeners = listenerSet<[ids: Changed]>();
  let ids: Set<string> | null = new Set();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let toldAt = -Infinity;
  const tell = () => {
    timer = null;
    toldAt = performance.now();
    const told = ids ? [...ids] : null;
    ids = new Set();
    outside.runInAsyncScope(() => listeners.emitToCurrent(told));
  };
  return {
    mark(changed: readonly string[] | null): void {
      if (listeners.size() === 0) return;
      if (changed === null) ids = null;
      else for (const id of changed) ids?.add(id);
      if (timer) return;
      timer = setTimeout(tell, Math.max(GATHER_MS, toldAt + intervalMs - performance.now()));
      timer.unref?.();
    },
    on: listeners.on,
    reset(): void {
      if (timer) clearTimeout(timer);
      timer = null;
      ids = new Set();
      toldAt = -Infinity;
      listeners.clear();
    },
  };
}
