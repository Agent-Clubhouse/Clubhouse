/**
 * Registry of in-flight persistence barriers awaited during app shutdown (#4461).
 *
 * Leaf module (no imports from log-service, settings-store, or app-shutdown) so
 * settings stores and write queues can register without introducing circular
 * dependencies.
 */
import { settleWithin } from '../util/timeouts';

interface BarrierEntry {
  readonly name: string;
  readonly settle: () => Promise<void>;
}

const barriers = new Set<BarrierEntry>();

/**
 * Register a persistence barrier to be awaited during shutdown.
 * Returns an idempotent unregister function so test resets and short-lived
 * stores never leak barriers.
 */
export function registerPersistBarrier(name: string, settle: () => Promise<void>): () => void {
  const entry: BarrierEntry = { name, settle };
  barriers.add(entry);
  return () => {
    barriers.delete(entry);
  };
}

/** Names of all currently registered persist barriers (for tests and diagnostics). */
export function listRegisteredPersistBarriers(): readonly string[] {
  return [...barriers].map((entry) => entry.name);
}

/**
 * Await every currently registered persist barrier in parallel, bounded by
 * `timeoutMs`. Individual barrier rejections are absorbed (failures are logged
 * at their write sites) and never prevent other barriers from settling.
 * Returns the unique names of any barriers that did not settle in time.
 */
export async function flushRegisteredPersistBarriers(timeoutMs: number): Promise<{ timedOut: string[] }> {
  const snapshot = [...barriers];
  if (snapshot.length === 0) return { timedOut: [] };

  const pending = new Set<BarrierEntry>(snapshot);
  const allSettled = Promise.allSettled(
    snapshot.map((entry) =>
      Promise.resolve()
        .then(() => entry.settle())
        .then(
          () => { pending.delete(entry); },
          () => { pending.delete(entry); },
        ),
    ),
  ).then((): void => undefined);

  await settleWithin(allSettled, timeoutMs, undefined, { unref: true });

  if (pending.size === 0) return { timedOut: [] };
  const timedOut: string[] = [];
  const seen = new Set<string>();
  for (const entry of pending) {
    if (!seen.has(entry.name)) {
      seen.add(entry.name);
      timedOut.push(entry.name);
    }
  }
  return { timedOut };
}
