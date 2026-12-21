import { createReplicaDisk, createReplicaStore } from './replica-store';
/**
 * The durable replica of linked project state (shared/linked-project-state.ts):
 * Pin and Mark inactive records for linked copies, shared by Annex Network
 * computers. Serialized like the project link replica, so disk writes and
 * incoming merges can't overtake each other.
 */
import {
  LINKED_PROJECT_STATE_MAX_RECORDS, LINKED_PROJECT_STATE_PAGE_SIZE, indexLinkedState, linkedStateRecordKey,
  mergeLinkedStateRecords, parseIncomingLinkedStateRecords, parseLinkedStateRecords,
  type LinkedProjectStateRecord, type LinkedStateIndex,
} from '../../shared/linked-project-state';
import { appLog } from './log-service';
import type { ReplicaChange, ReplicaStore } from './replica-network';

interface Saved { version: 1; records: LinkedProjectStateRecord[] }
interface StoreOptions {
  read(): Saved;
  save(value: Saved, current?: () => boolean): Promise<void>;
  now?(): number;
}

export class LinkedProjectStateStore implements ReplicaStore<LinkedProjectStateRecord> {
  private indexed: { records: LinkedProjectStateRecord[]; index: LinkedStateIndex } | undefined;
  private readonly replica;
  constructor(options: StoreOptions) {
    this.replica = createReplicaStore<LinkedProjectStateRecord, Saved>({
      read: () => options.read(), save: (value, current) => options.save(value, current),
      keyOf: linkedStateRecordKey, pageSize: LINKED_PROJECT_STATE_PAGE_SIZE, maxRecords: LINKED_PROJECT_STATE_MAX_RECORDS,
      pairingChanged: 'Linked project state pairing changed.',
      parseIncoming: (raw) => parseIncomingLinkedStateRecords(raw, LINKED_PROJECT_STATE_MAX_RECORDS, (options.now ?? Date.now)()),
      merge: (state, incoming) => { const records = mergeLinkedStateRecords(state.records, incoming); return records === state.records ? state : { version: 1, records }; },
      observerFailed: (error) => { appLog('core:annex', 'warn', 'Linked project state observer failed', { meta: { error: error instanceof Error ? error.message : String(error) } }); },
    });
  }
  private get(): Saved { return this.replica.get(); }
  records(): LinkedProjectStateRecord[] { return this.replica.records(); }
  /** The current records, read-only and uncopied. */
  current(): readonly LinkedProjectStateRecord[] { return this.get().records; }
  /** The current records by reference and field; the same object until they change. */
  index(): LinkedStateIndex {
    const records = this.get().records;
    if (this.indexed?.records !== records) this.indexed = { records, index: indexLinkedState(records) };
    return this.indexed.index;
  }
  page(after?: string): { records: LinkedProjectStateRecord[]; next?: string } {
    return this.replica.page(after);
  }
  onChange(listener: (change: ReplicaChange) => void): () => void {
    return this.replica.onChange(listener);
  }
  /** Nothing to import: values from before sharing come in as clock-zero records. */
  migrate(): Promise<void> { return Promise.resolve(); }
  private update(change: (records: LinkedProjectStateRecord[]) => LinkedProjectStateRecord[], source?: string, current: () => boolean = () => true): Promise<void> {
    return this.replica.update((previous) => {
      const records = change(previous.records);
      return records === previous.records ? previous : { version: 1, records };
    }, source, current);
  }
  /** This computer's own writes: explicit edits and clock-zero values from before sharing. */
  write(records: readonly LinkedProjectStateRecord[]): Promise<void> {
    if (!records.length) return Promise.resolve();
    const valid = parseLinkedStateRecords(records);
    return this.update((current) => mergeLinkedStateRecords(current, valid));
  }
  /**
   * This computer's explicit edit, computed from the records as they are once
   * every earlier change has been saved, so back-to-back edits each see the
   * one before and the later one wins.
   */
  writeWith(compute: (records: readonly LinkedProjectStateRecord[]) => LinkedProjectStateRecord[]): Promise<void> {
    return this.update((current) => {
      const records = compute(current);
      return records.length ? mergeLinkedStateRecords(current, parseLinkedStateRecords(records)) : current;
    });
  }
  /** Records from another computer. */
  merge(raw: unknown, source: string, current?: () => boolean): Promise<void> {
    return this.replica.merge(raw, source, current);
  }
  /** Resolves once every queued change has been saved. */
  settled(): Promise<void> { return this.replica.settled(); }
}

function parseSaved(raw: Record<string, unknown>): Saved {
  if (raw.version !== 1) throw new Error('Invalid linked project state.');
  return { version: 1, records: mergeLinkedStateRecords([], parseLinkedStateRecords(raw.records)) };
}
let store: LinkedProjectStateStore | undefined;
export function linkedProjectStateStore(): LinkedProjectStateStore {
  if (store) return store;
  const disk = createReplicaDisk<Saved>('network-linked-project-state.json', { version: 1, records: [] }, parseSaved,
    'Linked project state could not be read.', 'Linked project state pairing changed.');
  store = new LinkedProjectStateStore({ read: disk.read, save: disk.save });
  return store;
}
export function _resetLinkedProjectStateStoreForTesting(): void { store = undefined; }
