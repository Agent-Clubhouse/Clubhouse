/**
 * Host Restart holds queued input and its metadata through stop and wake. It
 * releases input only to a live replacement that owns the queue. Attempted
 * input is never replayed. A manual no-handle continuation reports the missing
 * exit proof. Held input lives in memory and is lost if Clubhouse quits.
 */
import * as agentConfig from '../agent-config';
import { withAgentActivity } from '../agent-transition';
import * as agentSystem from '../agent-system';
import { getAgentRuntime } from '../agent-runtime';
import { agentRegistry } from '../agent-registry';
import { noteDispatcherProcessStopped, releaseDispatcherAfterRestart } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import type { AgentRuntime, ChatRestartCustody } from '../../../shared/chat';
import type { DurableAgentConfig } from '../../../shared/types';
import { errorText } from '../../../shared/error-text';
import type { OrchestratorId } from '../../orchestrators';
import { resolveLaunchRuntimePreference } from '../agent-runtime/launch-runtime-preference';

export const RESTART_HOLD_LIMIT_MS = 30 * 60_000;

export class RestartDeclined extends Error {
  readonly restartDeclined = true;
}
export function isRestartDeclined(error: unknown): boolean {
  return (error as { restartDeclined?: boolean })?.restartDeclined === true;
}

export interface DurableRestartResult {
  restoredMessageIds: string[];
  restoredTaskIds: string[];
  provenUnsentMessageIds?: string[];
  provenUnsentTaskIds?: string[];
  unknownMessageIds: string[];
  unknownTaskIds: string[];
  withdrawnApprovalCount: number;
  conversationKept: boolean;
  previousExitUnconfirmed?: true;
  messagesMayNeedResending?: true;
}

export interface DurableRestartOptions {
  agentId: string;
  projectPath: string;
  mode: 'resume' | 'fresh';
  automatic?: boolean;
  /** Main-only observed fact for a runtime that already retired unexpectedly. */
  processLoss?: { confirmed: boolean };
  /** Quiet-day rollover may replace a cleanly sleeping controller with no process loss. */
  allowStopped?: boolean;
  /** Proven work-stall recovery may settle unacknowledged pending dispatch/input with no live turn. */
  allowStalledPending?: boolean;
  assertAuthorized?: () => void;
  /** Persist request classifications before stopping the original process. */
  afterQueueHeld?: (queue: ChatRestartCustody) => void | Promise<void>;
  /** Record expired unsent input and tell the person once. */
  afterHoldExpired?: (result: { notSentMessageIds: readonly string[]; notSentTaskIds: readonly string[] }) => void | Promise<void>;
  /** Called after confirmed exit, before the new normal launch. */
  beforeStart?: (oldNativeId: string | undefined) => Promise<void>;
  /** Request bookkeeping finishes while restored input is still held. */
  afterRestore?: (result: DurableRestartResult) => void | Promise<void>;
}

export interface DurableRestartDeps {
  runtimeOf?: (id: string) => AgentRuntime | undefined;
  isRunning?: (id: string) => boolean;
  isStarting?: (id: string) => boolean;
  readConfig?: (dir: string, id: string) => Promise<DurableAgentConfig | null>;
  stop?: (id: string, dir: string, assertAuthorized?: () => void) => Promise<void>;
  spawn?: (params: agentSystem.SpawnAgentParams) => Promise<void>;
  runningProvider?: (id: string) => string | undefined;
  runtimeMode?: (config: DurableAgentConfig) => 'chat' | 'terminal';
}

interface HeldSource {
  runtime: AgentRuntime;
  custody?: ChatRestartCustody;
  stopAttempted: boolean;
  stopped: boolean;
}
interface HeldRestart {
  queueHeldAt: WeakMap<ChatRestartCustody, number>;
  holdTimer?: ReturnType<typeof setTimeout>;
  expiry?: Promise<void>;
  releasing?: boolean;
  notSentMessageIds: string[];
  notSentTaskIds: string[];
  afterHoldExpired?: DurableRestartOptions['afterHoldExpired'];
  sources: HeldSource[];
  queues: ChatRestartCustody[];
  endedQueues: ChatRestartCustody[];
  combinedQueueSource?: AgentRuntime;
  oldNativeId?: string;
  oldProvider?: string;
  stopped: boolean;
  prepared: boolean;
  target?: AgentRuntime;
  failedCandidate?: HeldSource;
  conversationKept: boolean;
  previousExitUnconfirmed?: true;
  messagesMayNeedResending?: true;
}

export class RestartStopUnconfirmed extends Error {
  readonly restartExitUnconfirmed = true;
}
const STOP_UNCONFIRMED = "The process has not confirmed that it stopped. Press Restart to try again. Waiting messages are kept for at most 30 minutes. If this keeps failing, quit and reopen Clubhouse. Messages still waiting won't be kept, so send them again afterwards.";
function resultOf(state: HeldRestart): DurableRestartResult {
  const allQueues = [...state.endedQueues, ...state.queues];
  return {
    restoredMessageIds: state.queues.flatMap(queue => [...queue.restoredMessageIds]),
    restoredTaskIds: [...new Set(state.queues.flatMap(queue => [...queue.restoredTaskIds]))],
    provenUnsentMessageIds: [...new Set([...state.notSentMessageIds, ...allQueues.flatMap(queue => [...(queue.provenUnsentMessageIds ?? [])])])],
    provenUnsentTaskIds: [...new Set([...state.notSentTaskIds, ...allQueues.flatMap(queue => [...(queue.provenUnsentTaskIds ?? [])])])].filter(id => !allQueues.some(queue => queue.unknownTaskIds.includes(id))),
    unknownMessageIds: [...new Set(allQueues.flatMap(queue => [...queue.unknownMessageIds]))],
    unknownTaskIds: [...new Set(allQueues.flatMap(queue => [...queue.unknownTaskIds]))],
    withdrawnApprovalCount: state.stopped ? allQueues.reduce((count, queue) => count + queue.withdrawnApprovalCount, 0) : 0,
    conversationKept: state.conversationKept,
    ...(state.previousExitUnconfirmed && { previousExitUnconfirmed: true }),
    ...(state.messagesMayNeedResending && { messagesMayNeedResending: true }),
  };
}

const held = new Map<string, HeldRestart>();

/**
 * One run per agent at a time: a call made meanwhile joins it. Only a call the
 * user made waits for an automatic run to end and then runs itself; calls made
 * while it waits or runs join that one.
 */
export function joinedRuns() {
  const running = new Map<string, Promise<unknown>>();
  const automaticRuns = new Set<string>();
  const manualAfterAutomatic = new Map<string, Promise<unknown>>();
  function once<T>(agentId: string, run: () => Promise<T>, automatic = false): Promise<T> {
    const waiting = manualAfterAutomatic.get(agentId);
    if (waiting) return waiting as Promise<T>;
    const under = running.get(agentId);
    if (under) {
      if (automatic || !automaticRuns.has(agentId)) return under as Promise<T>;
      const queued = under.catch(() => {}).then(run).finally(() => { if (manualAfterAutomatic.get(agentId) === queued) manualAfterAutomatic.delete(agentId); });
      manualAfterAutomatic.set(agentId, queued);
      return queued;
    }
    if (automatic) automaticRuns.add(agentId);
    const next = run().finally(() => { if (running.get(agentId) === next) { running.delete(agentId); automaticRuns.delete(agentId); } });
    running.set(agentId, next);
    return next;
  }
  return Object.assign(once, { forget: () => { running.clear(); automaticRuns.clear(); manualAfterAutomatic.clear(); } });
}
const restartOnce = joinedRuns();

function clearHoldTimer(state: HeldRestart): void {
  if (state.holdTimer) clearTimeout(state.holdTimer);
  state.holdTimer = undefined;
}

function scheduleHoldTimer(state: HeldRestart): void {
  clearHoldTimer(state);
  if (state.releasing || !state.queues.length) return;
  const now = Date.now();
  const earliest = Math.min(...state.queues.map(queue => state.queueHeldAt.get(queue) ?? now));
  state.holdTimer = setTimeout(() => {
    // A failed disposal stays held. A later Restart retries it before any release.
    void expireHeldInput(state).catch(() => {});
  }, Math.max(0, RESTART_HOLD_LIMIT_MS - (now - earliest)));
  state.holdTimer.unref?.();
}

function recordQueueHeld(state: HeldRestart, queue: ChatRestartCustody, startedAt: number): void {
  if (!state.queueHeldAt.has(queue)) state.queueHeldAt.set(queue, startedAt);
  scheduleHoldTimer(state);
}

async function expireHeldInput(state: HeldRestart, endNow = false): Promise<void> {
  if (state.releasing) return;
  const dueQueues = () => endNow
    ? [...state.queues]
    : state.queues.filter(queue => Date.now() - (state.queueHeldAt.get(queue) ?? 0) >= RESTART_HOLD_LIMIT_MS);
  while (state.expiry) {
    await state.expiry;
    if (state.releasing || !dueQueues().length) return;
  }
  if (!dueQueues().length) {
    scheduleHoldTimer(state);
    return;
  }
  const expire = async () => {
    clearHoldTimer(state);
    for (let due = dueQueues(); due.length && !state.releasing; due = dueQueues()) {
      const endedMessages: string[] = [];
      const endedTasks: string[] = [];
      for (const queue of due) {
        const owner = [state.target, state.failedCandidate?.runtime, ...state.sources.map(source => source.runtime)]
          .find(runtime => runtime?.ownsRestartQueue?.(queue)) ?? state.combinedQueueSource ?? state.sources.find(source => source.custody === queue)?.runtime;
        if (!owner?.endHeldQueueForRestart) throw new Error('Waiting messages could not be ended safely. Press Restart to try again.');
        const ended = await owner.endHeldQueueForRestart(queue);
        state.queues = state.queues.filter(item => item !== queue);
        state.endedQueues.push(queue);
        if (!state.queues.length) state.combinedQueueSource = undefined;
        endedMessages.push(...ended.notSentMessageIds);
        endedTasks.push(...ended.notSentTaskIds);
        state.notSentMessageIds = [...new Set([...state.notSentMessageIds, ...ended.notSentMessageIds])];
        state.notSentTaskIds = [...new Set([...state.notSentTaskIds, ...ended.notSentTaskIds])];
      }
      if (endedMessages.length || endedTasks.length) {
        const unknown = new Set([...state.endedQueues, ...state.queues].flatMap(queue => [...queue.unknownTaskIds]));
        await state.afterHoldExpired?.({
          notSentMessageIds: [...new Set(endedMessages)],
          notSentTaskIds: [...new Set(endedTasks)].filter(id => !unknown.has(id)),
        });
      }
    }
  };
  state.expiry = expire();
  try { await state.expiry; } finally { state.expiry = undefined; if (!dueQueues().length) scheduleHoldTimer(state); }
}

/** True after a failed restart still owns unsent input, including when the provider has stopped. */
export function hasHeldDurableRestart(agentId: string): boolean { return held.has(agentId); }

/** Finish outcome bookkeeping after confirmed exit even if the next launch fails. */
export function heldDurableRestartResult(agentId: string): (DurableRestartResult & { exitConfirmed: boolean }) | undefined {
  const state = held.get(agentId);
  if (!state) return undefined;
  return { ...resultOf(state), exitConfirmed: state.stopped };
}

export function restartDurableAgent(options: DurableRestartOptions, deps: DurableRestartDeps = {}): Promise<DurableRestartResult> {
  return restartOnce(options.agentId, () => withAgentActivity(options.agentId, () => restart(options, deps).catch(error => {
    if (isRestartDeclined(error)) {
      const state = held.get(options.agentId);
      if (state?.sources.some(source => source.stopped)) throw new Error('The session changed after stopping. Queued messages are held; press Restart to continue.');
      if (state && !state.stopped) {
        for (const source of state.sources) {
          if (source.custody && !source.stopped) source.runtime.restoreTakenQueueAfterRestartDecline?.(source.custody);
          source.runtime.setRecoveryHold?.(false);
        }
        clearHoldTimer(state); held.delete(options.agentId);
      }
    }
    const state = held.get(options.agentId);
    if (state && !state.queues.length && !state.prepared && !state.failedCandidate && !state.target
      && state.sources.every(source => !source.stopAttempted && !source.stopped)) {
      for (const source of state.sources) source.runtime.setRecoveryHold?.(false);
      clearHoldTimer(state); held.delete(options.agentId);
    }
    throw error;
  })), options.automatic);
}

function assertChatRestartMode(config: DurableAgentConfig, deps: DurableRestartDeps): void {
  const mode = deps.runtimeMode?.(config) ?? resolveLaunchRuntimePreference(config.orchestrator ?? 'claude-code', config.runtimeMode).mode;
  if (mode !== 'chat') throw new Error('Restart cannot switch this chat to a terminal CLI. Choose a chat CLI and try again. This attempt did not change the current session.');
}

export async function assertDurableRestartCanStart(agentId: string, projectPath: string, deps: DurableRestartDeps = {}): Promise<void> {
  const config = await (deps.readConfig ?? ((dir, id) => agentConfig.getDurableConfig(dir, id, { forLaunch: true })))(projectPath, agentId);
  if (!config) throw new Error('The saved agent could not be found.');
  assertChatRestartMode(config, deps);
}

async function restart(options: DurableRestartOptions, deps: DurableRestartDeps): Promise<DurableRestartResult> {
  const { agentId, projectPath, assertAuthorized } = options;
  const runtimeOf = deps.runtimeOf ?? getAgentRuntime;
  const isRunning = deps.isRunning ?? agentSystem.isAgentRunning;
  const isStarting = deps.isStarting ?? ((id: string) => agentSystem.isAgentStarting?.(id) === true);
  assertAuthorized?.();
  const initialSource = runtimeOf(agentId);
  if (initialSource && initialSource.kind !== 'chat' && !held.has(agentId)) throw new Error('This session cannot preserve queued messages for Restart.');
  const initialNativeId = initialSource?.getNativeSessionId();
  const initialProvider = (deps.runningProvider ?? ((id) => agentRegistry.get(id)?.orchestrator))(agentId);
  const config = await (deps.readConfig ?? ((dir, id) => agentConfig.getDurableConfig(dir, id, { forLaunch: true })))(projectPath, agentId);
  if (!config) throw new Error('The saved agent could not be found.');
  assertChatRestartMode(config, deps);
  assertAuthorized?.();
  let state = held.get(agentId);
  if (!state) {
    const source = initialSource;
    if (isRunning(agentId) && !source && !runtimeOf(agentId)) throw new Error('The running session cannot be inspected safely.');
    const allowedWithoutSource = options.processLoss ? options.processLoss.confirmed : options.allowStopped === true;
    if (options.automatic && !source && !allowedWithoutSource) throw new Error('The previous process could not confirm exit. Press Restart to continue; messages in progress may need sending again.');
    state = { sources: source ? [{ runtime: source, stopAttempted: false, stopped: false }] : [], queues: [], queueHeldAt: new WeakMap(), oldNativeId: initialNativeId ?? config.lastSessionId,
      oldProvider: initialProvider,
      stopped: false, prepared: false, conversationKept: false, endedQueues: [], notSentMessageIds: [], notSentTaskIds: [], afterHoldExpired: options.afterHoldExpired,
      ...(!source && options.processLoss && !options.processLoss.confirmed ? { previousExitUnconfirmed: true as const } : {}) };
    if (options.processLoss) state.messagesMayNeedResending = true;
    held.set(agentId, state);
  }
  await expireHeldInput(state);
  const checkAutomatic = (source: AgentRuntime) => {
    assertAuthorized?.();
    if (!options.automatic) return;
    const pending = source.getPendingSnapshot?.();
    const diagnostic = source.getPendingWorkDiagnostic?.();
    if (!pending || pending.pendingPermissionIds.length || pending.pendingQuestionIds.length || pending.inFlightToolCount
      || diagnostic?.hasTurnId || source.getTurnStartedAt?.() != null
      || !options.allowStalledPending && (diagnostic?.pendingTurnsCount || diagnostic?.pendingDispatch || diagnostic?.draining)) {
      throw new RestartDeclined('New work or a pending answer prevents an automatic Restart.');
    }
  };
  const stopSource = async (entry: HeldSource): Promise<void> => {
    if (entry.stopped) return;
    const source = entry.runtime;
    const facts = source.getRestartSourceFacts?.();
    if (facts?.exitProven) {
      // The runtime stamps its held queue with the retained exit fact as well.
      if (!(await source.stopForRestart?.())?.exitConfirmed) throw new RestartStopUnconfirmed(STOP_UNCONFIRMED);
      entry.stopped = true; return;
    }
    if (facts?.noHandleLeft && !entry.stopAttempted) {
      if (options.automatic) throw new Error('The previous process could not confirm exit. Press Restart to continue; messages in progress may need sending again.');
      if (entry.custody) {
        if (!source.authorizeRestartQueueWithoutExit) throw new RestartStopUnconfirmed(STOP_UNCONFIRMED);
        let used = false;
        source.authorizeRestartQueueWithoutExit(entry.custody, () => {
          if (used || options.automatic || entry.stopAttempted || !source.getRestartSourceFacts?.().noHandleLeft) throw new RestartStopUnconfirmed(STOP_UNCONFIRMED);
          assertAuthorized?.(); used = true;
        });
      }
      state!.previousExitUnconfirmed = true; state!.messagesMayNeedResending = true;
      entry.stopped = true; return;
    }
    const checkStop = () => {
      checkAutomatic(source);
      if (runtimeOf(agentId) !== source) {
        if (options.automatic) throw new RestartDeclined('The live session changed before Restart.');
        throw new Error('The live session changed before Restart. Press Restart to include it.');
      }
    };
    try {
      if (runtimeOf(agentId) === source) {
        checkStop(); entry.stopAttempted = true;
        await (deps.stop ?? (async (id, dir, check) => {
          await agentSystem.killAgent(id, dir, undefined, 'user', { waitForExit: true, throwOnFailure: true,
            confirmRestartExit: source.kind === 'chat', beforeStop: check });
        }))(agentId, projectPath, checkStop);
        if (runtimeOf(agentId) === source && isRunning(agentId)) throw new RestartStopUnconfirmed(STOP_UNCONFIRMED);
      } else {
        // A retired source keeps its exact handle. Never kill a replacement by id.
        checkAutomatic(source); entry.stopAttempted = true;
        if (!(await source.stopForRestart?.())?.exitConfirmed) throw new RestartStopUnconfirmed(STOP_UNCONFIRMED);
      }
      entry.stopped = true;
    } catch (error) {
      if (isRestartDeclined(error)) throw error;
      throw Object.assign(new RestartStopUnconfirmed(STOP_UNCONFIRMED), { cause: error });
    }
  };
  const reclaim = async (candidate: AgentRuntime) => {
    for (const queue of state!.queues) if (candidate.ownsRestartQueue?.(queue)) {
      if (!candidate.reclaimQueueAfterRestart) throw new Error('The failed session still holds queued messages.');
      await candidate.reclaimQueueAfterRestart(queue);
    }
  };
  if (state.target && (runtimeOf(agentId) !== state.target || !isRunning(agentId))) {
    await reclaim(state.target);
    state.failedCandidate = { runtime: state.target, stopAttempted: false, stopped: false };
    state.target = undefined;
  }
  if (state.failedCandidate) { await stopSource(state.failedCandidate); state.failedCandidate = undefined; }
  const current = runtimeOf(agentId);
  if (current && current !== state.target && !state.sources.some(source => source.runtime === current)) {
    state.prepared = false; state.oldNativeId = current.getNativeSessionId(); state.oldProvider = initialProvider;
    state.sources.push({ runtime: current, stopAttempted: false, stopped: false }); state.stopped = false;
  }
  for (const entry of state.sources) {
    if (entry.custody || entry.stopped) continue;
    const source = entry.runtime;
    if (source.kind !== 'chat') throw new Error('This session cannot preserve queued messages for Restart.');
    const facts = source.getRestartSourceFacts?.();
    if (!source.takeQueueForRestart) throw new Error('This session cannot preserve queued messages for Restart.');
    const heldAt = Date.now();
    const takeOptions = { automatic: options.automatic, assertAuthorized, ...(options.allowStalledPending && { allowStalledPending: true }) };
    try {
      entry.custody = await source.takeQueueForRestart(takeOptions);
      state.queues.push(entry.custody); recordQueueHeld(state, entry.custody, heldAt);
    } catch (error) {
      // Retirement can finish while preparation rolls back. Retrieve any queue
      // the runtime retained before reporting failure or saving its outcomes.
      try {
        const retained = await source.takeQueueForRestart(takeOptions);
        entry.custody = retained; state.queues.push(retained); recordQueueHeld(state, retained, heldAt);
        await options.afterQueueHeld?.(retained);
      } catch { /* telemetry-exempt: the original failure is reported below; no input is submitted. */ }
      if (entry.custody) throw error;
      if (options.automatic) throw new RestartDeclined(errorText(error));
      const diagnostic = source.getPendingWorkDiagnostic?.();
      if (facts && (facts.exitProven || facts.stopHandleAvailable || facts.noHandleLeft) && !source.isRunning()
        && diagnostic?.queuedCount === 0 && !diagnostic.pendingDispatch) {
        // An ordinary terminal path already settled this input. Never replay it.
        state.messagesMayNeedResending = true; continue;
      }
      throw error;
    }
  }
  for (const queue of state.queues) await options.afterQueueHeld?.(queue);
  await expireHeldInput(state);
  // Newer live input is held too, and its process must stop before queues combine.
  for (const entry of [...state.sources].reverse()) await stopSource(entry);
  if (!state.sources.length && isStarting(agentId)) {
    if (options.automatic) throw new RestartDeclined('A new start is already in progress.');
    await (deps.stop ?? (async (id, dir) => agentSystem.killAgent(id, dir, undefined, 'user', {
      waitForExit: true, throwOnFailure: true, confirmRestartExit: true, beforeStop: assertAuthorized,
    })))(agentId, projectPath, assertAuthorized);
    if (isStarting(agentId) || isRunning(agentId)) throw new RestartStopUnconfirmed(STOP_UNCONFIRMED);
  }
  if (runtimeOf(agentId) && runtimeOf(agentId) !== state.target && !state.sources.some(entry => entry.runtime === runtimeOf(agentId))) {
    throw new Error('Another session started while Restart was stopping. Its input is kept; press Restart to include it.');
  }
  state.stopped = true;
  noteDispatcherProcessStopped(agentId);
  await expireHeldInput(state);
  if (state.queues.length > 1) {
    const combine = state.sources.find(entry => entry.runtime.combineRestartQueues)?.runtime;
    if (!combine?.combineRestartQueues) throw new Error('Queued messages cannot be combined safely. They are still held.');
    const earliestHeldAt = Math.min(...state.queues.map(queue => state!.queueHeldAt.get(queue) ?? Date.now()));
    const combined = combine.combineRestartQueues(state.queues);
    state.queues = [combined];
    state.queueHeldAt.set(combined, earliestHeldAt);
    state.combinedQueueSource = combine;
    scheduleHoldTimer(state);
  }
  if (!state.prepared) {
    assertAuthorized?.(); await options.beforeStart?.(state.oldNativeId); state.prepared = true;
  }
  if (!state.target) {
    const saved = await (deps.readConfig ?? ((dir, id) => agentConfig.getDurableConfig(dir, id, { forLaunch: true })))(projectPath, agentId);
    if (!saved) throw new Error('The saved agent could not be found.');
    const resumeId = options.mode === 'resume' ? saved.lastSessionId : undefined;
    if (options.mode === 'resume' && state.oldNativeId && !resumeId && (!state.oldProvider || state.oldProvider === saved.orchestrator)) {
      throw new Error('The saved conversation could not be resumed. It is still kept; press Restart to try again.');
    }
    state.conversationKept = !!resumeId;
    let created: AgentRuntime | undefined;
    let candidateStopFailed = false;
    let terminalFallback = false;
    const returnCandidate = async () => {
      if (!created) return;
      await reclaim(created);
      const facts = created.getRestartSourceFacts?.();
      if (options.automatic && !facts?.exitProven && (!facts || facts.noHandleLeft)) {
        state!.failedCandidate ??= { runtime: created, stopAttempted: false, stopped: false };
        candidateStopFailed = true;
        throw new RestartStopUnconfirmed(STOP_UNCONFIRMED);
      }
      if (facts && !facts.exitProven && !facts.noHandleLeft) {
        const entry = state!.failedCandidate ?? { runtime: created, stopAttempted: false, stopped: false };
        state!.failedCandidate = entry;
        try { await stopSource(entry); } catch (error) { candidateStopFailed = true; throw error; }
        state!.failedCandidate = undefined;
      }
    };
    try {
      await (deps.spawn ?? agentSystem.spawnAgent)({
        agentId, projectPath, cwd: saved.worktreePath ?? projectPath, kind: 'durable',
        model: saved.model, orchestrator: saved.orchestrator as OrchestratorId | undefined,
        resume: !!resumeId, strictResume: !!resumeId, sessionId: resumeId,
        beforeCreate: runtime => { assertAuthorized?.(); if (!runtime) { terminalFallback = true; throw new Error('Chat could not start.'); } },
        prepareRestartCandidate: async runtime => {
          assertAuthorized?.(); await returnCandidate(); created = runtime; runtime.setRecoveryHold?.(true);
          if (resumeId) {
            if (!runtime.prepareRestartResume) throw new Error('The saved conversation cannot be resumed safely. Choose a chat CLI and try again.');
            const hadOriginInput = [...state!.endedQueues, ...state!.queues, ...state!.sources.flatMap(source => source.custody ? [source.custody] : [])]
              .some(queue => queue.hadOriginInput === true);
            runtime.prepareRestartResume(hadOriginInput);
          }
          await expireHeldInput(state!);
          for (const queue of state!.queues) {
            if (!runtime.restoreQueueAfterRestart) throw new Error('The new session cannot restore held messages.');
            await runtime.restoreQueueAfterRestart(queue);
          }
        },
      });
      const target = runtimeOf(agentId);
      if (!isRunning(agentId) || !target || created && target !== created) throw new Error('The new session did not start. Queued messages are still held.');
      if (state.queues.some(queue => !target.ownsRestartQueue?.(queue))) throw new Error('The live session does not hold queued messages. Press Restart to try again.');
      state.target = target;
    } catch (error) {
      if (!candidateStopFailed) await returnCandidate();
      state.target = undefined;
      if (terminalFallback) {
        await expireHeldInput(state, true);
        clearHoldTimer(state); held.delete(agentId); releaseDispatcherAfterRestart(agentId);
        throw Object.assign(new Error('Chat could not start. Waiting messages were not sent. Wake the agent to open its terminal, or choose a chat CLI and press Restart. Messages already sent were not repeated and may need checking.'), { restartInputEnded: resultOf(state) });
      }
      throw error;
    }
  }
  const assertTarget = () => {
    if (!state!.target || runtimeOf(agentId) !== state!.target || !isRunning(agentId)
      || state!.queues.some(queue => !state!.target!.ownsRestartQueue?.(queue))) throw new Error('The new session ended before queued messages could continue. Press Restart to try again.');
  };
  await expireHeldInput(state);
  assertTarget();
  // Once release begins, its bookkeeping and queue transfer finish together.
  state.releasing = true; clearHoldTimer(state);
  const result = resultOf(state);
  try {
    await options.afterRestore?.(result);
    assertTarget(); state.target!.setRecoveryHold?.(false); held.delete(agentId); return result;
  } catch (error) {
    state.releasing = false;
    scheduleHoldTimer(state);
    throw error;
  }
}

/** For tests: does not dispose held input or change an agent. */
export function _resetDurableRestartForTesting(): void { for (const state of held.values()) clearHoldTimer(state); held.clear(); restartOnce.forget(); }
