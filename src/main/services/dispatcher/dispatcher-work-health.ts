/** Passive progress checks and bounded automatic recovery for the Dispatcher's work. */
import type { AgentRuntime, ChatEvent, ChatEventDataMap } from '../../../shared/chat';
import { COMPACTION_STARTED, COMPACTION_SETTLED } from '../../../shared/chat';
import { onDispatcherRuntimeEvent } from './dispatcher-runtime-events';
import { getDispatcherProcessLoss, noteDispatcherProcessExit, _resetDispatcherProcessExitsForTesting } from './dispatcher-process-exits';
import { agentTransitionBusy } from '../agent-transition';
import { getAgentRuntime } from '../agent-runtime';
import { countsTowardQuarantine, REPEATED_TURN_FAILURES, noteNextStartNotice } from '../agent-runtime/stale-session';
import { hasActiveHelpers } from '../helper-activity';
import { agentWorkOpen, launchesOpen } from '../launch-gate';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import { startDispatcherFresh, type StartFreshReason } from './dispatcher-clear-chat';
import { hasHeldDurableRestart, isRestartDeclined } from './dispatcher-restart-agent';
import { getRequests, holdQueuedRequestsForRecovery } from './dispatcher-requests';
import { dispatcherRecoveryBudget } from './dispatcher-recovery-budget';
import { noteIdleWorkActivity } from './dispatcher-idle-conversation';
import { dispatcherNeedsRestart, freezeDispatcherAdmissions, holdDispatcherUntilRestart, _resetDispatcherDeliveryHoldForTesting } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { dispatcherDisplayName, getDispatcherAgentId, getDispatcherChatAgentId, isDispatcherEnabled } from './dispatcher-service';

/** Admission with no turn/acknowledgment gets five minutes before a proven stall is recovered. */
export const WORK_STALL_MS = 5 * 60 * 1000;
/** Silence during a live model turn is only a hint; it never authorizes an automatic restart. */
export const WORK_SILENT_HINT_MS = 15 * 60 * 1000;
/** Tools and helpers may legitimately take longer without producing output. */
export const WORK_BUSY_HINT_MS = 60 * 60 * 1000;
/** Give ordinary process-exit cleanup five seconds to finish before opening a replacement. */
export const WORK_EXIT_SETTLE_MS = 5 * 1000;
export const WORK_HEALTH_POLL_MS = 30 * 1000;

export interface WorkHealthDeps {
  workAgentId?: () => string | null;
  nativeSessionId?: (agentId: string) => string | undefined;
  runtimeOf?: (agentId: string) => AgentRuntime | undefined;
  startFresh?: () => Promise<unknown>;
  now?: () => number;
  reserveRestart?: (now: number) => Promise<boolean>;
  releaseRestart?: (now: number) => Promise<void>;
  budgetBlocked?: () => boolean;
  tell?: (notice: ChatEventDataMap['notice']) => void;
  name?: () => string;
  hasHelpers?: (id: string) => boolean;
  hasWaitingWork?: () => boolean;
  workAllowed?: () => boolean;
  hasWaitingUser?: () => boolean;
}

interface Progress {
  sessionId?: string;
  lastAt: number;
  turn: boolean;
  accepted: boolean;
  asleep: boolean;
  lostAt?: number;
  providerWait: boolean;
  compacting: boolean;
  /** Tools can leave background work after a turn; no driver currently proves it finished. */
  possibleBackground: boolean;
  tools: Set<string>;
  subagents: Set<string>;
  permissions: Set<string>;
  questions: Set<string>;
  restartNoticeShown: boolean;
  sawLiveRuntime: boolean;
}
const freshProgress = (): Progress => ({
  lastAt: 0, turn: false, accepted: false, asleep: false, providerWait: false,
  compacting: false, possibleBackground: true, tools: new Set(), subagents: new Set(),
  permissions: new Set(), questions: new Set(), restartNoticeShown: false, sawLiveRuntime: false,
});

let progress = freshProgress();
let failures: { nativeSessionId: string; count: number } | null = null;
let turnExcused = false;
let recovering: Promise<void> | null = null;
let recoveringSessionId: string | undefined;
let unsubscribe: (() => void) | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let waitingSince: number | undefined;
let hintShown = false;
let hintProgressAt: number | null = null;

function runtime(deps: WorkHealthDeps): AgentRuntime | undefined {
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  return id ? (deps.runtimeOf ?? getAgentRuntime)(id) : undefined;
}
function waiting(deps: WorkHealthDeps): boolean {
  return deps.hasWaitingWork?.() ?? getRequests().some((r) => r.status === 'under_way' && r.turn !== 'past');
}
function tell(deps: WorkHealthDeps, code: string, message: string, level: 'info' | 'warn' = 'warn'): void {
  const notice = { code, message, level };
  if (deps.tell) { deps.tell(notice); return; }
  const id = getDispatcherChatAgentId();
  if (!id) return;
  const chat = getAgentRuntime(id);
  if (chat?.isRunning() && chat.addNotice) {
    void chat.addNotice(notice).catch((err: unknown) => appLog('core:dispatcher', 'warn', 'Progress notice could not be recorded', { meta: { error: String(err) } }));
  } else noteNextStartNotice(id, notice);
}
function settleHint(deps: WorkHealthDeps, progressed: boolean): void {
  if (!hintShown) return;
  hintShown = false;
  // The saved settlement removes the earlier notice in place after a reload.
  tell(deps, progressed ? 'dispatcher_work_progress_resumed' : 'dispatcher_work_silence_ended',
    progressed ? 'Progress resumed.' : 'The earlier Restart suggestion no longer applies.', 'info');
}
function blocked(deps: WorkHealthDeps): boolean {
  const rt = runtime(deps), snapshot = rt?.getPendingSnapshot?.();
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  return !(deps.workAllowed ?? (() => agentWorkOpen() && launchesOpen() && isDispatcherEnabled()))()
    || !!(id && (agentTransitionBusy(id) || dispatcherNeedsRestart(id) || hasHeldDurableRestart(id)))
    || (deps.hasWaitingUser ?? (() => getRequests().some((request) => request.status === 'waiting_user')))()
    || progress.asleep || progress.providerWait || progress.compacting
    || !!progress.permissions.size || !!progress.questions.size || !!progress.tools.size || !!progress.subagents.size
    || !!snapshot?.pendingPermissionIds.length || !!snapshot?.pendingQuestionIds.length || !!snapshot?.inFlightToolCount
    || rt?.getState?.() === 'waiting_permission' || rt?.getState?.() === 'waiting_input' || rt?.isSwappingSession?.() === true
    || !!(id && (deps.hasHelpers ?? hasActiveHelpers)(id));
}
function needsRestart(deps: WorkHealthDeps, failed = false, exitUnconfirmed = false, suppressNotice = false): void {
  runtime(deps)?.setRecoveryHold?.(true);
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  if (id) holdDispatcherUntilRestart(id);
  holdQueuedRequestsForRecovery();
  if (suppressNotice || progress.restartNoticeShown) return;
  progress.restartNoticeShown = true;
  const name = (deps.name ?? dispatcherDisplayName)();
  tell(deps, 'dispatcher_restart_needed', exitUnconfirmed
    ? `${name}'s previous process could not confirm exit. Press Restart to continue. Some messages may need to be sent again. Your chat is kept.`
    : failed
      ? `${name} couldn't restart safely. Press Restart to try again. Queued messages are held in this app and may be lost if you quit.`
      : `${name} needs Restart after repeated recovery attempts. Queued messages are held in this app and may be lost if you quit. Your chat is kept.`);
}

function recover(reason: StartFreshReason, deps: WorkHealthDeps): void {
  if (recovering || blocked(deps)) return;
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  if (!id) return;
  if (reason === 'process_lost' && !getDispatcherProcessLoss(id)?.confirmed) {
    needsRestart(deps, true, true);
    return;
  }
  const rt = runtime(deps);
  const now = (deps.now ?? Date.now)();
  const previousSessionId = progress.sessionId;
  let reserved = false;
  const refund = async () => {
    if (!reserved) return;
    reserved = false;
    await (deps.releaseRestart ?? ((at) => dispatcherRecoveryBudget.release?.(at) ?? Promise.resolve()))(now);
  };
  // Both freezes are acquired synchronously before any await, including budget persistence.
  const releaseAdmissions = freezeDispatcherAdmissions(id);
  const queueFreeze = rt?.freezeQueueForStop?.();
  recoveringSessionId = previousSessionId;
  recovering = Promise.resolve().then(async () => {
    const allowed = await (deps.reserveRestart ?? ((at) => dispatcherRecoveryBudget.reserve(at)))(now);
    if (!allowed) { needsRestart(deps); return; }
    reserved = true;
    // A permission or question arriving while the reservation was saved wins.
    if (blocked(deps)) {
      await refund();
      progress.lastAt = (deps.now ?? Date.now)();
      return;
    }
    await (deps.startFresh ?? (() => startDispatcherFresh('work', { recoverStoppedWork: reason === 'process_lost' }, reason)))();
    if (progress.sessionId === previousSessionId) progress.accepted = false;
    progress.lostAt = undefined;
    progress.lastAt = Math.max(progress.lastAt, (deps.now ?? Date.now)());
    progress.restartNoticeShown = false;
  }).catch(async (err: unknown) => {
    if (isRestartDeclined(err)) {
      await refund();
      progress.lastAt = (deps.now ?? Date.now)();
      if (reason === 'process_lost') progress.lostAt = undefined;
      return;
    }
    const noticeRecorded = (err as { dispatcherRestartNoticeRecorded?: boolean })?.dispatcherRestartNoticeRecorded === true;
    needsRestart(deps, true, false, noticeRecorded);
    logFailure('core:dispatcher', 'Dispatcher recovery failed', err, {}, 'error');
  }).finally(() => { queueFreeze?.release(); releaseAdmissions(); recoveringSessionId = undefined; recovering = null; });
}

/** Fold only observed activity; no transcripts, provider probes or liveness guesses. */
export function noteWorkChatEvent(event: ChatEvent, deps: WorkHealthDeps = {}): void {
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  if (!id || event.agentId !== id) return;
  const rt = runtime(deps);
  const current = rt?.getSessionId?.();
  if (current && current !== event.sessionId) return;
  noteDispatcherProcessExit(event);
  const now = (deps.now ?? Date.now)();
  if (progress.sessionId !== event.sessionId) {
    settleHint(deps, false);
    progress = freshProgress();
    progress.sessionId = event.sessionId;
    waitingSince = undefined;
  }
  if (event.type === 'user_message' || event.type === 'queue_state' && event.data.queuedMessageIds.length) waitingSince ??= now;
  if (event.type === 'session_ended') { settleHint(deps, false); waitingSince = undefined; }
  // Real progress comes from the runtime's provider-event clock; telemetry,
  // admissions and a process ending never settle a silence as progress.
  const noticeSnapshot = rt?.getRestartNoticeSnapshot?.();
  if (hintShown && noticeSnapshot?.lastRealProgressAt != null && (hintProgressAt == null || noticeSnapshot.lastRealProgressAt > hintProgressAt)) {
    settleHint(deps, true);
  }
  // Ignore dying-session events during recovery, but still fold events (such as
  // session_started or restored queue state) from a newly spawned replacement session.
  if (recovering && event.sessionId === recoveringSessionId) return;
  if (rt?.isRunning?.()) progress.sawLiveRuntime = true;
  const observedProgress = event.type !== 'notice' || event.data.code === COMPACTION_STARTED || COMPACTION_SETTLED.includes(event.data.code)
    || ['api_retry', 'subagent_retry', 'rate_limited', 'service_unavailable', 'quota_wait'].includes(event.data.code);
  if (observedProgress) {
    if (!noticeSnapshot) settleHint(deps, true);
    progress.lastAt = now;
  }
  switch (event.type) {
    case 'session_started':
      progress.asleep = false;
      progress.lostAt = undefined;
      progress.possibleBackground = event.data.resumed;
      break;
    case 'user_message': progress.accepted = true; break;
    case 'queue_state': if (event.data.queuedMessageIds.length) progress.accepted = true; break;
    case 'queue_removed': if (!rt?.hasPendingWork?.()) progress.accepted = false; break;
    case 'turn_started':
      progress.turn = true; progress.accepted = true; progress.providerWait = false; turnExcused = false;
      break;
    case 'agent_message_chunk': case 'agent_message': case 'agent_thought_chunk': case 'agent_thought':
      progress.providerWait = false;
      if (!event.data.subagentId) progress.turn = true;
      else progress.possibleBackground = true;
      break;
    case 'tool_call':
      if (event.data.kind === 'execute' || event.data.toolName === 'Task' || event.data.toolName === 'Agent') progress.possibleBackground = true;
      if (event.data.status === 'pending' || event.data.status === 'in_progress') progress.tools.add(event.data.toolCallId);
      else progress.tools.delete(event.data.toolCallId);
      break;
    case 'tool_call_update':
      if (event.data.status === 'completed' || event.data.status === 'failed' || event.data.status === 'cancelled') progress.tools.delete(event.data.toolCallId);
      break;
    case 'subagent':
      progress.possibleBackground = true;
      if (event.data.status === 'running') progress.subagents.add(event.data.subagentId);
      else progress.subagents.delete(event.data.subagentId);
      break;
    case 'permission_request': progress.permissions.add(event.data.requestId); break;
    case 'permission_resolved': progress.permissions.delete(event.data.requestId); break;
    case 'question': progress.questions.add(event.data.requestId); break;
    case 'question_resolved': progress.questions.delete(event.data.requestId); break;
    case 'notice':
      if (event.data.code === COMPACTION_STARTED) progress.compacting = true;
      if (COMPACTION_SETTLED.includes(event.data.code)) progress.compacting = false;
      if (['api_retry', 'subagent_retry', 'rate_limited', 'service_unavailable', 'quota_wait'].includes(event.data.code)) progress.providerWait = true;
      break;
    case 'usage':
      if (event.data.planLimitReached || event.data.limits?.some((limit) => limit.status === 'exceeded')) progress.providerWait = true;
      break;
    case 'error':
      if (!countsTowardQuarantine(event.data.code, event.data.willRetry)) { turnExcused = true; progress.providerWait = true; }
      break;
    case 'session_ended':
      if (event.data.reason === 'stopped' || event.data.reason === 'idle_timeout') { progress.asleep = true; progress.accepted = false; }
      else if (progress.accepted || progress.turn || waiting(deps)) progress.lostAt = now;
      progress.turn = false;
      break;
    case 'turn_ended': {
      progress.turn = false;
      progress.compacting = false;
      if (event.data.stopReason === 'end_turn') progress.accepted = false;
      if (recovering) break;
      const native = (deps.nativeSessionId ?? (() => rt?.getNativeSessionId()))(id);
      if (!native) break;
      if (failures?.nativeSessionId !== native) failures = { nativeSessionId: native, count: 0 };
      if (event.data.stopReason === 'end_turn') failures.count = 0;
      else if (event.data.stopReason === 'error' && !turnExcused) failures.count++;
      turnExcused = false;
      if (failures.count >= REPEATED_TURN_FAILURES) { failures = null; recover('repeated_failures', deps); }
      break;
    }
  }
}

/** Timer entry point, exported for fake-clock tests. A live silent turn is never restarted. */
export function checkDispatcherWorkHealth(deps: WorkHealthDeps = {}): void {
  if (recovering) return;
  const rt = runtime(deps);
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  const now = (deps.now ?? Date.now)();
  const noticeSnapshot = rt?.getRestartNoticeSnapshot?.();
  const budgetSpent = (deps.budgetBlocked ?? (() => dispatcherRecoveryBudget.blocked()))();
  const pending = rt?.hasPendingWork?.() || progress.accepted || progress.lostAt !== undefined && waiting(deps);
  const autoBlocked = blocked(deps);

  if (budgetSpent && (pending || waiting(deps)) && !autoBlocked) { needsRestart(deps); return; }
  if (pending && !autoBlocked) {
    if (!rt && progress.sawLiveRuntime) progress.lostAt ??= now;
    if (!progress.lastAt) progress.lastAt = now;
    if (progress.lostAt !== undefined && now - progress.lostAt >= WORK_EXIT_SETTLE_MS && (!rt || !rt.isRunning?.() || id && getDispatcherProcessLoss(id) !== undefined)) { recover('process_lost', deps); return; }
    // A pending-turn reservation includes input still waiting for acknowledgment;
    // it is not evidence that the model has actually started a turn.
    const liveTurn = progress.turn || noticeSnapshot?.turnLive || rt?.getPendingWorkDiagnostic?.().hasTurnId;
    if (!liveTurn && !progress.possibleBackground && now - progress.lastAt >= WORK_STALL_MS) { recover('stalled', deps); return; }
  }

  // Passive progress notice: live state alone decides whether a passive Restart suggestion applies.
  if (noticeSnapshot) {
    const busy = !!noticeSnapshot.toolOrHelperRunning || !!(id && (deps.hasHelpers ?? hasActiveHelpers)(id));
    if (!rt?.isRunning?.() || !noticeSnapshot.turnLive && !noticeSnapshot.messagesWaiting && !busy) {
      settleHint(deps, false); waitingSince = undefined; return;
    }
    if (hintShown && noticeSnapshot.lastRealProgressAt != null && (hintProgressAt == null || noticeSnapshot.lastRealProgressAt > hintProgressAt)) {
      settleHint(deps, true);
    }
    if (noticeSnapshot.personVisibleRequestWaiting) { settleHint(deps, false); return; }
    waitingSince ??= noticeSnapshot.lastRealProgressAt ?? now;
    const lastAt = Math.max(noticeSnapshot.lastRealProgressAt ?? 0, waitingSince);
    const threshold = busy ? WORK_BUSY_HINT_MS : WORK_SILENT_HINT_MS;
    if (hintShown && now - lastAt < threshold) settleHint(deps, false);
    if (!hintShown && now - lastAt >= threshold) {
      hintShown = true; hintProgressAt = noticeSnapshot.lastRealProgressAt;
      tell(deps, 'dispatcher_work_silent', `${(deps.name ?? dispatcherDisplayName)()} hasn't shown any progress for ${busy ? '60' : '15'} minutes. If it seems stuck, press Restart. Your chat is kept.`);
    }
    return;
  }

  if (!pending || autoBlocked) { settleHint(deps, false); return; }
  if (!progress.lastAt) progress.lastAt = now;
  if (now - progress.lastAt >= WORK_SILENT_HINT_MS && !hintShown) {
    hintShown = true;
    tell(deps, 'dispatcher_work_silent', `${(deps.name ?? dispatcherDisplayName)()} hasn't shown any progress for 15 minutes. If it seems stuck, press Restart. Your chat is kept.`);
  }
}

export function installDispatcherWorkHealth(): void {
  unsubscribe ??= onDispatcherRuntimeEvent((id) => id === getDispatcherAgentId() || id === getDispatcherChatAgentId(), (event) => {
    noteDispatcherProcessExit(event); noteIdleWorkActivity(event); noteWorkChatEvent(event);
  });
  if (!timer) { timer = setInterval(() => checkDispatcherWorkHealth(), WORK_HEALTH_POLL_MS); timer.unref?.(); }
}

/** Without background completion evidence, a live conversation stays intact. */
export function canRollQuietWorkConversation(): boolean {
  return !progress.possibleBackground && !progress.turn && !blocked({});
}
export function _whenRecoveredForTesting(): Promise<void> { return recovering ?? Promise.resolve(); }
export function _resetDispatcherWorkHealthForTesting(): void {
  unsubscribe?.(); unsubscribe = null;
  if (timer) clearInterval(timer);
  timer = null; failures = null; turnExcused = false; recovering = null; recoveringSessionId = undefined; progress = freshProgress();
  waitingSince = undefined; hintShown = false; hintProgressAt = null;
  _resetDispatcherProcessExitsForTesting();
  _resetDispatcherDeliveryHoldForTesting();
}
