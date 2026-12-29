import { knownAgent } from '../app-event-sources';
import { isDispatcherIdentityAgentId } from '../dispatcher/dispatcher-service';
import { projectPathKey } from '../project-store';
import type { UsageAgentInfo, UsageRole } from './usage-attribution-log';

/** Read live identities at attribution time, including agents registered after startup. */
export function usageAgentInfo(agentId: string, projectIds: ReadonlyMap<string, string>): UsageAgentInfo {
  if (isDispatcherIdentityAgentId(agentId)) return { role: 'dispatcher' };
  const known = knownAgent(agentId);
  if (!known) return { role: 'unknown' };
  const role: UsageRole = known.quick ? 'quick' : known.parentAgentId ? 'helper' : known.orchestrates ? 'orchestrator' : 'agent';
  // Typed as required, but read from saved config: a missing or odd value just leaves the project out.
  // Project-targeted controller helpers attribute to their target project id, never their store path (#4749).
  const projectPath = known.targetProjectPath ?? known.projectPath;
  const projectId = typeof projectPath === 'string' && projectPath ? projectIds.get(projectPathKey(projectPath)) : undefined;
  return { role, ...(known.parentAgentId && { parentAgentId: known.parentAgentId }), ...(projectId && { projectId }) };
}
