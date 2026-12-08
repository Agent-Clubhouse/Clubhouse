/**
 * Bounded application-owned recovery supervisor for the Dispatcher's hidden controller (#5187).
 *
 * Security & correctness invariants:
 * - Self identity comes ONLY from the trusted existing app boundary (registered controller ID
 *   lookup + dispatcher-gate + mcp-call-gate + Dispatcher enabled). Accepts no target ID,
 *   PID, process/shell command, or grant/approval override.
 * - Never auto-answers, modifies, or cancels pending human approvals or open questions.
 * - Never replays accepted or UNKNOWN in-flight inputs, tools, or approvals, and never infers
 *   completion from `idle` or pre-start hold release when unresolved reservations remain.
 * - Positive recovery with held queued messages requires a proven atomic, generation-bound
 *   durable queue fence with end-to-end lossless identity, payload, metadata, and order
 *   preservation across restore. Without that fence (or when a pre-existing preservation file
 *   exists on disk, or any item risks truncation/metadata loss), refuses fail-closed BEFORE
 *   any persistence, stop, restart, or wake, keeping original state untouched.
 * - Independent no-progress observer detects silent idle stalls and surfaces visible blocked
 *   states (`pending` / `recovering` / `failed`) even when recovery itself is refused.
 * - Enforces rolling-window rate limiting, exponential backoff on failure, and bounded
 *   idempotency deduplication. Never logs private message text, prompts, or credentials.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { hasAsciiControl } from '../../../shared/ascii-control';
import {
  MESSAGE_SOURCES,
  type AgentRuntime,
  type ChatEvent,
  type PreservedQueuedMessage,
  type QueueStopFreezeHandle,
  type RuntimePendingSnapshot,
} from '../../../shared/chat';
import {
  IDLE_CONTROLLER_RECOVERY,
  MAX_RECOVERY_STATUS_QUEUED_IDS,
  type ControllerRecoveryBlockedBy,
  type ControllerRecoveryPhase,
  type ControllerRecoveryReason,
  type ControllerRecoveryStatus,
  type ControllerRecoveryTrigger,
} from '../../../shared/controller-recovery';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import { chatTranscriptRoot } from '../agent-runtime/chat-transcript';
import * as agentSystem from '../agent-system';
import * as permissionQueue from '../annex-permission-queue';
import { isDispatcherAgent } from '../clubhouse-mcp/dispatcher-gate';
import { mcpCallAccess, type McpCallAccess } from '../clubhouse-mcp/mcp-call-gate';
import { appLog } from '../log-service';
import { getDispatcherPath } from './dispatcher-paths';
import { onRequestsChanged, requestsUnderWay } from './dispatcher-requests';
import { isDispatcherEnabled } from './dispatcher-settings';

const NS = 'core:dispatcher';

/** Maximum recovery attempts permitted inside the rolling rate-limit window. */
export const RECOVERY_RATE_LIMIT_MAX = 3;
/** Rolling rate-limit window (10 minutes). */
export const RECOVERY_RATE_LIMIT_WINDOW_MS = 10 * 60_000;
/** Initial exponential backoff after a failed recovery execution (15 seconds). */
export const RECOVERY_BACKOFF_BASE_MS = 15_000;
/** Upper cap on exponential backoff (5 minutes). */
export const RECOVERY_BACKOFF_MAX_MS = 5 * 60_000;
/** Maximum cached idempotency receipts retained in memory. */
export const RECOVERY_IDEMPOTENCY_MAX_ENTRIES = 64;
/** TTL for cached idempotency receipts (10 minutes). */
export const RECOVERY_IDEMPOTENCY_TTL_MS = 10 * 60_000;
/** Silent no-progress window while work is waiting before surfacing a stall (10 minutes). */
export const CONTROLLER_NO_PROGRESS_MS = 10 * 60_000;
/** Lossless per-item text bound; longer items would be truncated by current wake storage. */
export const MAX_QUEUED_ITEM_TEXT_CHARS = 1_000;
/** Lossless serialized queue byte bound; larger queues would evict oldest entries. */
export const MAX_PRESERVED_QUEUE_BYTES = 32 * 1024;
/** Maximum opaque messageId length preserved without truncation. */
export const MAX_QUEUED_ID_CHARS = 128;

const PRESERVED_QUEUE_FILENAME = 'preserved-queue.json';
const VALID_MESSAGE_SOURCES: ReadonlySet<string> = new Set(MESSAGE_SOURCES);

/**
 * Proven, atomic, generation-bound durable queue fence contract.
 *
 * Positive recovery with held queued messages requires BOTH exact atomic
 * preservation AND verified end-to-end lossless restore (identity, payload,
 * metadata, and order). The legacy `savePreservedQueue` helper in
 * `provider-move-bootstrap.ts` sanitizes/truncates/evicts and combines entries
 * on wake, so it MUST NOT be adapted to satisfy this interface.
 */
export interface DurableRecoveryQueueFence {
  readonly exactAtomicPreservation: true;
  readonly exactRestoreSupported: true;
  hasExistingPreserved(controllerId: string): Promise<boolean>;
  preserveExact(
    controllerId: string,
    attemptId: string,
    generation: number,
    messages: readonly PreservedQueuedMessage[],
  ): Promise<{ committed: true; preservedIds: readonly string[]; generation: number }>;
  rollbackPreserved(controllerId: string, attemptId: string, generation: number): Promise<void>;
}

export interface ControllerRecoveryDeps {
  /** Trusted main-process lookup for the hidden controller's agent ID. */
  controllerAgentId?: () => string | null;
  /** Whether the Dispatcher is currently enabled. */
  isEnabled?: () => boolean;
  /** Trusted dispatcher-gate check for self-initiated controller calls. */
  isCallerDispatcherController?: (callerId: string) => boolean;
  /** Trusted MCP call-gate check for the controller caller. */
  mcpAccess?: (callerId: string) => McpCallAccess;
  /** Live runtime lookup. */
  getRuntime?: (agentId: string) => AgentRuntime | undefined;
  /** Live process/registry running check. */
  isRunning?: (agentId: string) => boolean;
  /** Pending human permissions from the shared permission queue (read-only). */
  listPendingPermissions?: (agentId: string) => ReadonlyArray<{ requestId: string }>;
  /** Number of user requests currently under way in the request ledger. */
  requestsUnderWay?: () => number;
  /** Read-only check for any pre-existing preservation file on disk (fails closed on I/O error). */
  hasExistingPreservedQueue?: (controllerId: string) => Promise<boolean>;
  /** Optional proven end-to-end durable queue fence. Undefined on current main (fails closed for queued items). */
  durableQueueFence?: DurableRecoveryQueueFence;
  /** Delivery serialization fence around live recovery transitions. */
  holdDeliveries?: <T>(controllerId: string, fn: () => Promise<T>) => Promise<T>;
  /** Bounded application-owned recovery action (e.g. `startDispatcherFresh('work', {}, 'repeated_failures')`). */
  executeRecovery?: () => Promise<unknown>;
  /** Clock injection for deterministic synthetic tests. */
  now?: () => number;
  /** Attempt ID generator for deterministic synthetic tests. */
  newAttemptId?: () => string;
  /** No-progress threshold override for synthetic tests. */
  noProgressThresholdMs?: number;
}

export interface ControllerRecoveryRequest {
  trigger: ControllerRecoveryTrigger;
  idempotencyKey?: string;
}

export interface ControllerRecoveryResult {
  outcome: 'recovered' | 'pending' | 'refused' | 'failed';
  reason: ControllerRecoveryReason;
  attemptId?: string;
  deduplicated?: boolean;
  retryAfterMs?: number;
  nextRetryAt?: number;
  preservedQueuedIds?: readonly string[];
  blockedBy?: ControllerRecoveryBlockedBy;
  status: ControllerRecoveryStatus;
}

export interface SafePointEvaluation {
  safe: boolean;
  deferrable: boolean;
  reason: ControllerRecoveryReason;
  blockedBy: ControllerRecoveryBlockedBy;
}

export interface QueueValidationResult {
  ok: boolean;
  reason?: 'unsafe_queue_metadata_loss' | 'unsafe_queue_truncation';
}

type StatusListener = (status: ControllerRecoveryStatus) => void;

interface IdempotencyEntry {
  key: string;
  recordedAt: number;
  inFlight?: Promise<ControllerRecoveryResult>;
  result?: ControllerRecoveryResult;
}

// ── Trusted controller identity registration (avoids dispatcher-service import cycle) ──

let controllerIdLookup: (() => string | null) | null = null;

/** Registered by dispatcher-service at load time, mirroring dispatcher-gate.ts. */
export function setControllerRecoveryIdLookup(lookup: (() => string | null) | null): void {
  controllerIdLookup = lookup;
}

// ── State ───────────────────────────────────────────────────────────────────

const statusListeners = new Set<StatusListener>();
let currentStatus: ControllerRecoveryStatus = { ...IDLE_CONTROLLER_RECOVERY };
let inFlightAttempt: { attemptId: string; promise: Promise<ControllerRecoveryResult> } | null = null;
let attemptTimestamps: number[] = [];
let consecutiveFailures = 0;
let backoffUntil = 0;
let fenceGeneration = 0;
const idempotencyCache = new Map<string, IdempotencyEntry>();

// Independent no-progress observer state.
let workWaitingSince: number | null = null;
let lastProgressAt = 0;
let stalledSince: number | null = null;
let noProgressTimer: ReturnType<typeof setTimeout> | null = null;
let observerStop: (() => void) | null = null;

// ── Helpers ─────────────────────────────────────────────────────────────────

function segment(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}

function isSafeAgentId(agentId: string): boolean {
  return !!agentId && agentId !== '.' && agentId !== '..' && !agentId.includes('/') && !agentId.includes('\\') && !hasAsciiControl(agentId);
}

/** Read-only check for an existing preserved-queue file on disk; fails closed on unexpected I/O errors. */
async function defaultHasExistingPreservedQueue(controllerId: string): Promise<boolean> {
  if (!isSafeAgentId(controllerId)) return true;
  try {
    const file = path.join(chatTranscriptRoot(), segment(controllerId), PRESERVED_QUEUE_FILENAME);
    await fsp.lstat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    // telemetry-exempt: fail closed when preservation file status cannot be confirmed.
    appLog(NS, 'warn', 'Controller recovery could not verify preservation file absence', {
      meta: { code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' },
    });
    return true;
  }
}

function defaultHasExistingPreservedQueueSync(controllerId: string): boolean {
  if (!isSafeAgentId(controllerId)) return true;
  try {
    const file = path.join(chatTranscriptRoot(), segment(controllerId), PRESERVED_QUEUE_FILENAME);
    fs.lstatSync(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    // telemetry-exempt: fail closed when preservation file status cannot be confirmed.
    appLog(NS, 'warn', 'Controller recovery could not verify preservation file absence', {
      meta: { code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' },
    });
    return true;
  }
}

async function defaultHoldDeliveries<T>(controllerId: string, fn: () => Promise<T>): Promise<T> {
  const { holdDispatcherDeliveries } = await import('../clubhouse-mcp/tools/dispatcher-delivery');
  return holdDispatcherDeliveries(controllerId, fn);
}

async function defaultExecuteRecovery(): Promise<unknown> {
  const { startDispatcherFresh } = await import('./dispatcher-clear-chat');
  return startDispatcherFresh('work', {}, 'repeated_failures');
}

function normalizeIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QUEUED_ID_CHARS || hasAsciiControl(trimmed)) return undefined;
  return trimmed;
}

function cloneStatus(status: ControllerRecoveryStatus): ControllerRecoveryStatus {
  return {
    ...status,
    ...(status.preservedQueuedIds && { preservedQueuedIds: [...status.preservedQueuedIds] }),
    ...(status.blockedBy && { blockedBy: { ...status.blockedBy } }),
  };
}

function setStatus(next: ControllerRecoveryStatus): ControllerRecoveryStatus {
  const normalized: ControllerRecoveryStatus = {
    version: 1,
    phase: next.phase,
    updatedAt: next.updatedAt,
    ...(next.trigger !== undefined && { trigger: next.trigger }),
    ...(next.reason !== undefined && { reason: next.reason }),
    ...(next.attemptId !== undefined && { attemptId: next.attemptId }),
    ...(next.nextRetryAt !== undefined && { nextRetryAt: next.nextRetryAt }),
    ...(next.stalled === true && { stalled: true }),
    ...(next.stalled === true && next.stalledSince !== undefined && { stalledSince: next.stalledSince }),
    ...(next.preservedQueuedCount !== undefined && { preservedQueuedCount: next.preservedQueuedCount }),
    ...(next.preservedQueuedIds !== undefined && {
      preservedQueuedIds: next.preservedQueuedIds.slice(0, MAX_RECOVERY_STATUS_QUEUED_IDS),
    }),
    ...(next.blockedBy !== undefined && { blockedBy: { ...next.blockedBy } }),
  };
  const changed = JSON.stringify(currentStatus) !== JSON.stringify(normalized);
  currentStatus = normalized;
  if (changed) {
    const snapshot = cloneStatus(currentStatus);
    for (const listener of statusListeners) {
      try {
        listener(snapshot);
      } catch {
        // telemetry-exempt: one status listener must not disrupt recovery or other listeners.
        appLog(NS, 'warn', 'Controller recovery status listener failed', { meta: { phase: snapshot.phase } });
      }
    }
  }
  return cloneStatus(currentStatus);
}

/** Read-only snapshot of the current bounded recovery status. */
export function getControllerRecoveryStatus(): ControllerRecoveryStatus {
  return cloneStatus(currentStatus);
}

/** Subscribe to controller recovery status transitions (`idle` / `pending` / `recovering` / `failed`). */
export function onControllerRecoveryChanged(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

function pruneIdempotency(now: number): void {
  for (const [key, entry] of idempotencyCache) {
    if (!entry.inFlight && now - entry.recordedAt >= RECOVERY_IDEMPOTENCY_TTL_MS) {
      idempotencyCache.delete(key);
    }
  }
  while (idempotencyCache.size > RECOVERY_IDEMPOTENCY_MAX_ENTRIES) {
    const oldest = idempotencyCache.keys().next().value;
    if (oldest === undefined) break;
    idempotencyCache.delete(oldest);
  }
}

function pruneRateWindow(now: number): void {
  attemptTimestamps = attemptTimestamps.filter((ts) => now - ts < RECOVERY_RATE_LIMIT_WINDOW_MS);
}

function recordFailureBackoff(now: number): number {
  consecutiveFailures += 1;
  const delay = Math.min(RECOVERY_BACKOFF_MAX_MS, RECOVERY_BACKOFF_BASE_MS * (2 ** (consecutiveFailures - 1)));
  backoffUntil = now + delay;
  return backoffUntil;
}

function resetFailureBackoff(): void {
  consecutiveFailures = 0;
  backoffUntil = 0;
}

function emptyBlockedBy(overrides: Partial<ControllerRecoveryBlockedBy> = {}): ControllerRecoveryBlockedBy {
  return {
    pendingApprovals: 0,
    pendingQuestions: 0,
    inFlightTools: 0,
    unknownOutcomes: 0,
    queuedMessages: 0,
    existingPreservedQueue: false,
    ...overrides,
  };
}

// ── Queue & Safe-Point Verification ─────────────────────────────────────────

/**
 * Validates that every held queued message carries complete, exact metadata
 * and fits within lossless preservation bounds without ID substitution,
 * metadata loss, text truncation, or byte-budget eviction.
 */
export function validateQueuedMessagesForExactPreservation(
  messages: readonly PreservedQueuedMessage[],
  authoritativeQueueIds?: readonly string[],
): QueueValidationResult {
  if (authoritativeQueueIds) {
    if (authoritativeQueueIds.length > messages.length) {
      return { ok: false, reason: 'unsafe_queue_truncation' };
    }
    const snapshotIds = new Set(messages.map((m) => m.messageId));
    for (const id of authoritativeQueueIds) {
      if (!snapshotIds.has(id)) return { ok: false, reason: 'unsafe_queue_truncation' };
    }
  }
  const seenIds = new Set<string>();
  for (const item of messages) {
    if (
      typeof item.messageId !== 'string'
      || item.messageId.length === 0
      || item.messageId.length > MAX_QUEUED_ID_CHARS
      || hasAsciiControl(item.messageId)
      || seenIds.has(item.messageId)
    ) {
      return { ok: false, reason: 'unsafe_queue_metadata_loss' };
    }
    seenIds.add(item.messageId);
    if (typeof item.source !== 'string' || !VALID_MESSAGE_SOURCES.has(item.source)) {
      return { ok: false, reason: 'unsafe_queue_metadata_loss' };
    }
    if (typeof item.queuedAt !== 'number' || !Number.isFinite(item.queuedAt) || item.queuedAt <= 0) {
      return { ok: false, reason: 'unsafe_queue_metadata_loss' };
    }
    if (typeof item.text !== 'string' || item.text.trim().length === 0) {
      return { ok: false, reason: 'unsafe_queue_metadata_loss' };
    }
    if (item.text.length > MAX_QUEUED_ITEM_TEXT_CHARS) {
      return { ok: false, reason: 'unsafe_queue_truncation' };
    }
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify({ version: 1, messages }), 'utf8');
  if (serializedBytes > MAX_PRESERVED_QUEUE_BYTES) {
    return { ok: false, reason: 'unsafe_queue_truncation' };
  }
  return { ok: true };
}

function queueSignature(messages: readonly PreservedQueuedMessage[]): string {
  return JSON.stringify(messages.map((m) => [m.messageId, m.source, m.queuedAt, m.text]));
}

/**
 * Evaluates whether a live controller runtime is at a safe recovery point.
 *
 * Honors the #5187 queue/runtime contract:
 * - Pending approvals and open questions always block (approvals are never mutated).
 * - In-flight tools always block.
 * - Residual receiptless reservations (`pendingTurnsCount > 0`, `hasActiveTurn`,
 *   or `hasPendingWork({ heldQueue: false })`) stay UNKNOWN and block recovery
 *   even when `runtime.getState() === 'idle'`.
 * - Non-chat runtimes or runtimes without `freezeQueueForStop`/`getPendingSnapshot`
 *   lack a durable fence and fail closed (`deferrable: false`).
 */
export function evaluateControllerRecoverySafety(
  runtime: AgentRuntime | undefined,
  running: boolean,
  pendingPermissionQueueCount: number,
  existingPreservedQueue = false,
): SafePointEvaluation {
  if (pendingPermissionQueueCount > 0) {
    const snap = runtime?.kind === 'chat' ? runtime.getPendingSnapshot?.() : undefined;
    return {
      safe: false,
      deferrable: true,
      reason: 'unsafe_pending_approvals',
      blockedBy: emptyBlockedBy({
        pendingApprovals: Math.max(pendingPermissionQueueCount, snap?.pendingPermissionIds.length ?? 0),
        pendingQuestions: snap?.pendingQuestionIds.length ?? 0,
        inFlightTools: snap?.inFlightToolCount ?? 0,
        queuedMessages: snap?.queuedMessages.length ?? 0,
        existingPreservedQueue,
      }),
    };
  }

  if (!runtime) {
    if (running) {
      return {
        safe: false,
        deferrable: false,
        reason: 'unsafe_no_durable_fence',
        blockedBy: emptyBlockedBy({ existingPreservedQueue }),
      };
    }
    if (existingPreservedQueue) {
      return {
        safe: false,
        deferrable: false,
        reason: 'unsafe_existing_preserved_queue',
        blockedBy: emptyBlockedBy({ existingPreservedQueue: true }),
      };
    }
    return { safe: true, deferrable: false, reason: 'none', blockedBy: emptyBlockedBy() };
  }

  if (
    runtime.kind !== 'chat'
    || runtime.getTurnState?.() === 'unknown'
    || typeof runtime.freezeQueueForStop !== 'function'
    || typeof runtime.getPendingSnapshot !== 'function'
  ) {
    return {
      safe: false,
      deferrable: false,
      reason: 'unsafe_no_durable_fence',
      blockedBy: emptyBlockedBy({ existingPreservedQueue }),
    };
  }

  const snapshot = runtime.getPendingSnapshot();
  return evaluateSnapshotSafety(runtime, snapshot, pendingPermissionQueueCount, existingPreservedQueue);
}

function evaluateSnapshotSafety(
  runtime: AgentRuntime,
  snapshot: RuntimePendingSnapshot,
  pendingPermissionQueueCount: number,
  existingPreservedQueue: boolean,
): SafePointEvaluation {
  const state = runtime.getState();
  const diagnostic = runtime.getPendingWorkDiagnostic?.();
  const hasPendingNonHeld = runtime.hasPendingWork?.({ heldQueue: false }) === true;
  const authoritativeQueueIds = runtime.getQueueState?.()?.queuedMessageIds;
  const queuedCount = Math.max(snapshot.queuedMessages.length, authoritativeQueueIds?.length ?? 0);

  const pendingApprovals = Math.max(
    pendingPermissionQueueCount,
    snapshot.pendingPermissionIds.length,
    state === 'waiting_permission' ? 1 : 0,
  );
  const pendingQuestions = Math.max(
    snapshot.pendingQuestionIds.length,
    state === 'waiting_input' ? 1 : 0,
  );
  const inFlightTools = snapshot.inFlightToolCount ?? 0;
  const pendingTurnsCount = diagnostic?.pendingTurnsCount ?? 0;
  const unknownOutcomes = pendingTurnsCount > 0
    ? pendingTurnsCount
    : (state === 'idle' && (snapshot.hasActiveTurn || hasPendingNonHeld || diagnostic?.hasTurnId === true || diagnostic?.draining === true) ? 1 : 0);

  const blockedBy = emptyBlockedBy({
    pendingApprovals,
    pendingQuestions,
    inFlightTools,
    unknownOutcomes,
    queuedMessages: queuedCount,
    existingPreservedQueue,
  });

  if (pendingApprovals > 0) {
    return { safe: false, deferrable: true, reason: 'unsafe_pending_approvals', blockedBy };
  }
  if (pendingQuestions > 0) {
    return { safe: false, deferrable: true, reason: 'unsafe_pending_questions', blockedBy };
  }
  if (inFlightTools > 0) {
    return { safe: false, deferrable: true, reason: 'unsafe_in_flight_tools', blockedBy };
  }
  if (unknownOutcomes > 0) {
    return { safe: false, deferrable: true, reason: 'unsafe_unknown_outcome', blockedBy };
  }
  if (
    snapshot.hasActiveTurn
    || diagnostic?.hasTurnId === true
    || diagnostic?.draining === true
    || hasPendingNonHeld
    || state === 'running'
    || state === 'starting'
  ) {
    return { safe: false, deferrable: true, reason: 'unsafe_active_turn', blockedBy };
  }
  if (existingPreservedQueue) {
    return { safe: false, deferrable: false, reason: 'unsafe_existing_preserved_queue', blockedBy };
  }
  return { safe: true, deferrable: false, reason: 'none', blockedBy };
}

// ── Core Recovery Entrypoints ───────────────────────────────────────────────

/**
 * Self-initiated recovery request from the running hidden controller itself.
 *
 * Caller identity is verified strictly against the trusted app boundary
 * (`dispatcher-gate` + `dispatcher-service` ID + `mcp-call-gate` + enabled).
 * Accepts no target parameter; never acts on any other agent.
 */
export async function requestSelfControllerRecovery(
  callerId: string,
  options: { idempotencyKey?: string } = {},
  deps: ControllerRecoveryDeps = {},
): Promise<ControllerRecoveryResult> {
  const enabled = (deps.isEnabled ?? isDispatcherEnabled)();
  const trustedControllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  const isController = (deps.isCallerDispatcherController ?? isDispatcherAgent)(callerId);
  const access = (deps.mcpAccess ?? ((id) => mcpCallAccess(id, getDispatcherPath())))(callerId);

  if (!enabled) {
    appLog(NS, 'info', 'Controller self-recovery refused: Dispatcher disabled', { meta: { reason: 'controller_disabled' } });
    return {
      outcome: 'refused',
      reason: 'controller_disabled',
      status: getControllerRecoveryStatus(),
    };
  }
  if (!callerId || !trustedControllerId || callerId !== trustedControllerId || !isController || access !== 'open') {
    appLog(NS, 'warn', 'Controller self-recovery refused: caller identity unverified', {
      meta: { reason: 'identity_unverified' },
    });
    return {
      outcome: 'refused',
      reason: 'identity_unverified',
      status: getControllerRecoveryStatus(),
    };
  }

  return requestOwnControllerRecovery(
    { trigger: 'self_request', idempotencyKey: options.idempotencyKey },
    deps,
  );
}

/**
 * Application-owned recovery entrypoint for the hidden Dispatcher controller.
 * Target is resolved exclusively from the trusted controller identity lookup.
 */
export async function requestOwnControllerRecovery(
  request: ControllerRecoveryRequest,
  deps: ControllerRecoveryDeps = {},
): Promise<ControllerRecoveryResult> {
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  const enabled = (deps.isEnabled ?? isDispatcherEnabled)();
  const controllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();

  if (!enabled || !controllerId) {
    const status = setStatus({
      version: 1,
      phase: 'failed',
      trigger: request.trigger,
      reason: 'controller_disabled',
      updatedAt: now,
    });
    return { outcome: 'refused', reason: 'controller_disabled', status };
  }

  pruneIdempotency(now);
  const idempotencyKey = normalizeIdempotencyKey(request.idempotencyKey);
  if (idempotencyKey) {
    const cached = idempotencyCache.get(idempotencyKey);
    if (cached) {
      if (cached.inFlight) {
        const settled = await cached.inFlight;
        return { ...settled, deduplicated: true };
      }
      if (cached.result) {
        return { ...cached.result, deduplicated: true, status: getControllerRecoveryStatus() };
      }
    }
  }

  if (inFlightAttempt) {
    const settled = await inFlightAttempt.promise;
    return { ...settled, deduplicated: true };
  }

  if (backoffUntil > now) {
    const retryAfterMs = backoffUntil - now;
    const status = setStatus({
      version: 1,
      phase: 'failed',
      trigger: request.trigger,
      reason: 'backoff_active',
      updatedAt: now,
      nextRetryAt: backoffUntil,
      ...(stalledSince !== null && { stalled: true, stalledSince }),
    });
    appLog(NS, 'info', 'Controller recovery refused during backoff', {
      meta: { trigger: request.trigger, reason: 'backoff_active', retryAfterMs },
    });
    return { outcome: 'refused', reason: 'backoff_active', retryAfterMs, nextRetryAt: backoffUntil, status };
  }

  pruneRateWindow(now);
  if (attemptTimestamps.length >= RECOVERY_RATE_LIMIT_MAX) {
    const nextRetryAt = attemptTimestamps[0] + RECOVERY_RATE_LIMIT_WINDOW_MS;
    const retryAfterMs = Math.max(1, nextRetryAt - now);
    const status = setStatus({
      version: 1,
      phase: 'pending',
      trigger: request.trigger,
      reason: 'rate_limited',
      updatedAt: now,
      nextRetryAt,
      ...(stalledSince !== null && { stalled: true, stalledSince }),
    });
    appLog(NS, 'warn', 'Controller recovery rate limit reached', {
      meta: { trigger: request.trigger, reason: 'rate_limited', retryAfterMs },
    });
    return { outcome: 'refused', reason: 'rate_limited', retryAfterMs, nextRetryAt, status };
  }

  const attemptId = (deps.newAttemptId ?? (() => `rec_${randomUUID().replace(/-/g, '').slice(0, 12)}`))();
  const promise = runRecoveryAttempt(controllerId, attemptId, request, deps, nowFn);

  inFlightAttempt = { attemptId, promise };
  if (idempotencyKey) {
    idempotencyCache.set(idempotencyKey, { key: idempotencyKey, recordedAt: now, inFlight: promise });
  }

  try {
    const result = await promise;
    if (idempotencyKey) {
      idempotencyCache.set(idempotencyKey, { key: idempotencyKey, recordedAt: nowFn(), result });
      pruneIdempotency(nowFn());
    }
    return result;
  } finally {
    if (inFlightAttempt?.promise === promise) inFlightAttempt = null;
  }
}

async function runRecoveryAttempt(
  controllerId: string,
  attemptId: string,
  request: ControllerRecoveryRequest,
  deps: ControllerRecoveryDeps,
  nowFn: () => number,
): Promise<ControllerRecoveryResult> {
  const getRuntime = deps.getRuntime ?? getAgentRuntime;
  const isRunning = deps.isRunning ?? agentSystem.isAgentRunning;
  const listPendingPermissions = deps.listPendingPermissions ?? permissionQueue.listPendingForAgent;
  const executeRecovery = deps.executeRecovery ?? defaultExecuteRecovery;
  const fence = deps.durableQueueFence;
  const checkExistingPreserved = deps.hasExistingPreservedQueue
    ?? (fence ? (id: string) => fence.hasExistingPreserved(id) : defaultHasExistingPreservedQueue);

  const now = nowFn();
  const runtime = getRuntime(controllerId);
  const running = isRunning(controllerId) || !!runtime?.isRunning();
  const pendingPerms = listPendingPermissions(controllerId);

  // Fast synchronous check for live unsafe conditions and missing runtime fence before any I/O.
  const preCheck = evaluateControllerRecoverySafety(runtime, running, pendingPerms.length, false);
  if (!preCheck.safe) {
    const phase: ControllerRecoveryPhase = preCheck.deferrable ? 'pending' : 'failed';
    const status = setStatus({
      version: 1,
      phase,
      trigger: request.trigger,
      reason: preCheck.reason,
      attemptId,
      updatedAt: now,
      ...(stalledSince !== null && { stalled: true, stalledSince }),
      blockedBy: preCheck.blockedBy,
    });
    appLog(NS, 'warn', 'Controller recovery blocked at safety precheck', {
      meta: { trigger: request.trigger, reason: preCheck.reason, phase },
    });
    return {
      outcome: preCheck.deferrable ? 'pending' : 'refused',
      reason: preCheck.reason,
      attemptId,
      blockedBy: preCheck.blockedBy,
      status,
    };
  }

  // Sleeping controller with no live runtime: always verify no pre-existing preservation file before recovery.
  if (!runtime) {
    const hasExisting = (deps.hasExistingPreservedQueue || fence)
      ? await checkExistingPreserved(controllerId)
      : defaultHasExistingPreservedQueueSync(controllerId);
    if (hasExisting) {
      const blockedBy = emptyBlockedBy({ existingPreservedQueue: true });
      const status = setStatus({
        version: 1,
        phase: 'failed',
        trigger: request.trigger,
        reason: 'unsafe_existing_preserved_queue',
        attemptId,
        updatedAt: nowFn(),
        ...(stalledSince !== null && { stalled: true, stalledSince }),
        blockedBy,
      });
      appLog(NS, 'warn', 'Controller recovery refused: pre-existing preserved queue on disk', {
        meta: { trigger: request.trigger, reason: 'unsafe_existing_preserved_queue' },
      });
      return { outcome: 'refused', reason: 'unsafe_existing_preserved_queue', attemptId, blockedBy, status };
    }

    attemptTimestamps.push(nowFn());
    setStatus({
      version: 1,
      phase: 'recovering',
      trigger: request.trigger,
      reason: request.trigger === 'repeated_failures' ? 'repeated_failures' : request.trigger === 'no_progress' ? 'silent_idle_stall' : 'self_requested',
      attemptId,
      updatedAt: nowFn(),
      ...(stalledSince !== null && { stalled: true, stalledSince }),
    });

    const runAction = () => executeRecovery();
    try {
      await (deps.holdDeliveries ? deps.holdDeliveries(controllerId, runAction) : runAction());
      resetFailureBackoff();
      clearStallState();
      const status = setStatus({ version: 1, phase: 'idle', updatedAt: nowFn() });
      appLog(NS, 'info', 'Controller recovery completed (sleeping controller)', {
        meta: { trigger: request.trigger, attemptId },
      });
      return { outcome: 'recovered', reason: 'none', attemptId, status };
    } catch {
      // telemetry-exempt: structured failure state + backoff returned to caller and logged by bounded code.
      const nextRetryAt = recordFailureBackoff(nowFn());
      const status = setStatus({
        version: 1,
        phase: 'failed',
        trigger: request.trigger,
        reason: 'recovery_failed',
        attemptId,
        updatedAt: nowFn(),
        nextRetryAt,
        ...(stalledSince !== null && { stalled: true, stalledSince }),
      });
      appLog(NS, 'error', 'Controller recovery failed', {
        meta: { trigger: request.trigger, attemptId, nextRetryAt },
      });
      return { outcome: 'failed', reason: 'recovery_failed', attemptId, nextRetryAt, status };
    }
  }

  // Live chat runtime: acquire freeze handle BEFORE checking/preserving queue or stopping.
  const freeze: QueueStopFreezeHandle = runtime.freezeQueueForStop!();
  let freezeReleased = false;
  const releaseFreeze = (discard: boolean) => {
    if (freezeReleased) return;
    freezeReleased = true;
    freeze.release(discard);
  };

  let stagedGeneration: number | null = null;
  let preservedIds: readonly string[] = [];

  const rollbackStagedBestEffort = async (): Promise<void> => {
    if (stagedGeneration === null || !fence) return;
    const gen = stagedGeneration;
    stagedGeneration = null;
    try {
      await fence.rollbackPreserved(controllerId, attemptId, gen);
    } catch {
      // telemetry-exempt: logged by code only; failure state already surfaced to caller.
      appLog(NS, 'error', 'Controller recovery could not roll back staged durable queue', {
        meta: { attemptId, generation: gen },
      });
    }
  };

  try {
    const hasExisting = await checkExistingPreserved(controllerId);
    const frozenSnapshot = freeze.snapshot();
    const frozenSafety = evaluateSnapshotSafety(runtime, frozenSnapshot, listPendingPermissions(controllerId).length, hasExisting);
    if (!frozenSafety.safe) {
      releaseFreeze(false);
      const phase: ControllerRecoveryPhase = frozenSafety.deferrable ? 'pending' : 'failed';
      const status = setStatus({
        version: 1,
        phase,
        trigger: request.trigger,
        reason: frozenSafety.reason,
        attemptId,
        updatedAt: nowFn(),
        ...(stalledSince !== null && { stalled: true, stalledSince }),
        blockedBy: frozenSafety.blockedBy,
      });
      appLog(NS, 'warn', 'Controller recovery refused under queue freeze', {
        meta: { trigger: request.trigger, reason: frozenSafety.reason, phase },
      });
      return {
        outcome: frozenSafety.deferrable ? 'pending' : 'refused',
        reason: frozenSafety.reason,
        attemptId,
        blockedBy: frozenSafety.blockedBy,
        status,
      };
    }

    const authoritativeIds = runtime.getQueueState?.()?.queuedMessageIds;
    const queued = frozenSnapshot.queuedMessages;
    const hasQueued = queued.length > 0 || (authoritativeIds?.length ?? 0) > 0;

    if (hasQueued) {
      const validation = validateQueuedMessagesForExactPreservation(queued, authoritativeIds);
      if (!validation.ok) {
        releaseFreeze(false);
        const reason = validation.reason!;
        const blockedBy = emptyBlockedBy({ queuedMessages: Math.max(queued.length, authoritativeIds?.length ?? 0) });
        const status = setStatus({
          version: 1,
          phase: 'failed',
          trigger: request.trigger,
          reason,
          attemptId,
          updatedAt: nowFn(),
          ...(stalledSince !== null && { stalled: true, stalledSince }),
          blockedBy,
        });
        appLog(NS, 'warn', 'Controller recovery refused: queued items cannot be preserved losslessly', {
          meta: { trigger: request.trigger, reason, queuedCount: blockedBy.queuedMessages },
        });
        return { outcome: 'refused', reason, attemptId, blockedBy, status };
      }

      if (!fence || fence.exactAtomicPreservation !== true || fence.exactRestoreSupported !== true) {
        releaseFreeze(false);
        const blockedBy = emptyBlockedBy({ queuedMessages: queued.length });
        const status = setStatus({
          version: 1,
          phase: 'failed',
          trigger: request.trigger,
          reason: 'unsafe_no_durable_fence',
          attemptId,
          updatedAt: nowFn(),
          ...(stalledSince !== null && { stalled: true, stalledSince }),
          blockedBy,
        });
        appLog(NS, 'warn', 'Controller recovery refused: no lossless end-to-end durable restore fence', {
          meta: { trigger: request.trigger, reason: 'unsafe_no_durable_fence', queuedCount: queued.length },
        });
        return { outcome: 'refused', reason: 'unsafe_no_durable_fence', attemptId, blockedBy, status };
      }
    }

    const initialSig = queueSignature(queued);
    const holdDeliveries = deps.holdDeliveries ?? defaultHoldDeliveries;

    return await holdDeliveries(controllerId, async (): Promise<ControllerRecoveryResult> => {
      // Re-verify controller enablement, identity, and safety inside the delivery hold.
      if (!(deps.isEnabled ?? isDispatcherEnabled)() || (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))() !== controllerId) {
        releaseFreeze(false);
        const status = setStatus({
          version: 1,
          phase: 'failed',
          trigger: request.trigger,
          reason: 'controller_disabled',
          attemptId,
          updatedAt: nowFn(),
        });
        return { outcome: 'refused', reason: 'controller_disabled', attemptId, status };
      }

      const recheckExisting = await checkExistingPreserved(controllerId);
      const heldSnapshot = freeze.snapshot();
      const heldSafety = evaluateSnapshotSafety(runtime, heldSnapshot, listPendingPermissions(controllerId).length, recheckExisting);
      if (!heldSafety.safe) {
        releaseFreeze(false);
        const phase: ControllerRecoveryPhase = heldSafety.deferrable ? 'pending' : 'failed';
        const status = setStatus({
          version: 1,
          phase,
          trigger: request.trigger,
          reason: heldSafety.reason,
          attemptId,
          updatedAt: nowFn(),
          ...(stalledSince !== null && { stalled: true, stalledSince }),
          blockedBy: heldSafety.blockedBy,
        });
        return {
          outcome: heldSafety.deferrable ? 'pending' : 'refused',
          reason: heldSafety.reason,
          attemptId,
          blockedBy: heldSafety.blockedBy,
          status,
        };
      }

      if (queueSignature(heldSnapshot.queuedMessages) !== initialSig) {
        releaseFreeze(false);
        const blockedBy = emptyBlockedBy({ queuedMessages: heldSnapshot.queuedMessages.length });
        const status = setStatus({
          version: 1,
          phase: 'failed',
          trigger: request.trigger,
          reason: 'queue_changed_during_save',
          attemptId,
          updatedAt: nowFn(),
          ...(stalledSince !== null && { stalled: true, stalledSince }),
          blockedBy,
        });
        return { outcome: 'refused', reason: 'queue_changed_during_save', attemptId, blockedBy, status };
      }

      if (heldSnapshot.queuedMessages.length > 0 && fence) {
        const expectedIds = heldSnapshot.queuedMessages.map((m) => m.messageId);
        const generation = ++fenceGeneration;
        try {
          const committed = await fence.preserveExact(controllerId, attemptId, generation, heldSnapshot.queuedMessages);
          const idsMatch = committed.committed === true
            && committed.generation === generation
            && committed.preservedIds.length === expectedIds.length
            && committed.preservedIds.every((id, idx) => id === expectedIds[idx]);
          if (!idsMatch) {
            stagedGeneration = generation;
            await rollbackStagedBestEffort();
            releaseFreeze(false);
            const blockedBy = emptyBlockedBy({ queuedMessages: heldSnapshot.queuedMessages.length });
            const status = setStatus({
              version: 1,
              phase: 'failed',
              trigger: request.trigger,
              reason: 'queue_preservation_failed',
              attemptId,
              updatedAt: nowFn(),
              ...(stalledSince !== null && { stalled: true, stalledSince }),
              blockedBy,
            });
            return { outcome: 'refused', reason: 'queue_preservation_failed', attemptId, blockedBy, status };
          }
          stagedGeneration = generation;
          preservedIds = [...expectedIds];
        } catch {
          // telemetry-exempt: structured preservation refusal returned to caller and logged by bounded code.
          releaseFreeze(false);
          const blockedBy = emptyBlockedBy({ queuedMessages: heldSnapshot.queuedMessages.length });
          const status = setStatus({
            version: 1,
            phase: 'failed',
            trigger: request.trigger,
            reason: 'queue_preservation_failed',
            attemptId,
            updatedAt: nowFn(),
            ...(stalledSince !== null && { stalled: true, stalledSince }),
            blockedBy,
          });
          appLog(NS, 'error', 'Controller recovery refused: durable queue fence commit failed', {
            meta: { trigger: request.trigger, attemptId, queuedCount: heldSnapshot.queuedMessages.length },
          });
          return { outcome: 'refused', reason: 'queue_preservation_failed', attemptId, blockedBy, status };
        }

        // Verify nothing mutated while preserving before committing recovery.
        const postSaveSnapshot = freeze.snapshot();
        if (queueSignature(postSaveSnapshot.queuedMessages) !== initialSig) {
          await rollbackStagedBestEffort();
          releaseFreeze(false);
          const blockedBy = emptyBlockedBy({ queuedMessages: postSaveSnapshot.queuedMessages.length });
          const status = setStatus({
            version: 1,
            phase: 'failed',
            trigger: request.trigger,
            reason: 'queue_changed_during_save',
            attemptId,
            updatedAt: nowFn(),
            ...(stalledSince !== null && { stalled: true, stalledSince }),
            blockedBy,
          });
          return { outcome: 'refused', reason: 'queue_changed_during_save', attemptId, blockedBy, status };
        }
      }

      attemptTimestamps.push(nowFn());
      setStatus({
        version: 1,
        phase: 'recovering',
        trigger: request.trigger,
        reason: request.trigger === 'repeated_failures' ? 'repeated_failures' : request.trigger === 'no_progress' ? 'silent_idle_stall' : 'self_requested',
        attemptId,
        updatedAt: nowFn(),
        ...(stalledSince !== null && { stalled: true, stalledSince }),
        ...(preservedIds.length > 0 && {
          preservedQueuedCount: preservedIds.length,
          preservedQueuedIds: preservedIds,
        }),
      });

      try {
        await executeRecovery();
        releaseFreeze(true);
        stagedGeneration = null;
        resetFailureBackoff();
        clearStallState();
        const status = setStatus({ version: 1, phase: 'idle', updatedAt: nowFn() });
        appLog(NS, 'info', 'Controller recovery completed', {
          meta: { trigger: request.trigger, attemptId, preservedQueuedCount: preservedIds.length },
        });
        return {
          outcome: 'recovered',
          reason: 'none',
          attemptId,
          ...(preservedIds.length > 0 && { preservedQueuedIds: preservedIds }),
          status,
        };
      } catch {
        // telemetry-exempt: structured failure state + backoff returned to caller and logged by bounded code.
        // Distinguish safe in-place failure (still running) from crash / unknown acceptance (stopped mid-recovery).
        const stillLive = isRunning(controllerId) || runtime.isRunning();
        if (stillLive) {
          await rollbackStagedBestEffort();
          releaseFreeze(false);
        } else {
          // Runtime stopped/crashed: retain committed durable record intact and never replay.
          releaseFreeze(true);
        }
        const nextRetryAt = recordFailureBackoff(nowFn());
        const status = setStatus({
          version: 1,
          phase: 'failed',
          trigger: request.trigger,
          reason: 'recovery_failed',
          attemptId,
          updatedAt: nowFn(),
          nextRetryAt,
          ...(stalledSince !== null && { stalled: true, stalledSince }),
          ...(!stillLive && preservedIds.length > 0 && {
            preservedQueuedCount: preservedIds.length,
            preservedQueuedIds: preservedIds,
          }),
        });
        appLog(NS, 'error', 'Controller recovery execution failed', {
          meta: { trigger: request.trigger, attemptId, stillLive, nextRetryAt },
        });
        return {
          outcome: 'failed',
          reason: 'recovery_failed',
          attemptId,
          nextRetryAt,
          ...(!stillLive && preservedIds.length > 0 && { preservedQueuedIds: preservedIds }),
          status,
        };
      }
    });
  } catch {
    // telemetry-exempt: structured failure state + backoff returned to caller and logged by bounded code.
    await rollbackStagedBestEffort();
    releaseFreeze(false);
    const nextRetryAt = recordFailureBackoff(nowFn());
    const status = setStatus({
      version: 1,
      phase: 'failed',
      trigger: request.trigger,
      reason: 'recovery_failed',
      attemptId,
      updatedAt: nowFn(),
      nextRetryAt,
      ...(stalledSince !== null && { stalled: true, stalledSince }),
    });
    appLog(NS, 'error', 'Controller recovery aborted unexpectedly', {
      meta: { trigger: request.trigger, attemptId, nextRetryAt },
    });
    return { outcome: 'failed', reason: 'recovery_failed', attemptId, nextRetryAt, status };
  }
}

// ── Independent No-Progress Observer (Silent Idle Stall Detection) ──────────

function clearNoProgressTimer(): void {
  if (noProgressTimer) clearTimeout(noProgressTimer);
  noProgressTimer = null;
}

function clearStallState(): void {
  workWaitingSince = null;
  stalledSince = null;
  clearNoProgressTimer();
}

function hasWaitingControllerWork(controllerId: string, deps: ControllerRecoveryDeps): boolean {
  const getRuntime = deps.getRuntime ?? getAgentRuntime;
  const listPendingPermissions = deps.listPendingPermissions ?? permissionQueue.listPendingForAgent;
  const reqCount = (deps.requestsUnderWay ?? requestsUnderWay)();
  if (reqCount > 0) return true;
  if (listPendingPermissions(controllerId).length > 0) return true;
  const runtime = getRuntime(controllerId);
  if (!runtime || runtime.kind !== 'chat') return false;
  const snap = runtime.getPendingSnapshot?.();
  const diag = runtime.getPendingWorkDiagnostic?.();
  if (snap) {
    if (
      snap.queuedMessages.length > 0
      || snap.pendingPermissionIds.length > 0
      || snap.pendingQuestionIds.length > 0
      || (snap.inFlightToolCount ?? 0) > 0
      || snap.hasActiveTurn
    ) {
      return true;
    }
  }
  if (diag && (diag.queuedCount > 0 || diag.pendingTurnsCount > 0 || diag.hasTurnId || diag.draining)) {
    return true;
  }
  return runtime.hasPendingWork?.() === true;
}

function armNoProgressTimer(deps: ControllerRecoveryDeps): void {
  clearNoProgressTimer();
  if (workWaitingSince === null) return;
  const nowFn = deps.now ?? Date.now;
  const threshold = deps.noProgressThresholdMs ?? CONTROLLER_NO_PROGRESS_MS;
  const anchor = Math.max(workWaitingSince, lastProgressAt);
  const remaining = Math.max(0, anchor + threshold - nowFn());
  noProgressTimer = setTimeout(() => {
    noProgressTimer = null;
    void evaluateControllerNoProgress(deps);
  }, remaining);
  noProgressTimer.unref?.();
}

/**
 * Fold a controller chat event into independent progress observation.
 * Real forward progress resets the stall clock; queued/pending work arms a
 * single bounded timer with zero background polling when nothing waits.
 */
export function observeControllerProgressEvent(event: ChatEvent, deps: ControllerRecoveryDeps = {}): void {
  const controllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  if (!controllerId || event.agentId !== controllerId) return;
  const now = (deps.now ?? Date.now)();

  const isForwardProgress = event.type === 'agent_message'
    || event.type === 'agent_message_chunk'
    || event.type === 'tool_call'
    || event.type === 'tool_call_update'
    || (event.type === 'turn_started' && event.data.trigger !== 'system')
    || (event.type === 'turn_ended' && event.data.stopReason === 'end_turn');

  if (isForwardProgress) {
    lastProgressAt = now;
    stalledSince = null;
    if (!hasWaitingControllerWork(controllerId, deps)) {
      workWaitingSince = null;
      clearNoProgressTimer();
      if (currentStatus.phase === 'pending' || currentStatus.stalled) {
        setStatus({ version: 1, phase: 'idle', updatedAt: now });
      }
      return;
    }
    workWaitingSince ??= now;
    armNoProgressTimer(deps);
    return;
  }

  if (
    event.type === 'queue_state'
    || event.type === 'user_message'
    || event.type === 'permission_request'
    || event.type === 'question'
    || event.type === 'turn_ended'
  ) {
    syncControllerWaitingObservation(deps);
  }
}

/** Re-check whether work is waiting on the controller and arm/disarm the bounded timer. */
export function syncControllerWaitingObservation(deps: ControllerRecoveryDeps = {}): void {
  const controllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  const enabled = (deps.isEnabled ?? isDispatcherEnabled)();
  const now = (deps.now ?? Date.now)();
  if (!enabled || !controllerId) {
    clearStallState();
    return;
  }
  if (!hasWaitingControllerWork(controllerId, deps)) {
    clearStallState();
    if (currentStatus.phase === 'pending' && currentStatus.stalled) {
      setStatus({ version: 1, phase: 'idle', updatedAt: now });
    }
    return;
  }
  if (workWaitingSince === null) {
    workWaitingSince = now;
    if (lastProgressAt === 0) lastProgressAt = now;
  }
  armNoProgressTimer(deps);
}

/**
 * Evaluate silent no-progress stall condition and trigger bounded recovery.
 * Even when recovery itself is refused (unsafe approvals, unknown outcomes,
 * missing durable fence, rate limit, or backoff), surfaces a truthful visible
 * stalled/blocked status (`pending` or `failed`).
 */
export async function evaluateControllerNoProgress(deps: ControllerRecoveryDeps = {}): Promise<ControllerRecoveryResult | null> {
  const controllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  const enabled = (deps.isEnabled ?? isDispatcherEnabled)();
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  if (!enabled || !controllerId) {
    clearStallState();
    return null;
  }
  if (!hasWaitingControllerWork(controllerId, deps)) {
    clearStallState();
    if (currentStatus.phase === 'pending' && currentStatus.stalled) {
      setStatus({ version: 1, phase: 'idle', updatedAt: now });
    }
    return null;
  }

  const threshold = deps.noProgressThresholdMs ?? CONTROLLER_NO_PROGRESS_MS;
  const anchor = Math.max(workWaitingSince ?? now, lastProgressAt);
  if (now - anchor < threshold) {
    armNoProgressTimer(deps);
    return null;
  }

  stalledSince ??= anchor + threshold;
  const result = await requestOwnControllerRecovery({ trigger: 'no_progress' }, deps);
  if (result.outcome !== 'recovered') {
    // Ensure stalled visibility persists even when recovery is refused/pending/failed.
    const nextPhase: ControllerRecoveryPhase = result.status.phase === 'idle' ? 'pending' : result.status.phase;
    const status = setStatus({
      ...result.status,
      phase: nextPhase,
      trigger: 'no_progress',
      stalled: true,
      stalledSince,
      updatedAt: nowFn(),
    });
    return { ...result, status };
  }
  return result;
}

/** Install event-driven no-progress observation once with the Dispatcher's other handlers. */
export function installControllerRecoveryObserver(deps: ControllerRecoveryDeps = {}): () => void {
  if (observerStop) return observerStop;
  const unsubChat = onChatEvent((event) => observeControllerProgressEvent(event, deps));
  const unsubReq = onRequestsChanged(() => syncControllerWaitingObservation(deps));
  syncControllerWaitingObservation(deps);
  observerStop = () => {
    unsubChat();
    unsubReq();
    clearNoProgressTimer();
    observerStop = null;
  };
  return observerStop;
}

/** For tests: await any recovery attempt currently in flight. */
export function _whenControllerRecoverySettledForTesting(): Promise<void> {
  return inFlightAttempt ? inFlightAttempt.promise.then((): void => undefined) : Promise.resolve();
}

/** For tests: reset supervisor, backoff, rate limit, idempotency cache, and observer state. */
export function _resetControllerRecoveryForTesting(): void {
  observerStop?.();
  observerStop = null;
  clearStallState();
  lastProgressAt = 0;
  inFlightAttempt = null;
  attemptTimestamps = [];
  consecutiveFailures = 0;
  backoffUntil = 0;
  fenceGeneration = 0;
  idempotencyCache.clear();
  currentStatus = { ...IDLE_CONTROLLER_RECOVERY };
  statusListeners.clear();
}
