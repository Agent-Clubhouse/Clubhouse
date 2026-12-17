/** Failed-turn recovery and passive notices for the Dispatcher's work. */
import type { AgentRuntime, ChatEvent, ChatEventDataMap } from '../../../shared/chat';
import { onDispatcherRuntimeEvent } from './dispatcher-runtime-events';
import { noteDispatcherProcessExit, _resetDispatcherProcessExitsForTesting } from './dispatcher-process-exits';
import { getAgentRuntime } from '../agent-runtime';
import { countsTowardQuarantine, REPEATED_TURN_FAILURES, noteNextStartNotice } from '../agent-runtime/stale-session';
import { hasActiveHelpers } from '../helper-activity';
import { appLog } from '../log-service';
import { startDispatcherFresh } from './dispatcher-clear-chat';
import { isRestartDeclined } from './dispatcher-restart-agent';
import { freezeDispatcherAdmissions, _resetDispatcherDeliveryHoldForTesting } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { dispatcherDisplayName, getDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher-service';

/** A silent live turn or queued input gets a suggestion, never a timer-driven restart. */
export const WORK_SILENT_HINT_MS = 15 * 60 * 1000;
/** Tools and helpers may legitimately take longer without producing output. */
export const WORK_BUSY_HINT_MS = 60 * 60 * 1000;
export const WORK_HEALTH_POLL_MS = 30 * 1000;

export interface WorkHealthDeps {
  workAgentId?: () => string | null;
  nativeSessionId?: (agentId: string) => string | undefined;
  runtimeOf?: (agentId: string) => AgentRuntime | undefined;
  startFresh?: () => Promise<unknown>;
  now?: () => number;
  tell?: (notice: ChatEventDataMap['notice']) => void;
  name?: () => string;
  hasHelpers?: (id: string) => boolean;
}

let failures: { nativeSessionId: string; count: number } | null = null;
let turnExcused = false;
let recovering: Promise<void> | null = null;
let unsubscribe: (() => void) | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let observedSession: string | undefined;
let waitingSince: number | undefined;
let hintShown = false;
let hintProgressAt: number | null = null;

function runtime(deps: WorkHealthDeps): AgentRuntime | undefined {
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  return id ? (deps.runtimeOf ?? getAgentRuntime)(id) : undefined;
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

/** Main's three qualifying failed turns remain the only automatic trigger. */
function recover(deps: WorkHealthDeps): void {
  if (recovering) return;
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  const rt = runtime(deps);
  if (!id) return;
  // Both freezes are acquired before any await, including policy/config reads.
  const releaseAdmissions = freezeDispatcherAdmissions(id);
  const queueFreeze = rt?.freezeQueueForStop?.();
  // The failed turn is still being published here. The runtime rechecks the
  // live turn and accepted input after that publication, while both holds apply.
  recovering = (async () => {
    await (deps.startFresh ?? (() => startDispatcherFresh('work', {}, 'repeated_failures')))();
  })().catch((err: unknown) => {
    if (isRestartDeclined(err)) return;
    appLog('core:dispatcher', 'error', 'Dispatcher recovery failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }).finally(() => { queueFreeze?.release(); releaseAdmissions(); recovering = null; });
}

export function noteWorkChatEvent(event: ChatEvent, deps: WorkHealthDeps = {}): void {
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  if (!id || event.agentId !== id) return;
  const rt = runtime(deps);
  const current = rt?.getSessionId?.();
  if (current && current !== event.sessionId) return;
  noteDispatcherProcessExit(event);
  if (observedSession !== event.sessionId) {
    settleHint(deps, false); observedSession = event.sessionId; waitingSince = undefined;
  }
  if (event.type === 'user_message' || event.type === 'queue_state' && event.data.queuedMessageIds.length) waitingSince ??= (deps.now ?? Date.now)();
  if (event.type === 'session_ended') { settleHint(deps, false); waitingSince = undefined; }
  // Real progress comes from the runtime's provider-event clock; telemetry,
  // admissions and a process ending never settle a silence as progress.
  const snapshot = rt?.getRestartNoticeSnapshot?.();
  if (hintShown && snapshot?.lastRealProgressAt != null && (hintProgressAt == null || snapshot.lastRealProgressAt > hintProgressAt)) settleHint(deps, true);
  if (recovering) return;
  if (event.type === 'turn_started') turnExcused = false;
  if (event.type === 'error' && !countsTowardQuarantine(event.data.code, event.data.willRetry)) turnExcused = true;
  if (event.type !== 'turn_ended') return;
  const native = (deps.nativeSessionId ?? (() => rt?.getNativeSessionId()))(id);
  if (!native) return;
  if (failures?.nativeSessionId !== native) failures = { nativeSessionId: native, count: 0 };
  if (event.data.stopReason === 'end_turn') failures.count = 0;
  else if (event.data.stopReason === 'error' && !turnExcused) failures.count++;
  turnExcused = false;
  if (failures.count >= REPEATED_TURN_FAILURES && !recovering) { failures = null; recover(deps); }
}

/** Timer entry point: live state alone decides whether a passive notice applies. */
export function checkDispatcherWorkHealth(deps: WorkHealthDeps = {}): void {
  const rt = runtime(deps);
  const snapshot = rt?.getRestartNoticeSnapshot?.();
  const id = (deps.workAgentId ?? getDispatcherAgentId)();
  const busy = !!snapshot?.toolOrHelperRunning || !!(id && (deps.hasHelpers ?? hasActiveHelpers)(id));
  if (!rt?.isRunning() || !snapshot || !snapshot.turnLive && !snapshot.messagesWaiting && !busy) {
    settleHint(deps, false); waitingSince = undefined; return;
  }
  if (hintShown && snapshot.lastRealProgressAt != null && (hintProgressAt == null || snapshot.lastRealProgressAt > hintProgressAt)) settleHint(deps, true);
  if (snapshot.personVisibleRequestWaiting) { settleHint(deps, false); return; }
  const now = (deps.now ?? Date.now)();
  waitingSince ??= snapshot.lastRealProgressAt ?? now;
  const lastAt = Math.max(snapshot.lastRealProgressAt ?? 0, waitingSince);
  const threshold = busy ? WORK_BUSY_HINT_MS : WORK_SILENT_HINT_MS;
  if (hintShown && now - lastAt < threshold) settleHint(deps, false);
  if (!hintShown && now - lastAt >= threshold) {
    hintShown = true; hintProgressAt = snapshot.lastRealProgressAt;
    tell(deps, 'dispatcher_work_silent', `${(deps.name ?? dispatcherDisplayName)()} hasn't shown any progress for ${busy ? '60' : '15'} minutes. If it seems stuck, press Restart. Your chat is kept.`);
  }
}

export function installDispatcherWorkHealth(): void {
  unsubscribe ??= onDispatcherRuntimeEvent((id) => id === getDispatcherAgentId() || id === getDispatcherChatAgentId(), (event) => {
    noteDispatcherProcessExit(event); noteWorkChatEvent(event);
  });
  if (!timer) { timer = setInterval(() => checkDispatcherWorkHealth(), WORK_HEALTH_POLL_MS); timer.unref?.(); }
}
export function _whenRecoveredForTesting(): Promise<void> { return recovering ?? Promise.resolve(); }
export function _resetDispatcherWorkHealthForTesting(): void {
  unsubscribe?.(); unsubscribe = null;
  if (timer) clearInterval(timer);
  timer = null; failures = null; turnExcused = false; recovering = null;
  observedSession = undefined; waitingSince = undefined; hintShown = false; hintProgressAt = null;
  _resetDispatcherProcessExitsForTesting(); _resetDispatcherDeliveryHoldForTesting();
}
