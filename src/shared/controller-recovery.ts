/**
 * Bounded status contract for hidden own-controller recovery (#5187).
 *
 * Carries only closed-set phases, reasons, timestamps, and counts.
 * Never carries message text, prompts, credentials, host paths, PIDs,
 * or raw provider errors.
 */

import { hasAsciiControl } from './ascii-control';

export const CONTROLLER_RECOVERY_PHASES = ['idle', 'pending', 'recovering', 'failed'] as const;
export type ControllerRecoveryPhase = (typeof CONTROLLER_RECOVERY_PHASES)[number];

export const CONTROLLER_RECOVERY_TRIGGERS = ['repeated_failures', 'self_request', 'no_progress'] as const;
export type ControllerRecoveryTrigger = (typeof CONTROLLER_RECOVERY_TRIGGERS)[number];

export const CONTROLLER_RECOVERY_REASONS = [
  'none',
  'repeated_failures',
  'self_requested',
  'silent_idle_stall',
  'unsafe_active_turn',
  'unsafe_pending_approvals',
  'unsafe_pending_questions',
  'unsafe_in_flight_tools',
  'unsafe_unknown_outcome',
  'unsafe_waiting_requests',
  'unsafe_queued_messages',
  'unsafe_no_durable_fence',
  'unsafe_existing_preserved_queue',
  'unsafe_runtime_changed',
  'unsafe_session_changed',
  'unsafe_freeze_lost',
  'rate_limited',
  'backoff_active',
  'controller_disabled',
  'identity_unverified',
  'wake_failed',
  'recovery_failed',
] as const;
export type ControllerRecoveryReason = (typeof CONTROLLER_RECOVERY_REASONS)[number];

/** Bounded counts describing why recovery is waiting or blocked. */
export interface ControllerRecoveryBlockedBy {
  pendingApprovals: number;
  pendingQuestions: number;
  inFlightTools: number;
  unknownOutcomes: number;
  waitingRequests: number;
  queuedMessages: number;
  existingPreservedQueue: boolean;
}

/** Status snapshot projected onto DispatcherState for read-only UI observability. */
export interface ControllerRecoveryStatus {
  version: 1;
  phase: ControllerRecoveryPhase;
  trigger?: ControllerRecoveryTrigger;
  reason?: ControllerRecoveryReason;
  attemptId?: string;
  updatedAt: number;
  nextRetryAt?: number;
  stalled?: boolean;
  stalledSince?: number;
  blockedBy?: ControllerRecoveryBlockedBy;
}

export const IDLE_CONTROLLER_RECOVERY: Readonly<ControllerRecoveryStatus> = Object.freeze({
  version: 1,
  phase: 'idle',
  updatedAt: 0,
});

const PHASE_SET: ReadonlySet<string> = new Set(CONTROLLER_RECOVERY_PHASES);
const TRIGGER_SET: ReadonlySet<string> = new Set(CONTROLLER_RECOVERY_TRIGGERS);
const REASON_SET: ReadonlySet<string> = new Set(CONTROLLER_RECOVERY_REASONS);
const ALLOWED_STATUS_KEYS: ReadonlySet<string> = new Set([
  'version',
  'phase',
  'trigger',
  'reason',
  'attemptId',
  'updatedAt',
  'nextRetryAt',
  'stalled',
  'stalledSince',
  'blockedBy',
]);
const ALLOWED_BLOCKED_KEYS: ReadonlySet<string> = new Set([
  'pendingApprovals',
  'pendingQuestions',
  'inFlightTools',
  'unknownOutcomes',
  'waitingRequests',
  'queuedMessages',
  'existingPreservedQueue',
]);

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !hasAsciiControl(value);
}

function isBlockedBy(value: unknown): value is ControllerRecoveryBlockedBy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).every((k) => ALLOWED_BLOCKED_KEYS.has(k))
    && isNonNegativeInt(v.pendingApprovals)
    && isNonNegativeInt(v.pendingQuestions)
    && isNonNegativeInt(v.inFlightTools)
    && isNonNegativeInt(v.unknownOutcomes)
    && isNonNegativeInt(v.waitingRequests)
    && isNonNegativeInt(v.queuedMessages)
    && typeof v.existingPreservedQueue === 'boolean';
}

export function isControllerRecoveryStatus(value: unknown): value is ControllerRecoveryStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (!Object.keys(v).every((k) => ALLOWED_STATUS_KEYS.has(k))) return false;
  if (v.version !== 1) return false;
  if (typeof v.phase !== 'string' || !PHASE_SET.has(v.phase)) return false;
  if (v.trigger !== undefined && (typeof v.trigger !== 'string' || !TRIGGER_SET.has(v.trigger))) return false;
  if (v.reason !== undefined && (typeof v.reason !== 'string' || !REASON_SET.has(v.reason))) return false;
  if (v.attemptId !== undefined && !isOpaqueId(v.attemptId)) return false;
  if (!isNonNegativeInt(v.updatedAt)) return false;
  if (v.nextRetryAt !== undefined && !isNonNegativeInt(v.nextRetryAt)) return false;
  if (v.stalled !== undefined && typeof v.stalled !== 'boolean') return false;
  if (v.stalledSince !== undefined && !isNonNegativeInt(v.stalledSince)) return false;
  if (v.blockedBy !== undefined && !isBlockedBy(v.blockedBy)) return false;
  return true;
}

const PHASE_LABELS: Record<ControllerRecoveryPhase, string> = {
  idle: 'Healthy',
  pending: 'Recovery pending',
  recovering: 'Recovering controller',
  failed: 'Recovery failed',
};

export function controllerRecoveryPhaseLabel(phase: ControllerRecoveryPhase): string {
  return PHASE_LABELS[phase];
}

const REASON_TEXT: Record<ControllerRecoveryReason, string> = {
  none: 'No recovery needed.',
  repeated_failures: 'Controller failed repeated turns.',
  self_requested: 'Controller requested bounded recovery.',
  silent_idle_stall: 'No controller progress observed while local delivery is waiting.',
  unsafe_active_turn: 'Waiting for an active controller turn to settle.',
  unsafe_pending_approvals: 'Blocked on pending human approvals; approvals stay untouched.',
  unsafe_pending_questions: 'Blocked on open questions awaiting an answer.',
  unsafe_in_flight_tools: 'Blocked on in-flight tool calls with unresolved outcomes.',
  unsafe_unknown_outcome: 'Blocked on unconfirmed in-flight outcomes; recovery will not replay them.',
  unsafe_waiting_requests: 'Blocked on requests awaiting a controller turn outcome; recovery will not cancel them.',
  unsafe_queued_messages: 'Refused: queued messages are held and lossless restore is not available.',
  unsafe_no_durable_fence: 'Refused: runtime does not expose a safe recovery fence.',
  unsafe_existing_preserved_queue: 'Refused: an unconsumed preserved queue already exists on disk.',
  unsafe_runtime_changed: 'Refused: controller runtime or running state changed before recovery mutated.',
  unsafe_session_changed: 'Refused: controller session generation changed before recovery mutated.',
  unsafe_freeze_lost: 'Refused: controller queue freeze ownership was lost before recovery mutated.',
  rate_limited: 'Recovery rate limit reached; waiting before another attempt.',
  backoff_active: 'Waiting for recovery backoff window before retrying.',
  controller_disabled: 'Dispatcher is turned off.',
  identity_unverified: 'Refused: caller identity did not match the trusted controller boundary.',
  wake_failed: 'Controller stopped for recovery but did not restart; it remains asleep until its next start.',
  recovery_failed: 'Controller recovery did not complete; original state was not replayed.',
};

export function controllerRecoveryReasonText(reason: ControllerRecoveryReason | undefined): string {
  return reason ? REASON_TEXT[reason] : REASON_TEXT.none;
}

/** Bounded read-only summary line for the controller debug view. */
export function controllerRecoverySummary(status: ControllerRecoveryStatus): string {
  const parts = [controllerRecoveryPhaseLabel(status.phase)];
  if (status.stalled && status.reason !== 'silent_idle_stall') {
    parts.push('No progress observed');
  }
  if (status.reason && status.reason !== 'none') {
    parts.push(controllerRecoveryReasonText(status.reason));
  }
  return parts.join(': ');
}
