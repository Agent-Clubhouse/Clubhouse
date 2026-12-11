/**
 * Repeated failures in the Dispatcher's controller conversation (#3240, #5187). A
 * native session can resume fine and then fail every turn: its history is the
 * problem, so every wake, retry, restart and Dispatcher switch fails the same
 * way. After REPEATED_TURN_FAILURES turns in a row fail on one session, recovery
 * is requested through the bounded controller recovery supervisor: that session
 * is quarantined only when safe-point and mutation-boundary checks pass,
 * preserving approvals, unknown in-flight outcomes, waiting requests, and queued work.
 *
 * Only turns count. A turn that ends well resets the count; one cancelled
 * leaves it; errors a fresh session would hit too (login, billing, rate
 * limits, timeouts, provider outages) never count. Counts live for this run of
 * Clubhouse; a quarantine is saved.
 *
 * Local delivery no-progress is observed through the SAME single chat-event
 * subscription (plus one request-ledger subscription) and is strictly status-only.
 */
import type { ChatEvent } from '../../../shared/chat';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import { getAgentRuntime } from '../agent-runtime';
import { countsTowardQuarantine, REPEATED_TURN_FAILURES } from '../agent-runtime/stale-session';
import { appLog } from '../log-service';
import {
  _resetControllerRecoveryForTesting,
  observeControllerProgressEvent,
  requestOwnControllerRecovery,
  syncControllerWaitingObservation,
  type ControllerRecoveryDeps,
} from './controller-recovery-supervisor';
import { startDispatcherFresh } from './dispatcher-clear-chat';
import { onRequestsChanged } from './dispatcher-requests';
import { getDispatcherAgentId } from './dispatcher-service';

interface SessionFailures {
  nativeSessionId: string;
  count: number;
}

export interface WorkHealthDeps {
  workAgentId?: () => string | null;
  nativeSessionId?: (agentId: string) => string | undefined;
  startFresh?: () => Promise<unknown>;
  recoveryDeps?: ControllerRecoveryDeps;
}

let failures: SessionFailures | null = null;
/** The running turn hit an error that a fresh session would hit too: it doesn't count. */
let turnExcused = false;
/** A recovery attempt is under way: the turns it ends don't count again. */
let recovering: Promise<void> | null = null;

/** Fold one chat event of the controller into its failure count and progress observation. Exported for tests. */
export function noteWorkChatEvent(event: ChatEvent, deps: WorkHealthDeps = {}): void {
  const workAgentId = deps.workAgentId ?? getDispatcherAgentId;
  const workId = workAgentId();
  if (!workId || event.agentId !== workId) return;
  const recoveryDeps: ControllerRecoveryDeps = {
    ...deps.recoveryDeps,
    controllerAgentId: workAgentId,
    executeRecovery: deps.startFresh
      ? () => deps.startFresh!()
      : (clearDeps, clearReason) => startDispatcherFresh('work', clearDeps, clearReason),
  };
  observeControllerProgressEvent(event, recoveryDeps);
  if (event.type === 'turn_started') {
    turnExcused = false;
    return;
  }
  if (event.type === 'error') {
    if (!countsTowardQuarantine(event.data.code, event.data.willRetry)) turnExcused = true;
    return;
  }
  if (event.type !== 'turn_ended') return;
  const nativeSessionId = (deps.nativeSessionId ?? ((id) => getAgentRuntime(id)?.getNativeSessionId()))(workId);
  if (!nativeSessionId) return;
  if (failures?.nativeSessionId !== nativeSessionId) failures = { nativeSessionId, count: 0 };
  const { stopReason } = event.data;
  if (stopReason === 'end_turn') failures.count = 0;
  else if (stopReason === 'error' && !turnExcused) failures.count++;
  turnExcused = false;
  if (failures.count < REPEATED_TURN_FAILURES || recovering) return;
  appLog('core:dispatcher', 'warn', 'Dispatcher controller failed every turn; requesting bounded recovery', { meta: { failedTurns: failures.count } });
  failures = null;
  const run = requestOwnControllerRecovery({ trigger: 'repeated_failures' }, recoveryDeps);
  recovering = Promise.resolve(run).then((): void => undefined, (err: unknown): void => {
    appLog('core:dispatcher', 'error', 'Dispatcher controller recovery failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }).finally(() => { recovering = null; });
}

let unsubscribeChat: (() => void) | null = null;
let unsubscribeRequests: (() => void) | null = null;

/** Watch the controller conversation with ONE chat observer and ONE request-ledger observer. Called once with the Dispatcher's other handlers. */
export function installDispatcherWorkHealth(): void {
  if (!unsubscribeChat) {
    unsubscribeChat = onChatEvent((event) => noteWorkChatEvent(event));
  }
  if (!unsubscribeRequests) {
    unsubscribeRequests = onRequestsChanged(() => syncControllerWaitingObservation());
    syncControllerWaitingObservation();
  }
}

/** For tests: the recovery in flight, if any. */
export function _whenRecoveredForTesting(): Promise<void> {
  return recovering ?? Promise.resolve();
}

/** For tests. */
export function _resetDispatcherWorkHealthForTesting(): void {
  unsubscribeChat?.();
  unsubscribeChat = null;
  unsubscribeRequests?.();
  unsubscribeRequests = null;
  failures = null;
  turnExcused = false;
  recovering = null;
  _resetControllerRecoveryForTesting();
}
