/**
 * Changes made here to group projects held by other computers, until each is answered: the ones waiting to be sent or
 * whose outcome isn't known, the hosts' refusals, and how the latest ended. `group-project-sending.ts` sends them.
 */
import { type QueuedWrite, shownReason, type WriteOp } from '../../shared/group-project-network';
import {
  GROUP_WRITE_UNKNOWN_MESSAGE,
  type GroupOperationSection,
  type GroupProjectNetworkRefusal,
  type GroupProjectOperation,
  type GroupWriteOutcome,
} from '../../shared/group-project-types';
import { listenerSet } from '../util/listener-set';
import { keyedSerialQueue } from '../util/serial-queue';
import { markBoardChanged } from './group-change-signal';
import { outcomeUnknown } from './group-project-host-error';
import {
  checkedWrite,
  listFileRows,
  NETWORK_STATE,
  readJsonFile,
  StaleAnswerError,
  staleUnless,
  storedList,
  writeJsonFile,
} from './group-project-json-file';
import type { KeptTools } from './group-project-kept-tools';
import { networkOperationsPath, networkOutboxPath, networkRefusalsPath } from './group-project-paths';
import { groupProjectRegistry } from './group-project-registry';
import {
  assertGroupWriteCurrent,
  groupWritePrecondition,
  withoutGroupWriteScope,
} from './group-project-write-authority';
import { refusalReason } from './group-project-write-rules';
import { logFailure } from './log-failure';
import { capturePairing, recordActive, remotePeers } from './pairing-bindings';

/** Private durable pre-POST claim. Presence, even after interrupted settlement, forbids automatic resend. */
export interface OutboxAttempt { version: 1; batchId: string; since: string; sourceMachine: string; host: string; payloadHash: string }

export type OutboxItem = QueuedWrite & { host: string; attempt?: OutboxAttempt; membershipQualified?: true; unattributed?: string[] };

export const UNKNOWN_WRITE = GROUP_WRITE_UNKNOWN_MESSAGE;

const REFUSALS_MAX = 200;

/** Answered changes kept for status (#3550): this many, no older than this. */
const OPERATIONS_SETTLED_MAX = 200;

export const OPERATIONS_SETTLED_TTL_MS = 60 * 60 * 1000;

/** Where a change's status shows. Housekeeping (channels, inboxes) has no place on the page. */
export const OPERATION_SECTION: Partial<Record<WriteOp['op'], GroupOperationSection>> = {
  post: 'posts',
  update: 'details',
  membership: 'members',
  deleteMessage: 'cleanup',
  deleteTopic: 'cleanup',
  setTopicProtected: 'cleanup',
};

/** A kept answer. Malformed entries read as nothing: an unknown status is never an applied one. */
function validSettled(value: unknown): GroupProjectOperation | null {
  const v = value as Partial<GroupProjectOperation> | null;
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || typeof v.groupProjectId !== 'string' || typeof v.op !== 'string'
    || typeof v.since !== 'string' || typeof v.settledAt !== 'string' || !Number.isFinite(Date.parse(v.settledAt))
    || !v.section || !['members', 'details', 'cleanup', 'posts'].includes(v.section)
    || !v.author || typeof v.author !== 'object' || typeof v.author.label !== 'string') return null;
  const outcome = v.outcome as Partial<GroupWriteOutcome> | undefined;
  if (outcome?.status === 'applied') return v as GroupProjectOperation;
  if (outcome?.status === 'unknown' && typeof outcome.reason === 'string' && typeof outcome.since === 'string') return v as GroupProjectOperation;
  if (outcome?.status === 'refused' && typeof outcome.reason === 'string') return { ...v, outcome: { ...outcome, reason: shownReason(outcome.reason) } } as GroupProjectOperation;
  return null;
}

/**
 * Whether a waiting write may still go to its host: it acts only under the pairing it was queued
 * under. One whose pairing has ended stays queued and listed, and is never sent, retried,
 * expired or removed automatically.
 */
export function writeActive(item: OutboxItem): boolean {
  return recordActive('group-write', item.id, remotePeers([item.host]));
}

/**
 * For cleanup that picked changes while their pairing held: throws once any of them no longer
 * may act, so each later save or removal (checked right before it commits) leaves them as they are.
 */
export function whileActive(items: readonly OutboxItem[], also: () => void = () => {}): () => void {
  return () => { also(); if (!items.every((item) => writeActive(item))) throw new StaleAnswerError(); };
}

/**
 * Run `fn` under the pairing with `host` as it is now. Each step checks it after its waits, right
 * before it records a status or changes the outbox; work that outlives the pairing stops there.
 */
export async function underPairing<T>(host: string, fn: (pairing: () => boolean, fence: () => void) => Promise<T>): Promise<T | undefined> {
  const pairing = capturePairing(host);
  try {
    return await fn(pairing, staleUnless(pairing));
  } catch (err) {
    if (err instanceof StaleAnswerError) return undefined;
    throw err;
  }
}

export class GroupWriteOutbox {
  private items: OutboxItem[] | null = null;
  private readRequired = false;
  /** Counts what a read under way can't know about: saves, and saves that failed. */
  private changes = 0;

  readonly refusals = storedList<GroupProjectNetworkRefusal>(networkRefusalsPath, NETWORK_STATE, {
    // Saved by an earlier version, a reason may not be bounded.
    rows: (saved) => saved.map((refusal) => (typeof refusal.reason === 'string' ? { ...refusal, reason: shownReason(refusal.reason) } : refusal)),
  });

  /** Changes made here that their hosts applied or refused, lately (#3550). Waiting ones are the outbox. */
  readonly settled = storedList<GroupProjectOperation>(networkOperationsPath, NETWORK_STATE, {
    rows: (saved) => saved.map(validSettled).filter((op): op is GroupProjectOperation => op !== null),
    unreadable: (err) => {
      // telemetry-exempt: a status file that can't be read leaves statuses unknown; nothing is shown as applied
      logFailure('core:group-project', 'Could not read change statuses', err);
      return [];
    },
  });

  private listeners = listenerSet<[groupProjectId: string]>();
  /** Every read-modify-write of these files. */
  private files = keyedSerialQueue();

  constructor(
    private readonly keptTools: KeptTools,
    private readonly notifyRefusal: (refusal: GroupProjectNetworkRefusal) => void,
  ) {}

  async load(): Promise<OutboxItem[]> {
    while (!this.items) {
      const { changes } = this;
      const saved = await readJsonFile(networkOutboxPath(), (): OutboxItem[] => {
        if (this.readRequired) throw outcomeUnknown();
        return [];
      }, (value) => listFileRows<OutboxItem>(value, NETWORK_STATE));
      // A save during the read, or one that failed, is newer than what the read found.
      if (changes !== this.changes) continue;
      this.items ??= saved;
      this.readRequired = false;
    }
    return this.items;
  }

  private async save(items: OutboxItem[], current?: () => void): Promise<void> {
    await writeJsonFile(networkOutboxPath(), { version: 1, items }, { precondition: checkedWrite(current) });
    this.items = items;
    this.changes++;
  }

  /** Change the outbox under one lock, so two writes at once both stay queued. `unchanged`: nothing is saved. */
  edit<T>(fn: (items: OutboxItem[]) => { items: OutboxItem[]; result: T; unchanged?: boolean }, current?: () => void): Promise<T> {
    return this.files('outbox', async () => {
      current?.();
      const { items, result, unchanged } = fn([...(await this.load())]);
      current?.();
      if (unchanged) return result;
      try {
        await this.save(items, current);
      } catch (error) {
        // The replacement may have committed before its await failed. Invalidate
        // under the edit lock; no later flush/edit may trust the old unsent cache.
        this.readRequired ||= (this.items?.length ?? 0) > 0;
        this.items = null;
        this.changes++;
        throw error;
      }
      return result;
    });
  }

  async remove(ids: ReadonlySet<string>, current?: () => void): Promise<void> {
    const groups = await this.edit((items) => ({
      items: items.filter((i) => !ids.has(i.id)),
      result: new Set(items.filter((i) => ids.has(i.id)).map((i) => i.groupProjectId)),
    }), current);
    for (const group of groups) this.emitOperations(group);
  }

  /**
   * Keep a refusal for the directory, once per write id (a replay after a crash finds it), and settle the
   * write's status as refused unless the write was applied and only part of it wasn't.
   */
  /** `assertCurrent`: throws once the answer this refusal comes from no longer holds; checked after every wait, before each write. */
  async recordRefusal(item: OutboxItem, rawReason: string, options: { settle?: boolean; assertCurrent?: () => void } = {}): Promise<void> {
    const { assertCurrent } = options;
    // Only when the refusal is the change's outcome: a note about part of an applied change says nothing was kept.
    const reason = options.settle !== false ? refusalReason(item.write, rawReason) : rawReason;
    const refusal: GroupProjectNetworkRefusal = {
      id: item.id, groupProjectId: item.groupProjectId, op: item.write.op, reason, at: new Date().toISOString(), author: item.author,
    };
    if (options.settle !== false) await this.settle(item, { status: 'refused', reason }, assertCurrent);
    assertCurrent?.();
    const fresh = await this.files('refusals', async () => {
      const current = await this.refusals.load();
      assertCurrent?.();
      if (current.some((r) => r.id === item.id)) return false;
      const items = [...current, refusal].slice(-REFUSALS_MAX);
      await this.refusals.save(items, checkedWrite(assertCurrent));
      return true;
    });
    if (!fresh) return;
    try {
      this.notifyRefusal(refusal);
    } catch {
      // telemetry-exempt: the refusal is kept for the directory whatever the notice does
    }
  }

  /** The person has seen a group project's refusals. */
  async dismissRefusals(id: string): Promise<void> {
    await this.files('refusals', async () => {
      const items = (await this.refusals.load()).filter((r) => r.groupProjectId !== id);
      assertGroupWriteCurrent(id);
      await this.refusals.save(items, groupWritePrecondition(id, 'refusals'));
    });
    // Runs after the refusals commit: clearing matching refused settled entries is best-effort
    // cleanup on a separate file chain (the statuses age out on their own) and must not abort or
    // claim rollback of the already-committed refusals dismissal.
    await this.files('operations', async () => {
      const current = await this.settled.load();
      const items = current.filter((op) => !(op.groupProjectId === id && op.outcome.status === 'refused'));
      if (items.length === current.length) return;
      await this.settled.save(items);
    }).catch((err: unknown) => {
      // telemetry-exempt: the statuses age out on their own
      logFailure('core:group-project', 'Could not clear change statuses', err, { id });
    });
    groupProjectRegistry.touch();
    this.emitOperations(id);
  }

  // ── Change status (#3550) ──

  /**
   * Record a change's answer under its own write id, once: a replay of a write
   * the host already answered finds the first answer and changes nothing.
   * Writes with no place on the page (housekeeping) are not recorded.
   */
  async settle(item: OutboxItem, outcome: Exclude<GroupWriteOutcome, { status: 'queued' }>, assertCurrent?: () => void): Promise<boolean> {
    // Even housekeeping needs a durable outcome before a possible-send claim is released.
    const section = OPERATION_SECTION[item.write.op] ?? 'details';
    try {
      // Saved before the outcome: once answered, the waiting change no longer holds its turn-offs.
      assertCurrent?.();
      await this.keptTools.keepSwitches(item, outcome.status === 'applied', assertCurrent);
      await this.files('operations', async () => {
        assertCurrent?.();
        const now = Date.now();
        const current = await this.settled.load();
        assertCurrent?.();
        const existing = current.find(op => op.id === item.id);
        if (existing && !(existing.outcome.status === 'unknown' && outcome.status !== 'unknown')) return;
        const operation: GroupProjectOperation = {
          id: item.id, groupProjectId: item.groupProjectId, op: item.write.op, section, author: item.author,
          since: item.queuedAt, settledAt: new Date(now).toISOString(), outcome,
        };
        const items = [...current.filter((op) => op.id !== item.id && now - Date.parse(op.settledAt!) < OPERATIONS_SETTLED_TTL_MS), operation].slice(-OPERATIONS_SETTLED_MAX);
        await this.settled.save(items, checkedWrite(assertCurrent));
      });
    } catch (err) {
      // telemetry-exempt: the status is a convenience; the change itself is already decided
      logFailure('core:group-project', 'Could not record a change status', err, { id: item.groupProjectId });
      return false;
    }
    this.emitOperations(item.groupProjectId);
    return true;
  }

  /** Persist UNKNOWN before releasing a held claim; no transport or replay is involved. */
  async archiveUnknown(items: OutboxItem[], current?: () => void): Promise<void> {
    for (const item of items) {
      current?.();
      if (!await this.settle(item, { status: 'unknown', since: item.queuedAt, reason: UNKNOWN_WRITE }, current)) {
        current?.();
        throw new Error('Could not preserve the unknown outcome in history.');
      }
      current?.();
      await this.remove(new Set([item.id]), current);
    }
  }

  onOperationsChanged(listener: (groupProjectId: string) => void): () => void {
    return this.listeners.on(listener);
  }

  emitOperations(groupProjectId: string): void {
    // A copy's board shows the posts waiting for its host.
    markBoardChanged([groupProjectId]);
    withoutGroupWriteScope(() => this.listeners.emit(groupProjectId));
  }

  async clearAttempts(batch: OutboxItem[], current?: () => void): Promise<void> {
    const ids = new Set(batch.map(item => item.id));
    await this.edit(items => ({ items: items.map(item => {
      if (!ids.has(item.id)) return item;
      const { attempt: _attempt, ...queued } = item;
      return queued;
    }), result: undefined }), current);
  }
}
