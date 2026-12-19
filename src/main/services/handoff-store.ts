import { readHandoffMetadata } from './handoff-metadata-read';
import { assertHandoffControlAuthority, handoffControlPrecondition } from './handoff-control-authority';
import { isDeepStrictEqual } from 'util';
import { HANDOFF_LIMITS, isTerminalHandoff, parseHandoff, type Handoff } from '../../shared/handoffs';
import { scanHandoffSecrets } from '../../shared/handoff-secrets';
import { createSettingsStore, type SettingsStore } from './settings-store';
import { bindCreatedRecords, remotePeers } from './pairing-bindings';

interface HandoffFile {
  schemaVersion: 1;
  records: Handoff[];
}

export interface HandoffStorage {
  get(id: string): Handoff | undefined;
  list(): Handoff[];
  terminalAt?(record: Handoff): number | undefined;
  prune?(ids: ReadonlySet<string>): Promise<void>;
  transact(id: string, change: (current: Handoff | undefined) => Promise<Handoff> | Handoff): Promise<Handoff>;
}

function safeRecord(raw: unknown): Handoff {
  const record = parseHandoff(raw);
  if (scanHandoffSecrets('handoff-record.json', new TextEncoder().encode(JSON.stringify(record))).length > 0) {
    throw new Error('Handoff metadata is blocked by secret rules.');
  }
  return record;
}

function parseFile(raw: unknown): HandoffFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || !('schemaVersion' in raw) || raw.schemaVersion !== 1 || !('records' in raw)
    || !Array.isArray(raw.records) || raw.records.length > HANDOFF_LIMITS.records
    || Object.keys(raw).some((key) => key !== 'schemaVersion' && key !== 'records')) throw new Error('Invalid handoff store.');
  const records = raw.records.map(safeRecord);
  if (new Set(records.map((record) => record.id)).size !== records.length) throw new Error('Invalid handoff store.');
  return { schemaVersion: 1, records };
}

/** Every newer copy must retain the entire offer and the common history prefix. */
export function assertHandoffExtension(current: Handoff, next: Handoff): void {
  const offer = (record: Handoff) => ({
    schemaVersion: record.schemaVersion, id: record.id, createdAt: record.createdAt,
    from: record.from, to: record.to, senderName: record.senderName, task: record.task, mode: record.mode, manifest: record.manifest,
  });
  if (!isDeepStrictEqual(offer(current), offer(next)) || next.version < current.version
    || !isDeepStrictEqual(current.history, next.history.slice(0, current.history.length))) {
    throw new Error('Conflicting handoff history.');
  }
}

/**
 * Reads expose only the last committed snapshot, never the settings store's
 * optimistic cache. A failed disk write cannot acknowledge an agreement.
 */
/** Passive committed read: no temp sweep, corrupt-file backup, recovery or writes. */
export function inspectHandoffRecords(): Handoff[] {
  const raw = readHandoffMetadata('handoffs.json', HANDOFF_LIMITS.records * HANDOFF_LIMITS.encodedBytes);
  if (raw === undefined) return [];
  return parseFile(raw).records;
}

/** The other computers a handoff is with: the pairings it is bound to. */
export const handoffPeers = (record: Pick<Handoff, 'from' | 'to'>) => remotePeers([record.from.machine, record.to.machine]);

export class HandoffStore implements HandoffStorage {
  private readonly disk: SettingsStore<HandoffFile>;
  // Both history and command files reject extra fields in older builds.
  private readonly receipts = createSettingsStore<Record<string, number>>(
    'handoff-receipts.json', {}, undefined, { atomic: true, mode: 0o600, rollBackFailedSaves: true },
  );
  private committed: HandoffFile | undefined;
  private loadFailed = false;
  private lock: Promise<unknown> = Promise.resolve();

  constructor() {
    this.disk = createSettingsStore<HandoffFile>(
      'handoffs.json', { schemaVersion: 1, records: [] }, parseFile,
      {
        atomic: true, mode: 0o600, rollBackFailedSaves: true,
        onLoad: (result) => {
          if ('error' in result) {
            this.loadFailed = (result.error as NodeJS.ErrnoException)?.code !== 'ENOENT';
          } else {
            try {
              parseFile(JSON.parse(result.raw));
            } catch {
              // telemetry-exempt: access fails explicitly below; never log task text or raw JSON
              this.loadFailed = true;
            }
          }
        },
      },
    );
  }

  private snapshot(): HandoffFile {
    if (!this.committed) {
      const loaded = this.disk.get();
      if (this.loadFailed) throw new Error('Handoff store is unreadable; it has not been overwritten.');
      this.committed = parseFile(loaded);
    }
    return this.committed;
  }

  get(id: string): Handoff | undefined {
    const record = this.snapshot().records.find((item) => item.id === id);
    return record && structuredClone(record);
  }

  list(): Handoff[] {
    return structuredClone(this.snapshot().records);
  }

  private receiptKey(record: Handoff): string {
    return `${record.id}:${record.history[record.history.length - 1].operationId}`;
  }

  terminalAt(record: Handoff): number | undefined {
    const at = this.receipts.get()[this.receiptKey(record)];
    return Number.isSafeInteger(at) && at > 0 && at <= Date.now() ? at : undefined;
  }

  prune(ids: ReadonlySet<string>): Promise<void> {
    const precondition = handoffControlPrecondition();
    const work = async () => {
      const current = this.snapshot();
      const updated = { schemaVersion: 1 as const, records: current.records.filter((record) => !ids.has(record.id)) };
      if (updated.records.length === current.records.length) return;
      await this.disk.save(updated, precondition); this.committed = updated;
    };
    const result = this.lock.then(work, work); this.lock = result; return result;
  }

  transact(id: string, change: (current: Handoff | undefined) => Promise<Handoff> | Handoff): Promise<Handoff> {
    const precondition = handoffControlPrecondition();
    const work = async () => {
      const file = this.snapshot();
      const current = file.records.find((item) => item.id === id);
      assertHandoffControlAuthority();
      const next = safeRecord(await change(current && structuredClone(current)));
      if (next.id !== id) throw new Error('Conflicting handoff id.');
      if (current) assertHandoffExtension(current, next);
      else if (file.records.length >= HANDOFF_LIMITS.records) throw new Error('Handoff store is full.');
      // A new handoff with another computer is bound to the pairing with it now; if that can't be recorded, it isn't saved.
      if (!current) bindCreatedRecords('handoff', [{ key: id, peers: handoffPeers(next) }]);
      if (current && isDeepStrictEqual(current, next)) return structuredClone(current);
      const updated: HandoffFile = {
        schemaVersion: 1, records: [...file.records.filter((item) => item.id !== id), next],
      };
      assertHandoffControlAuthority();
      if (next.from.machine !== next.to.machine && isTerminalHandoff(next.state) && (!current || !isTerminalHandoff(current.state))) {
        // Write first so a crash after the history commit keeps its local time. A failed
        // history write leaves no matching terminal operation. Rebuild from the
        // retained records to drop orphaned and pruned entries on the next save.
        const times: Record<string, number> = {};
        for (const record of file.records) {
          if (!isTerminalHandoff(record.state)) continue;
          const at = this.terminalAt(record);
          if (at !== undefined) times[this.receiptKey(record)] = at;
        }
        times[this.receiptKey(next)] = Date.now();
        try { await this.receipts.save(times, precondition); }
        catch {
          // telemetry-exempt: optional retention metadata falls back to history.
          precondition?.check();
        }
      }
      await this.disk.save(updated, precondition);
      this.committed = updated;
      return structuredClone(next);
    };
    const result = this.lock.then(work, work);
    this.lock = result;
    return result;
  }
}
