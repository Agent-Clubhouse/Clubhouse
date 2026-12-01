import { useChromeScope, resolveChromeScope } from '../../../chrome/scope';
import { useChromeStore } from '../../../chrome/chromeStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useRemoteProjectStore, isRemoteProjectId } from '../../../stores/remoteProjectStore';

/** Remote selections live in the remote store; never resolve their paths through local IPC. */
export function useGitScope(projectId: string | undefined) {
  const local = useChromeScope(projectId);
  const project = useRemoteProjectStore((s) => Object.values(s.satelliteProjects).flat().find((p) => p.id === projectId));
  const activeAgentId = useAgentStore((s) => s.activeAgentId);
  const agent = useRemoteProjectStore((s) => activeAgentId ? s.remoteAgents[activeAgentId] : undefined);
  const projectScopeId = useChromeStore((s) => s.projectScopeId);
  if (!projectId || !isRemoteProjectId(projectId)) return local;
  const scope = resolveChromeScope(project, agent, projectScopeId);
  if (scope && activeAgentId && projectScopeId !== projectId && !agent) {
    // A disappearing selected agent is not an explicit selection of the root.
    return { ...scope, kind: 'agent' as const, agentId: activeAgentId, cwd: '' };
  }
  return scope;
}
