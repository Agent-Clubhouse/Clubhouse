/** Read saved template grants without initializing grant writes or the agent launcher (#4415). */
import { carriedGrants, type GrantChange } from '../../shared/agent-grant-changes';
import { getAgentGrantChanges } from './agent-grants-store';

/** What an agent's template layer sets. */
export function templateLayerGrants(agentId: string): GrantChange[] {
  return getAgentGrantChanges(agentId)?.template ?? [];
}

/** What an agent carries over its defaults, for Save as template. */
export function carriedAgentGrants(agentId: string): GrantChange[] {
  return carriedGrants(getAgentGrantChanges(agentId));
}
