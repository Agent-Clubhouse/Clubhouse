/**
 * Puts a check's message in front of its own agent, waking it when it is
 * asleep. It goes in as Clubhouse's own message (`system`), never as the
 * person's, and never while the agent waits on a permission or a question, its
 * own or a helper's: the check comes back later instead. Nothing here reads or
 * calls an approval, a grant or an answer.
 */
import { isAgentRunning } from '../agent-system';
import { getAgentRuntime } from '../agent-runtime';
import { isAgentStoppingError } from '../agent-runtime/agent-stopping';
import { listPendingForAgent } from '../annex-permission-queue';
import { isHookWaiting } from '../app-event-bus';
import { peekKnownAgentName } from '../app-event-sources';
import { agentInputReadiness, wakeWiredAgent } from '../clubhouse-mcp/tools/agent-lifecycle';
import { deliverToDispatcher } from '../clubhouse-mcp/tools/dispatcher-delivery';
import { deliverToAgent } from '../deliver-to-agent';
import { dispatcherDisplayName, isDispatcherAgentId } from '../dispatcher/dispatcher-service';
import { listRoutedQuestions } from '../helper-ownership/owner-inbox';
import type { WakeOutcome, WakeRequest } from './service';

/** How long a woken agent gets to start taking input. The next check finds the activity again after that. */
const START_WAIT_MS = 60_000;
const START_POLL_MS = 250;

/** Someone still has to answer this agent, or this agent a helper. */
export function isWaitingOnAnswer(agentId: string): boolean {
  if (listRoutedQuestions().some((question) => question.ownerId === agentId)) return true;
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind === 'chat') {
    const state = runtime.getState();
    return state === 'waiting_permission' || state === 'waiting_input';
  }
  return isAgentRunning(agentId) && (isHookWaiting(agentId) || listPendingForAgent(agentId).length > 0);
}

function takesInput(agentId: string): boolean {
  const runtime = getAgentRuntime(agentId);
  return !!runtime?.isRunning() && runtime.getState() !== 'starting' && agentInputReadiness(agentId) === 'running';
}

async function waitForInput(agentId: string, allowed: () => boolean): Promise<boolean> {
  const deadline = Date.now() + START_WAIT_MS;
  while (!takesInput(agentId)) {
    if (Date.now() >= deadline || !allowed()) return false;
    await new Promise<void>((resolve) => { setTimeout(resolve, START_POLL_MS); });
  }
  return true;
}

class NotNowError extends Error {
  readonly telemetryName = 'NotNowError';
}

export async function wakeForRemoteActivity({ agentId, message, allowed }: WakeRequest): Promise<WakeOutcome> {
  const mayDeliver = (): boolean => allowed() && !isWaitingOnAnswer(agentId);
  // Asked once more by the runtime as the message goes in: a question may have opened since.
  const check = (): void => { if (!mayDeliver()) throw new NotNowError('Not now'); };
  if (!mayDeliver()) return 'held';
  const options = { source: 'system' as const, delivery: 'queued' as const, clientQueue: true as const, stillAllowed: check };
  const taskId = `remote_${Date.now().toString(36)}`;
  try {
    if (isDispatcherAgentId(agentId)) {
      // As itself: it needs nobody's permission to hear about its own server, and gains none.
      const sent = await deliverToDispatcher({
        senderId: agentId, targetId: agentId, targetName: dispatcherDisplayName(), text: message.text, routed: message.routed,
        taskId, submit: true, toolName: 'remote_activity', args: {}, admission: mayDeliver, wakeBeforeSend: true, messageOptions: options,
      });
      return sent.delivered ? 'delivered' : 'held';
    }
    if (!isAgentRunning(agentId)) {
      const woken = await wakeWiredAgent({
        callerId: 'remote-mcp', targetId: agentId, targetName: peekKnownAgentName(agentId) ?? agentId, admission: () => allowed(),
        refusal: { wake: 'The check was turned off.', input: 'The check was turned off.' },
      });
      if (woken.isError) return allowed() ? 'failed' : 'held';
    }
    if (!await waitForInput(agentId, allowed) || !mayDeliver()) return 'held';
    const sent = await deliverToAgent(agentId, message.text, {
      asleep: 'refuse', busy: 'queue', options: { ...options, taskId, routed: message.routed }, beforeInput: check,
    });
    return sent.outcome === 'sent' ? 'delivered' : 'held';
  } catch (err) {
    // telemetry-exempt: both mean the next check tries again; anything else is thrown to the check's own report
    if (err instanceof NotNowError || isAgentStoppingError(err)) return 'held';
    throw err;
  }
}
