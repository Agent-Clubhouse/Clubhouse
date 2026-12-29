import { LogRedactor } from '../../../../shared/log-redaction';
/**
 * Waking and sleeping another agent over MCP (#2577).
 *
 * - sleepAgent is the one sleep path of the group project sleep_agent and the
 *   Dispatcher's sleep_agent. sleep_helper keeps its own.
 * - wakeWiredAgent is the Dispatcher's wake_agent. It takes the target's own
 *   saved access, as every other wake does, and nothing from the caller:
 *   spawnAgent resolves the permission mode from the target's project and caps
 *   a helper at its orchestrator's ceiling.
 */

import { listDurable, peekDurableConfigs, getDurableConfig, updateDurableConfig } from '../../agent-config';
import { QUOTA_FAILOVER_REASON } from '../../../../shared/actions/types';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { pendingPoolModel, retireQueueInput, retryQueueRemoval, wakeClaims as waking } from '../../provider-move-wake';
import { agentRegistry } from '../../agent-registry';
import { currentRemoteCaller } from '../../annex-agent-calls';
import { prepareDirectRemoteWireInput } from '../../remote-turn-provenance';
import { getAgentRuntime, terminalProcessIdentity } from '../../agent-runtime';
import { isChatAgentBusy } from '../../agent-runtime/chat-busy';
import * as agentSystem from '../../agent-system';
import { listHelpersEverywhere } from '../../helper-index';
import { logFailure } from '../../log-failure';
import { appLog } from '../../log-service';
import * as projectStore from '../../project-store';
import { bindingManager } from '../binding-manager';
import type { McpToolResult } from '../types';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';
import { IPC } from '../../../../shared/ipc-channels';
import { deliverNow } from './helper-delivery';
import type { AgentRuntime, RoutedMessagePart, RuntimePendingSnapshot } from '../../../../shared/chat';
import {
  buildProviderMoveBootstrap,
  clearPreservedQueue,
  formatPreservedQueueChunk,
  readPreservedQueue,
  savePreservedQueue,
  type ProviderMoveBootstrapResult,
} from '../../provider-move-bootstrap';
import {
  clearMoveHandoff,
  readMoveHandoff,
  type ProviderMoveHandoff,
} from '../../provider-move-handoff';
import { errorText } from '../../../../shared/error-text';
import { compactResult, errorResult } from '../tool-result';

/** Where an agent's durable config lives: the config and the folder it is in. */
export interface DurableAgentLocation {
  agentConfig: Awaited<ReturnType<typeof listDurable>>[number];
  projectPath: string;
}

/** Find an agent's durable config across every project. */
export async function findDurableAgentConfig(targetAgentId: string): Promise<DurableAgentLocation | null> {
  const projects = await projectStore.list();
  for (const proj of projects) {
    const durables = await peekDurableConfigs(proj.path);
    const found = durables.find(d => d.id === targetAgentId);
    if (found) {
      const verified = await getDurableConfig(proj.path, found.id, { forLaunch: true });
      return verified ? { agentConfig: verified, projectPath: proj.path } : null;
    }
  }
  return null;
}

/** The same for one agent whose folder is known, such as a helper of the Dispatcher's, which is in no project. */
export async function durableAgentIn(projectPath: string, agentId: string): Promise<DurableAgentLocation | null> {
  const found = await getDurableConfig(projectPath, agentId, { forLaunch: true });
  return found && !isDisposedAgent(found) ? { agentConfig: found, projectPath } : null;
}

/** Live, or registered and still starting. */
function isAlive(agentId: string): boolean {
  return agentSystem.isAgentRunning(agentId) || !!agentRegistry.get(agentId);
}

/** The agent's running helpers, for the result. Reported, never waited on. */
async function runningHelpers(projectPath: string, agentId: string): Promise<Array<{ id: string; name: string }>> {
  try {
    const helpers = await listHelpersEverywhere(projectPath, agentId);
    return helpers
      .filter(({ config }) => agentSystem.isAgentRunning(config.id))
      .map(({ config }) => ({ id: config.id, name: config.name }));
  } catch (err) {
    // telemetry-exempt: logged; the sleep goes on, its result just lists no helpers.
    appLog('core:mcp', 'warn', 'sleep_agent: could not list helpers', { meta: { agentId, error: errorText(err) } });
    return [];
  }
}

interface TurnRefusal {
  reason: string;
  state?: string;
  note: string;
  pendingApprovals?: number;
  pendingApprovalIds?: string[];
  pendingQuestions?: number;
  pendingQuestionIds?: string[];
  queuedMessageCount?: number;
}

function pendingFields(pending: RuntimePendingSnapshot | undefined): Pick<TurnRefusal, 'pendingApprovals' | 'pendingApprovalIds' | 'pendingQuestions' | 'pendingQuestionIds' | 'queuedMessageCount'> {
  if (!pending) return {};
  return {
    ...(pending.pendingPermissionIds.length > 0 && {
      pendingApprovals: pending.pendingPermissionIds.length,
      pendingApprovalIds: pending.pendingPermissionIds,
    }),
    ...(pending.pendingQuestionIds.length > 0 && {
      pendingQuestions: pending.pendingQuestionIds.length,
      pendingQuestionIds: pending.pendingQuestionIds,
    }),
    ...(pending.queuedMessages.length > 0 && { queuedMessageCount: pending.queuedMessages.length }),
  };
}

/** Why this agent can't be stopped without force, or null when it is idle with no pending work. */
function turnRefusal(agentId: string, name: string): TurnRefusal | null {
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind !== 'chat') {
    return {
      reason: 'turn_state_unknown',
      note: `${name}'s turn state is unknown: agents in the Terminal view don't report it, so it may be mid-turn. ` +
        'To stop it anyway, call sleep_agent again with force: true.',
    };
  }
  const state = runtime.getState();
  const pending = runtime.getPendingSnapshot?.();
  const surface = pendingFields(pending);
  const hasApprovals = (pending?.pendingPermissionIds.length ?? 0) > 0 || state === 'waiting_permission';
  const hasQuestions = (pending?.pendingQuestionIds.length ?? 0) > 0 || state === 'waiting_input';
  const hasQueued = (pending?.queuedMessages.length ?? 0) > 0;
  const hasPendingWork = hasQueued || pending?.hasActiveTurn === true || runtime.hasPendingWork?.() === true;

  if (isChatAgentBusy(state)) {
    const waitingParts: string[] = [];
    if (hasApprovals) waitingParts.push('an in-flight human approval (only a human click answers an approval)');
    if (hasQuestions) waitingParts.push('an open question awaiting an answer');
    if (hasQueued) waitingParts.push(`${pending!.queuedMessages.length} queued message(s)`);
    const detail = waitingParts.length
      ? ` It has ${waitingParts.join(' and ')}. Wait for the human to answer or for pending work to finish, `
      : ' Wait for it to finish, ';
    return {
      reason: 'mid_turn',
      state,
      ...surface,
      note: `${name} is mid-turn (${state}).${detail}` +
        'or call sleep_agent again with force: true to stop it (queued messages will be preserved for the next wake, but in-flight approvals/questions and the active turn will be interrupted).',
    };
  }
  if (hasApprovals || hasQuestions) {
    return {
      reason: 'pending_approvals_or_questions',
      state,
      ...surface,
      note: `${name} has in-flight human approvals or open questions that have not been answered (only a human click answers an approval). Wait for them to resolve, or pass force: true to interrupt them.`,
    };
  }
  if (hasPendingWork) {
    return {
      reason: 'pending_work',
      state,
      ...surface,
      note: `${name} still has pending work${hasQueued ? ` (${pending!.queuedMessages.length} queued message(s))` : ''}. Wait for it to finish, or pass force: true to sleep now and preserve queued messages for the next wake.`,
    };
  }
  return null;
}

export interface SleepAgentRequest {
  callerId: string;
  targetId: string;
  targetName: string;
  force: boolean;
  /** Main-owned original call authority; also passed to the native final stop fence. */
  assertAuthorized?: () => void;
}

/**
 * Put an agent to sleep. Without `force`, refuses a chat agent mid-turn and
 * any agent in the CLI view, whose turn state is unknown. Returns once the process
 * has exited, and records the caller as who put it to sleep.
 */
export async function sleepAgent({ callerId, targetId, targetName, force, assertAuthorized }: SleepAgentRequest): Promise<McpToolResult> {
  const target = { agentId: targetId, agentName: targetName };

  try {
    assertAuthorized?.();
    if (!isAlive(targetId)) return compactResult({ ...target, status: 'already_sleeping' });
    const tracked = agentRegistry.get(targetId);
    const durable = tracked ? null : await findDurableAgentConfig(targetId);
    assertAuthorized?.();
    const projectPath = tracked?.projectPath || durable?.projectPath;
    if (!projectPath) {
      return errorResult(`Could not determine project path for agent ${targetId}.`);
    }

    const helpers = await runningHelpers(projectPath, targetId);
    assertAuthorized?.();
    const helperFields = helpers.length ? { runningHelpers: helpers } : {};

    // A sleep already under way (from here or the app) needs no force: it is waited on.
    let preservedQueuedCount = 0;
    let cancelledApprovals: string[] = [];
    let cancelledQuestions: string[] = [];
    if (agentSystem.isAgentStopping(targetId)) {
      await agentSystem.waitForAgentStopped(targetId);
    } else {
      const refusal = force ? null : turnRefusal(targetId, targetName);
      if (refusal) {
        appLog('core:mcp', 'info', 'sleep_agent: refused without force', {
          meta: {
            callerId, targetId, reason: refusal.reason,
            ...(refusal.pendingApprovals && { pendingApprovals: refusal.pendingApprovals }),
            ...(refusal.pendingQuestions && { pendingQuestions: refusal.pendingQuestions }),
            ...(refusal.queuedMessageCount && { queuedMessageCount: refusal.queuedMessageCount }),
          },
        });
        return compactResult({ ...target, status: 'refused', ...refusal, ...helperFields }, true);
      }
      // Freeze client-queue mutations across snapshot -> durable persist -> stop boundary
      // so queued work is neither lost nor double-replayed, and refuse to stop if persistence fails (#4765).
      const runtime = getAgentRuntime(targetId);
      const freeze = runtime?.kind === 'chat' ? runtime.freezeQueueForStop?.() : undefined;
      let stopCommitted = false;
      let killThrew = false;
      let wrotePreservedQueue = false;
      let savedQueueSig = '[]';
      const readPending = (): RuntimePendingSnapshot | undefined =>
        freeze ? freeze.snapshot() : (runtime?.kind === 'chat' ? runtime.getPendingSnapshot?.() : undefined);

      try {
        let pending = readPending();
        const MAX_SAVE_PASSES = 4;
        for (let pass = 0; pass < MAX_SAVE_PASSES; pass++) {
          if (!pending) break;
          cancelledApprovals = pending.pendingPermissionIds;
          cancelledQuestions = pending.pendingQuestionIds;
          const sig = JSON.stringify(pending.queuedMessages);
          if (pending.queuedMessages.length === 0) {
            if (wrotePreservedQueue) {
              await clearPreservedQueue(targetId);
              wrotePreservedQueue = false;
              preservedQueuedCount = 0;
            }
            savedQueueSig = '[]';
            break;
          }
          try {
            preservedQueuedCount = await savePreservedQueue(targetId, pending.queuedMessages);
            wrotePreservedQueue = preservedQueuedCount > 0;
            if (preservedQueuedCount === 0) {
              throw new Error('Queued messages could not be durably persisted.');
            }
          } catch (err) {
            // telemetry-exempt: log count/error without message text; refuse stop to keep live queue intact.
            logFailure('core:mcp', 'sleep_agent: could not persist queued messages before stop', err, { callerId, targetId, queuedCount: pending.queuedMessages.length }, 'error');
            return compactResult({
              ...target,
              status: 'refused',
              reason: 'queue_preservation_failed',
              queuedMessageCount: pending.queuedMessages.length,
              note: `Could not durably save ${pending.queuedMessages.length} queued message(s) before stopping (${errorText(err)}). Agent remains running with its live queue intact.`,
              ...helperFields,
            }, true);
          }
          savedQueueSig = sig;
          const after = readPending();
          const afterSig = JSON.stringify(after?.queuedMessages ?? []);
          if (afterSig === sig) break;
          pending = after;
          if (pass === MAX_SAVE_PASSES - 1) {
            if (wrotePreservedQueue) {
              await clearPreservedQueue(targetId);
              wrotePreservedQueue = false;
            }
            return compactResult({
              ...target,
              status: 'refused',
              reason: 'queue_changed_during_save',
              queuedMessageCount: after?.queuedMessages.length ?? 0,
              note: 'Queued messages continued changing while saving before stop. Agent remains running with its live queue intact; retry sleep_agent.',
              ...helperFields,
            }, true);
          }
        }
        // The caller's name becomes the target's sleep reason ("put to sleep by …").
        const by = bindingManager.getBindingsForAgent(callerId)[0]?.agentName;
        assertAuthorized?.();
        const needsQueueFence = wrotePreservedQueue || !!freeze;
        const beforeStop = (assertAuthorized || needsQueueFence) ? () => {
          assertAuthorized?.();
          const current = force ? null : turnRefusal(targetId, targetName);
          if (current) throw new Error(current.note);
          if (needsQueueFence) {
            const liveSig = JSON.stringify(readPending()?.queuedMessages ?? []);
            if (liveSig !== savedQueueSig) {
              throw new Error('Queued messages changed before stop could commit.');
            }
          }
        } : undefined;
        try {
          await agentSystem.killAgent(targetId, projectPath, tracked?.orchestrator || durable?.agentConfig.orchestrator, 'agent_tool', {
            ...(by && { by }),
            waitForExit: true,
            ...(beforeStop && { beforeStop }),
          });
        } catch (err) {
          killThrew = true;
          throw err;
        }
        stopCommitted = !agentSystem.isAgentRunning(targetId);
      } finally {
        if (!stopCommitted) {
          freeze?.release(false);
          if (killThrew && wrotePreservedQueue && agentSystem.isAgentRunning(targetId) && !agentSystem.isAgentStopping(targetId)) {
            await clearPreservedQueue(targetId);
          }
        } else {
          freeze?.release(true);
        }
      }
    }

    const pendingOutcomeFields = {
      ...(preservedQueuedCount > 0 && { preservedQueuedMessages: preservedQueuedCount }),
      ...(cancelledApprovals.length > 0 && {
        cancelledPendingApprovals: cancelledApprovals.length,
        cancelledPendingApprovalIds: cancelledApprovals,
      }),
      ...(cancelledQuestions.length > 0 && {
        cancelledPendingQuestions: cancelledQuestions.length,
        cancelledPendingQuestionIds: cancelledQuestions,
      }),
    };

    if (agentSystem.isAgentRunning(targetId)) {
      appLog('core:mcp', 'warn', 'sleep_agent: target has not exited', { meta: { callerId, targetId } });
      return compactResult({
        ...target, status: 'stopping', ...helperFields, ...pendingOutcomeFields,
        note: 'It was told to stop but has not exited yet. Check again before waking it.',
      });
    }
    broadcastToAllWindows(IPC.AGENT.AGENT_SLEEPING, targetId);
    appLog('core:mcp', 'info', 'sleep_agent: target put to sleep', {
      meta: {
        callerId, targetId, force,
        ...(preservedQueuedCount > 0 && { preservedQueuedMessages: preservedQueuedCount }),
        ...(cancelledApprovals.length > 0 && { cancelledPendingApprovals: cancelledApprovals.length }),
        ...(cancelledQuestions.length > 0 && { cancelledPendingQuestions: cancelledQuestions.length }),
      },
    });
    return compactResult({ ...target, status: 'sleeping', ...helperFields, ...pendingOutcomeFields });
  } catch (err) {
    // telemetry-exempt: the error reaches the caller as the tool result
    return errorResult(`Failed to sleep agent: ${errorText(err)}`);
  }
}

export interface WakeAgentRequest {
  /** Main-only group adapter capability; never selected by tool arguments. */
  groupWakeRegistration?: import('../../group-wake-registration').GroupWakeRegistrationFence;
  /** Explicit group-tool choice; omitted keeps the ordinary wire's resume behavior. */
  resume?: boolean;
  /** Main-only task correlation, generated/validated by the local handler. */
  taskId?: string;
  callerId: string;
  targetId: string;
  targetName: string;
  /** The first prompt, already tagged with who sent it. */
  mission?: string;
  /** Who sent it, for chat to show. */
  missionRouted?: RoutedMessagePart[];
  /**
   * Finds the target's config. Defaults to searching every project; the
   * Dispatcher, which is in no project, passes its own folder (#3037).
   */
  locate?: (targetId: string) => Promise<DurableAgentLocation | null>;
  /** Trusted call admission, rechecked after configuration I/O and before starting input. */
  admission?: (location?: DurableAgentLocation, context?: WakeAdmissionContext) => boolean;
  /** Main-owned current-policy check, including after asynchronous wake preparation. */
  authorize?: () => Promise<void>;
  /** Refusal wording for a caller whose admission is not a connection; defaults to the connection wording. */
  refusal?: { wake: string; input: string };
}

/**
 * Which admission check is running. A caller whose admission depends on the
 * target not running (#5115) asks `ownsRuntime`: the runtime this wake itself
 * created is not another start, while any other runtime still is.
 */
export interface WakeAdmissionContext {
  stage: 'wake' | 'create' | 'input';
  ownsRuntime(runtime: AgentRuntime | undefined): boolean;
}

/** Readiness only: an admitted wake or native launch must keep its retry lane. */
export function agentInputReadiness(agentId: string): 'sleeping' | 'starting' | 'stopping' | 'running' {
  if (agentSystem.isAgentStopping(agentId)) return 'stopping';
  if (waking.has(agentId) || agentSystem.isAgentStarting?.(agentId)) return 'starting';
  return isAlive(agentId) ? 'running' : 'sleeping';
}

/**
 * Wake an agent, resuming its last session when it has one. An agent that is
 * still stopping is waited on and then woken for real, so the mission goes to
 * a new session instead of the one that is exiting.
 */
export async function wakeWiredAgent({ taskId, callerId, targetId, targetName, mission, missionRouted, locate = findDurableAgentConfig, admission, authorize, resume: requestedResume, groupWakeRegistration, refusal }: WakeAgentRequest): Promise<McpToolResult> {
  const target = { agentId: targetId, agentName: targetName };
  const wakeRefusal = refusal?.wake ?? 'The connection was revoked before the agent could be woken.';
  const inputRefusal = refusal?.input ?? 'The connection was revoked before input.';
  // The runtime this wake created: the chat runtime handed to its creation
  // fence, or the terminal process that exists once its own spawn returned.
  let createdChat: AgentRuntime | undefined;
  let createdTerminal: string | undefined;
  const ownsRuntime = (runtime: AgentRuntime | undefined): boolean => !!runtime && (
    (createdChat !== undefined && runtime === createdChat)
    || (runtime.kind === 'pty' && createdTerminal !== undefined && terminalProcessIdentity(targetId) === createdTerminal));
  const admits = (stage: WakeAdmissionContext['stage'], location?: DurableAgentLocation): boolean =>
    !admission || admission(location, { stage, ownsRuntime });
  const undelivered = mission ? { messageDelivered: false } : {};
  const stillStopping = () => compactResult({
    ...target, status: 'stopping', ...undelivered,
    note: 'It is still shutting down. Call wake_agent again once get_status shows it sleeping.',
  });
  const stillStarting = () => compactResult({
    ...target, status: 'starting', ...undelivered,
    note: 'It is changing state. Check get_status, then use send_message once it is running.',
  });

  const revoked = () => errorResult(wakeRefusal);
  await authorize?.();
  if (!admits('wake')) return revoked();
  if (agentSystem.isAgentStopping(targetId) && !(await agentSystem.waitForAgentStopped(targetId))) return stillStopping();
  await authorize?.();
  if (!admits('wake')) return revoked();
  if (waking.has(targetId)) return stillStarting();
  if (agentSystem.isAgentRunning(targetId)) {
    // A sleep that began during the wait above.
    if (agentSystem.isAgentStopping(targetId)) return stillStopping();
    if (getAgentRuntime(targetId)?.kind === 'pty' && agentInputReadiness(targetId) !== 'running') return stillStarting();
    const delivery = mission ? admission
      ? await deliverNow(targetId, mission, missionRouted, taskId, () => { if (!admits('input')) throw new Error(inputRefusal); })
      : await deliverNow(targetId, mission, missionRouted, taskId) : undefined;
    if (delivery === 'stopping') return stillStopping();
    return compactResult({ ...target, status: 'already_running', ...(mission && { messageDelivered: delivery === 'delivered' }) });
  }
  if (isAlive(targetId) || agentSystem.isAgentStarting?.(targetId)) return stillStarting();

  // Claimed before anything is awaited.
  waking.add(targetId);
  let announced = false;
  let effectiveMission = mission;
  let initialDeliveredIds: string[] = [];
  let unknownChunkIds: string[] = [];
  try {
    // Read after any wait above: the exit just saved the session id this wake resumes.
    const durable = await locate(targetId);
    if (!durable) {
      return errorResult(`Could not find durable config for agent ${targetId}.`);
    }
    await authorize?.();
    if (!admits('wake', durable)) return revoked();
    const { agentConfig, projectPath } = durable;
    const isPendingAutoFailover = agentConfig.providerMove?.bootstrapPending === true
      && agentConfig.providerMove.reason.startsWith('auto_failover:');
    // The saved session belongs to the provider a quota Action moved it off, so even an explicit resume starts fresh.
    const isPendingQuotaMove = agentConfig.providerMove?.bootstrapPending === true
      && agentConfig.providerMove.reason === QUOTA_FAILOVER_REASON
      && agentConfig.providerMove.targetProvider === agentConfig.orchestrator;
    const resume = isPendingQuotaMove || (isPendingAutoFailover && requestedResume === undefined)
      ? false
      : (requestedResume ?? !!agentConfig.lastSessionId);
    const hasResumableSession = resume && !!agentConfig.lastSessionId;
    const pendingMove = !hasResumableSession
      && agentConfig.providerMove?.bootstrapPending
      && (agentConfig.providerMove.targetProvider === agentConfig.orchestrator || isPendingAutoFailover)
      ? agentConfig.providerMove
      : undefined;
    await retryQueueRemoval(targetId);
    const preservedQueued = await readPreservedQueue(targetId, { strict: true });
    let bootstrap: ProviderMoveBootstrapResult | undefined;
    let moveHandoff: ProviderMoveHandoff | null = null;
    let effectiveMissionRouted = missionRouted;
    if (pendingMove) {
      if (pendingMove.handoffId) {
        const loaded = await readMoveHandoff(targetId);
        if (loaded && loaded.handoffId === pendingMove.handoffId) {
          moveHandoff = loaded;
        }
        bootstrap = await buildProviderMoveBootstrap(targetId, pendingMove, preservedQueued, { moveHandoff });
      } else {
        bootstrap = await buildProviderMoveBootstrap(targetId, pendingMove, preservedQueued);
      }
      initialDeliveredIds = bootstrap.deliveredQueuedIds
        ?? (bootstrap.preservedQueuedCount > 0
          ? preservedQueued.slice(0, bootstrap.preservedQueuedCount).map((m) => m.messageId)
          : []);
      effectiveMission = mission ? `${bootstrap.text}\n\n---\n\n${mission}` : bootstrap.text;
      if (!effectiveMissionRouted) effectiveMissionRouted = [{ fromClubhouse: true, text: bootstrap.routedSummary }];
    } else if (preservedQueued.length > 0) {
      const chunk = formatPreservedQueueChunk(preservedQueued);
      initialDeliveredIds = chunk.deliveredIds;
      effectiveMission = mission ? `${chunk.text}\n\n---\n\n${mission}` : chunk.text;
      if (!effectiveMissionRouted) {
        effectiveMissionRouted = [{ fromClubhouse: true, text: `Delivering ${chunk.deliveredIds.length} preserved queued message(s) from before sleep.` }];
      }
    }
    announced = true;
    broadcastToAllWindows(IPC.AGENT.AGENT_WAKING, targetId);
    let outcome: agentSystem.SpawnOutcome | undefined;
    const remoteTurn = currentRemoteCaller() && effectiveMission ? prepareDirectRemoteWireInput(targetId, 'prompt') : undefined;
    try {
      await agentSystem.spawnAgent({
        ...(groupWakeRegistration && { groupWakeRegistration }),
        agentId: targetId,
        projectPath,
        cwd: agentConfig.worktreePath || projectPath,
        kind: 'durable',
        model: hasResumableSession ? agentConfig.model : pendingPoolModel(agentConfig) ?? agentConfig.model,
        mission: effectiveMission,
        missionRouted: effectiveMissionRouted,
        causalTaskId: taskId,
        orchestrator: agentConfig.orchestrator,
        freeAgentMode: agentConfig.freeAgentMode,
        resume,
        sessionId: resume ? agentConfig.lastSessionId : undefined,
        // Every caller is an agent, an Action, a group or a handoff.
        unattended: true,
        ...((pendingMove || isPendingAutoFailover || initialDeliveredIds.length > 0) && { providerMoveBootstrapHandled: true }),
        onOutcome: (o) => { outcome = o; },
        ...(admission && { beforeCreate: (runtime?: AgentRuntime) => {
          if (!admits('create', durable)) throw new Error(wakeRefusal);
          // Owned only once creation was admitted; a terminal is created after this fence.
          if (runtime) createdChat = runtime;
        }, ...(effectiveMission && { beforeInput: () => {
          if (!admits('input', durable)) throw new Error(inputRefusal);
        } }) }),
      });
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'chat_input_outcome_unknown') remoteTurn?.accepted('woke');
      else remoteTurn?.notSubmitted();
      throw err;
    }
    // A terminal's first input is pasted before its process exists; later chunks go to the process this spawn left.
    if (admission && !createdChat && getAgentRuntime(targetId)?.kind === 'pty') createdTerminal = terminalProcessIdentity(targetId);
    // Returned without a running agent (#4619 review): say so, never "running".
    if (outcome?.runtime === 'not_started' || (!outcome && !isAlive(targetId))) {
      remoteTurn?.notSubmitted();
      const failed = outcome?.notStarted === 'start_failed';
      appLog('core:mcp', 'warn', 'wake_agent: target did not start', { meta: { callerId, targetId, projectPath, notStarted: outcome?.notStarted ?? 'unknown' } });
      return compactResult({
        ...target, status: failed ? 'start_failed' : 'not_started', ...undelivered,
        ...(failed && outcome?.failure && { reason: outcome.failure }),
        note: failed
          ? 'It did not start. The reason is shown on the agent, where the person can retry or open the terminal.'
          : outcome?.notStarted === 'cancelled'
            ? 'The start was cancelled: it was stopped, or another start replaced it. Check get_status before waking it again.'
            : 'It is not running after the start: it may have exited at once. Check get_status for why.',
      }, failed);
    }
    remoteTurn?.accepted('woke');
    // Stop before a later chunk if this one could not be retired. Report the
    // accepted input as delivered and leave its unsent tail on disk.
    const retire = async (ids: readonly string[]): Promise<boolean> => {
      try {
        await retireQueueInput(targetId, ids, 'confirmed');
        return true;
      } catch (err) {
        // telemetry-exempt: the input was accepted. Stop here and report the remaining count.
        logFailure('core:mcp', 'wake_agent: could not retire delivered queue input', err, { callerId, targetId });
        return false;
      }
    };
    const initialRetired = await retire(initialDeliveredIds);
    if (moveHandoff) {
      try {
        await clearMoveHandoff(targetId, moveHandoff.handoffId);
      } catch (err) {
        // telemetry-exempt: wake already succeeded; log metadata only.
        logFailure('core:mcp', 'wake_agent: could not clear move handoff', err, { callerId, targetId, handoffId: moveHandoff.handoffId });
      }
    }
    let deliveredQueuedCount = 0;
    let remainingQueuedCount = preservedQueued.length;
    if (preservedQueued.length > 0 && initialDeliveredIds.length > 0) {
      const deliveredSet = new Set(initialDeliveredIds);
      deliveredQueuedCount = initialDeliveredIds.length;
      let remaining = preservedQueued.filter((m) => !deliveredSet.has(m.messageId));
      remainingQueuedCount = remaining.length;

      const beforeChunkInput = admission ? () => {
        if (!admits('input', durable)) throw new Error(inputRefusal);
      } : undefined;

      while (initialRetired && remaining.length > 0) {
        const nextChunk = formatPreservedQueueChunk(remaining);
        if (!nextChunk.deliveredIds.length) break;
        let status: Awaited<ReturnType<typeof deliverNow>> = 'not_running';
        try {
          status = await deliverNow(
            targetId,
            nextChunk.text,
            [{ fromClubhouse: true, text: `Delivering ${nextChunk.deliveredIds.length} additional preserved queued message(s).` }],
            taskId,
            beforeChunkInput,
          );
        } catch (error) {
          if ((error as { code?: unknown })?.code === 'chat_input_outcome_unknown') { unknownChunkIds = nextChunk.deliveredIds; throw error; }
          // telemetry-exempt: stop chunk loop cleanly; undelivered messages remain durably on disk.
          break;
        }
        if (status !== 'delivered') break;
        const retired = await retire(nextChunk.deliveredIds);
        for (const id of nextChunk.deliveredIds) deliveredSet.add(id);
        deliveredQueuedCount += nextChunk.deliveredIds.length;
        remaining = remaining.filter((m) => !deliveredSet.has(m.messageId));
        remainingQueuedCount = remaining.length;
        if (!retired) break;
      }
    }
    // Clear one-shot bootstrap flag, consumed move handoff, and preserved queue only after the target actually started.
    const moveToClear = pendingMove ?? (isPendingAutoFailover ? agentConfig.providerMove : undefined);
    if (moveToClear && !(isPendingAutoFailover && remainingQueuedCount > 0)) {
      try {
        await updateDurableConfig(projectPath, targetId, {
          providerMove: { ...moveToClear, bootstrapPending: false },
        });
      } catch (err) {
        // telemetry-exempt: wake already succeeded; log metadata only.
        logFailure('core:mcp', 'wake_agent: could not clear providerMove.bootstrapPending', err, { callerId, targetId });
      }
    }
    // What actually happened, not what was asked (#4619): a saved session the
    // runtime couldn't resume starts a new one, and a chat agent can land in the terminal.
    const resumed = outcome ? outcome.resumed : resume;
    appLog('core:mcp', 'info', 'wake_agent: target woken', {
      meta: {
        callerId, targetId, projectPath, resume, resumed,
        runtime: outcome?.runtime ?? null,
        freshReason: outcome?.freshReason ?? null,
        terminalFallback: !!outcome?.terminalFallback,
        ...(bootstrap && {
          bootstrapDelivered: true,
          bootstrapItems: bootstrap.itemCount,
          bootstrapPreservedQueued: deliveredQueuedCount,
          ...(remainingQueuedCount > 0 && { bootstrapPreservedQueuedRemaining: remainingQueuedCount }),
          bootstrapTruncated: bootstrap.truncated || remainingQueuedCount > 0,
          ...(moveHandoff && { bootstrapHandoffDelivered: true, bootstrapHandoffId: moveHandoff.handoffId }),
        }),
        ...(!bootstrap && deliveredQueuedCount > 0 && {
          preservedQueuedDelivered: deliveredQueuedCount,
          ...(remainingQueuedCount > 0 && { preservedQueuedRemaining: remainingQueuedCount }),
        }),
      },
    });
    return compactResult({
      ...target, status: 'running', resumed,
      ...(outcome && { runtime: outcome.runtime }),
      ...(resume && !resumed && { notResumedReason: outcome?.freshReason ?? 'not_honored', note: 'The saved session could not be resumed here, so a new session started.' }),
      ...(outcome?.terminalFallback && { terminalFallback: outcome.terminalFallback }),
      ...(mission && { messageDelivered: true }),
      ...(bootstrap && {
        bootstrapDelivered: true,
        bootstrap: {
          previousProvider: pendingMove!.previousProvider,
          targetProvider: pendingMove!.targetProvider,
          reason: pendingMove!.reason,
          transcriptSessionId: bootstrap.sessionId,
          itemCount: bootstrap.itemCount,
          preservedQueuedCount: deliveredQueuedCount,
          ...(remainingQueuedCount > 0 && { preservedQueuedRemaining: remainingQueuedCount }),
          ...(moveHandoff && { handoffDelivered: true, handoffId: moveHandoff.handoffId }),
          truncated: bootstrap.truncated || remainingQueuedCount > 0,
        },
      }),
      ...(!bootstrap && deliveredQueuedCount > 0 && { preservedQueuedDelivered: deliveredQueuedCount }),
      ...(!bootstrap && remainingQueuedCount > 0 && { preservedQueuedRemaining: remainingQueuedCount }),
    });
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'chat_input_outcome_unknown') {
      // The waking gate stays closed until this saved removal finishes. Quit
      // waits for the same write, so a later wake cannot replay this chunk.
      const ids = unknownChunkIds.length ? unknownChunkIds : initialDeliveredIds;
      await retireQueueInput(targetId, ids, 'unknown');
      throw err;
    }
    // telemetry-exempt: logged, and the error reaches the caller as the tool result
    const reason = errorText(err);
    if (announced) broadcastToAllWindows(IPC.AGENT.AGENT_WAKE_FAILED, targetId, reason);
    appLog('core:mcp', 'warn', 'wake_agent: could not wake target', { meta: { callerId, targetId, error: new LogRedactor([], [mission ?? '', effectiveMission ?? '']).text(reason) } });
    return errorResult(`Failed to wake agent: ${reason}`);
  } finally {
    waking.delete(targetId);
  }
}
