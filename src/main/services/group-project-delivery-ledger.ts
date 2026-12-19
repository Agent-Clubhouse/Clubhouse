/**
 * Durable local delivery attempt ledger and per-postId fence index for group
 * project post notifications.
 *
 * Stored in `userData/group-project-delivery-ledger.json` separately from
 * replicated board storage. Every outbound send or wake reserves its full
 * canonical batch on disk (file + directory fsync) BEFORE touching a provider
 * runtime. On restart, any unfinished `'reserved'` attempt transitions to
 * immutable terminal `'uncertain'` so ambiguous attempts are never auto-resent.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import {
  isValidBoardIncarnation,
  isValidLocalMachineId,
  isValidPostId,
} from '../../shared/group-project-identity';
import type { GroupProjectMemberKind } from '../../shared/group-project-types';
import { NoticeDirectoryFlusher } from './group-project-notice-ledger/durability';
import { renameWithRetry } from './atomic-rename-retry';
import { appLog } from './log-service';

const LEDGER_FILENAME = 'group-project-delivery-ledger.json';
const SIDECAR_FILENAME = 'group-project-delivery-ledger.compacted.ndjson';
const LEDGER_VERSION = 1 as const;
const COMPACTED_FENCE_MARKER = '__compacted__';
const VALID_STATES = new Set<DeliveryAttemptState>(['reserved', 'confirmed', 'uncertain', 'replaced_unsent']);
const VALID_KINDS = new Set<GroupProjectMemberKind>(['durable', 'helper', 'quick']);
const FENCING_STATES = new Set<DeliveryAttemptState>(['reserved', 'confirmed', 'uncertain']);

/** Maximum retained settled non-uncertain attempts ('confirmed' | 'replaced_unsent'). */
export const MAX_SETTLED_ATTEMPTS = 2_000;
/** Hysteresis compaction target ratio once settled attempts exceed MAX_SETTLED_ATTEMPTS. */
export const COMPACTION_HYSTERESIS_RATIO = 0.75;
/** Maximum age for settled non-uncertain attempts before compaction. */
export const SETTLED_ATTEMPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type DeliveryAttemptState = 'reserved' | 'confirmed' | 'uncertain' | 'replaced_unsent';

export interface DeliveryAttemptRecipient {
  machineId: string;
  agentId: string;
  kind: GroupProjectMemberKind;
}

export interface DeliveryAttemptRecord {
  version: 1;
  attemptId: string;
  groupProjectId: string;
  boardIncarnation: string;
  recipient: DeliveryAttemptRecipient;
  /** Canonical sorted unique post IDs covered by this attempt. */
  postIds: string[];
  /** Optional board sequence numbers per postId so cursors never skip unfenced posts. */
  postSeqs?: Record<string, number>;
  state: DeliveryAttemptState;
  runtimeGeneration?: number;
  queuedMessageId?: string;
  retryOfAttemptId?: string;
  createdAt: string;
  settledAt?: string;
  reason?: string;
}

/**
 * Compact per-recipient summary preserving confirmed postId fences and
 * still-unfenced sequence gap proofs from evicted settled attempts.
 */
export interface CompactedRecipientSummary {
  groupProjectId: string;
  boardIncarnation: string;
  machineId: string;
  agentId: string;
  /** Canonical sorted unique confirmed postIds folded from evicted confirmed attempts. */
  confirmedPostIds: string[];
  /** Still-unfenced (postId -> seq) gap proofs folded from evicted replaced_unsent attempts. */
  unfencedSeqs?: Record<string, number>;
}

interface PersistedDeliveryLedger {
  version: 1;
  attempts: DeliveryAttemptRecord[];
  /** Legacy inline compacted summaries from single-file ledgers; migrated to sidecar on load. */
  compacted?: CompactedRecipientSummary[];
}

type CompactedSidecarRecord =
  | { version: 1; kind: 'delta'; summaries: CompactedRecipientSummary[] }
  | { version: 1; kind: 'clear_group'; groupProjectId: string };

interface MutableCompactedSummary {
  groupProjectId: string;
  boardIncarnation: string;
  machineId: string;
  agentId: string;
  confirmed: Set<string>;
  unfenced: Map<string, number>;
}

export class DeliveryLedgerUnavailableError extends Error {
  readonly code = 'unreadable_ledger' as const;
  readonly cause?: unknown;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'DeliveryLedgerUnavailableError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface ReserveAttemptInput {
  groupProjectId: string;
  boardIncarnation: string;
  recipient: DeliveryAttemptRecipient;
  postIds: string[];
  postSeqs?: Record<string, number>;
  runtimeGeneration?: number;
  retryOfAttemptId?: string;
  /**
   * Optional prior `'reserved'` attempt being superseded in a busy `latestOnly`
   * queue replacement. Its postIds remain eligible only while that attempt is
   * still `'reserved'` (never if already `'confirmed'` or `'uncertain'`).
   */
  supersedeAttemptId?: string;
}

export interface SettleAttemptInput {
  attemptId: string;
  outcome: 'confirmed' | 'uncertain' | 'replaced_unsent';
  expectedRuntimeGeneration?: number;
  reason?: string;
}

export interface SettleAttemptResult {
  applied: boolean;
  reason?: 'unknown_attempt' | 'already_settled' | 'stale_generation';
  currentState?: DeliveryAttemptState;
  attempt?: DeliveryAttemptRecord;
}

export interface FenceLookup {
  boardIncarnation: string;
  machineId: string;
  agentId: string;
  postId: string;
}

export interface UnfencedFilterInput {
  boardIncarnation: string;
  machineId: string;
  agentId: string;
  postIds: string[];
}

interface LoadedLedger {
  filePath: string;
  sidecarPath: string;
  data: PersistedDeliveryLedger;
  /** In-memory union of compacted sidecar summaries keyed by summaryKey(). */
  compacted: Map<string, MutableCompactedSummary>;
  /** Map from logical fence key to active fencing attemptIds ('reserved' | 'confirmed' | 'uncertain' | '__compacted__'). */
  fences: Map<string, Set<string>>;
  byId: Map<string, DeliveryAttemptRecord>;
}

const directoryFlusher = new NoticeDirectoryFlusher();
let pending: Promise<unknown> = Promise.resolve();
let loaded: LoadedLedger | undefined;
let testWriteHook: ((filePath: string, data: unknown, byteLength: number) => Promise<void> | void) | null = null;
let retentionOverride: { maxSettled: number; compactTarget: number; retentionMs: number } | null = null;

function defaultCompactTarget(maxSettled: number): number {
  if (maxSettled <= 0) return 0;
  return maxSettled >= 4 ? Math.max(1, Math.floor(maxSettled * COMPACTION_HYSTERESIS_RATIO)) : maxSettled;
}

function effectiveRetention(): { maxSettled: number; compactTarget: number; retentionMs: number } {
  return retentionOverride ?? {
    maxSettled: MAX_SETTLED_ATTEMPTS,
    compactTarget: defaultCompactTarget(MAX_SETTLED_ATTEMPTS),
    retentionMs: SETTLED_ATTEMPT_RETENTION_MS,
  };
}

function attemptTimestampMs(attempt: DeliveryAttemptRecord): number {
  const parsed = Date.parse(attempt.settledAt ?? attempt.createdAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function summaryKey(groupProjectId: string, boardIncarnation: string, machineId: string, agentId: string): string {
  return `${groupProjectId}\u0000${boardIncarnation}\u0000${machineId}\u0000${agentId}`;
}

function foldSummaryIntoMap(
  map: Map<string, MutableCompactedSummary>,
  summary: CompactedRecipientSummary,
  fences?: Map<string, Set<string>>,
): void {
  const key = summaryKey(summary.groupProjectId, summary.boardIncarnation, summary.machineId, summary.agentId);
  let entry = map.get(key);
  if (!entry) {
    entry = {
      groupProjectId: summary.groupProjectId,
      boardIncarnation: summary.boardIncarnation,
      machineId: summary.machineId,
      agentId: summary.agentId,
      confirmed: new Set(),
      unfenced: new Map(),
    };
    map.set(key, entry);
  }
  for (const postId of summary.confirmedPostIds) {
    entry.confirmed.add(postId);
    if (fences) {
      addFenceKey(fences, deliveryFenceKey(summary.boardIncarnation, postId, summary.machineId, summary.agentId), COMPACTED_FENCE_MARKER);
    }
  }
  if (summary.unfencedSeqs) {
    for (const [postId, seq] of Object.entries(summary.unfencedSeqs)) {
      const prev = entry.unfenced.get(postId);
      if (prev === undefined || seq < prev) entry.unfenced.set(postId, seq);
    }
  }
}

/**
 * Select settled non-uncertain attempts ('confirmed' and 'replaced_unsent') to
 * evict by retention age and hysteresis count cap, returning ONLY the incremental
 * delta summaries for the evicted batch. Unsettled ('reserved') and terminal
 * ('uncertain') attempts are NEVER evicted.
 */
function planCompaction(
  attempts: DeliveryAttemptRecord[],
  existingFences: ReadonlyMap<string, Set<string>>,
  nowMs = Date.now(),
): {
  keptAttempts: DeliveryAttemptRecord[];
  evicted: DeliveryAttemptRecord[];
  deltaSummaries: CompactedRecipientSummary[];
} {
  const { maxSettled, compactTarget, retentionMs } = effectiveRetention();
  const cutoff = nowMs - retentionMs;
  const evictable: Array<{ index: number; attempt: DeliveryAttemptRecord; ts: number }> = [];
  const drop = new Set<number>();

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    if (attempt.state === 'reserved' || attempt.state === 'uncertain') continue;
    const ts = attemptTimestampMs(attempt);
    if (ts < cutoff) {
      drop.add(i);
    } else {
      evictable.push({ index: i, attempt, ts });
    }
  }

  if (evictable.length > maxSettled) {
    // Hysteresis: once above maxSettled, compact down to compactTarget (~75%) to batch sidecar appends.
    // Evict oldest replaced_unsent first, then oldest confirmed.
    evictable.sort((a, b) => {
      const priorityA = a.attempt.state === 'replaced_unsent' ? 0 : 1;
      const priorityB = b.attempt.state === 'replaced_unsent' ? 0 : 1;
      if (priorityA !== priorityB) return priorityA - priorityB;
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.index - b.index;
    });
    const excess = evictable.length - compactTarget;
    for (let i = 0; i < excess; i++) drop.add(evictable[i].index);
  }

  if (drop.size === 0) {
    return { keptAttempts: attempts, evicted: [], deltaSummaries: [] };
  }

  const evicted: DeliveryAttemptRecord[] = [];
  const keptAttempts: DeliveryAttemptRecord[] = [];
  for (let i = 0; i < attempts.length; i++) {
    if (drop.has(i)) evicted.push(attempts[i]);
    else keptAttempts.push(attempts[i]);
  }

  // Build incremental delta summaries ONLY from the evicted batch (O(evicted), independent of sidecar history).
  const batchConfirmedFences = new Set<string>();
  for (const attempt of attempts) {
    if (attempt.state === 'confirmed' || attempt.state === 'uncertain') {
      for (const postId of attempt.postIds) {
        batchConfirmedFences.add(deliveryFenceKey(attempt.boardIncarnation, postId, attempt.recipient.machineId, attempt.recipient.agentId));
      }
    }
  }

  const deltaMap = new Map<string, MutableCompactedSummary>();
  const ensureDelta = (groupProjectId: string, boardIncarnation: string, machineId: string, agentId: string) => {
    const key = summaryKey(groupProjectId, boardIncarnation, machineId, agentId);
    let entry = deltaMap.get(key);
    if (!entry) {
      entry = { groupProjectId, boardIncarnation, machineId, agentId, confirmed: new Set(), unfenced: new Map() };
      deltaMap.set(key, entry);
    }
    return entry;
  };

  for (const attempt of evicted) {
    if (attempt.state === 'confirmed') {
      const entry = ensureDelta(attempt.groupProjectId, attempt.boardIncarnation, attempt.recipient.machineId, attempt.recipient.agentId);
      for (const postId of attempt.postIds) entry.confirmed.add(postId);
    } else if (attempt.state === 'replaced_unsent' && attempt.postSeqs) {
      for (const postId of attempt.postIds) {
        const fenceKey = deliveryFenceKey(attempt.boardIncarnation, postId, attempt.recipient.machineId, attempt.recipient.agentId);
        if (batchConfirmedFences.has(fenceKey) || existingFences.get(fenceKey)?.has(COMPACTED_FENCE_MARKER)) continue;
        const seq = attempt.postSeqs[postId];
        if (seq === undefined) continue;
        const entry = ensureDelta(attempt.groupProjectId, attempt.boardIncarnation, attempt.recipient.machineId, attempt.recipient.agentId);
        const prev = entry.unfenced.get(postId);
        if (prev === undefined || seq < prev) entry.unfenced.set(postId, seq);
      }
    }
  }

  const deltaSummaries: CompactedRecipientSummary[] = [];
  for (const entry of deltaMap.values()) {
    const confirmedPostIds = [...entry.confirmed].sort();
    const unfencedEntries = [...entry.unfenced.entries()].sort(([a], [b]) => a.localeCompare(b));
    if (confirmedPostIds.length === 0 && unfencedEntries.length === 0) continue;
    deltaSummaries.push({
      groupProjectId: entry.groupProjectId,
      boardIncarnation: entry.boardIncarnation,
      machineId: entry.machineId,
      agentId: entry.agentId,
      confirmedPostIds,
      ...(unfencedEntries.length > 0 ? { unfencedSeqs: Object.fromEntries(unfencedEntries) } : {}),
    });
  }
  deltaSummaries.sort((a, b) => (
    summaryKey(a.groupProjectId, a.boardIncarnation, a.machineId, a.agentId)
      .localeCompare(summaryKey(b.groupProjectId, b.boardIncarnation, b.machineId, b.agentId))
  ));

  return { keptAttempts, evicted, deltaSummaries };
}

function ledgerPath(): string {
  return path.join(app.getPath('userData'), LEDGER_FILENAME);
}

function sidecarPathFor(livePath: string): string {
  return path.join(path.dirname(livePath), SIDECAR_FILENAME);
}

/**
 * Logical fence key for automatic deduplication.
 * `runtimeGeneration` is intentionally NEVER included.
 */
export function deliveryFenceKey(boardIncarnation: string, postId: string, machineId: string, agentId: string): string {
  return `${boardIncarnation}\u0000${postId}\u0000${machineId}\u0000${agentId}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalPostIds(postIds: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const id of postIds) {
    if (isValidPostId(id)) unique.add(id);
  }
  return [...unique].sort();
}

function sanitizePostSeqs(postIds: readonly string[], postSeqs?: Record<string, number>): Record<string, number> | undefined {
  if (!postSeqs) return undefined;
  const result: Record<string, number> = {};
  let count = 0;
  for (const id of postIds) {
    const seq = postSeqs[id];
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
      result[id] = seq;
      count++;
    }
  }
  return count > 0 ? result : undefined;
}

function validateRecord(raw: unknown): DeliveryAttemptRecord {
  if (!isPlainRecord(raw)) throw new DeliveryLedgerUnavailableError('Invalid delivery ledger record.');
  if (raw.version !== LEDGER_VERSION) throw new DeliveryLedgerUnavailableError('Unsupported delivery ledger record version.');
  if (typeof raw.attemptId !== 'string' || !raw.attemptId.trim()) throw new DeliveryLedgerUnavailableError('Invalid delivery attempt id.');
  if (typeof raw.groupProjectId !== 'string' || !raw.groupProjectId.trim()) throw new DeliveryLedgerUnavailableError('Invalid groupProjectId in delivery ledger.');
  if (!isValidBoardIncarnation(raw.boardIncarnation)) throw new DeliveryLedgerUnavailableError('Invalid boardIncarnation in delivery ledger.');
  if (!isPlainRecord(raw.recipient)) throw new DeliveryLedgerUnavailableError('Invalid recipient in delivery ledger.');
  if (!isValidLocalMachineId(raw.recipient.machineId)) throw new DeliveryLedgerUnavailableError('Invalid recipient machineId in delivery ledger.');
  if (typeof raw.recipient.agentId !== 'string' || !raw.recipient.agentId.trim()) throw new DeliveryLedgerUnavailableError('Invalid recipient agentId in delivery ledger.');
  if (!VALID_KINDS.has(raw.recipient.kind as GroupProjectMemberKind)) throw new DeliveryLedgerUnavailableError('Invalid recipient kind in delivery ledger.');
  if (!Array.isArray(raw.postIds) || raw.postIds.length === 0) throw new DeliveryLedgerUnavailableError('Invalid postIds in delivery ledger.');
  for (const id of raw.postIds) {
    if (!isValidPostId(id)) throw new DeliveryLedgerUnavailableError('Invalid postId in delivery ledger.');
  }
  const normalizedIds = canonicalPostIds(raw.postIds as string[]);
  if (normalizedIds.length !== raw.postIds.length) throw new DeliveryLedgerUnavailableError('Duplicate postIds in delivery ledger.');
  if (!VALID_STATES.has(raw.state as DeliveryAttemptState)) throw new DeliveryLedgerUnavailableError('Invalid attempt state in delivery ledger.');
  if (raw.runtimeGeneration !== undefined && (typeof raw.runtimeGeneration !== 'number' || !Number.isSafeInteger(raw.runtimeGeneration) || raw.runtimeGeneration < 1)) {
    throw new DeliveryLedgerUnavailableError('Invalid runtimeGeneration in delivery ledger.');
  }
  if (raw.queuedMessageId !== undefined && typeof raw.queuedMessageId !== 'string') throw new DeliveryLedgerUnavailableError('Invalid queuedMessageId in delivery ledger.');
  if (raw.retryOfAttemptId !== undefined && (typeof raw.retryOfAttemptId !== 'string' || !raw.retryOfAttemptId.trim())) {
    throw new DeliveryLedgerUnavailableError('Invalid retryOfAttemptId in delivery ledger.');
  }
  if (typeof raw.createdAt !== 'string' || !raw.createdAt) throw new DeliveryLedgerUnavailableError('Invalid createdAt in delivery ledger.');
  if (raw.settledAt !== undefined && typeof raw.settledAt !== 'string') throw new DeliveryLedgerUnavailableError('Invalid settledAt in delivery ledger.');
  if (raw.reason !== undefined && typeof raw.reason !== 'string') throw new DeliveryLedgerUnavailableError('Invalid reason in delivery ledger.');

  let postSeqs: Record<string, number> | undefined;
  if (raw.postSeqs !== undefined) {
    if (!isPlainRecord(raw.postSeqs)) throw new DeliveryLedgerUnavailableError('Invalid postSeqs in delivery ledger.');
    postSeqs = {};
    for (const [k, v] of Object.entries(raw.postSeqs)) {
      if (!isValidPostId(k) || typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
        throw new DeliveryLedgerUnavailableError('Invalid postSeqs entry in delivery ledger.');
      }
      postSeqs[k] = v;
    }
  }

  return {
    version: LEDGER_VERSION,
    attemptId: raw.attemptId,
    groupProjectId: raw.groupProjectId,
    boardIncarnation: raw.boardIncarnation,
    recipient: {
      machineId: raw.recipient.machineId,
      agentId: raw.recipient.agentId,
      kind: raw.recipient.kind as GroupProjectMemberKind,
    },
    postIds: normalizedIds,
    ...(postSeqs && Object.keys(postSeqs).length > 0 ? { postSeqs } : {}),
    state: raw.state as DeliveryAttemptState,
    ...(typeof raw.runtimeGeneration === 'number' ? { runtimeGeneration: raw.runtimeGeneration } : {}),
    ...(typeof raw.queuedMessageId === 'string' ? { queuedMessageId: raw.queuedMessageId } : {}),
    ...(typeof raw.retryOfAttemptId === 'string' ? { retryOfAttemptId: raw.retryOfAttemptId } : {}),
    createdAt: raw.createdAt,
    ...(typeof raw.settledAt === 'string' ? { settledAt: raw.settledAt } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

function validateCompactedSummary(raw: unknown): CompactedRecipientSummary {
  if (!isPlainRecord(raw)) throw new DeliveryLedgerUnavailableError('Invalid compacted summary in delivery ledger.');
  if (typeof raw.groupProjectId !== 'string' || !raw.groupProjectId.trim()) throw new DeliveryLedgerUnavailableError('Invalid groupProjectId in compacted summary.');
  if (!isValidBoardIncarnation(raw.boardIncarnation)) throw new DeliveryLedgerUnavailableError('Invalid boardIncarnation in compacted summary.');
  if (!isValidLocalMachineId(raw.machineId)) throw new DeliveryLedgerUnavailableError('Invalid machineId in compacted summary.');
  if (typeof raw.agentId !== 'string' || !raw.agentId.trim()) throw new DeliveryLedgerUnavailableError('Invalid agentId in compacted summary.');
  if (!Array.isArray(raw.confirmedPostIds)) throw new DeliveryLedgerUnavailableError('Invalid confirmedPostIds in compacted summary.');
  for (const id of raw.confirmedPostIds) {
    if (!isValidPostId(id)) throw new DeliveryLedgerUnavailableError('Invalid confirmedPostId in compacted summary.');
  }
  const normalizedIds = canonicalPostIds(raw.confirmedPostIds as string[]);
  if (normalizedIds.length !== raw.confirmedPostIds.length) throw new DeliveryLedgerUnavailableError('Duplicate confirmedPostIds in compacted summary.');

  let unfencedSeqs: Record<string, number> | undefined;
  if (raw.unfencedSeqs !== undefined) {
    if (!isPlainRecord(raw.unfencedSeqs)) throw new DeliveryLedgerUnavailableError('Invalid unfencedSeqs in compacted summary.');
    unfencedSeqs = {};
    for (const [k, v] of Object.entries(raw.unfencedSeqs)) {
      if (!isValidPostId(k) || typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
        throw new DeliveryLedgerUnavailableError('Invalid unfencedSeqs entry in compacted summary.');
      }
      unfencedSeqs[k] = v;
    }
  }

  return {
    groupProjectId: raw.groupProjectId,
    boardIncarnation: raw.boardIncarnation,
    machineId: raw.machineId,
    agentId: raw.agentId,
    confirmedPostIds: normalizedIds,
    ...(unfencedSeqs && Object.keys(unfencedSeqs).length > 0 ? { unfencedSeqs } : {}),
  };
}

function validateLedger(raw: unknown): PersistedDeliveryLedger {
  if (!isPlainRecord(raw) || raw.version !== LEDGER_VERSION || !Array.isArray(raw.attempts)) {
    throw new DeliveryLedgerUnavailableError('Invalid or unsupported delivery ledger format.');
  }
  const seenIds = new Set<string>();
  const attempts: DeliveryAttemptRecord[] = [];
  for (const item of raw.attempts) {
    const rec = validateRecord(item);
    if (seenIds.has(rec.attemptId)) throw new DeliveryLedgerUnavailableError('Duplicate attemptId in delivery ledger.');
    seenIds.add(rec.attemptId);
    attempts.push(rec);
  }
  let compacted: CompactedRecipientSummary[] | undefined;
  if (raw.compacted !== undefined) {
    if (!Array.isArray(raw.compacted)) throw new DeliveryLedgerUnavailableError('Invalid compacted summaries in delivery ledger.');
    const seenKeys = new Set<string>();
    compacted = [];
    for (const item of raw.compacted) {
      const summary = validateCompactedSummary(item);
      const key = summaryKey(summary.groupProjectId, summary.boardIncarnation, summary.machineId, summary.agentId);
      if (seenKeys.has(key)) throw new DeliveryLedgerUnavailableError('Duplicate compacted summary key in delivery ledger.');
      seenKeys.add(key);
      compacted.push(summary);
    }
  }
  return compacted && compacted.length > 0
    ? { version: LEDGER_VERSION, attempts, compacted }
    : { version: LEDGER_VERSION, attempts };
}

function validateSidecarRecord(raw: unknown): CompactedSidecarRecord {
  if (!isPlainRecord(raw) || raw.version !== LEDGER_VERSION) {
    throw new DeliveryLedgerUnavailableError('Invalid delivery sidecar record.');
  }
  if (raw.kind === 'delta') {
    if (!Array.isArray(raw.summaries)) throw new DeliveryLedgerUnavailableError('Invalid summaries in delivery sidecar delta.');
    return {
      version: LEDGER_VERSION,
      kind: 'delta',
      summaries: raw.summaries.map((item) => validateCompactedSummary(item)),
    };
  }
  if (raw.kind === 'clear_group') {
    if (typeof raw.groupProjectId !== 'string' || !raw.groupProjectId.trim()) {
      throw new DeliveryLedgerUnavailableError('Invalid groupProjectId in delivery sidecar clear_group record.');
    }
    return { version: LEDGER_VERSION, kind: 'clear_group', groupProjectId: raw.groupProjectId };
  }
  throw new DeliveryLedgerUnavailableError('Unknown kind in delivery sidecar record.');
}

function addFenceKey(fences: Map<string, Set<string>>, key: string, marker: string): void {
  let set = fences.get(key);
  if (!set) {
    set = new Set();
    fences.set(key, set);
  }
  set.add(marker);
}

function buildIndex(
  filePath: string,
  sidecarPath: string,
  attempts: DeliveryAttemptRecord[],
  compacted: Map<string, MutableCompactedSummary>,
): LoadedLedger {
  const fences = new Map<string, Set<string>>();
  const byId = new Map<string, DeliveryAttemptRecord>();
  for (const summary of compacted.values()) {
    for (const postId of summary.confirmed) {
      const key = deliveryFenceKey(summary.boardIncarnation, postId, summary.machineId, summary.agentId);
      addFenceKey(fences, key, COMPACTED_FENCE_MARKER);
    }
  }
  for (const attempt of attempts) {
    byId.set(attempt.attemptId, attempt);
    if (FENCING_STATES.has(attempt.state)) addAttemptToFences(fences, attempt);
  }
  return { filePath, sidecarPath, data: { version: LEDGER_VERSION, attempts }, compacted, fences, byId };
}

function addAttemptToFences(fences: Map<string, Set<string>>, attempt: DeliveryAttemptRecord): void {
  for (const postId of attempt.postIds) {
    const key = deliveryFenceKey(attempt.boardIncarnation, postId, attempt.recipient.machineId, attempt.recipient.agentId);
    addFenceKey(fences, key, attempt.attemptId);
  }
}

function removeAttemptFromFences(fences: Map<string, Set<string>>, attempt: DeliveryAttemptRecord): void {
  for (const postId of attempt.postIds) {
    const key = deliveryFenceKey(attempt.boardIncarnation, postId, attempt.recipient.machineId, attempt.recipient.agentId);
    const set = fences.get(key);
    if (!set) continue;
    set.delete(attempt.attemptId);
    if (set.size === 0) fences.delete(key);
  }
}

function applyCompactedDeltaInMemory(
  state: LoadedLedger,
  keptAttempts: DeliveryAttemptRecord[],
  evicted: readonly DeliveryAttemptRecord[],
  deltaSummaries: readonly CompactedRecipientSummary[],
): void {
  for (const summary of deltaSummaries) {
    foldSummaryIntoMap(state.compacted, summary, state.fences);
  }
  for (const attempt of evicted) {
    state.byId.delete(attempt.attemptId);
    removeAttemptFromFences(state.fences, attempt);
  }
  state.data = { version: LEDGER_VERSION, attempts: keptAttempts };
}

async function writeLedgerAtomic(filePath: string, data: PersistedDeliveryLedger): Promise<void> {
  const dir = path.dirname(filePath);
  const liveOnly: PersistedDeliveryLedger = { version: LEDGER_VERSION, attempts: data.attempts };
  const body = JSON.stringify(liveOnly, null, 2);
  const byteLength = Buffer.byteLength(body, 'utf8');
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  let created = false;
  try {
    if (testWriteHook) await testWriteHook(filePath, structuredClone(liveOnly), byteLength);
    await fsp.mkdir(dir, { recursive: true });
    const handle = await fsp.open(tmpPath, 'wx', 0o600);
    created = true;
    try {
      await handle.writeFile(body, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmpPath, filePath);
    created = false;
    await directoryFlusher.flush(dir);
  } catch (err) {
    if (created) await fsp.unlink(tmpPath).catch((): undefined => undefined);
    throw new DeliveryLedgerUnavailableError(
      `Could not durably persist delivery ledger: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

async function appendSidecarRecord(sidecarPath: string, record: CompactedSidecarRecord): Promise<void> {
  const dir = path.dirname(sidecarPath);
  const line = `${JSON.stringify(record)}\n`;
  const byteLength = Buffer.byteLength(line, 'utf8');
  try {
    if (testWriteHook) await testWriteHook(sidecarPath, structuredClone(record), byteLength);
    await fsp.mkdir(dir, { recursive: true });
    const existed = fs.existsSync(sidecarPath);
    const handle = await fsp.open(sidecarPath, 'a', 0o600);
    try {
      await handle.writeFile(line, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!existed) await directoryFlusher.flush(dir);
  } catch (err) {
    throw new DeliveryLedgerUnavailableError(
      `Could not durably append compacted delivery sidecar: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function applySidecarRecord(compacted: Map<string, MutableCompactedSummary>, record: CompactedSidecarRecord): void {
  if (record.kind === 'delta') {
    for (const summary of record.summaries) foldSummaryIntoMap(compacted, summary);
  } else if (record.kind === 'clear_group') {
    for (const [key, entry] of [...compacted.entries()]) {
      if (entry.groupProjectId === record.groupProjectId) compacted.delete(key);
    }
  }
}

/**
 * Quarantine a torn (unterminated, unparseable) trailing sidecar fragment to a
 * sibling `.torn-*` file (fsynced + parent directory flushed), then truncate
 * the sidecar back to the last committed `\n` boundary and fsync both the file
 * and parent directory before any subsequent append or migration can occur.
 */
async function quarantineAndTruncateTornTail(
  sidecarPath: string,
  tornBytes: Buffer,
  truncateLength: number,
): Promise<string> {
  const dir = path.dirname(sidecarPath);
  const quarantinePath = `${sidecarPath}.torn-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const qHandle = await fsp.open(quarantinePath, 'wx', 0o600);
    try {
      await qHandle.writeFile(tornBytes);
      await qHandle.sync();
    } finally {
      await qHandle.close();
    }
    await directoryFlusher.flush(dir);
    const sHandle = await fsp.open(sidecarPath, 'r+');
    try {
      await sHandle.truncate(truncateLength);
      await sHandle.sync();
    } finally {
      await sHandle.close();
    }
    await directoryFlusher.flush(dir);
    return quarantinePath;
  } catch (err) {
    throw new DeliveryLedgerUnavailableError(
      `Could not quarantine and truncate torn delivery sidecar tail: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

async function loadSidecar(sidecarPath: string): Promise<Map<string, MutableCompactedSummary>> {
  const compacted = new Map<string, MutableCompactedSummary>();
  let rawBuf: Buffer | undefined;
  try {
    rawBuf = await fsp.readFile(sidecarPath);
  } catch (err) {
    // telemetry-exempt: ENOENT initializes an empty compacted sidecar; all other I/O errors fail closed
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new DeliveryLedgerUnavailableError(
        `Could not read compacted delivery sidecar: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    return compacted;
  }

  const lastNewline = rawBuf.lastIndexOf(0x0a);
  const committedBuf = lastNewline >= 0 ? rawBuf.subarray(0, lastNewline + 1) : Buffer.alloc(0);
  const tailBuf = lastNewline >= 0 ? rawBuf.subarray(lastNewline + 1) : rawBuf;

  // Every newline-terminated (committed) record MUST parse and validate; any invalid committed line fails closed.
  if (committedBuf.length > 0) {
    const committedLines = committedBuf.toString('utf8').split('\n');
    for (const line of committedLines) {
      if (!line.trim()) continue;
      let record: CompactedSidecarRecord;
      try {
        record = validateSidecarRecord(JSON.parse(line));
      } catch (err) {
        throw new DeliveryLedgerUnavailableError(
          `Compacted delivery sidecar is corrupted: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      applySidecarRecord(compacted, record);
    }
  }

  // Only a trailing segment WITHOUT a terminating '\n' may be a torn append.
  if (tailBuf.length > 0) {
    const tailText = tailBuf.toString('utf8');
    if (tailText.trim()) {
      let parsedTail: CompactedSidecarRecord | undefined;
      try {
        parsedTail = validateSidecarRecord(JSON.parse(tailText));
      } catch (err) {
        // telemetry-exempt: torn unterminated tail is quarantined and truncated to the last newline boundary
        const truncateLength = lastNewline >= 0 ? lastNewline + 1 : 0;
        const quarantinePath = await quarantineAndTruncateTornTail(sidecarPath, tailBuf, truncateLength);
        appLog('core:group-project', 'warn', 'Quarantined and truncated torn tail in compacted delivery sidecar', {
          meta: { quarantinePath, tornBytes: tailBuf.length, error: err instanceof Error ? err.message : String(err) },
        });
      }
      if (parsedTail) {
        applySidecarRecord(compacted, parsedTail);
        // Ensure a trailing '\n' is present before any future append writes to this file.
        try {
          const handle = await fsp.open(sidecarPath, 'a', 0o600);
          try {
            await handle.writeFile('\n', 'utf8');
            await handle.sync();
          } finally {
            await handle.close();
          }
        } catch (err) {
          throw new DeliveryLedgerUnavailableError(
            `Could not normalize compacted delivery sidecar newline: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
      }
    }
  }

  return compacted;
}

async function loadLedger(): Promise<LoadedLedger> {
  const filePath = ledgerPath();
  if (loaded?.filePath === filePath) return loaded;
  const sidecarPath = sidecarPathFor(filePath);

  let raw: string | undefined;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    // telemetry-exempt: ENOENT initializes an empty ledger; all other I/O errors fail closed
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new DeliveryLedgerUnavailableError(
        `Could not read delivery ledger: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  let data: PersistedDeliveryLedger;
  if (raw === undefined) {
    data = { version: LEDGER_VERSION, attempts: [] };
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new DeliveryLedgerUnavailableError(
        `Delivery ledger JSON is corrupted: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    data = validateLedger(parsed);
  }

  const compacted = await loadSidecar(sidecarPath);

  // Migrate legacy single-file inline `compacted` into the append-only sidecar FIRST,
  // then rewrite the live attempts file without inline `compacted`.
  let migratedInlineCompacted = false;
  if (data.compacted && data.compacted.length > 0) {
    await appendSidecarRecord(sidecarPath, { version: LEDGER_VERSION, kind: 'delta', summaries: data.compacted });
    for (const summary of data.compacted) foldSummaryIntoMap(compacted, summary);
    migratedInlineCompacted = true;
  }

  // On restart, any unfinished `'reserved'` attempt with no recorded outcome becomes terminal `'uncertain'`.
  let recoveredCount = 0;
  const now = new Date().toISOString();
  for (const attempt of data.attempts) {
    if (attempt.state === 'reserved') {
      attempt.state = 'uncertain';
      attempt.settledAt = now;
      attempt.reason = 'process_restarted_before_settlement';
      recoveredCount++;
    }
  }

  const indexBeforeCompaction = buildIndex(filePath, sidecarPath, data.attempts, compacted);
  const { keptAttempts, evicted, deltaSummaries } = planCompaction(data.attempts, indexBeforeCompaction.fences);
  if (deltaSummaries.length > 0) {
    // Crash ordering: durably append newly evicted fences/gaps to sidecar BEFORE dropping attempts from live file.
    await appendSidecarRecord(sidecarPath, { version: LEDGER_VERSION, kind: 'delta', summaries: deltaSummaries });
  }
  if (recoveredCount > 0 || evicted.length > 0 || migratedInlineCompacted) {
    await writeLedgerAtomic(filePath, { version: LEDGER_VERSION, attempts: keptAttempts });
    if (recoveredCount > 0) {
      appLog('core:group-project', 'warn', 'Settled unfinished delivery attempts as uncertain after restart', {
        meta: { recoveredCount },
      });
    }
  }
  if (evicted.length > 0) {
    applyCompactedDeltaInMemory(indexBeforeCompaction, keptAttempts, evicted, deltaSummaries);
  } else {
    indexBeforeCompaction.data = { version: LEDGER_VERSION, attempts: keptAttempts };
  }

  loaded = indexBeforeCompaction;
  return loaded;
}

function serializeLedger<T>(fn: (state: LoadedLedger) => Promise<T>): Promise<T> {
  const next = pending.catch((): undefined => undefined).then(async () => fn(await loadLedger()));
  pending = next;
  return next;
}

function isPostFencedInState(
  state: LoadedLedger,
  boardIncarnation: string,
  machineId: string,
  agentId: string,
  postId: string,
  ignoreReservedAttemptId?: string,
): boolean {
  const key = deliveryFenceKey(boardIncarnation, postId, machineId, agentId);
  const ids = state.fences.get(key);
  if (!ids || ids.size === 0) return false;
  if (!ignoreReservedAttemptId) return true;
  for (const id of ids) {
    if (id !== ignoreReservedAttemptId) return true;
    const rec = state.byId.get(id);
    if (!rec || rec.state !== 'reserved') return true;
  }
  return false;
}

/** Verify the delivery ledger is readable and perform restart recovery if needed. */
export function ensureDeliveryLedgerReady(): Promise<void> {
  return serializeLedger(async (): Promise<void> => undefined);
}

/** Check whether a single postId is already fenced against automatic delivery. */
export function isPostFenced(lookup: FenceLookup): Promise<boolean> {
  return serializeLedger(async (state) => (
    isPostFencedInState(state, lookup.boardIncarnation, lookup.machineId, lookup.agentId, lookup.postId)
  ));
}

/** Return only the postIds not fenced by any reserved, confirmed, or uncertain attempt. */
export function filterUnfencedPostIds(input: UnfencedFilterInput): Promise<string[]> {
  return serializeLedger(async (state) => {
    const result: string[] = [];
    for (const postId of input.postIds) {
      if (!isValidPostId(postId)) continue;
      if (!isPostFencedInState(state, input.boardIncarnation, input.machineId, input.agentId, postId)) {
        result.push(postId);
      }
    }
    return result;
  });
}

/**
 * Lowest board sequence number among previously pre-write-refused / replaced posts
 * for this recipient that are still unfenced, so notification cursors never jump
 * over an undelivered adjacent-sequence post.
 */
export function lowestUnfencedPostSeq(input: {
  boardIncarnation: string;
  machineId: string;
  agentId: string;
}): Promise<number | undefined> {
  return serializeLedger(async (state) => {
    let minSeq: number | undefined;
    for (const attempt of state.data.attempts) {
      if (attempt.state !== 'replaced_unsent') continue;
      if (attempt.boardIncarnation !== input.boardIncarnation) continue;
      if (attempt.recipient.machineId !== input.machineId || attempt.recipient.agentId !== input.agentId) continue;
      if (!attempt.postSeqs) continue;
      for (const postId of attempt.postIds) {
        if (isPostFencedInState(state, input.boardIncarnation, input.machineId, input.agentId, postId)) continue;
        const seq = attempt.postSeqs[postId];
        if (seq !== undefined && (minSeq === undefined || seq < minSeq)) minSeq = seq;
      }
    }
    for (const summary of state.compacted.values()) {
      if (summary.boardIncarnation !== input.boardIncarnation) continue;
      if (summary.machineId !== input.machineId || summary.agentId !== input.agentId) continue;
      for (const [postId, seq] of summary.unfenced.entries()) {
        if (isPostFencedInState(state, input.boardIncarnation, input.machineId, input.agentId, postId)) continue;
        if (minSeq === undefined || seq < minSeq) minSeq = seq;
      }
    }
    return minSeq;
  });
}

/**
 * Persist a durable `'reserved'` attempt BEFORE any runtime send or wake call.
 * Returns null if all candidate postIds are already fenced for automatic delivery.
 * Throws `DeliveryLedgerUnavailableError` if the durable write fails (caller MUST abort send).
 */
export function reserveDeliveryAttempt(input: ReserveAttemptInput): Promise<DeliveryAttemptRecord | null> {
  return serializeLedger(async (state) => {
    if (!isValidBoardIncarnation(input.boardIncarnation)) {
      throw new DeliveryLedgerUnavailableError('Cannot reserve delivery attempt without a valid boardIncarnation.');
    }
    if (!isValidLocalMachineId(input.recipient.machineId)) {
      throw new DeliveryLedgerUnavailableError('Cannot reserve delivery attempt without a valid local machineId.');
    }
    const candidates = canonicalPostIds(input.postIds);
    if (candidates.length === 0) return null;

    let selectedPostIds: string[];
    if (input.retryOfAttemptId) {
      const parent = state.byId.get(input.retryOfAttemptId);
      if (!parent || parent.groupProjectId !== input.groupProjectId) {
        throw new Error('Cannot retry: original delivery attempt not found.');
      }
      if (parent.state !== 'uncertain') {
        throw new Error(`Cannot retry: delivery attempt is ${parent.state}, not uncertain.`);
      }
      if (
        parent.boardIncarnation !== input.boardIncarnation
        || parent.recipient.machineId !== input.recipient.machineId
        || parent.recipient.agentId !== input.recipient.agentId
      ) {
        throw new Error('Cannot retry: recipient or board incarnation does not match original attempt.');
      }
      // Prevent concurrent overlapping retries while an earlier retry is still in flight.
      const hasInFlight = state.data.attempts.some((a) => (
        a.state === 'reserved'
        && a.boardIncarnation === input.boardIncarnation
        && a.recipient.machineId === input.recipient.machineId
        && a.recipient.agentId === input.recipient.agentId
        && a.postIds.some((id) => candidates.includes(id))
      ));
      if (hasInFlight) return null;
      selectedPostIds = candidates;
    } else {
      const supersede = input.supersedeAttemptId ? state.byId.get(input.supersedeAttemptId) : undefined;
      const ignoreReservedId = supersede
        && supersede.state === 'reserved'
        && supersede.groupProjectId === input.groupProjectId
        && supersede.boardIncarnation === input.boardIncarnation
        && supersede.recipient.machineId === input.recipient.machineId
        && supersede.recipient.agentId === input.recipient.agentId
        ? supersede.attemptId
        : undefined;
      selectedPostIds = candidates.filter((postId) => (
        !isPostFencedInState(
          state,
          input.boardIncarnation,
          input.recipient.machineId,
          input.recipient.agentId,
          postId,
          ignoreReservedId,
        )
      ));
      if (selectedPostIds.length === 0) return null;
    }

    const postSeqs = sanitizePostSeqs(selectedPostIds, input.postSeqs);
    const record: DeliveryAttemptRecord = {
      version: LEDGER_VERSION,
      attemptId: `dlv_${crypto.randomBytes(16).toString('hex')}`,
      groupProjectId: input.groupProjectId,
      boardIncarnation: input.boardIncarnation,
      recipient: {
        machineId: input.recipient.machineId,
        agentId: input.recipient.agentId,
        kind: input.recipient.kind,
      },
      postIds: selectedPostIds,
      ...(postSeqs ? { postSeqs } : {}),
      state: 'reserved',
      ...(input.runtimeGeneration !== undefined ? { runtimeGeneration: input.runtimeGeneration } : {}),
      ...(input.retryOfAttemptId ? { retryOfAttemptId: input.retryOfAttemptId } : {}),
      createdAt: new Date().toISOString(),
    };

    const candidateAttempts = [...state.data.attempts, record];
    const { keptAttempts, evicted, deltaSummaries } = planCompaction(candidateAttempts, state.fences);
    if (deltaSummaries.length > 0) {
      // Crash ordering: append newly evicted fences/gaps to sidecar BEFORE dropping attempts from live file.
      await appendSidecarRecord(state.sidecarPath, { version: LEDGER_VERSION, kind: 'delta', summaries: deltaSummaries });
    }
    const nextData: PersistedDeliveryLedger = { version: LEDGER_VERSION, attempts: keptAttempts };
    await writeLedgerAtomic(state.filePath, nextData);
    state.byId.set(record.attemptId, record);
    addAttemptToFences(state.fences, record);
    if (evicted.length > 0) {
      applyCompactedDeltaInMemory(state, keptAttempts, evicted, deltaSummaries);
    } else {
      state.data = nextData;
    }
    return structuredClone(record);
  });
}

/** Attach a queued runtime messageId onto an active `'reserved'` attempt. */
export function attachQueuedMessageId(attemptId: string, queuedMessageId: string): Promise<void> {
  return serializeLedger(async (state) => {
    const attempt = state.byId.get(attemptId);
    if (!attempt || attempt.state !== 'reserved' || attempt.queuedMessageId === queuedMessageId) return;
    const updated: DeliveryAttemptRecord = { ...attempt, queuedMessageId };
    const nextData: PersistedDeliveryLedger = {
      version: LEDGER_VERSION,
      attempts: state.data.attempts.map((a) => (a.attemptId === attemptId ? updated : a)),
    };
    await writeLedgerAtomic(state.filePath, nextData);
    state.data = nextData;
    state.byId.set(attemptId, updated);
  });
}

/**
 * Settle a `'reserved'` attempt to a terminal state (`'confirmed'`, `'uncertain'`, or `'replaced_unsent'`).
 *
 * Terminal states are strictly immutable: late callbacks after settlement are rejected
 * with zero state changes. Mismatched `runtimeGeneration` callbacks are rejected as stale.
 * The settled state is persisted atomically BEFORE resolving.
 */
export function settleDeliveryAttempt(input: SettleAttemptInput): Promise<SettleAttemptResult> {
  return serializeLedger(async (state) => {
    const attempt = state.byId.get(input.attemptId);
    if (!attempt) {
      appLog('core:group-project', 'debug', 'Ignored settlement for unknown delivery attempt', {
        meta: { attemptId: input.attemptId, outcome: input.outcome },
      });
      return { applied: false, reason: 'unknown_attempt' };
    }
    if (attempt.state !== 'reserved') {
      appLog('core:group-project', 'warn', 'Ignored late settlement for already-settled delivery attempt', {
        meta: {
          attemptId: input.attemptId,
          currentState: attempt.state,
          ignoredOutcome: input.outcome,
          expectedRuntimeGeneration: input.expectedRuntimeGeneration,
        },
      });
      return { applied: false, reason: 'already_settled', currentState: attempt.state };
    }
    if (
      attempt.runtimeGeneration !== undefined
      && input.expectedRuntimeGeneration !== undefined
      && attempt.runtimeGeneration !== input.expectedRuntimeGeneration
    ) {
      appLog('core:group-project', 'warn', 'Rejected stale-generation settlement for delivery attempt', {
        meta: {
          attemptId: input.attemptId,
          attemptGeneration: attempt.runtimeGeneration,
          callbackGeneration: input.expectedRuntimeGeneration,
          ignoredOutcome: input.outcome,
        },
      });
      return { applied: false, reason: 'stale_generation', currentState: attempt.state };
    }

    const updated: DeliveryAttemptRecord = {
      ...attempt,
      state: input.outcome,
      settledAt: new Date().toISOString(),
      ...(input.reason ? { reason: input.reason } : {}),
    };
    const replaced = state.data.attempts.map((a) => (a.attemptId === input.attemptId ? updated : a));
    const { keptAttempts, evicted, deltaSummaries } = planCompaction(replaced, state.fences);
    if (deltaSummaries.length > 0) {
      // Crash ordering: append newly evicted fences/gaps to sidecar BEFORE dropping attempts from live file.
      await appendSidecarRecord(state.sidecarPath, { version: LEDGER_VERSION, kind: 'delta', summaries: deltaSummaries });
    }
    const nextData: PersistedDeliveryLedger = { version: LEDGER_VERSION, attempts: keptAttempts };
    await writeLedgerAtomic(state.filePath, nextData);
    state.byId.set(input.attemptId, updated);
    if (!FENCING_STATES.has(updated.state)) {
      removeAttemptFromFences(state.fences, updated);
    }
    if (evicted.length > 0) {
      applyCompactedDeltaInMemory(state, keptAttempts, evicted, deltaSummaries);
    } else {
      state.data = nextData;
    }
    return { applied: true, currentState: updated.state, attempt: structuredClone(updated) };
  });
}

/** Remove all ledger entries and compacted summaries for a group project that was deleted or cleared on its host. */
export function clearGroupDeliveryLedger(groupProjectId: string): Promise<void> {
  return serializeLedger(async (state) => {
    const remainingAttempts = state.data.attempts.filter((a) => a.groupProjectId !== groupProjectId);
    const hadAttempts = remainingAttempts.length !== state.data.attempts.length;
    const hadCompacted = [...state.compacted.values()].some((s) => s.groupProjectId === groupProjectId);
    if (!hadAttempts && !hadCompacted) return;
    if (hadAttempts) {
      await writeLedgerAtomic(state.filePath, { version: LEDGER_VERSION, attempts: remainingAttempts });
    }
    if (hadCompacted) {
      await appendSidecarRecord(state.sidecarPath, { version: LEDGER_VERSION, kind: 'clear_group', groupProjectId });
      for (const [key, entry] of [...state.compacted.entries()]) {
        if (entry.groupProjectId === groupProjectId) state.compacted.delete(key);
      }
    }
    loaded = buildIndex(state.filePath, state.sidecarPath, remainingAttempts, state.compacted);
  });
}

/** Inspect persisted delivery attempts (optionally filtered by groupProjectId and/or state). */
export function listDeliveryAttempts(filter?: {
  groupProjectId?: string;
  state?: DeliveryAttemptState;
}): Promise<DeliveryAttemptRecord[]> {
  return serializeLedger(async (state) => state.data.attempts
    .filter((a) => (!filter?.groupProjectId || a.groupProjectId === filter.groupProjectId)
      && (!filter?.state || a.state === filter.state))
    .map((a) => structuredClone(a)));
}

/** Fetch a single persisted delivery attempt by id. */
export function getDeliveryAttempt(attemptId: string): Promise<DeliveryAttemptRecord | undefined> {
  return serializeLedger(async (state) => {
    const rec = state.byId.get(attemptId);
    return rec ? structuredClone(rec) : undefined;
  });
}

/** For tests: drop in-memory cache without deleting disk state (simulates restart). */
export function _resetDeliveryLedgerCacheForTesting(): void {
  loaded = undefined;
  pending = Promise.resolve();
  testWriteHook = null;
  retentionOverride = null;
}

/** For tests: override settled-attempt retention limits without creating thousands of records. */
export function _setDeliveryLedgerRetentionForTesting(
  override: { maxSettled?: number; compactTarget?: number; retentionMs?: number } | null,
): void {
  if (!override) {
    retentionOverride = null;
    return;
  }
  const maxSettled = override.maxSettled ?? MAX_SETTLED_ATTEMPTS;
  retentionOverride = {
    maxSettled,
    compactTarget: override.compactTarget ?? defaultCompactTarget(maxSettled),
    retentionMs: override.retentionMs ?? SETTLED_ATTEMPT_RETENTION_MS,
  };
}

/** For tests: drop in-memory cache and remove the ledger and sidecar files on disk. */
export function _clearDeliveryLedgerForTesting(): void {
  _resetDeliveryLedgerCacheForTesting();
  const live = ledgerPath();
  for (const target of [live, sidecarPathFor(live)]) {
    try {
      fs.rmSync(target, { force: true });
    } catch {
      // telemetry-exempt: test cleanup ignores missing userData path
    }
  }
}

/** For tests: intercept writes before temp-file creation or sidecar append (e.g., to assert byte sizes or inject IO failure). */
export function _setDeliveryLedgerWriteHookForTesting(
  hook: ((filePath: string, data: unknown, byteLength: number) => Promise<void> | void) | null,
): void {
  testWriteHook = hook;
}
