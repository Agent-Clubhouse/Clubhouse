// Not wired into the app yet: kept for #5187 (the writer is separate work).
/**
 * The durable record of chat queue messages whose delivery is unknown (#5187).
 *
 * A writer calls `persistDeliveryUnknown` and awaits it before it publishes a
 * terminal `queue_state` `delivery_unknown`. It resolves only after the record
 * is on disk: written to a temp file, flushed (`FileHandle.sync()`, F_FULLFSYNC
 * on macOS), renamed over the agent's ledger and the folder flushed. Any I/O
 * failure rejects with `DeliveryUnknownPersistError`, whose `step` says how far
 * it got:
 *
 * - `read`, `write`, `rename`: the ledger is as it was (a rename either
 *   happens or doesn't), and no temp file is left.
 * - `bound`: the batch, or the ledger with it, would hold more than
 *   `DELIVERY_UNKNOWN_LEDGER_MAX` records. Nothing is written.
 * - `flush`: the rename happened, so the record is in the ledger file and a
 *   read (or a restart) may find it, but the folder entry may not survive a
 *   power loss. The call still fails: nothing is durable until the flush.
 *   Every call ends with a folder flush, including one whose ids are all
 *   already in the file, so a retry after a failed flush (or a mark that
 *   overlapped it) is durable only once a flush has succeeded.
 *   A restart that finds the record replays it as `delivery_unknown`, which is
 *   safe: unknown never reads as delivered and never causes a resend. Use `publishDeliveryUnknown` (shared/chat/queue-state.ts) to tie the
 * two together: it publishes the unknown as non-durable at once, and as
 * durable only on this commit, never on a failure or one that didn't finish in time.
 *
 * The chat transcript is appended without a flush, so it is not this record.
 * After a restart `deliveryUnknownReplayFor` gives the terminal transition to
 * re-emit for the ids this ledger holds.
 *
 * Records are permanent: marking an id again keeps its first record, and
 * nothing here removes one, so a late callback can't overwrite or undo it.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import type { DurableCommit, QueueStateData } from '../../../shared/chat';

export interface DeliveryUnknownRecord {
  messageId: string;
  sessionId: string;
  /** When it was first marked (ms). */
  at: number;
  /** The writer's attempt id, when it has one. */
  attemptId?: string;
}

interface Ledger {
  version: 1;
  records: DeliveryUnknownRecord[];
}

/** The file operations the ledger uses, replaceable in tests. */
export interface LedgerIo {
  mkdir(dir: string): Promise<void>;
  readFile(file: string): Promise<string>;
  /** Writes `content` to `file` and flushes it to disk before resolving. */
  writeDurable(file: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  syncDirectory(dir: string): Promise<void>;
  unlink(file: string): Promise<void>;
}

/** The persist failed: nothing new is on disk, so nothing may be published as durable. */
export class DeliveryUnknownPersistError extends Error {
  constructor(readonly step: 'bound' | 'read' | 'write' | 'rename' | 'flush', readonly error: unknown) {
    super(`Delivery-unknown record could not be saved (${step}): ${error instanceof Error ? error.message : String(error)}`);
    this.name = 'DeliveryUnknownPersistError';
  }
}

/**
 * The most records an agent's ledger holds. Nothing is ever evicted: a
 * durable claim stays replayable for as long as the ledger exists. A mark
 * that would go past this is refused (step `bound`) before anything is
 * written, so the caller's message stays an unsaved unknown (`durable:
 * false`): never delivered, never "Not delivered", just not replayed.
 */
export const DELIVERY_UNKNOWN_LEDGER_MAX = 1000;

const nodeIo: LedgerIo = {
  mkdir: async (dir) => { await fsp.mkdir(dir, { recursive: true }); },
  readFile: (file) => fsp.readFile(file, 'utf-8'),
  async writeDurable(file, content) {
    const handle = await fsp.open(file, 'w');
    try {
      await handle.writeFile(content, 'utf-8');
      await handle.sync();
    } finally { await handle.close(); }
  },
  rename: (from, to) => fsp.rename(from, to),
  async syncDirectory(dir) {
    // Windows can't open a folder to flush it; the rename is already durable there once it returns.
    if (process.platform === 'win32') return;
    const handle = await fsp.open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  },
  unlink: (file) => fsp.unlink(file),
};

export interface LedgerOptions {
  /** Folder holding the ledgers; defaults to `<userData>/agent-logs/chat-delivery-unknown`. */
  root?: string;
  io?: LedgerIo;
  now?: () => number;
}

function rootOf(opts: LedgerOptions): string {
  return opts.root ?? path.join(app.getPath('userData'), 'agent-logs', 'chat-delivery-unknown');
}

function ledgerFile(root: string, agentId: string): string {
  return path.join(root, `${encodeURIComponent(agentId).replace(/\./g, '%2E')}.json`);
}

function parseLedger(raw: string): Ledger {
  const parsed = JSON.parse(raw) as Ledger;
  if (parsed?.version !== 1 || !Array.isArray(parsed.records)) throw new Error('Invalid delivery-unknown ledger');
  return {
    version: 1,
    records: parsed.records.filter((r) => r && typeof r.messageId === 'string' && typeof r.sessionId === 'string' && Number.isFinite(r.at)),
  };
}

async function readLedger(file: string, io: LedgerIo): Promise<Ledger> {
  let raw: string;
  try {
    raw = await io.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { version: 1, records: [] };
    throw error;
  }
  return parseLedger(raw);
}

/** One write at a time per ledger file, so two marks can't drop each other. */
const chains = new Map<string, Promise<unknown>>();
function serialized<T>(file: string, task: () => Promise<T>): Promise<T> {
  const next = (chains.get(file) ?? Promise.resolve()).then(task, task);
  const settled = next.catch((): undefined => undefined);
  chains.set(file, settled);
  void settled.then(() => { if (chains.get(file) === settled) chains.delete(file); });
  return next;
}

/**
 * Marks `messageIds` delivery-unknown, durably. Resolves with the commit once
 * every record is on disk and a folder flush after it succeeded; rejects with
 * `DeliveryUnknownPersistError` otherwise (see `step` above). Ids already
 * marked keep their first record. The commit names exactly the ids stored.
 */
export function persistDeliveryUnknown(
  input: { agentId: string; sessionId: string; messageIds: readonly string[]; attemptId?: string },
  opts: LedgerOptions = {},
): Promise<DurableCommit> {
  const io = opts.io ?? nodeIo;
  const root = rootOf(opts);
  const file = ledgerFile(root, input.agentId);
  const ids = [...new Set(input.messageIds)];
  if (ids.length > DELIVERY_UNKNOWN_LEDGER_MAX) {
    return Promise.reject(new DeliveryUnknownPersistError('bound', new Error(`${ids.length} ids is more than ${DELIVERY_UNKNOWN_LEDGER_MAX}`)));
  }
  return serialized(file, async () => {
    let ledger: Ledger;
    try {
      await io.mkdir(root);
      ledger = await readLedger(file, io);
    } catch (error) {
      throw new DeliveryUnknownPersistError('read', error);
    }
    const known = new Set(ledger.records.map((r) => r.messageId));
    const at = (opts.now ?? Date.now)();
    const added = ids.filter((id) => !known.has(id)).map((messageId): DeliveryUnknownRecord => ({
      messageId, sessionId: input.sessionId, at, ...(input.attemptId && { attemptId: input.attemptId }),
    }));
    if (ledger.records.length + added.length > DELIVERY_UNKNOWN_LEDGER_MAX) {
      // Never evict: an evicted durable claim would no longer be replayed.
      throw new DeliveryUnknownPersistError('bound', new Error(`The ledger holds ${ledger.records.length} of ${DELIVERY_UNKNOWN_LEDGER_MAX} records`));
    }
    if (added.length) {
      const records = [...ledger.records, ...added];
      const temp = `${file}.${process.pid}.tmp`;
      try {
        await io.writeDurable(temp, JSON.stringify({ version: 1, records } satisfies Ledger));
      } catch (error) {
        await io.unlink(temp).catch((): undefined => undefined);
        throw new DeliveryUnknownPersistError('write', error);
      }
      try {
        await io.rename(temp, file);
      } catch (error) {
        await io.unlink(temp).catch((): undefined => undefined);
        throw new DeliveryUnknownPersistError('rename', error);
      }
    }
    // Always, even when every id was already in the file: an earlier call may have
    // renamed it in and then failed to flush, and its ids aren't durable until a flush succeeds.
    try {
      await io.syncDirectory(root);
    } catch (error) {
      // The record is visible now; it just isn't durable. Fail, and leave it (see above).
      throw new DeliveryUnknownPersistError('flush', error);
    }
    return { durable: true, messageIds: ids };
  });
}

/** Every record for the agent, oldest first. Rejects if the ledger can't be read. */
export async function readDeliveryUnknown(agentId: string, opts: LedgerOptions = {}): Promise<DeliveryUnknownRecord[]> {
  return (await readLedger(ledgerFile(rootOf(opts), agentId), opts.io ?? nodeIo)).records;
}

/**
 * After a restart: the durable terminal transition to re-emit for a session,
 * for the ids the ledger holds and only those. An id whose record was never
 * committed (published `durable: false`) isn't re-emitted: it stays as the
 * transcript shows it, which the fence keeps from ever reading as delivered.
 */
export async function deliveryUnknownReplayFor(
  input: { agentId: string; sessionId: string; queuedMessageIds?: readonly string[] },
  opts: LedgerOptions = {},
): Promise<QueueStateData | null> {
  const messageIds = [...new Set((await readDeliveryUnknown(input.agentId, opts)).filter((r) => r.sessionId === input.sessionId).map((r) => r.messageId))];
  if (!messageIds.length) return null;
  const terminal = new Set(messageIds);
  return {
    queuedMessageIds: (input.queuedMessageIds ?? []).filter((id) => !terminal.has(id)),
    transition: { messageIds, status: 'delivery_unknown' },
  };
}
