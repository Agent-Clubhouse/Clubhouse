import { createReplicaDisk, ReplicatedRecords } from './replica-store';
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
import type { ReplicaStore } from './replica-network';

interface Saved { version: 1; records: LinkedProjectStateRecord[] }
interface StoreOptions {
  read(): Saved;
  save(value: Saved, current?: () => boolean): Promise<void>;
  now?(): number;
}

export class LinkedProjectStateStore extends ReplicatedRecords<LinkedProjectStateRecord, Saved> implements ReplicaStore<LinkedProjectStateRecord> {
  private indexed: { records: LinkedProjectStateRecord[]; index: LinkedStateIndex } | undefined;
  constructor(options: StoreOptions) {
    super({
      read: () => options.read(), save: (value, current) => options.save(value, current),
      keyOf: linkedStateRecordKey, pageSize: LINKED_PROJECT_STATE_PAGE_SIZE, maxRecords: LINKED_PROJECT_STATE_MAX_RECORDS,
      pairingChanged: 'Linked project state pairing changed.',
      parseIncoming: (raw) => parseIncomingLinkedStateRecords(raw, LINKED_PROJECT_STATE_MAX_RECORDS, (options.now ?? Date.now)()),
      merge: (state, incoming) => { const records = mergeLinkedStateRecords(state.records, incoming); return records === state.records ? state : { version: 1, records }; },
      observerFailed: (error) => { appLog('core:annex', 'warn', 'Linked project state observer failed', { meta: { error: error instanceof Error ? error.message : String(error) } }); },
    });
  }
  /** The current records, read-only and uncopied. */
  current(): readonly LinkedProjectStateRecord[] { return this.get().records; }
  /** The current records by reference and field; the same object until they change. */
  index(): LinkedStateIndex {
    const records = this.get().records;
    if (this.indexed?.records !== records) this.indexed = { records, index: indexLinkedState(records) };
    return this.indexed.index;
  }
  /** Nothing to import: values from before sharing come in as clock-zero records. */
  migrate(): Promise<void> { return Promise.resolve(); }
  private change(change: (records: LinkedProjectStateRecord[]) => LinkedProjectStateRecord[]): Promise<void> {
    return this.commit((previous) => {
      const records = change(previous.records);
      return records === previous.records ? previous : { version: 1, records };
    });
  }
  /** This computer's own writes: explicit edits and clock-zero values from before sharing. */
  write(records: readonly LinkedProjectStateRecord[]): Promise<void> {
    if (!records.length) return Promise.resolve();
    const valid = parseLinkedStateRecords(records);
    return this.change((current) => mergeLinkedStateRecords(current, valid));
  }
  /**
   * This computer's explicit edit, computed from the records as they are once
   * every earlier change has been saved, so back-to-back edits each see the
   * one before and the later one wins.
   */
  writeWith(compute: (records: readonly LinkedProjectStateRecord[]) => LinkedProjectStateRecord[]): Promise<void> {
    return this.change((current) => {
      const records = compute(current);
      return records.length ? mergeLinkedStateRecords(current, parseLinkedStateRecords(records)) : current;
    });
  }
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
