/**
 * Bounded application-owned recovery supervisor for the Dispatcher's hidden controller (#5187).
 *
 * Security & correctness invariants:
 * - Self identity comes ONLY from the trusted existing app boundary (registered controller ID
 *   lookup + dispatcher-gate + mcp-call-gate + Dispatcher enabled). Accepts no target ID,
 *   PID, process/shell command, or grant/approval override.
 * - Never auto-answers, modifies, or cancels pending human approvals, open questions, or
 *   requests awaiting a controller turn outcome.
 * - Never replays accepted or UNKNOWN in-flight inputs, tools, or approvals, and never infers
 *   completion from `idle` or pre-start hold release when unresolved reservations remain.
 * - Production queue snapshots are lossy and no raw lossless restore exists yet, so any held
 *   queued messages or pre-existing preservation file on disk refuses fail-closed BEFORE any
 *   persistence, stop, restart, or wake (strictly non-mutating).
 * - Single delivery-hold ownership lives in `dispatcher-clear-chat.ts` (`holdInPlace: true`);
 *   this supervisor never nests `holdDispatcherDeliveries` around `startDispatcherFresh`.
 * - Revalidates trusted identity, exact runtime object, running state (including
 *   absent-runtime-to-running), session generation, freeze ownership, and safety at every
 *   mutation boundary after awaits; live in-place release always calls `freeze.release(false)`.
 * - No-progress observation is strictly status-only: delegated work (`turn === 'past'`) and
 *   human waits are healthy and never trigger stalled status, quarantine, cancellation, or restart.
 * - Stale visible status reconciliation: when a prior refused or failed attempt leaves visible
 *   status `pending` or `failed`, ONLY a successful `turn_ended` (`stopReason === 'end_turn'`)
 *   followed by clean idle state (no active turn, all blockers cleared, and retry window expired)
 *   clears visible status back to `idle`. Because `ChatAgentRuntime` publishes `turn_ended` while
 *   still `running`/`hasTurnId` and then clears turn state and publishes `session_state: idle`
 *   before `drainQueue()` (`chat-runtime.ts:657-669`), a successful `turn_ended` observed while
 *   still in turn cleanup is recorded provisionally for the exact controller, runtime, and
 *   session, and reconciled on the matching `session_state: idle` before queued work can appear
 *   healthy. Chunks, messages, and tool updates count as activity (resetting the stall clock)
 *   but NEVER as healthy completion. Any new turn (including `system`), non-success turn end,
 *   error, session start/end/replacement, or new attempt invalidates confirmation and cancels
 *   any pending display timer. Preserves active recovery, outstanding blockers, real backoff
 *   (`backoffUntil`/`consecutiveFailures`), and internal rolling rate limits (`attemptTimestamps`).
 * - Post-stop wake failure vs legitimate deferred start: if a running controller stops on a stale
 *   provider and `startControllerAgain` fails to wake it (returning `next_start`), recovery
 *   surfaces `outcome: 'failed', reason: 'wake_failed', deferredStart: true`, records backoff,
 *   and does NOT reset failure state. Only a controller that was already sleeping before recovery
 *   returns `outcome: 'recovered', deferredStart: true`.
 *
 * Residual risks & invariants bounded to source evidence:
 * - Partial `clearContext` / `openSession` failure before quarantine: in `holdInPlace` mode
 *   (`dispatcher-clear-chat.ts:315-318`), `clearContext` runs before `setAside(sessionId)`. A guard
 *   refusal before `old.close()` leaves both runtime and disk untouched. Inside
 *   `ChatAgentRuntime.replaceContext()` (`chat-runtime.ts:1625-1663`), `old.close()` runs before
 *   `openSession(undefined, check)`: if `openSession()` throws after `old.close()`, `setAside`
 *   has not executed so the old native session is NOT yet quarantined on disk, `this.session`
 *   is undefined (`this.swapping` resets in `finally`), `releaseFreeze()` runs `release(false)`
 *   (no-op at `!this.session`), backoff is recorded, and `recovery_failed` is surfaced without
 *   replay or auto-retry. If `clearContext` succeeds and subsequent `setAside`/`addNotice` throws,
 *   the runtime is on a fresh session while quarantine/notice failed; `release(false)` runs and
 *   `recovery_failed` is surfaced.
 * - Freeze / `openSession` (source-qualified): `freezeQueueForStop()` (`chat-runtime.ts:938-958`)
 *   holds `queueFreezeCount >= 1` across `replaceContext()` -> `openSession()`. While frozen,
 *   `deliverMessage()` (`chat-runtime.ts:1063`) rejects direct sends (it does not buffer them),
 *   and `dropQueued()`/`armQueueExpiry()`/`drainQueue()` stay paused (`chat-runtime.ts:1214,1258,1406`).
 *   `openSession()` does not inspect `queueFreezeCount`; `replaceContext()` discards any queue
 *   (already verified empty by `assertBeforeMutate`). Between `holdDispatcherDeliveries` releasing
 *   and `releaseFreeze()` running on the next microtask, a direct non-inbox `sendMessage` can hit
 *   the freeze rejection briefly. On refusal/abort or live in-place completion, `release(false)`
 *   restores expiry and drains any pre-existing held queue when `!this.ended && this.session &&
 *   !this.stopRequested`, and safely no-ops if stopped or if `openSession()` failed.
 * - Lock order & `inbox -> settings-queue` edge (source-qualified): `inFlightAttempt` (sync) ->
 *   `runtime.freezeQueueForStop()` (sync) -> `dispatcher-clear-chat.once(workId)` ->
 *   `holdDispatcherDeliveries(workId)` (inbox queue, acquired once; released before
 *   `startControllerAgain`/`wakeWork`) -> inside the hold, in-place recovery awaits
 *   `prepareDispatcherSessionStart(getDispatcherPath(), workId)`, which enters
 *   `dispatcher-service.enqueue` (settings-queue; `isDispatcherChatPath` is false for the
 *   controller so `dispatcher-service.ts:271` does not wake), and `ChatAgentRuntime.runAgentWork`.
 *   Direct inspection of `dispatcher-service.ts` shows all `wakeDispatcherController` calls sit
 *   outside `enqueue(...)` (lines 271, 1210, 1224); however, transitive callees of `enqueue(...)`
 *   (`applyBehavior`, `writeInstructions`, `reconcile` -> `stopAgent`/`killAgent`, `agent-config`
 *   persistence) are not exhaustively proven deadlock-free against indirect or future callbacks.
 *   Maintenance invariant: nothing reached from `dispatcher-service.enqueue` may await
 *   `dispatcher-delivery` / `wakeDispatcherController`.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { hasAsciiControl } from '../../../shared/ascii-control';
import type {
  AgentRuntime,
  ChatEvent,
  QueueStopFreezeHandle,
  RuntimePendingSnapshot,
} from '../../../shared/chat';
import {
  IDLE_CONTROLLER_RECOVERY,
  type ControllerRecoveryBlockedBy,
  type ControllerRecoveryPhase,
  type ControllerRecoveryReason,
  type ControllerRecoveryStatus,
} from '../../../shared/controller-recovery';
import { getAgentRuntime } from '../agent-runtime';
import { chatTranscriptRoot } from '../agent-runtime/chat-transcript';
import * as agentSystem from '../agent-system';
import * as permissionQueue from '../annex-permission-queue';
import { isDispatcherAgent } from '../clubhouse-mcp/dispatcher-gate';
import { mcpCallAccess, type McpCallAccess } from '../clubhouse-mcp/mcp-call-gate';
import { appLog } from '../log-service';
import type { StartFreshDeps, StartFreshReason } from './dispatcher-clear-chat';
import { getDispatcherPath } from './dispatcher-paths';
import {
  getRequests,
  waitingRequests,
  type DispatcherRequest,
  type WaitingRequests,
} from './dispatcher-requests';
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
/** Silent no-progress window while local delivery waits before surfacing stalled status (10 minutes). */
export const CONTROLLER_NO_PROGRESS_MS = 10 * 60_000;
/** Maximum opaque key/id length accepted on bounded requests. */
export const MAX_QUEUED_ID_CHARS = 128;

const PRESERVED_QUEUE_FILENAME = 'preserved-queue.json';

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
  /** Current Dispatcher requests for distinguishing delegated work from stuck local delivery. */
  listRequests?: () => ReadonlyArray<Pick<DispatcherRequest, 'id' | 'status' | 'turn' | 'agents'>>;
  /** Requests currently owed an outcome by a controller turn. */
  waitingRequests?: () => WaitingRequests;
  /** Read-only check for an existing preservation file on disk (fails closed on I/O error). */
  hasExistingPreservedQueue?: (controllerId: string) => Promise<boolean>;
  /** Synchronous read-only check used at mutation boundaries (fails closed on I/O error). */
  hasExistingPreservedQueueSync?: (controllerId: string) => boolean;
  /** Optional hook for tests to simulate premature loss of freeze ownership. */
  isFreezeOwned?: () => boolean;
  /** Optional fake lifecycle overrides forwarded into `startDispatcherFresh` (real serialization seam stays active). */
  clearDeps?: Partial<StartFreshDeps>;
  /** Bounded application-owned recovery action (defaults to `startDispatcherFresh('work', clearDeps, clearReason)`). */
  executeRecovery?: (clearDeps: StartFreshDeps, clearReason: StartFreshReason) => Promise<unknown>;
  /** Clock injection for deterministic synthetic tests. */
  now?: () => number;
  /** Attempt ID generator for deterministic synthetic tests. */
  newAttemptId?: () => string;
  /** No-progress threshold override for synthetic tests. */
  noProgressThresholdMs?: number;
}

export interface ControllerRecoveryRequest {
  trigger: 'repeated_failures' | 'self_request';
  idempotencyKey?: string;
}

export interface ControllerRecoveryResult {
  outcome: 'recovered' | 'pending' | 'refused' | 'failed';
  reason: ControllerRecoveryReason;
  attemptId?: string;
  deduplicated?: boolean;
  /** True when the controller remains asleep until its next start (either legitimate sleeping recovery or failed post-stop wake). */
  deferredStart?: boolean;
  retryAfterMs?: number;
  nextRetryAt?: number;
  blockedBy?: ControllerRecoveryBlockedBy;
  status: ControllerRecoveryStatus;
}

export interface SafePointEvaluation {
  safe: boolean;
  deferrable: boolean;
  reason: ControllerRecoveryReason;
  blockedBy: ControllerRecoveryBlockedBy;
}

type StatusListener = (status: ControllerRecoveryStatus) => void;

interface IdempotencyEntry {
  key: string;
  recordedAt: number;
  inFlight?: Promise<ControllerRecoveryResult>;
  result?: ControllerRecoveryResult;
}

class RecoveryPreconditionError extends Error {
  constructor(
    readonly reason: ControllerRecoveryReason,
    readonly deferrable: boolean,
    readonly blockedBy?: ControllerRecoveryBlockedBy,
  ) {
    super(reason);
  }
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
const idempotencyCache = new Map<string, IdempotencyEntry>();

interface HealthyTurnConfirmation {
  controllerId: string;
  sessionId: string;
  nativeSessionId: string | undefined;
  runtime: AgentRuntime | undefined;
  /** True when `turn_ended(end_turn)` arrived while turn cleanup had not yet published matching `session_state: idle`. */
  awaitingIdle: boolean;
}

// Observation-only no-progress state (never triggers recovery, quarantine, cancellation, or restart).
let workWaitingSince: number | null = null;
let lastProgressAt = 0;
let stalledSince: number | null = null;
let noProgressTimer: ReturnType<typeof setTimeout> | null = null;
// Session-bound confirmation of a successful `end_turn` for clearing stale refused/failed visible status.
let healthyConfirmation: HealthyTurnConfirmation | null = null;
let retryDisplayTimer: ReturnType<typeof setTimeout> | null = null;

// ── Helpers ─────────────────────────────────────────────────────────────────

function segment(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}

function isSafeAgentId(agentId: string): boolean {
  return !!agentId && agentId !== '.' && agentId !== '..' && !agentId.includes('/') && !agentId.includes('\\') && !hasAsciiControl(agentId);
}

/** Synchronous read-only check for an existing preserved-queue file on disk; fails closed on unexpected I/O errors. */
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

async function defaultExecuteRecovery(
  clearDeps: StartFreshDeps,
  clearReason: StartFreshReason,
): Promise<unknown> {
  const { startDispatcherFresh } = await import('./dispatcher-clear-chat');
  return startDispatcherFresh('work', clearDeps, clearReason);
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
    ...(status.blockedBy && { blockedBy: { ...status.blockedBy } }),
  };
}

function clearRetryDisplayTimer(): void {
  if (retryDisplayTimer) clearTimeout(retryDisplayTimer);
  retryDisplayTimer = null;
}

function invalidateHealthyConfirmation(): void {
  healthyConfirmation = null;
  clearRetryDisplayTimer();
}

function setStatus(
  next: ControllerRecoveryStatus,
  options: { resetProgress?: boolean } = {},
): ControllerRecoveryStatus {
  const { resetProgress = true } = options;
  if (resetProgress) {
    invalidateHealthyConfirmation();
  }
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
    waitingRequests: 0,
    queuedMessages: 0,
    existingPreservedQueue: false,
    ...overrides,
  };
}

// ── Safe-Point Verification ─────────────────────────────────────────────────

/**
 * Evaluates whether the controller is at a safe, non-destructive recovery point.
 *
 * Honors the #5187 queue/runtime contract:
 * - Pending approvals, open questions, and requests awaiting a controller turn outcome always block.
 * - In-flight tools always block.
 * - Residual receiptless reservations (`pendingTurnsCount > 0`, `hasActiveTurn`,
 *   or `hasPendingWork({ heldQueue: false })`) stay UNKNOWN and block recovery
 *   even when `runtime.getState() === 'idle'`.
 * - Any held queued message or pre-existing preservation file refuses fail-closed
 *   (non-mutating) until raw lossless end-to-end restore exists.
 * - Non-chat runtimes or runtimes without `freezeQueueForStop`/`getPendingSnapshot`
 *   lack a safe recovery fence and fail closed (`deferrable: false`).
 */
export function evaluateControllerRecoverySafety(
  runtime: AgentRuntime | undefined,
  running: boolean,
  pendingPermissionQueueCount: number,
  waitingRequestsCount = 0,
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
        waitingRequests: waitingRequestsCount,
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
        blockedBy: emptyBlockedBy({ waitingRequests: waitingRequestsCount, existingPreservedQueue }),
      };
    }
    if (waitingRequestsCount > 0) {
      return {
        safe: false,
        deferrable: true,
        reason: 'unsafe_waiting_requests',
        blockedBy: emptyBlockedBy({ waitingRequests: waitingRequestsCount, existingPreservedQueue }),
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
      blockedBy: emptyBlockedBy({ waitingRequests: waitingRequestsCount, existingPreservedQueue }),
    };
  }

  return evaluateSnapshotSafety(
    runtime,
    runtime.getPendingSnapshot(),
    pendingPermissionQueueCount,
    waitingRequestsCount,
    existingPreservedQueue,
  );
}

function evaluateSnapshotSafety(
  runtime: AgentRuntime,
  snapshot: RuntimePendingSnapshot,
  pendingPermissionQueueCount: number,
  waitingRequestsCount: number,
  existingPreservedQueue: boolean,
): SafePointEvaluation {
  const state = runtime.getState();
  const diagnostic = runtime.getPendingWorkDiagnostic?.();
  const hasPendingNonHeld = runtime.hasPendingWork?.({ heldQueue: false }) === true;
  const authoritativeQueueIds = runtime.getQueueState?.()?.queuedMessageIds;
  const queuedCount = Math.max(
    snapshot.queuedMessages.length,
    authoritativeQueueIds?.length ?? 0,
    diagnostic?.queuedCount ?? 0,
  );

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
    waitingRequests: waitingRequestsCount,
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
  if (waitingRequestsCount > 0) {
    return { safe: false, deferrable: true, reason: 'unsafe_waiting_requests', blockedBy };
  }
  if (queuedCount > 0) {
    return { safe: false, deferrable: false, reason: 'unsafe_queued_messages', blockedBy };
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
  invalidateHealthyConfirmation();
  const isEnabled = deps.isEnabled ?? isDispatcherEnabled;
  const controllerAgentId = deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null);
  const getRuntime = deps.getRuntime ?? getAgentRuntime;
  const isRunning = deps.isRunning ?? agentSystem.isAgentRunning;
  const listPendingPermissions = deps.listPendingPermissions ?? permissionQueue.listPendingForAgent;
  const getWaitingRequests = deps.waitingRequests ?? deps.clearDeps?.takeWaiting ?? waitingRequests;
  const executeRecovery = deps.executeRecovery ?? defaultExecuteRecovery;

  const checkExistingSync = (): boolean => (
    deps.hasExistingPreservedQueueSync
      ? deps.hasExistingPreservedQueueSync(controllerId)
      : (!deps.hasExistingPreservedQueue && defaultHasExistingPreservedQueueSync(controllerId))
  );

  // Capture initial runtime identity and generation BEFORE any await.
  const capturedRuntime = getRuntime(controllerId);
  const capturedRunning = isRunning(controllerId) || !!capturedRuntime?.isRunning();
  const capturedSessionId = capturedRuntime?.getSessionId?.();
  const capturedNativeSessionId = capturedRuntime?.getNativeSessionId?.();

  const preCheck = evaluateControllerRecoverySafety(
    capturedRuntime,
    capturedRunning,
    listPendingPermissions(controllerId).length,
    getWaitingRequests().ids.length,
    checkExistingSync(),
  );
  if (!preCheck.safe) {
    const phase: ControllerRecoveryPhase = preCheck.deferrable ? 'pending' : 'failed';
    const status = setStatus({
      version: 1,
      phase,
      trigger: request.trigger,
      reason: preCheck.reason,
      attemptId,
      updatedAt: nowFn(),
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

  // Acquire queue stop-freeze on live runtime; live in-place release always uses discard=false to preserve queued work.
  const freeze: QueueStopFreezeHandle | null = capturedRuntime ? capturedRuntime.freezeQueueForStop!() : null;
  let freezeActive = freeze !== null;
  const releaseFreeze = (): void => {
    if (!freeze || !freezeActive) return;
    freezeActive = false;
    freeze.release(false);
  };

  let pushedAttemptAt: number | null = null;

  const assertIdentity = (): void => {
    if (!isEnabled() || controllerAgentId() !== controllerId) {
      throw new RecoveryPreconditionError('controller_disabled', false);
    }
  };

  const assertBeforeMutate = (): void => {
    assertIdentity();
    const currentRuntime = getRuntime(controllerId);
    const currentRunning = isRunning(controllerId) || !!currentRuntime?.isRunning();
    if (currentRuntime !== capturedRuntime || currentRunning !== capturedRunning) {
      throw new RecoveryPreconditionError('unsafe_runtime_changed', false);
    }
    if (capturedRuntime) {
      if (!freezeActive || deps.isFreezeOwned?.() === false) {
        throw new RecoveryPreconditionError('unsafe_freeze_lost', false);
      }
      if (
        currentRuntime.getSessionId?.() !== capturedSessionId
        || currentRuntime.getNativeSessionId?.() !== capturedNativeSessionId
      ) {
        throw new RecoveryPreconditionError('unsafe_session_changed', false);
      }
    }
    const existingNow = checkExistingSync();
    const waitingCount = getWaitingRequests().ids.length;
    const safety = capturedRuntime && freeze
      ? evaluateSnapshotSafety(
          capturedRuntime,
          freeze.snapshot(),
          listPendingPermissions(controllerId).length,
          waitingCount,
          existingNow,
        )
      : evaluateControllerRecoverySafety(
          currentRuntime,
          currentRunning,
          listPendingPermissions(controllerId).length,
          waitingCount,
          existingNow,
        );
    if (!safety.safe) {
      throw new RecoveryPreconditionError(safety.reason, safety.deferrable, safety.blockedBy);
    }
  };

  try {
    if (deps.hasExistingPreservedQueue) {
      const hasExisting = await deps.hasExistingPreservedQueue(controllerId);
      if (hasExisting) {
        throw new RecoveryPreconditionError(
          'unsafe_existing_preserved_queue',
          false,
          emptyBlockedBy({ existingPreservedQueue: true }),
        );
      }
    }

    assertBeforeMutate();

    const startTs = nowFn();
    pushedAttemptAt = startTs;
    attemptTimestamps.push(startTs);
    const clearReason: StartFreshReason = request.trigger === 'repeated_failures' ? 'repeated_failures' : 'self_recovery';
    const statusReason: ControllerRecoveryReason = request.trigger === 'repeated_failures' ? 'repeated_failures' : 'self_requested';
    setStatus({
      version: 1,
      phase: 'recovering',
      trigger: request.trigger,
      reason: statusReason,
      attemptId,
      updatedAt: startTs,
      ...(stalledSince !== null && { stalled: true, stalledSince }),
    });

    let wakeFailed = false;
    const clearDeps: StartFreshDeps = {
      ...deps.clearDeps,
      workAgentId: () => controllerId,
      isRunning,
      getRuntime,
      takeWaiting: getWaitingRequests,
      holdInPlace: true,
      preserveRequests: true,
      assertAuthorized: assertIdentity,
      assertBeforeMutate,
      onWakeFailed: () => {
        wakeFailed = true;
        deps.clearDeps?.onWakeFailed?.();
      },
    };

    const execResult = await executeRecovery(clearDeps, clearReason);
    releaseFreeze();
    const workOutcome = (execResult && typeof execResult === 'object' && 'work' in execResult)
      ? (execResult as { work?: unknown }).work
      : undefined;

    if (wakeFailed || (capturedRunning && workOutcome === 'next_start')) {
      const nextRetryAt = recordFailureBackoff(nowFn());
      const status = setStatus({
        version: 1,
        phase: 'failed',
        trigger: request.trigger,
        reason: 'wake_failed',
        attemptId,
        updatedAt: nowFn(),
        nextRetryAt,
        ...(stalledSince !== null && { stalled: true, stalledSince }),
      });
      appLog(NS, 'error', 'Controller stopped for recovery but did not wake', {
        meta: { trigger: request.trigger, attemptId, nextRetryAt },
      });
      return {
        outcome: 'failed',
        reason: 'wake_failed',
        deferredStart: true,
        attemptId,
        nextRetryAt,
        status,
      };
    }

    const deferredStart = !capturedRunning && workOutcome === 'next_start';
    resetFailureBackoff();
    clearStallState();
    const status = setStatus({ version: 1, phase: 'idle', updatedAt: nowFn() });
    appLog(NS, 'info', 'Controller recovery completed', {
      meta: { trigger: request.trigger, attemptId, deferredStart },
    });
    return {
      outcome: 'recovered',
      reason: 'none',
      ...(deferredStart && { deferredStart: true }),
      attemptId,
      status,
    };
  } catch (err) {
    // telemetry-exempt: structured refusal/failure state + backoff returned to caller and logged by bounded code.
    releaseFreeze();
    if (err instanceof RecoveryPreconditionError) {
      if (pushedAttemptAt !== null) {
        const idx = attemptTimestamps.lastIndexOf(pushedAttemptAt);
        if (idx >= 0) attemptTimestamps.splice(idx, 1);
      }
      const phase: ControllerRecoveryPhase = err.deferrable ? 'pending' : 'failed';
      const status = setStatus({
        version: 1,
        phase,
        trigger: request.trigger,
        reason: err.reason,
        attemptId,
        updatedAt: nowFn(),
        ...(stalledSince !== null && { stalled: true, stalledSince }),
        ...(err.blockedBy && { blockedBy: err.blockedBy }),
      });
      appLog(NS, 'warn', 'Controller recovery refused at mutation boundary', {
        meta: { trigger: request.trigger, attemptId, reason: err.reason, phase },
      });
      return {
        outcome: err.deferrable ? 'pending' : 'refused',
        reason: err.reason,
        attemptId,
        ...(err.blockedBy && { blockedBy: err.blockedBy }),
        status,
      };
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
    });
    appLog(NS, 'error', 'Controller recovery execution failed', {
      meta: { trigger: request.trigger, attemptId, nextRetryAt },
    });
    return { outcome: 'failed', reason: 'recovery_failed', attemptId, nextRetryAt, status };
  }
}

// ── Observation-Only No-Progress Detector ───────────────────────────────────

function clearNoProgressTimer(): void {
  if (noProgressTimer) clearTimeout(noProgressTimer);
  noProgressTimer = null;
}

function clearStallState(): void {
  workWaitingSince = null;
  stalledSince = null;
  clearNoProgressTimer();
}

interface LocalDeliveryObservation {
  stuckLocalDelivery: boolean;
  blockedBy: ControllerRecoveryBlockedBy;
}

/**
 * Classifies whether the controller has true stuck local delivery vs healthy waits.
 *
 * - Delegated work (`status === 'under_way' && turn === 'past'`) is HEALTHY.
 * - Human waits (pending approvals, open questions, `waiting_permission`,
 *   `waiting_input`, or `waiting_user` requests) are HEALTHY.
 * - Only local queued messages, requests awaiting local controller pickup
 *   (`turn === 'sending' | 'awaiting'`), or unresolved local turn reservations
 *   without any human wait count as stuck local delivery.
 */
function inspectLocalDeliveryStall(
  controllerId: string,
  deps: ControllerRecoveryDeps,
): LocalDeliveryObservation {
  const getRuntime = deps.getRuntime ?? getAgentRuntime;
  const listPendingPermissions = deps.listPendingPermissions ?? permissionQueue.listPendingForAgent;
  const listRequests = deps.listRequests ?? getRequests;
  const runtime = getRuntime(controllerId);
  const requests = listRequests();

  const snap = runtime?.kind === 'chat' ? runtime.getPendingSnapshot?.() : undefined;
  const diag = runtime?.kind === 'chat' ? runtime.getPendingWorkDiagnostic?.() : undefined;
  const state = runtime?.kind === 'chat' ? runtime.getState() : undefined;
  const authoritativeQueueIds = runtime?.kind === 'chat' ? runtime.getQueueState?.()?.queuedMessageIds : undefined;
  const hasPendingNonHeld = runtime?.kind === 'chat' && runtime.hasPendingWork?.({ heldQueue: false }) === true;

  const pendingApprovals = Math.max(
    listPendingPermissions(controllerId).length,
    snap?.pendingPermissionIds.length ?? 0,
    state === 'waiting_permission' ? 1 : 0,
  );
  const pendingQuestions = Math.max(
    snap?.pendingQuestionIds.length ?? 0,
    state === 'waiting_input' ? 1 : 0,
  );
  const hasWaitingUserRequest = requests.some((r) => r.status === 'waiting_user');

  const queuedMessages = Math.max(
    snap?.queuedMessages.length ?? 0,
    authoritativeQueueIds?.length ?? 0,
    diag?.queuedCount ?? 0,
  );
  const localWaitingRequests = requests.filter(
    (r) => r.status === 'under_way' && (r.turn === 'sending' || r.turn === 'awaiting'),
  ).length;
  const inFlightTools = snap?.inFlightToolCount ?? 0;
  const pendingTurnsCount = diag?.pendingTurnsCount ?? 0;
  const unknownOutcomes = pendingTurnsCount > 0
    ? pendingTurnsCount
    : (state === 'idle' && (snap?.hasActiveTurn || hasPendingNonHeld || diag?.hasTurnId === true || diag?.draining === true) ? 1 : 0);

  const blockedBy = emptyBlockedBy({
    pendingApprovals,
    pendingQuestions,
    inFlightTools,
    unknownOutcomes,
    waitingRequests: localWaitingRequests,
    queuedMessages,
  });

  if (pendingApprovals > 0 || pendingQuestions > 0 || hasWaitingUserRequest) {
    return { stuckLocalDelivery: false, blockedBy };
  }

  return {
    stuckLocalDelivery: queuedMessages > 0 || localWaitingRequests > 0 || unknownOutcomes > 0,
    blockedBy,
  };
}

function clearObservedStallStatus(now: number): void {
  if (currentStatus.phase === 'recovering') return;
  if (currentStatus.phase === 'pending' && currentStatus.trigger === 'no_progress') {
    setStatus({ version: 1, phase: 'idle', updatedAt: now });
    return;
  }
  if (currentStatus.stalled) {
    setStatus(
      { ...currentStatus, stalled: undefined, stalledSince: undefined, updatedAt: now },
      { resetProgress: false },
    );
  }
}

function isRuntimeTurnActive(runtime: AgentRuntime | undefined): boolean {
  if (runtime?.kind !== 'chat') return false;
  const snap = runtime.getPendingSnapshot?.();
  const diag = runtime.getPendingWorkDiagnostic?.();
  const state = runtime.getState();
  return !!(
    snap?.hasActiveTurn
    || diag?.hasTurnId === true
    || diag?.draining === true
    || state === 'running'
    || state === 'starting'
  );
}

function confirmationMatchesCurrentRuntime(
  confirmation: HealthyTurnConfirmation,
  controllerId: string,
  runtime: AgentRuntime | undefined,
  eventSessionId?: string,
): boolean {
  if (confirmation.controllerId !== controllerId) return false;
  if (eventSessionId !== undefined && eventSessionId !== confirmation.sessionId) return false;
  if (runtime !== confirmation.runtime) return false;
  if (runtime) {
    const liveSessionId = runtime.getSessionId?.();
    if (liveSessionId !== undefined && liveSessionId !== confirmation.sessionId) return false;
    if (runtime.getNativeSessionId?.() !== confirmation.nativeSessionId) return false;
  }
  return true;
}

function hasOutstandingRecoveryBlockers(
  controllerId: string,
  deps: ControllerRecoveryDeps,
): boolean {
  const getRuntime = deps.getRuntime ?? getAgentRuntime;
  const isRunning = deps.isRunning ?? agentSystem.isAgentRunning;
  const getWaitingRequests = deps.waitingRequests ?? deps.clearDeps?.takeWaiting ?? waitingRequests;
  const checkExistingSync = (): boolean => (
    deps.hasExistingPreservedQueueSync
      ? deps.hasExistingPreservedQueueSync(controllerId)
      : (!deps.hasExistingPreservedQueue && defaultHasExistingPreservedQueueSync(controllerId))
  );

  const obs = inspectLocalDeliveryStall(controllerId, deps);
  const b = obs.blockedBy;
  if (
    b.pendingApprovals > 0
    || b.pendingQuestions > 0
    || b.inFlightTools > 0
    || b.unknownOutcomes > 0
    || b.queuedMessages > 0
    || b.waitingRequests > 0
    || getWaitingRequests().ids.length > 0
    || checkExistingSync()
  ) {
    return true;
  }

  const runtime = getRuntime(controllerId);
  const running = isRunning(controllerId) || !!runtime?.isRunning();
  if (currentStatus.reason === 'unsafe_no_durable_fence') {
    if (
      running
      && (
        !runtime
        || runtime.kind !== 'chat'
        || runtime.getTurnState?.() === 'unknown'
        || typeof runtime.freezeQueueForStop !== 'function'
        || typeof runtime.getPendingSnapshot !== 'function'
      )
    ) {
      return true;
    }
  }
  // Never clear pending/failed recovery status while any turn is active, starting, draining, or has non-held pending work.
  if (runtime?.kind === 'chat') {
    if (isRuntimeTurnActive(runtime) || runtime.hasPendingWork?.({ heldQueue: false }) === true) {
      return true;
    }
  }
  return false;
}

function armRetryDisplayTimer(controllerId: string, delayMs: number, deps: ControllerRecoveryDeps): void {
  clearRetryDisplayTimer();
  retryDisplayTimer = setTimeout(() => {
    retryDisplayTimer = null;
    reconcileVisibleStatus(controllerId, deps);
  }, Math.max(0, delayMs));
  retryDisplayTimer.unref?.();
}

/**
 * Reconciles stale visible `pending` / `failed` status back to `idle` once:
 * 1. A successful `end_turn` has been confirmed for the exact controller/runtime/session
 *    and settled to clean idle (`awaitingIdle === false`),
 * 2. No active recovery is in flight,
 * 3. All blockers (including queued work and active turns) are cleared, and
 * 4. Any retry / backoff / rate-limit window has expired.
 *
 * Preserves active recovery, outstanding blockers, real backoff state
 * (`backoffUntil`, `consecutiveFailures`), and internal rolling rate limits
 * (`attemptTimestamps`). If clean idle arrived during a retry window, schedules
 * a single one-shot display timer for expiry (never periodic, never restarts).
 */
function reconcileVisibleStatus(controllerId: string, deps: ControllerRecoveryDeps): void {
  if (currentStatus.phase === 'idle' || currentStatus.phase === 'recovering' || inFlightAttempt) {
    clearRetryDisplayTimer();
    return;
  }
  if (!healthyConfirmation || healthyConfirmation.awaitingIdle) return;

  const enabled = (deps.isEnabled ?? isDispatcherEnabled)();
  const trustedId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  if (!enabled || !trustedId || trustedId !== controllerId) {
    invalidateHealthyConfirmation();
    return;
  }

  const runtime = (deps.getRuntime ?? getAgentRuntime)(controllerId);
  if (!confirmationMatchesCurrentRuntime(healthyConfirmation, controllerId, runtime)) {
    invalidateHealthyConfirmation();
    return;
  }

  if (hasOutstandingRecoveryBlockers(controllerId, deps)) {
    invalidateHealthyConfirmation();
    return;
  }

  const now = (deps.now ?? Date.now)();
  const retryDeadline = Math.max(currentStatus.nextRetryAt ?? 0, backoffUntil);
  if (retryDeadline > now) {
    armRetryDisplayTimer(controllerId, retryDeadline - now, deps);
    return;
  }

  invalidateHealthyConfirmation();
  stalledSince = null;
  setStatus({ version: 1, phase: 'idle', updatedAt: now });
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
    evaluateControllerNoProgress(deps);
  }, remaining);
  noProgressTimer.unref?.();
}

/**
 * Fold a controller chat event into observation-only progress tracking.
 *
 * Real `ChatAgentRuntime` publishes `turn_ended(end_turn)` while still `running`/`hasTurnId`,
 * then clears turn state and publishes `session_state: idle` before `drainQueue()`.
 * Accordingly, a successful `turn_ended` observed while active is recorded provisionally for
 * the exact controller/runtime/session and reconciled on the matching `session_state: idle`.
 * Activity events reset the stall clock only; any new turn (including `system`), non-success
 * turn end, error, or session start/end/replacement invalidates confirmation and cancels any
 * pending display timer.
 */
export function observeControllerProgressEvent(event: ChatEvent, deps: ControllerRecoveryDeps = {}): void {
  const controllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  if (!controllerId || event.agentId !== controllerId) return;
  const now = (deps.now ?? Date.now)();

  const isSuccessfulTurnEnd = event.type === 'turn_ended' && event.data.stopReason === 'end_turn';
  const isActivity = event.type === 'agent_message'
    || event.type === 'agent_message_chunk'
    || event.type === 'tool_call'
    || event.type === 'tool_call_update'
    || (event.type === 'turn_started' && event.data.trigger !== 'system');
  const isInvalidating = event.type === 'turn_started'
    || (event.type === 'turn_ended' && event.data.stopReason !== 'end_turn')
    || event.type === 'error'
    || event.type === 'session_started'
    || event.type === 'session_ended'
    || (event.type === 'session_state' && (event.data.state === 'error' || event.data.state === 'starting'));

  if (isInvalidating) {
    invalidateHealthyConfirmation();
  }

  if (event.type === 'session_state' && event.data.state === 'idle') {
    const runtime = (deps.getRuntime ?? getAgentRuntime)(controllerId);
    if (healthyConfirmation && runtime !== healthyConfirmation.runtime) {
      invalidateHealthyConfirmation();
    } else if (
      healthyConfirmation
      && healthyConfirmation.awaitingIdle
      && confirmationMatchesCurrentRuntime(healthyConfirmation, controllerId, runtime, event.sessionId)
    ) {
      healthyConfirmation = { ...healthyConfirmation, awaitingIdle: false };
      reconcileVisibleStatus(controllerId, deps);
    }
    syncControllerWaitingObservation(deps);
    return;
  }

  if (isSuccessfulTurnEnd || isActivity) {
    lastProgressAt = now;
    stalledSince = null;
    clearObservedStallStatus(now);
    if (isSuccessfulTurnEnd && !inFlightAttempt && (currentStatus.phase === 'pending' || currentStatus.phase === 'failed')) {
      const runtime = (deps.getRuntime ?? getAgentRuntime)(controllerId);
      const liveSessionId = runtime?.getSessionId?.();
      if (liveSessionId === undefined || event.sessionId === liveSessionId) {
        const stillCleaningUp = isRuntimeTurnActive(runtime);
        healthyConfirmation = {
          controllerId,
          sessionId: event.sessionId,
          nativeSessionId: runtime?.getNativeSessionId?.(),
          runtime,
          awaitingIdle: stillCleaningUp,
        };
        clearRetryDisplayTimer();
        if (!stillCleaningUp) {
          reconcileVisibleStatus(controllerId, deps);
        }
      }
    }
    const obs = inspectLocalDeliveryStall(controllerId, deps);
    if (!obs.stuckLocalDelivery) {
      workWaitingSince = null;
      clearNoProgressTimer();
      return;
    }
    workWaitingSince = now;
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

/** Re-check whether local delivery is stuck on the controller and arm/disarm the bounded timer. */
export function syncControllerWaitingObservation(deps: ControllerRecoveryDeps = {}): void {
  const controllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  const enabled = (deps.isEnabled ?? isDispatcherEnabled)();
  const now = (deps.now ?? Date.now)();
  if (!enabled || !controllerId) {
    clearStallState();
    clearObservedStallStatus(now);
    return;
  }
  const obs = inspectLocalDeliveryStall(controllerId, deps);
  if (!obs.stuckLocalDelivery) {
    clearStallState();
    clearObservedStallStatus(now);
    reconcileVisibleStatus(controllerId, deps);
    return;
  }
  if (workWaitingSince === null) {
    workWaitingSince = now;
    if (lastProgressAt === 0) lastProgressAt = now;
  }
  armNoProgressTimer(deps);
}

/**
 * Observation-only no-progress evaluation.
 *
 * Surfaces visible stalled status (`phase: 'pending', stalled: true`) ONLY for
 * true stuck local delivery after the threshold. NEVER triggers recovery,
 * quarantine, request cancellation, or restart.
 */
export function evaluateControllerNoProgress(deps: ControllerRecoveryDeps = {}): ControllerRecoveryStatus | null {
  const controllerId = (deps.controllerAgentId ?? (() => controllerIdLookup?.() ?? null))();
  const enabled = (deps.isEnabled ?? isDispatcherEnabled)();
  const now = (deps.now ?? Date.now)();
  if (!enabled || !controllerId) {
    clearStallState();
    clearObservedStallStatus(now);
    return null;
  }
  const obs = inspectLocalDeliveryStall(controllerId, deps);
  if (!obs.stuckLocalDelivery) {
    clearStallState();
    clearObservedStallStatus(now);
    return null;
  }

  const threshold = deps.noProgressThresholdMs ?? CONTROLLER_NO_PROGRESS_MS;
  const anchor = Math.max(workWaitingSince ?? now, lastProgressAt);
  if (now - anchor < threshold) {
    armNoProgressTimer(deps);
    return null;
  }

  stalledSince ??= anchor + threshold;
  if (currentStatus.phase === 'recovering' || inFlightAttempt) {
    return getControllerRecoveryStatus();
  }
  const status = setStatus({
    version: 1,
    phase: 'pending',
    trigger: 'no_progress',
    reason: 'silent_idle_stall',
    stalled: true,
    stalledSince,
    updatedAt: now,
    blockedBy: obs.blockedBy,
  });
  appLog(NS, 'warn', 'Controller local delivery no-progress observed', {
    meta: {
      reason: 'silent_idle_stall',
      queuedMessages: obs.blockedBy.queuedMessages,
      waitingRequests: obs.blockedBy.waitingRequests,
      unknownOutcomes: obs.blockedBy.unknownOutcomes,
    },
  });
  return status;
}

/** For tests: await any recovery attempt currently in flight. */
export function _whenControllerRecoverySettledForTesting(): Promise<void> {
  return inFlightAttempt ? inFlightAttempt.promise.then((): void => undefined) : Promise.resolve();
}

/** For tests: reset supervisor, backoff, rate limit, idempotency cache, and observer state. */
export function _resetControllerRecoveryForTesting(): void {
  clearStallState();
  invalidateHealthyConfirmation();
  lastProgressAt = 0;
  inFlightAttempt = null;
  attemptTimestamps = [];
  consecutiveFailures = 0;
  backoffUntil = 0;
  idempotencyCache.clear();
  currentStatus = { ...IDLE_CONTROLLER_RECOVERY };
  statusListeners.clear();
}
