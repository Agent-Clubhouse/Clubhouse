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

import { listDurable, peekDurableConfigs, getDurableConfig } from '../../agent-config';
import { agentRegistry } from '../../agent-registry';
import { getAgentRuntime } from '../../agent-runtime';
import { BUSY_STATES } from '../../agent-runtime/checkpoint-tracker';
import * as agentSystem from '../../agent-system';
import { listHelpersEverywhere } from '../../helper-index';
import { appLog } from '../../log-service';
import * as projectStore from '../../project-store';
import { bindingManager } from '../binding-manager';
import type { McpToolResult } from '../types';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';
import { IPC } from '../../../../shared/ipc-channels';
import { deliverNow } from './helper-delivery';
import type { RoutedMessagePart } from '../../../../shared/chat';

function jsonResult(value: unknown, isError = false): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError && { isError }) };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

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

/** Why this agent can't be stopped without force, or null when it is idle. */
function turnRefusal(agentId: string, name: string): { reason: string; state?: string; note: string } | null {
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind !== 'chat') {
    return {
      reason: 'turn_state_unknown',
      note: `${name}'s turn state is unknown: agents in the Terminal view don't report it, so it may be mid-turn. ` +
        'To stop it anyway, call sleep_agent again with force: true.',
    };
  }
  const state = runtime.getState();
  if (!BUSY_STATES.has(state)) return null;
  return {
    reason: 'mid_turn',
    state,
    note: `${name} is mid-turn (${state}). Wait for it to finish, ` +
      'or call sleep_agent again with force: true to stop it and lose the turn in progress.',
  };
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
    if (!isAlive(targetId)) return jsonResult({ ...target, status: 'already_sleeping' });
    const tracked = agentRegistry.get(targetId);
    const durable = tracked ? null : await findDurableAgentConfig(targetId);
    assertAuthorized?.();
    const projectPath = tracked?.projectPath || durable?.projectPath;
    if (!projectPath) {
      return { content: [{ type: 'text', text: `Could not determine project path for agent ${targetId}.` }], isError: true };
    }

    const helpers = await runningHelpers(projectPath, targetId);
    assertAuthorized?.();
    const helperFields = helpers.length ? { runningHelpers: helpers } : {};

    // A sleep already under way (from here or the app) needs no force: it is waited on.
    if (agentSystem.isAgentStopping(targetId)) {
      await agentSystem.waitForAgentStopped(targetId);
    } else {
      const refusal = force ? null : turnRefusal(targetId, targetName);
      if (refusal) {
        appLog('core:mcp', 'info', 'sleep_agent: refused without force', { meta: { callerId, targetId, reason: refusal.reason } });
        return jsonResult({ ...target, status: 'refused', ...refusal, ...helperFields }, true);
      }
      // The caller's name becomes the target's sleep reason ("put to sleep by …").
      const by = bindingManager.getBindingsForAgent(callerId)[0]?.agentName;
      assertAuthorized?.();
      const beforeStop = assertAuthorized ? () => {
        assertAuthorized();
        const current = force ? null : turnRefusal(targetId, targetName);
        if (current) throw new Error(current.note);
      } : undefined;
      await agentSystem.killAgent(targetId, projectPath, tracked?.orchestrator || durable?.agentConfig.orchestrator, 'agent_tool', {
        ...(by && { by }),
        waitForExit: true,
        ...(beforeStop && { beforeStop }),
      });
    }

    if (agentSystem.isAgentRunning(targetId)) {
      appLog('core:mcp', 'warn', 'sleep_agent: target has not exited', { meta: { callerId, targetId } });
      return jsonResult({
        ...target, status: 'stopping', ...helperFields,
        note: 'It was told to stop but has not exited yet. Check again before waking it.',
      });
    }
    broadcastToAllWindows(IPC.AGENT.AGENT_SLEEPING, targetId);
    appLog('core:mcp', 'info', 'sleep_agent: target put to sleep', { meta: { callerId, targetId, force } });
    return jsonResult({ ...target, status: 'sleeping', ...helperFields });
  } catch (err) {
    // telemetry-exempt: the error reaches the caller as the tool result
    return { content: [{ type: 'text', text: `Failed to sleep agent: ${errorText(err)}` }], isError: true };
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
  admission?: (location?: DurableAgentLocation) => boolean;
  /** Main-owned current-policy check, including after asynchronous wake preparation. */
  authorize?: () => Promise<void>;
}

/** Wakes in progress here: a parallel wake must not spawn the agent too. */
const waking = new Set<string>();

/** Readiness only: an admitted wake or native launch must keep its retry lane. */
export function agentInputReadiness(agentId: string): 'sleeping' | 'starting' | 'stopping' | 'running' {
  if (agentSystem.isAgentStopping(agentId)) return 'stopping';
  if (waking.has(agentId) || agentSystem.isAgentStarting(agentId)) return 'starting';
  return isAlive(agentId) ? 'running' : 'sleeping';
}

/**
 * Wake an agent, resuming its last session when it has one. An agent that is
 * still stopping is waited on and then woken for real, so the mission goes to
 * a new session instead of the one that is exiting.
 */
export async function wakeWiredAgent({ taskId, callerId, targetId, targetName, mission, missionRouted, locate = findDurableAgentConfig, admission, authorize, resume: requestedResume, groupWakeRegistration }: WakeAgentRequest): Promise<McpToolResult> {
  const target = { agentId: targetId, agentName: targetName };
  const undelivered = mission ? { messageDelivered: false } : {};
  const stillStopping = () => jsonResult({
    ...target, status: 'stopping', ...undelivered,
    note: 'It is still shutting down. Call wake_agent again once get_status shows it sleeping.',
  });
  const stillStarting = () => jsonResult({
    ...target, status: 'starting', ...undelivered,
    note: 'It is changing state. Check get_status, then use send_message once it is running.',
  });

  const revoked = () => ({ content: [{ type: 'text' as const, text: 'The connection was revoked before the agent could be woken.' }], isError: true });
  await authorize?.();
  if (admission && !admission()) return revoked();
  if (agentSystem.isAgentStopping(targetId) && !(await agentSystem.waitForAgentStopped(targetId))) return stillStopping();
  await authorize?.();
  if (admission && !admission()) return revoked();
  if (waking.has(targetId)) return stillStarting();
  if (agentSystem.isAgentRunning(targetId)) {
    // A sleep that began during the wait above.
    if (agentSystem.isAgentStopping(targetId)) return stillStopping();
    const delivery = mission ? admission
      ? await deliverNow(targetId, mission, missionRouted, taskId, () => { if (!admission()) throw new Error('The connection was revoked before input.'); })
      : await deliverNow(targetId, mission, missionRouted, taskId) : undefined;
    if (delivery === 'stopping') return stillStopping();
    return jsonResult({ ...target, status: 'already_running', ...(mission && { messageDelivered: delivery === 'delivered' }) });
  }
  if (isAlive(targetId)) return stillStarting();

  // Claimed before anything is awaited.
  waking.add(targetId);
  let announced = false;
  try {
    // Read after any wait above: the exit just saved the session id this wake resumes.
    const durable = await locate(targetId);
    if (!durable) {
      return { content: [{ type: 'text', text: `Could not find durable config for agent ${targetId}.` }], isError: true };
    }
    await authorize?.();
    if (admission && !admission(durable)) return revoked();
    const { agentConfig, projectPath } = durable;
    const resume = requestedResume ?? !!agentConfig.lastSessionId;
    announced = true;
    broadcastToAllWindows(IPC.AGENT.AGENT_WAKING, targetId);
    let outcome: agentSystem.SpawnOutcome | undefined;
    await agentSystem.spawnAgent({
      ...(groupWakeRegistration && { groupWakeRegistration }),
      agentId: targetId,
      projectPath,
      cwd: agentConfig.worktreePath || projectPath,
      kind: 'durable',
      model: agentConfig.model,
      mission,
      missionRouted,
      causalTaskId: taskId,
      orchestrator: agentConfig.orchestrator,
      freeAgentMode: agentConfig.freeAgentMode,
      resume,
      sessionId: resume ? agentConfig.lastSessionId : undefined,
      onOutcome: (o) => { outcome = o; },
      ...(admission && { beforeCreate: () => {
        if (!admission(durable)) throw new Error('The connection was revoked before the agent could be woken.');
      }, ...(mission && { beforeInput: () => {
        if (!admission(durable)) throw new Error('The connection was revoked before input.');
      } }) }),
    });
    // Returned without a running agent (#4619 review): say so, never "running".
    if (outcome?.runtime === 'not_started' || (!outcome && !isAlive(targetId))) {
      const failed = outcome?.notStarted === 'start_failed';
      appLog('core:mcp', 'warn', 'wake_agent: target did not start', { meta: { callerId, targetId, projectPath, notStarted: outcome?.notStarted ?? 'unknown' } });
      return jsonResult({
        ...target, status: failed ? 'start_failed' : 'not_started', ...undelivered,
        ...(failed && outcome?.failure && { reason: outcome.failure }),
        note: failed
          ? 'It did not start. The reason is shown on the agent, where the person can retry or open the terminal.'
          : outcome?.notStarted === 'cancelled'
            ? 'The start was cancelled: it was stopped, or another start replaced it. Check get_status before waking it again.'
            : 'It is not running after the start: it may have exited at once. Check get_status for why.',
      }, failed);
    }
    // What actually happened, not what was asked (#4619): a saved session the
    // runtime couldn't resume starts a new one, and a chat agent can land in the terminal.
    const resumed = outcome ? outcome.resumed : resume;
    appLog('core:mcp', 'info', 'wake_agent: target woken', { meta: { callerId, targetId, projectPath, resume, resumed, runtime: outcome?.runtime ?? null, freshReason: outcome?.freshReason ?? null, terminalFallback: !!outcome?.terminalFallback } });
    return jsonResult({
      ...target, status: 'running', resumed,
      ...(outcome && { runtime: outcome.runtime }),
      ...(resume && !resumed && { notResumedReason: outcome?.freshReason ?? 'not_honored', note: 'The saved session could not be resumed here, so a new session started.' }),
      ...(outcome?.terminalFallback && { terminalFallback: outcome.terminalFallback }),
      ...(mission && { messageDelivered: true }),
    });
  } catch (err) {
    // telemetry-exempt: logged, and the error reaches the caller as the tool result
    const reason = errorText(err);
    if (announced) broadcastToAllWindows(IPC.AGENT.AGENT_WAKE_FAILED, targetId, reason);
    appLog('core:mcp', 'warn', 'wake_agent: could not wake target', { meta: { callerId, targetId, error: new LogRedactor([], [mission ?? '']).text(reason) } });
    return { content: [{ type: 'text', text: `Failed to wake agent: ${reason}` }], isError: true };
  } finally {
    waking.delete(targetId);
  }
}
