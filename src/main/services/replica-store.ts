import { serialQueue } from '../util/serial-queue';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import type { ReplicaChange } from './replica-network';
import { listenerSet } from '../util/listener-set';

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
export class ReplicatedRecords<R, S extends { records: R[] } = { records: R[] }> {
  private state: S | undefined;
  private readonly pending = serialQueue();
  private readonly listeners = listenerSet<[change: ReplicaChange]>((error) => this.config.observerFailed(error));
  constructor(private readonly config: ReplicaConfig<R, S>) {}
  get(): S { return this.state ??= this.config.read(); }
  protected commit<T = void>(change: (previous: S) => S, source?: string, current: () => boolean = () => true,
    before?: (previous: S, next: S) => void, committed?: () => void, result?: () => T): Promise<T> {
    return this.pending(async () => {
      if (!current()) throw new Error(this.config.pairingChanged);
      const previous = this.get(), next = change(previous);
      if (next === previous) return result?.() as T;
      before?.(previous, next);
      if (!current()) throw new Error(this.config.pairingChanged);
      await this.config.save(next, current);
      // The save checks current after its awaits and before replacement. Once committed,
      // memory and observers must follow disk even if authority subsequently changes.
      committed?.();
      this.state = next;
      this.config.committed?.(previous, next);
      this.notify({ source, recordsChanged: next.records !== previous.records });
      return result?.() as T;
    });
  }
  protected update(change: (previous: S) => S, source?: string, current?: () => boolean): Promise<unknown> {
    return this.commit(change, source, current);
  }
  protected notify(change: ReplicaChange): void { this.listeners.emit(change); }
  /** Every saved record, inactive ones included. */
  records(): R[] { return structuredClone(this.get().records); }
  /** At the record cap: another computer's records may be missing here. */
  full(): boolean { return this.get().records.length >= this.config.maxRecords; }
  page(after?: string): { records: R[]; next?: string } {
    const rows = this.get().records;
    let low = 0, high = rows.length;
    if (after !== undefined) while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.config.keyOf(rows[middle]) <= after) low = middle + 1;
      else high = middle;
    }
    const acts = this.config.publishable ?? (() => true);
    const records: R[] = [];
    let index = low;
    for (; index < rows.length && records.length < this.config.pageSize; index++) if (acts(rows[index])) records.push(structuredClone(rows[index]));
    return { records, ...(rows.slice(index).some(acts) && records.length > 0 && { next: this.config.keyOf(records[records.length - 1]) }) };
  }
  /** Records from another computer. */
  merge(raw: unknown, source: string, current?: () => boolean): Promise<unknown> {
    const incoming = this.config.parseIncoming(raw);
    return this.update((previous) => this.config.merge(previous, incoming), source, current);
  }
  onChange(listener: (change: ReplicaChange) => void): () => void { return this.listeners.on(listener); }
  /** Resolves once every queued change has been saved. */
  settled(): Promise<void> { return this.pending.settled(); }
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
