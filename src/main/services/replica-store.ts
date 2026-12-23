import { serialQueue } from '../util/serial-queue';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import type { ReplicaChange } from './replica-network';

interface ReplicaConfig<R, S extends { records: R[] }> {
  read(): S;
  /** Must fence immediately before atomic replacement, after any awaited preparation. */
  save(value: S, current?: () => boolean): Promise<void>;
  keyOf(record: R): string;
  pageSize: number;
  maxRecords: number;
  pairingChanged: string;
  observerFailed(error: unknown): void;
  parseIncoming(raw: unknown): R[];
  merge(state: S, incoming: readonly R[]): S;
  publishable?(record: R): boolean;
  committed?(previous: S, next: S): void;
}

/** Shared durable transaction machinery. Envelopes and conflict resolution belong to the domain.
 * Reads retain the domain's canonical array and identity (including tombstones and metadata).
 * Atomic replacement remains in SettingsStore, preserving its fs mocks and recovery behavior.
 */
export function createReplicaStore<R, S extends { records: R[] } = { records: R[] }>(config: ReplicaConfig<R, S>) {
  let state: S | undefined;
  const pending = serialQueue();
  const listeners = new Set<(change: ReplicaChange) => void>();
  const get = (): S => state ??= config.read();
  const notify = (change: ReplicaChange): void => {
    for (const listener of listeners) {
      try { listener(change); }
      catch (error) { config.observerFailed(error); } // telemetry-exempt: domain reports observer failures
    }
  };
  const update = <T = void>(change: (previous: S) => S, source?: string, current: () => boolean = () => true,
    before?: (previous: S, next: S) => void, committed?: () => void, result?: () => T): Promise<T> => pending(async () => {
    if (!current()) throw new Error(config.pairingChanged);
    const previous = get(), next = change(previous);
    if (next === previous) return result?.() as T;
    before?.(previous, next);
    if (!current()) throw new Error(config.pairingChanged);
    await config.save(next, current);
    // The save checks current after its awaits and before replacement. Once committed,
    // memory and observers must follow disk even if authority subsequently changes.
    committed?.();
    state = next;
    config.committed?.(previous, next);
    notify({ source, recordsChanged: next.records !== previous.records });
    return result?.() as T;
  });
  return {
    get, update, notify,
    records: (): R[] => structuredClone(get().records),
    full: (): boolean => get().records.length >= config.maxRecords,
    page(after?: string): { records: R[]; next?: string } {
      const rows = get().records;
      let low = 0, high = rows.length;
      if (after !== undefined) while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (config.keyOf(rows[middle]) <= after) low = middle + 1;
        else high = middle;
      }
      const acts = config.publishable ?? (() => true);
      const records: R[] = [];
      let index = low;
      for (; index < rows.length && records.length < config.pageSize; index++) if (acts(rows[index])) records.push(structuredClone(rows[index]));
      return { records, ...(rows.slice(index).some(acts) && records.length > 0 && { next: config.keyOf(records[records.length - 1]) }) };
    },
    merge(raw: unknown, source: string, current?: () => boolean): Promise<void> {
      const incoming = config.parseIncoming(raw);
      return update((previous) => config.merge(previous, incoming), source, current);
    },
    onChange(listener: (change: ReplicaChange) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    settled: (): Promise<void> => pending.settled(),
  };
}

/** Atomic private writes in order, lazy validated load; a missing file is the defaults, an unreadable one refuses and is never overwritten. */
export function createGuardedDisk<S>(filename: string, defaults: S, parseSaved: (raw: Record<string, unknown>) => S, unreadableMessage: string) {
  let unreadable = false;
  const disk = createSettingsStore<S>(filename, defaults, parseSaved, {
    atomic: true, mode: 0o600, rollBackFailedSaves: true,
    onLoad: (result) => {
      if ('error' in result) unreadable = (result.error as NodeJS.ErrnoException)?.code !== 'ENOENT';
      else { try { parseSaved(JSON.parse(result.raw)); } catch { unreadable = true; /* telemetry-exempt: never overwrite an unreadable shared record */ } }
    },
  });
  return {
    read: (): S => { const value = disk.get(); if (unreadable) throw new Error(unreadableMessage); return value; },
    save: (value: S, precondition?: SettingsCommitPrecondition): Promise<void> => disk.save(value, precondition),
  };
}

/** The guarded disk with a pairing check just before each replacement. */
export function createReplicaDisk<S>(filename: string, defaults: S, parseSaved: (raw: Record<string, unknown>) => S,
  unreadableMessage: string, pairingChanged: string) {
  const disk = createGuardedDisk<S>(filename, defaults, parseSaved, unreadableMessage);
  return {
    read: disk.read,
    save: (value: S, current?: () => boolean): Promise<void> => disk.save(value, { prepare: async () => {}, check: () => { if (current && !current()) throw new Error(pairingChanged); } }),
  };
}
