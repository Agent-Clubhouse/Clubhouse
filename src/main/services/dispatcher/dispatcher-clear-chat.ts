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
import { hasHeldDurableRestart, heldDurableRestartResult, restartDurableAgent, assertDurableRestartCanStart, isRestartDeclined, joinedRuns, type DurableRestartResult } from './dispatcher-restart-agent';
import { clearDispatcherProcessLoss, getDispatcherProcessLoss } from './dispatcher-process-exits';
import { dispatcherRecoveryBudget } from './dispatcher-recovery-budget';
import { holdDispatcherUntilRestart, releaseDispatcherAfterRestart } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import type { ChatEventDataMap } from '../../../shared/chat';
import type { StartFreshResult, StartFreshScope } from '../../../shared/dispatcher-types';
import { errorText } from '../../../shared/error-text';

export type ClearChatResult =
  /** The running chat started a new conversation. */
  | { cleared: 'now' }
  /** The chat was asleep: its next start is a new conversation. */
  | { cleared: 'next_start' };

/** What each step does unless a caller replaces it. */
const defaultDeps = {
  chatAgentId: (): string | null => getDispatcherChatAgentId(),
  workAgentId: (): string | null => getDispatcherAgentId(),
  isRunning: (agentId: string): boolean => agentSystem.isAgentRunning(agentId),
  clearContext: clearRunning,
  forgetSession: (dir: string, agentId: string): Promise<void> => agentConfig.updateSessionId(dir, agentId, null),
  prepareStart: (dir: string, agentId: string): Promise<unknown> => prepareDispatcherSessionStart(dir, agentId),
  verifyPolicy: (dir: string, agentId: string): Promise<unknown> => agentConfig.getDurableConfig(dir, agentId, { forLaunch: true }),
  /** The provider its running session is on. */
  runningProvider: (agentId: string): string | undefined => agentRegistry.get(agentId)?.orchestrator,
  /** The provider its record names for its next start. */
  savedProvider: savedProviderOf,
  /** Stop a running agent and wait until it has exited. */
  stopRunning: stopAndWait,
  /** The controller conversation's native session now, or its saved resume id when it's asleep. */
  workSessionId: currentWorkSession,
  quarantine: (dir: string, agentId: string, sessionId: string): Promise<unknown> => agentConfig.quarantineSession(dir, agentId, sessionId),
  /** Write a notice into a running agent's conversation. */
  addNotice: addRunningNotice,
  /** Write a notice into a sleeping agent's next conversation. */
  noteNextStart: (agentId: string, notice: ChatEventDataMap['notice']): void => noteNextStartNotice(agentId, notice),
  /** Run with hand-offs to the controller held. */
  holdDeliveries: holdControllerDeliveries,
};

type Deps = typeof defaultDeps & {
  /** Recheck the controlling human connection before each mutation. */
  assertAuthorized?: () => void;
  /** Restart the chat provider, resuming exactly the same conversation. */
  restartChat?: (agentId: string) => Promise<ProcessRestartResult | void>;
  /** Runtime-owned recovery: callers never export or reconstruct queued input. */
  restartWork?: (agentId: string) => Promise<ProcessRestartResult>;
  onRecovery?: (result: ProcessRestartResult & { endedRequestIds: string[] }) => void;
  /** Start a replacement controller even when the old process already exited. */
  recoverStoppedWork?: boolean;
};

/** Restarts under way, one per agent, so a second click joins the first rather than stopping or starting twice. */
const once = joinedRuns();
const reportedUnknownMessages = new Set<string>();

async function savedProviderOf(dir: string, agentId: string): Promise<string | undefined> {
  return (await agentConfig.getDurableConfig(dir, agentId, { forLaunch: true }))?.orchestrator ?? defaultDispatcherOrchestrator();
}

async function stopAndWait(dir: string, agentId: string, provider: string): Promise<void> {
  await agentSystem.killAgent(agentId, dir, provider as OrchestratorId, 'user', { waitForExit: true, throwOnFailure: true });
}

/** Stop it on its old provider, and make sure it did: a failed or unfinished stop throws before anything is written. */
async function stopForProvider(dir: string, agentId: string, provider: string, deps: Deps): Promise<void> {
  deps.assertAuthorized?.();
  await deps.stopRunning(dir, agentId, provider);
  if (deps.isRunning(agentId)) {
    throw new Error('It didn’t stop, so it still runs on its old provider. Try again.');
  }
}

/** The old provider a running agent is still on, when its record now names another; else null. */
async function staleProvider(dir: string, agentId: string, deps: Deps): Promise<string | null> {
  const running = deps.runningProvider(agentId);
  if (!running) return null;
  const saved = await deps.savedProvider(dir, agentId);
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

export async function clearDispatcherChat(given: Partial<Deps> = {}): Promise<ClearChatResult> {
  const deps: Deps = { ...defaultDeps, ...given };
  deps.assertAuthorized?.();
  const chatId = deps.chatAgentId();
  if (!chatId) throw new Error('The Dispatcher is not set up yet.');
  return once(chatId, () => clearChatOnce(chatId, deps));
}

async function clearChatOnce(chatId: string, deps: Deps): Promise<ClearChatResult> {
  const dir = getDispatcherChatPath();
  await deps.verifyPolicy(dir, chatId);
  // Before the clear, so a second request confirmed for the same conversation can't run it again.
  deps.assertAuthorized?.();
  clearGeneration++;
  if (deps.isRunning(chatId) || hasHeldDurableRestart(chatId)) {
    const stale = await staleProvider(dir, chatId, deps);
    if (stale) {
      // Nothing is written until the old CLI has stopped. Its next message starts a new chat on the saved
      // provider, prepared as any start is. The record dropped the old CLI's session already; this keeps it so.
      await stopForProvider(dir, chatId, stale, deps);
      deps.assertAuthorized?.();
      await deps.forgetSession(dir, chatId);
      appLog('core:dispatcher', 'info', 'Dispatcher chat cleared by stopping it, for its new provider', { meta: { from: stale } });
      return { cleared: 'next_start' };
    }
    // The new conversation reads its instructions and memory index as a fresh start does.
    deps.assertAuthorized?.();
    await deps.prepareStart(dir, chatId);
    deps.assertAuthorized?.();
    await deps.clearContext(chatId);
    appLog('core:dispatcher', 'info', 'Dispatcher chat cleared', { meta: { running: true } });
    return { cleared: 'now' };
  }
  deps.assertAuthorized?.();
  await deps.forgetSession(dir, chatId);
  appLog('core:dispatcher', 'info', 'Dispatcher chat cleared', { meta: { running: false } });
  return { cleared: 'next_start' };
}

/** Why the controller conversation starts fresh: a person asked, automatic recovery triggered, or a quiet day passed. */
export type StartFreshReason = 'user' | 'repeated_failures' | 'stalled' | 'process_lost' | 'inactive';

/** Loaded here: the delivery module reaches agent-system and the MCP tools. */
async function holdControllerDeliveries<T>(workId: string, fn: () => Promise<T>): Promise<T> {
  const { holdDispatcherDeliveries } = await import('../clubhouse-mcp/tools/dispatcher-delivery');
  return holdDispatcherDeliveries(workId, fn);
}

export type ProcessRestartResult = Omit<DurableRestartResult, 'conversationKept'> & { conversationKept?: boolean };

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
  inactive: 'Dispatcher refreshed after a quiet day. Your chat and its context are kept.',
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
async function tell(agentId: string, notice: ChatEventDataMap['notice'], deps: Deps): Promise<void> {
  if (deps.isRunning(agentId)) await deps.addNotice(agentId, notice);
  else deps.noteNextStart(agentId, notice);
}

async function recordHoldExpired(taskIds: readonly string[], deps: Deps): Promise<void> {
  endHeldRequestsNotSent(taskIds);
  await whenRequestsSaved();
  const chatId = deps.chatAgentId();
  if (!chatId) return;
  const notice: ChatEventDataMap['notice'] = { level: 'warn', code: 'dispatcher_restart_queue_ended', message: 'Waiting messages were not sent. Their text is still in the chat; send them again if needed.' };
  try {
    await tell(chatId, notice, deps);
  } catch (error) {
    // telemetry-exempt: the notice falls back to the next start and the failure is logged below
    deps.noteNextStart(chatId, notice);
    appLog('core:dispatcher', 'warn', 'Could not show the ended Restart queue notice', { meta: { error: String(error) } });
  }
}

/**
 * Start the Dispatcher's controller conversation fresh. Its native session is
 * quarantined after confirmed exit, so a running controller starts a new
 * conversation at once and a sleeping one at its next wake.
 */
export async function startDispatcherWorkFresh(reason: StartFreshReason, given: Partial<Deps> = {}): Promise<'now' | 'next_start'> {
  const deps: Deps = { ...defaultDeps, ...given };
  const workId = deps.workAgentId();
  if (!workId) throw new Error('The Dispatcher is not set up yet.');
  return once(workId, () => startWorkFreshOnce(workId, reason, deps), reason !== 'user');
}

async function startWorkFreshOnce(workId: string, reason: StartFreshReason, deps: Deps): Promise<'now' | 'next_start'> {
  const dir = getDispatcherPath();
  const quarantine = async (nativeId: string | null | undefined) => {
    if (nativeId) await deps.quarantine(dir, workId, nativeId);
    else await deps.forgetSession(dir, workId);
  };
  await deps.verifyPolicy(dir, workId);
  return deps.holdDeliveries(workId, async () => {
    const sessionId = await deps.workSessionId(dir, workId);
    const running = deps.isRunning(workId);
    const loss = getDispatcherProcessLoss(workId);
    const allowConfirmedLoss = reason === 'process_lost' && loss?.confirmed === true;
    const allowStoppedInactive = reason === 'inactive' && !loss && !hasHeldDurableRestart(workId);
    if (reason !== 'user' && !running && !allowConfirmedLoss && !allowStoppedInactive) {
      throw new Error('The previous process could not confirm exit. Press Restart to continue; messages in progress may need sending again.');
    }
    deps.assertAuthorized?.();
    if (!running && getAgentRuntime(workId)?.kind !== 'chat' && !agentSystem.isAgentStarting?.(workId) && !hasHeldDurableRestart(workId) && !deps.recoverStoppedWork && !loss) {
      await quarantine(sessionId);
      deps.noteNextStart(workId, { level: reason === 'user' ? 'info' : 'warn', code: 'started_fresh', message: WORK_NOTICE[reason] });
      return 'next_start';
    }
    if (getAgentRuntime(workId)?.kind === 'pty') {
      await deps.prepareStart(dir, workId);
      const waiting = waitingRequests();
      await quarantine(sessionId);
      deps.assertAuthorized?.();
      await deps.clearContext(workId);
      endWaitingRequests('cancelled', waiting);
      agentRegistry.markConversationStart(workId);
      await deps.addNotice(workId, { level: 'info', code: 'started_fresh', message: WORK_NOTICE[reason] });
      return 'now';
    }
    await deps.prepareStart(dir, workId);
    const accounting = beginWorkRequestRecovery();
    let accountingCompleted = false;
    const complete = (result: ProcessRestartResult) => {
      if (accountingCompleted) return;
      accountingCompleted = true;
      const endedRequestIds = accounting.finish(result.restoredTaskIds, result.unknownTaskIds, result.provenUnsentTaskIds);
      deps.onRecovery?.({ ...result, endedRequestIds });
    };
    const quarantineIfAuthorized = async (nativeId: string | null | undefined) => {
      deps.assertAuthorized?.();
      await quarantine(nativeId);
    };
    try {
      deps.assertAuthorized?.();
      if (deps.restartWork) {
        const result = await deps.restartWork(workId);
        await quarantineIfAuthorized(sessionId);
        complete(result);
      } else {
        await restartDurableAgent({ agentId: workId, projectPath: dir, mode: 'fresh',
          automatic: reason !== 'user', assertAuthorized: deps.assertAuthorized,
          processLoss: loss, allowStopped: allowStoppedInactive, allowStalledPending: reason === 'stalled',
          afterQueueHeld: async queue => { holdQueuedRequestsForRecovery([...queue.restoredTaskIds, ...(queue.provenUnsentTaskIds ?? [])], queue.unknownTaskIds); await whenRequestsSaved(); },
          afterHoldExpired: result => recordHoldExpired(result.notSentTaskIds, deps),
          beforeStart: quarantineIfAuthorized, afterRestore: complete,
        });
      }
      agentRegistry.markConversationStart(workId);
      clearDispatcherProcessLoss(workId);
      await deps.addNotice(workId, { level: 'info', code: 'started_fresh', message: WORK_NOTICE[reason] });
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
export async function startDispatcherFresh(scope: StartFreshScope, given: Partial<Deps> = {}, reason: StartFreshReason = 'user'): Promise<StartFreshResult> {
  const deps: Deps = { ...defaultDeps, ...given };
  return once('dispatcher-restart', async () => {
    try { return await restartDispatcherOnce(scope, deps, reason); }
    catch (err) {
      if (isRestartDeclined(err)) throw err;
      const agentIds = [deps.workAgentId(), deps.chatAgentId()];
      if (!agentIds.some((id) => id && hasHeldDurableRestart(id))) throw err;
      const message = errorText(err);
      const waiting = agentIds.some(id => id && heldDurableRestartResult(id)?.restoredMessageIds.length);
      const wrapped = new Error(!waiting || message.includes('may be lost if you quit') ? message : `${message} Queued messages are held for up to 30 minutes and may be lost if you quit.`);
      if ((err as { dispatcherRestartNoticeRecorded?: boolean })?.dispatcherRestartNoticeRecorded) Object.assign(wrapped, { dispatcherRestartNoticeRecorded: true });
      throw wrapped;
    }
  }, reason !== 'user');
}

async function restartDispatcherOnce(scope: StartFreshScope, deps: Deps, reason: StartFreshReason): Promise<StartFreshResult> {
  deps.assertAuthorized?.();
  if (!deps.workAgentId()) throw new Error('The Dispatcher is not set up yet.');
  const chatId = deps.chatAgentId();
  for (const [id, dir] of [[deps.workAgentId(), getDispatcherPath()], [reason === 'user' ? chatId : null, getDispatcherChatPath()]] as const) {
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
  if (reason === 'user' && !terminalChat && chatId && (deps.isRunning(chatId) || getAgentRuntime(chatId)?.kind === 'chat' || agentSystem.isAgentStarting?.(chatId) || hasHeldDurableRestart(chatId) || getDispatcherProcessLoss(chatId))) {
    deps.assertAuthorized?.();
    try {
      const resumed = await (deps.restartChat ?? ((id) => restartChatProcess(id, deps)))(chatId);
      if (resumed) chatRecovery = resumed;
      chat = 'now';
      clearDispatcherProcessLoss(chatId);
    } catch (err) {
      // telemetry-exempt: kept in errors and rethrown after the chat is told the restart did not finish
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
  if (errors.length && !stopUnconfirmed && [deps.workAgentId(), chatId].some((id) => id && heldDurableRestartResult(id)?.restoredMessageIds.length)) updates.push('Queued messages are held for up to 30 minutes and may be lost if you quit.');
  if (chatId) await tell(chatId, { level: errors.length ? 'warn' : level, code: errors.length ? 'dispatcher_restart_needed' : 'dispatcher_work_started_fresh', message: updates.join(' ') }, deps);
  for (const id of unknowns) reportedUnknownMessages.add(id);
  while (reportedUnknownMessages.size > 2048) reportedUnknownMessages.delete(reportedUnknownMessages.values().next().value!);
  if (errors.length) {
    const workId = deps.workAgentId();
    if (workFailed && workId) holdDispatcherUntilRestart(workId);
    throw Object.assign(new Error(`${updates.join(' ')} ${errors.map(errorText).join(' ')}`), { dispatcherRestartNoticeRecorded: true });
  }
  if (reason === 'user') {
    await dispatcherRecoveryBudget.reset();
    const workId = deps.workAgentId();
    if (workId) releaseDispatcherAfterRestart(workId);
  }
  if (terminalChat) return { work, chatUnchanged: true };
  return scope === 'both' ? { work, chat } : { work };
}

async function restartChatProcess(agentId: string, deps: Deps): Promise<ProcessRestartResult> {
  return restartDurableAgent({ agentId, projectPath: getDispatcherChatPath(), mode: 'resume', assertAuthorized: deps.assertAuthorized, processLoss: getDispatcherProcessLoss(agentId), afterHoldExpired: result => recordHoldExpired(result.notSentTaskIds, deps) });
}
