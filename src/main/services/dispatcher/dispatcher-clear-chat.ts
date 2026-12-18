/**
 * Start new chat clears only the visible conversation. Restart replaces both
 * provider processes, resumes the same chat when its CLI is unchanged, and
 * gives the work agent a new conversation. Queued input and its metadata stay
 * held on the host until confirmed exit and successful launch.
 */
import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import { getAgentRuntime } from '../agent-runtime';
import { appLog } from '../log-service';
import { noteNextStartNotice } from '../agent-runtime/stale-session';
import { getDispatcherChatPath, getDispatcherPath } from './dispatcher-paths';
import { agentRegistry } from '../agent-registry';
import type { OrchestratorId } from '../../orchestrators';
import {
  defaultDispatcherOrchestrator, getDispatcherAgentId, getDispatcherChatAgentId, prepareDispatcherSessionStart,
} from './dispatcher-service';
import { beginWorkRequestRecovery, holdQueuedRequestsForRecovery, endHeldRequestsNotSent, whenRequestsSaved, waitingRequests, endWaitingRequests } from './dispatcher-requests';
import { hasHeldDurableRestart, heldDurableRestartResult, restartDurableAgent, assertDurableRestartCanStart, isRestartDeclined } from './dispatcher-restart-agent';
import { clearDispatcherProcessLoss, getDispatcherProcessLoss } from './dispatcher-process-exits';
import { dispatcherRecoveryBudget } from './dispatcher-recovery-budget';
import { holdDispatcherUntilRestart, releaseDispatcherAfterRestart } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import type { ChatEventDataMap } from '../../../shared/chat';
import type { StartFreshResult, StartFreshScope } from '../../../shared/dispatcher-types';

export type ClearChatResult =
  /** The running chat started a new conversation. */
  | { cleared: 'now' }
  /** The chat was asleep: its next start is a new conversation. */
  | { cleared: 'next_start' };

export interface ClearChatDeps {
  /** Recheck the controlling human connection before each mutation. */
  assertAuthorized?: () => void;
  chatAgentId?: () => string | null;
  isRunning?: (agentId: string) => boolean;
  clearContext?: (agentId: string) => Promise<void>;
  forgetSession?: (dir: string, agentId: string) => Promise<void>;
  prepareStart?: (dir: string, agentId: string) => Promise<void>;
  verifyPolicy?: (dir: string, agentId: string) => Promise<unknown>;
  /** The provider its running session is on. */
  runningProvider?: (agentId: string) => string | undefined;
  /** The provider its record names for its next start. */
  savedProvider?: (dir: string, agentId: string) => Promise<string | undefined>;
  /** Stop a running agent and wait until it has exited. */
  stopRunning?: (dir: string, agentId: string, provider: string) => Promise<void>;
}

/** Restarts under way, one per agent, so a second click joins the first rather than stopping or starting twice. */
const restarting = new Map<string, Promise<unknown>>();
const automaticRestarts = new Set<string>();
const manualAfterAutomatic = new Map<string, Promise<unknown>>();
const reportedUnknownMessages = new Set<string>();

function once<T>(agentId: string, run: () => Promise<T>, automatic = false): Promise<T> {
  const queued = manualAfterAutomatic.get(agentId);
  if (queued) return queued as Promise<T>;
  const under = restarting.get(agentId);
  if (under) {
    if (!automatic && automaticRestarts.has(agentId)) {
      const queued = under.catch(() => {}).then(run).finally(() => { if (manualAfterAutomatic.get(agentId) === queued) manualAfterAutomatic.delete(agentId); });
      manualAfterAutomatic.set(agentId, queued); return queued;
    }
    return under as Promise<T>;
  }
  if (automatic) automaticRestarts.add(agentId);
  const next = run().finally(() => { if (restarting.get(agentId) === next) { restarting.delete(agentId); automaticRestarts.delete(agentId); } });
  restarting.set(agentId, next);
  return next;
}

async function savedProviderOf(dir: string, agentId: string): Promise<string | undefined> {
  return (await agentConfig.getDurableConfig(dir, agentId, { forLaunch: true }))?.orchestrator ?? defaultDispatcherOrchestrator();
}

async function stopAndWait(dir: string, agentId: string, provider: string): Promise<void> {
  await agentSystem.killAgent(agentId, dir, provider as OrchestratorId, 'user', { waitForExit: true, throwOnFailure: true });
}

/** Stop it on its old provider, and make sure it did: a failed or unfinished stop throws before anything is written. */
async function stopForProvider(dir: string, agentId: string, provider: string, deps: ClearChatDeps): Promise<void> {
  deps.assertAuthorized?.();
  await (deps.stopRunning ?? stopAndWait)(dir, agentId, provider);
  if ((deps.isRunning ?? agentSystem.isAgentRunning)(agentId)) {
    throw new Error('It didn’t stop, so it still runs on its old provider. Try again.');
  }
}

/** The old provider a running agent is still on, when its record now names another; else null. */
async function staleProvider(dir: string, agentId: string, deps: ClearChatDeps): Promise<string | null> {
  const running = (deps.runningProvider ?? ((id) => agentRegistry.get(id)?.orchestrator))(agentId);
  if (!running) return null;
  const saved = await (deps.savedProvider ?? savedProviderOf)(dir, agentId);
  return saved && saved !== running ? running : null;
}

/** Bumped by every clear, from any surface, so a confirmation read before it goes stale (#3206). */
let clearGeneration = 0;

/** How many times the chat was cleared in this run. A phone's Clear chat confirmation is bound to it. */
export function getClearChatGeneration(): number {
  return clearGeneration;
}

async function clearRunning(agentId: string): Promise<void> {
  const runtime = getAgentRuntime(agentId);
  if (!runtime) throw new Error('The Dispatcher\'s conversation can\'t be cleared right now.');
  await runtime.clearContext();
  // The runtimes mark this too; marked here as well so every Dispatcher clear (Clear chat, Start fresh)
  // moves the inspector's session start whatever runtime it is on.
  agentRegistry.markConversationStart(agentId);
}

export async function clearDispatcherChat(deps: ClearChatDeps = {}): Promise<ClearChatResult> {
  deps.assertAuthorized?.();
  const chatId = (deps.chatAgentId ?? getDispatcherChatAgentId)();
  if (!chatId) throw new Error('The Dispatcher is not set up yet.');
  return once(chatId, () => clearChatOnce(chatId, deps));
}

async function clearChatOnce(chatId: string, deps: ClearChatDeps): Promise<ClearChatResult> {
  const dir = getDispatcherChatPath();
  await (deps.verifyPolicy ?? ((d, id) => agentConfig.getDurableConfig(d, id, { forLaunch: true })))(dir, chatId);
  // Before the clear, so a second request confirmed for the same conversation can't run it again.
  deps.assertAuthorized?.();
  clearGeneration++;
  if (((deps.isRunning ?? agentSystem.isAgentRunning)(chatId) || hasHeldDurableRestart(chatId))) {
    const stale = await staleProvider(dir, chatId, deps);
    if (stale) {
      // Nothing is written until the old CLI has stopped. Its next message starts a new chat on the saved
      // provider, prepared as any start is. The record dropped the old CLI's session already; this keeps it so.
      await stopForProvider(dir, chatId, stale, deps);
      deps.assertAuthorized?.();
      await (deps.forgetSession ?? ((d, id) => agentConfig.updateSessionId(d, id, null)))(dir, chatId);
      appLog('core:dispatcher', 'info', 'Dispatcher chat cleared by stopping it, for its new provider', { meta: { from: stale } });
      return { cleared: 'next_start' };
    }
    // The new conversation reads its instructions and memory index as a fresh start does.
    deps.assertAuthorized?.();
    await (deps.prepareStart ?? prepareDispatcherSessionStart)(dir, chatId);
    deps.assertAuthorized?.();
    await (deps.clearContext ?? clearRunning)(chatId);
    appLog('core:dispatcher', 'info', 'Dispatcher chat cleared', { meta: { running: true } });
    return { cleared: 'now' };
  }
  deps.assertAuthorized?.();
  await (deps.forgetSession ?? ((d, id) => agentConfig.updateSessionId(d, id, null)))(dir, chatId);
  appLog('core:dispatcher', 'info', 'Dispatcher chat cleared', { meta: { running: false } });
  return { cleared: 'next_start' };
}

/** Why the controller conversation starts fresh: a person asked, automatic recovery triggered, or a quiet day passed. */
export type StartFreshReason = 'user' | 'repeated_failures' | 'stalled' | 'process_lost' | 'inactive';

export interface StartFreshDeps extends ClearChatDeps {
  /** Restart the chat provider, resuming exactly the same conversation. */
  restartChat?: (agentId: string) => Promise<ProcessRestartResult | void>;
  workAgentId?: () => string | null;
  /** The controller conversation's native session now, or its saved resume id when it's asleep. */
  workSessionId?: (dir: string, agentId: string) => Promise<string | null>;
  quarantine?: (dir: string, agentId: string, sessionId: string) => Promise<unknown>;
  /** Write a notice into a running agent's conversation. */
  addNotice?: (agentId: string, notice: ChatEventDataMap['notice']) => Promise<void>;
  /** Write a notice into a sleeping agent's next conversation. */
  noteNextStart?: (agentId: string, notice: ChatEventDataMap['notice']) => void;
  /** Runtime-owned recovery: callers never export or reconstruct queued input. */
  restartWork?: (agentId: string) => Promise<ProcessRestartResult>;
  onRecovery?: (result: ProcessRestartResult & { endedRequestIds: string[] }) => void;
  /** Run with hand-offs to the controller held. */
  holdDeliveries?: <T>(workId: string, fn: () => Promise<T>) => Promise<T>;
  /** Start a replacement controller even when the old process already exited. */
  recoverStoppedWork?: boolean;
}

/** Loaded here: the delivery module reaches agent-system and the MCP tools. */
async function holdControllerDeliveries<T>(workId: string, fn: () => Promise<T>): Promise<T> {
  const { holdDispatcherDeliveries } = await import('../clubhouse-mcp/tools/dispatcher-delivery');
  return holdDispatcherDeliveries(workId, fn);
}

export interface ProcessRestartResult {
  restoredMessageIds: string[];
  unknownMessageIds: string[];
  restoredTaskIds: string[];
  provenUnsentMessageIds?: string[];
  provenUnsentTaskIds?: string[];
  unknownTaskIds: string[];
  withdrawnApprovalCount: number;
  conversationKept?: boolean;
  previousExitUnconfirmed?: true;
  messagesMayNeedResending?: true;
}

const WORK_NOTICE: Record<StartFreshReason, string> = {
  user: 'Started fresh. The previous controller session ended and is not resumed again.',
  repeated_failures: 'Started fresh. The previous controller session failed every turn, so Clubhouse stopped resuming it.',
  stalled: 'Started fresh. The previous controller session stopped responding to work, so Clubhouse replaced it.',
  process_lost: 'Started fresh. The previous controller process ended unexpectedly, so Clubhouse replaced it.',
  inactive: 'Started fresh after a quiet day. Your chat conversation is unchanged.',
};

const CHAT_NOTICE: Record<StartFreshReason, string> = {
  user: 'Dispatcher restarted. Your chat and its context are kept.',
  repeated_failures: 'Dispatcher kept failing at its work, so it restarted. '
    + 'Your chat and its context are kept.',
  stalled: 'Dispatcher stopped responding to its work, so it restarted. Your chat and its context are kept.',
  process_lost: 'Dispatcher lost its work process, so it restarted. Your chat and its context are kept.',
  inactive: 'Dispatcher started a fresh work conversation after a quiet day. Your chat and its context are kept.',
};

async function currentWorkSession(dir: string, agentId: string): Promise<string | null> {
  const live = getAgentRuntime(agentId)?.getNativeSessionId();
  if (live) return live;
  return (await agentConfig.getDurableConfig(dir, agentId, { forLaunch: true }))?.lastSessionId ?? null;
}

async function addRunningNotice(agentId: string, notice: ChatEventDataMap['notice']): Promise<void> {
  await getAgentRuntime(agentId)?.addNotice?.(notice);
}

/** Say it in the agent's conversation: now when it runs, else when it next starts. */
async function tell(agentId: string, notice: ChatEventDataMap['notice'], deps: StartFreshDeps): Promise<void> {
  if ((deps.isRunning ?? agentSystem.isAgentRunning)(agentId)) await (deps.addNotice ?? addRunningNotice)(agentId, notice);
  else (deps.noteNextStart ?? noteNextStartNotice)(agentId, notice);
}

async function recordHoldExpired(taskIds: readonly string[], deps: StartFreshDeps): Promise<void> {
  endHeldRequestsNotSent(taskIds);
  await whenRequestsSaved();
  const chatId = (deps.chatAgentId ?? getDispatcherChatAgentId)();
  if (!chatId) return;
  const notice: ChatEventDataMap['notice'] = { level: 'warn', code: 'dispatcher_restart_queue_ended', message: 'Waiting messages were not sent. Their text is still in the chat; send them again if needed.' };
  try {
    await tell(chatId, notice, deps);
  } catch (error) {
    (deps.noteNextStart ?? noteNextStartNotice)(chatId, notice);
    appLog('core:dispatcher', 'warn', 'Could not show the ended Restart queue notice', { meta: { error: String(error) } });
  }
}

/**
 * Start the Dispatcher's controller conversation fresh. Its native session is
 * quarantined after confirmed exit, so a running controller starts a new
 * conversation at once and a sleeping one at its next wake.
 */
export async function startDispatcherWorkFresh(reason: StartFreshReason, deps: StartFreshDeps = {}): Promise<'now' | 'next_start'> {
  const workId = (deps.workAgentId ?? getDispatcherAgentId)();
  if (!workId) throw new Error('The Dispatcher is not set up yet.');
  return once(workId, () => startWorkFreshOnce(workId, reason, deps), reason !== 'user');
}

async function startWorkFreshOnce(workId: string, reason: StartFreshReason, deps: StartFreshDeps): Promise<'now' | 'next_start'> {
  const dir = getDispatcherPath();
  await (deps.verifyPolicy ?? ((d, id) => agentConfig.getDurableConfig(d, id, { forLaunch: true })))(dir, workId);
  return (deps.holdDeliveries ?? holdControllerDeliveries)(workId, async () => {
    const sessionId = await (deps.workSessionId ?? currentWorkSession)(dir, workId);
    const running = (deps.isRunning ?? agentSystem.isAgentRunning)(workId);
    const loss = getDispatcherProcessLoss(workId);
    const allowConfirmedLoss = reason === 'process_lost' && loss?.confirmed === true;
    const allowStoppedInactive = reason === 'inactive' && !loss && !hasHeldDurableRestart(workId);
    if (reason !== 'user' && !running && !allowConfirmedLoss && !allowStoppedInactive) {
      throw new Error('The previous process could not confirm exit. Press Restart to continue; messages in progress may need sending again.');
    }
    deps.assertAuthorized?.();
    if (!running && getAgentRuntime(workId)?.kind !== 'chat' && !agentSystem.isAgentStarting?.(workId) && !hasHeldDurableRestart(workId) && !deps.recoverStoppedWork && !loss) {
      if (sessionId) await (deps.quarantine ?? agentConfig.quarantineSession)(dir, workId, sessionId);
      else await (deps.forgetSession ?? ((d, id) => agentConfig.updateSessionId(d, id, null)))(dir, workId);
      (deps.noteNextStart ?? noteNextStartNotice)(workId, { level: reason === 'user' ? 'info' : 'warn', code: 'started_fresh', message: WORK_NOTICE[reason] });
      return 'next_start';
    }
    if (getAgentRuntime(workId)?.kind === 'pty') {
      await (deps.prepareStart ?? prepareDispatcherSessionStart)(dir, workId);
      const waiting = waitingRequests();
      if (sessionId) await (deps.quarantine ?? agentConfig.quarantineSession)(dir, workId, sessionId);
      else await (deps.forgetSession ?? ((d, id) => agentConfig.updateSessionId(d, id, null)))(dir, workId);
      deps.assertAuthorized?.();
      await (deps.clearContext ?? clearRunning)(workId);
      endWaitingRequests('cancelled', waiting);
      agentRegistry.markConversationStart(workId);
      await (deps.addNotice ?? addRunningNotice)(workId, { level: 'info', code: 'started_fresh', message: WORK_NOTICE[reason] });
      return 'now';
    }
    await (deps.prepareStart ?? prepareDispatcherSessionStart)(dir, workId);
    const accounting = beginWorkRequestRecovery();
    let accountingCompleted = false;
    const complete = (result: ProcessRestartResult) => {
      if (accountingCompleted) return;
      accountingCompleted = true;
      const endedRequestIds = accounting.finish(result.restoredTaskIds, result.unknownTaskIds, result.provenUnsentTaskIds);
      deps.onRecovery?.({ ...result, endedRequestIds });
    };
    const quarantine = async (nativeId: string | undefined) => {
      deps.assertAuthorized?.();
      if (nativeId) await (deps.quarantine ?? agentConfig.quarantineSession)(dir, workId, nativeId);
      else await (deps.forgetSession ?? ((d, id) => agentConfig.updateSessionId(d, id, null)))(dir, workId);
    };
    try {
      deps.assertAuthorized?.();
      if (deps.restartWork) {
        const result = await deps.restartWork(workId);
        await quarantine(sessionId ?? undefined);
        complete(result);
      } else {
        await restartDurableAgent({ agentId: workId, projectPath: dir, mode: 'fresh',
          automatic: reason !== 'user', assertAuthorized: deps.assertAuthorized,
          processLoss: loss, allowStopped: allowStoppedInactive, allowStalledPending: reason === 'stalled',
          afterQueueHeld: async queue => { holdQueuedRequestsForRecovery([...queue.restoredTaskIds, ...(queue.provenUnsentTaskIds ?? [])], queue.unknownTaskIds); await whenRequestsSaved(); },
          afterHoldExpired: result => recordHoldExpired(result.notSentTaskIds, deps),
          beforeStart: quarantine, afterRestore: complete,
        });
      }
      agentRegistry.markConversationStart(workId);
      clearDispatcherProcessLoss(workId);
      await (deps.addNotice ?? addRunningNotice)(workId, { level: 'info', code: 'started_fresh', message: WORK_NOTICE[reason] });
      return 'now';
    } catch (err) {
      const held = heldDurableRestartResult(workId);
      const ended = (err as { restartInputEnded?: ProcessRestartResult })?.restartInputEnded;
      if (ended) complete(ended);
      else if (held?.exitConfirmed) complete(held);
      else accounting.abort();
      if (held || hasHeldDurableRestart(workId)) {
        holdQueuedRequestsForRecovery([...(held?.restoredTaskIds ?? []), ...(held?.provenUnsentTaskIds ?? [])], held?.unknownTaskIds);
        holdDispatcherUntilRestart(workId);
      } else if (!isRestartDeclined(err) && reason !== 'inactive') {
        holdDispatcherUntilRestart(workId);
      }
      throw err;
    }
  });
}

/**
 * One Restart from every surface. Both legacy scope values repair the two
 * processes and keep the chat. Automatic recovery only replaces the work process.
 */
export async function startDispatcherFresh(scope: StartFreshScope, deps: StartFreshDeps = {}, reason: StartFreshReason = 'user'): Promise<StartFreshResult> {
  return once('dispatcher-restart', async () => {
    try { return await restartDispatcherOnce(scope, deps, reason); }
    catch (err) {
      if (isRestartDeclined(err)) throw err;
      const held = [(deps.workAgentId ?? getDispatcherAgentId)(), (deps.chatAgentId ?? getDispatcherChatAgentId)()].some((id) => id && hasHeldDurableRestart(id));
      if (!held) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const waiting = [(deps.workAgentId ?? getDispatcherAgentId)(), (deps.chatAgentId ?? getDispatcherChatAgentId)()].some(id => id && heldDurableRestartResult(id)?.restoredMessageIds.length);
      const wrapped = new Error(!waiting || message.includes('may be lost if you quit') ? message : `${message} Queued messages are held for up to 30 minutes and may be lost if you quit.`);
      if ((err as { dispatcherRestartNoticeRecorded?: boolean })?.dispatcherRestartNoticeRecorded) Object.assign(wrapped, { dispatcherRestartNoticeRecorded: true });
      throw wrapped;
    }
  }, reason !== 'user');
}

async function restartDispatcherOnce(scope: StartFreshScope, deps: StartFreshDeps, reason: StartFreshReason): Promise<StartFreshResult> {
  deps.assertAuthorized?.();
  if (!(deps.workAgentId ?? getDispatcherAgentId)()) throw new Error('The Dispatcher is not set up yet.');
  const chatId = (deps.chatAgentId ?? getDispatcherChatAgentId)();
  for (const [id, dir] of [[(deps.workAgentId ?? getDispatcherAgentId)(), getDispatcherPath()], [reason === 'user' ? chatId : null, getDispatcherChatPath()]] as const) {
    if (id && getAgentRuntime(id)?.kind === 'chat') await assertDurableRestartCanStart(id, dir);
  }
  let recovery: (ProcessRestartResult & { endedRequestIds: string[] }) | undefined;
  let work: 'now' | 'next_start' = 'next_start';
  const errors: unknown[] = [];
  let workFailed = false;
  try {
    work = await startDispatcherWorkFresh(reason, { ...deps, onRecovery: (result) => { recovery = result; deps.onRecovery?.(result); } });
  }
  catch (err) { if (isRestartDeclined(err)) throw err; workFailed = true; errors.push(err); }
  const level = reason === 'user' ? 'info' : 'warn';
  // Both old wire scopes remain accepted. Restart always keeps the chat; starting a
  // new chat is a separate action. Automatic work recovery never interrupts it.
  let chat: 'now' | 'next_start' = 'next_start';
  let chatRecovery: ProcessRestartResult | undefined;
  const terminalChat = !!chatId && getAgentRuntime(chatId)?.kind === 'pty';
  if (reason === 'user' && !terminalChat && chatId && ((deps.isRunning ?? agentSystem.isAgentRunning)(chatId) || getAgentRuntime(chatId)?.kind === 'chat' || agentSystem.isAgentStarting?.(chatId) || hasHeldDurableRestart(chatId) || getDispatcherProcessLoss(chatId))) {
    deps.assertAuthorized?.();
    try {
      const resumed = await (deps.restartChat ?? ((id) => restartChatProcess(id, deps)))(chatId);
      if (resumed) chatRecovery = resumed;
      chat = 'now';
      clearDispatcherProcessLoss(chatId);
    } catch (err) {
      chatRecovery = (err as { restartInputEnded?: ProcessRestartResult })?.restartInputEnded;
      errors.push(err);
    }
  }
  const updates = [terminalChat ? 'Background work restarted. The terminal chat was not changed.' : CHAT_NOTICE[reason]];
  const stopUnconfirmed = errors.some(error => (error as { restartExitUnconfirmed?: boolean })?.restartExitUnconfirmed);
  if (errors.length) updates[0] = terminalChat ? 'Background work could not finish restarting. The terminal chat was not changed. Press Restart to try again.' : 'Dispatcher could not finish restarting. Your saved chat is kept. Press Restart to try again.';
  if (chatRecovery?.conversationKept === false) {
    const changed = 'The saved CLI started a new chat conversation. Your previous chat is still saved.';
    if (errors.length) updates.push(changed); else updates[0] = `Dispatcher restarted. ${changed}`;
  }
  if (!terminalChat && recovery?.restoredMessageIds.length) updates.push(workFailed ? 'Queued messages are held for Restart.' : 'Queued messages continue in order only if their sender is still allowed and Restart succeeds within 30 minutes.');
  const unknowns = [...(recovery?.unknownMessageIds ?? []), ...(chatRecovery?.unknownMessageIds ?? [])].filter((id) => !reportedUnknownMessages.has(id));
  if (unknowns.length || recovery?.endedRequestIds.length) updates.push('Messages in progress may need sending again. Work already sent has an unknown outcome and was not repeated; check what happened before trying again.');
  if (recovery?.provenUnsentMessageIds?.length || chatRecovery?.provenUnsentMessageIds?.length) updates.push('Some messages were never sent. Send them again if needed.');
  if (recovery?.withdrawnApprovalCount || chatRecovery?.withdrawnApprovalCount) updates.push('Pending approvals and questions were withdrawn. Actions awaiting approval did not run.');
  if (recovery?.previousExitUnconfirmed || chatRecovery?.previousExitUnconfirmed) updates.push('The previous process could not confirm exit; its in-flight work was not repeated.');
  if (stopUnconfirmed) updates.push("The old process could not be confirmed as stopped. If this keeps failing, quit and reopen Clubhouse. Messages still waiting won't be kept, so send them again afterwards.");
  if (recovery?.messagesMayNeedResending || chatRecovery?.messagesMayNeedResending) updates.push('Some messages may need to be sent again.');
  if (errors.length && !stopUnconfirmed && [(deps.workAgentId ?? getDispatcherAgentId)(), chatId].some((id) => id && heldDurableRestartResult(id)?.restoredMessageIds.length)) updates.push('Queued messages are held for up to 30 minutes and may be lost if you quit.');
  if (chatId) await tell(chatId, { level: errors.length ? 'warn' : level, code: errors.length ? 'dispatcher_restart_needed' : 'dispatcher_work_started_fresh', message: updates.join(' ') }, deps);
  for (const id of unknowns) reportedUnknownMessages.add(id);
  while (reportedUnknownMessages.size > 2048) reportedUnknownMessages.delete(reportedUnknownMessages.values().next().value!);
  if (errors.length) {
    const workId = (deps.workAgentId ?? getDispatcherAgentId)();
    if (workFailed && workId) holdDispatcherUntilRestart(workId);
    throw Object.assign(new Error(`${updates.join(' ')} ${errors.map((err) => err instanceof Error ? err.message : String(err)).join(' ')}`), { dispatcherRestartNoticeRecorded: true });
  }
  if (reason === 'user') {
    await dispatcherRecoveryBudget.reset();
    const workId = (deps.workAgentId ?? getDispatcherAgentId)();
    if (workId) releaseDispatcherAfterRestart(workId);
  }
  if (terminalChat) return { work, chatUnchanged: true };
  return scope === 'both' ? { work, chat } : { work };
}

async function restartChatProcess(agentId: string, deps: StartFreshDeps): Promise<ProcessRestartResult> {
  return restartDurableAgent({ agentId, projectPath: getDispatcherChatPath(), mode: 'resume', assertAuthorized: deps.assertAuthorized, processLoss: getDispatcherProcessLoss(agentId), afterHoldExpired: result => recordHoldExpired(result.notSentTaskIds, deps) });
}
