/**
 * Clear chat (#3043): the Dispatcher's conversation starts over. One long
 * conversation is the rule, compacted by the CLI as it grows; clearing is the
 * person's choice.
 *
 * Only the conversation goes. Memory, the Dispatcher's work, its agents,
 * connections and Actions, and news held for the next check-in all stay. A
 * running chat starts a new conversation at once, with its instructions and
 * memory index written fresh; a sleeping one starts fresh at its next wake.
 *
 * Start fresh (#3240) does the same for the Dispatcher's controller conversation,
 * or for both. The controller conversation's native session is quarantined, so no
 * wake resumes it and no late session end makes it the resume id again.
 * Clubhouse starts the controller fresh on its own when its conversation fails
 * every turn (dispatcher-work-health).
 *
 * A running agent whose saved provider changed (#3191 picks, or Runs on) is
 * still on the old CLI, which can't take the new one over. Clearing it there
 * would leave it on the old provider, so both stop it instead and its next
 * start is on the saved provider, with a new conversation. The controller
 * starts again idle at once; the chat starts at its next message. Memory,
 * requests' records and identity stay, as for any clear.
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
import { beginWorkRequestRecovery } from './dispatcher-requests';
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

function once<T>(agentId: string, run: () => Promise<T>): Promise<T> {
  const under = restarting.get(agentId);
  if (under) return under as Promise<T>;
  const next = run().finally(() => { if (restarting.get(agentId) === next) restarting.delete(agentId); });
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
  if ((deps.isRunning ?? agentSystem.isAgentRunning)(chatId)) {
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

/** Why the controller conversation starts fresh: the person asked, or it failed every turn. */
export type StartFreshReason = 'user' | 'repeated_failures';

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
  unknownTaskIds: string[];
  withdrawnApprovalCount: number;
}

const WORK_NOTICE: Record<StartFreshReason, string> = {
  user: 'Started fresh. The previous controller session ended and is not resumed again.',
  repeated_failures: 'Started fresh. The previous controller session failed every turn, so Clubhouse stopped resuming it.',
};

const CHAT_NOTICE: Record<StartFreshReason, string> = {
  user: 'Dispatcher restarted. Your chat and its context are kept.',
  repeated_failures: 'Dispatcher kept failing at its work, so it restarted. '
    + 'Your chat and its context are kept.',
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

/**
 * Start the Dispatcher's controller conversation fresh. Its native session is
 * quarantined first, so the old one can't come back; a running controller
 * then starts a new conversation at once, a sleeping one at its next wake.
 */
export async function startDispatcherWorkFresh(reason: StartFreshReason, deps: StartFreshDeps = {}): Promise<'now' | 'next_start'> {
  const workId = (deps.workAgentId ?? getDispatcherAgentId)();
  if (!workId) throw new Error('The Dispatcher is not set up yet.');
  return once(workId, () => startWorkFreshOnce(workId, reason, deps));
}

async function startWorkFreshOnce(workId: string, reason: StartFreshReason, deps: StartFreshDeps): Promise<'now' | 'next_start'> {
  const dir = getDispatcherPath();
  await (deps.verifyPolicy ?? ((d, id) => agentConfig.getDurableConfig(d, id, { forLaunch: true })))(dir, workId);
  return (deps.holdDeliveries ?? holdControllerDeliveries)(workId, async () => {
    const sessionId = await (deps.workSessionId ?? currentWorkSession)(dir, workId);
    deps.assertAuthorized?.();
    if (!(deps.isRunning ?? agentSystem.isAgentRunning)(workId)) {
      if (sessionId) await (deps.quarantine ?? agentConfig.quarantineSession)(dir, workId, sessionId);
      else await (deps.forgetSession ?? ((d, id) => agentConfig.updateSessionId(d, id, null)))(dir, workId);
      (deps.noteNextStart ?? noteNextStartNotice)(workId, { level: 'info', code: 'started_fresh', message: WORK_NOTICE[reason] });
      return 'next_start';
    }
    // A process replacement reuses its driver. Do not stop a different provider
    // via the destructive sleep path: that cannot retain private queue custody.
    if (await staleProvider(dir, workId, deps)) throw new Error('The saved CLI changed. Finish applying that change before restarting; queued messages are still kept.');
    await (deps.prepareStart ?? prepareDispatcherSessionStart)(dir, workId);
    const runtime = getAgentRuntime(workId);
    const accounting = beginWorkRequestRecovery();
    try {
      deps.assertAuthorized?.();
      const result = await (deps.restartWork ?? (async () => {
        if (!runtime?.restartProcess) throw new Error('The Dispatcher cannot restart safely right now. Queued messages are still kept.');
        return runtime.restartProcess({ mode: 'fresh', automatic: reason !== 'user', holdAfterRestart: true, assertAuthorized: deps.assertAuthorized });
      }))(workId);
      const endedRequestIds = accounting.finish(result.restoredTaskIds, result.unknownTaskIds);
      deps.onRecovery?.({ ...result, endedRequestIds });
      // Only a successful replacement quarantines the old conversation. A failed
      // close leaves its saved session, requests and queue under the runtime's custody.
      if (sessionId) await (deps.quarantine ?? agentConfig.quarantineSession)(dir, workId, sessionId);
      agentRegistry.markConversationStart(workId);
      await (deps.addNotice ?? addRunningNotice)(workId, { level: 'info', code: 'started_fresh', message: WORK_NOTICE[reason] });
      runtime?.setRecoveryHold?.(false);
      return 'now';
    } catch (err) {
      accounting.abort();
      throw err;
    }
  });
}

/**
 * Start fresh from the Dispatcher's menu: its controller conversation, or both of
 * its conversations. Only conversations go; memory, agents, connections,
 * Actions and settings stay. The visible chat says what happened.
 */
export async function startDispatcherFresh(scope: StartFreshScope, deps: StartFreshDeps = {}, reason: StartFreshReason = 'user'): Promise<StartFreshResult> {
  return once('dispatcher-restart', () => restartDispatcherOnce(scope, deps, reason));
}

async function restartDispatcherOnce(scope: StartFreshScope, deps: StartFreshDeps, reason: StartFreshReason): Promise<StartFreshResult> {
  deps.assertAuthorized?.();
  const chatId = (deps.chatAgentId ?? getDispatcherChatAgentId)();
  let recovery: (ProcessRestartResult & { endedRequestIds: string[] }) | undefined;
  const work = await startDispatcherWorkFresh(reason, { ...deps, onRecovery: (result) => { recovery = result; deps.onRecovery?.(result); } });
  const level = reason === 'user' ? 'info' : 'warn';
  // Both old wire scopes remain accepted. Restart always keeps the chat; starting a
  // new chat is a separate action. Automatic work recovery never interrupts it.
  let chat: 'now' | 'next_start' = 'next_start';
  let chatRecovery: ProcessRestartResult | void = undefined;
  if (reason === 'user' && chatId && (deps.isRunning ?? agentSystem.isAgentRunning)(chatId)) {
    deps.assertAuthorized?.();
    chatRecovery = await (deps.restartChat ?? ((id) => restartChatProcess(id, deps.assertAuthorized)))(chatId);
    chat = 'now';
  }
  const updates = [CHAT_NOTICE[reason]];
  if (recovery?.restoredMessageIds.length) updates.push('Queued messages are continuing in order.');
  if (recovery && (recovery.unknownMessageIds.length || recovery.endedRequestIds.length) || chatRecovery?.unknownMessageIds.length) updates.push('Work already sent has an unknown outcome and was not repeated; check what happened before trying again.');
  if (recovery?.withdrawnApprovalCount || chatRecovery?.withdrawnApprovalCount) updates.push('Pending approvals and questions were withdrawn. Actions awaiting approval did not run.');
  if (chatId) await tell(chatId, { level, code: 'dispatcher_work_started_fresh', message: updates.join(' ') }, deps);
  return scope === 'both' ? { work, chat } : { work };
}

async function restartChatProcess(agentId: string, assertAuthorized?: () => void): Promise<ProcessRestartResult> {
  const runtime = getAgentRuntime(agentId);
  if (!runtime?.restartProcess) throw new Error('The conversation cannot be restarted right now. Your saved chat is still kept.');
  return runtime.restartProcess({ mode: 'resume', assertAuthorized });
}
