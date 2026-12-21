/** Internal selected-agent lookup only. Readers retain authority and response policy. */
import { isDisposedAgent } from '../../shared/agent-helpers';
import { resolveAgentConfigTarget, type AgentConfigTarget } from './agent-config-reader';

/** Keep the strict project/durable/Dispatcher inventory path and its typed errors.
 * Return the original promise: authorization fences remain at each reader's await.
 */
export function resolveRemoteAgentLookupContext(agentId: string): Promise<AgentConfigTarget> {
  return resolveAgentConfigTarget(agentId, undefined, { strict: true });
}

/** Name fallback in the underlying trusted resolver must never admit a remote id. */
export function isSelectedRemoteAgentTarget(target: AgentConfigTarget, agentId: string): boolean {
  return target.agent.id === agentId && !isDisposedAgent(target.agent);
}
