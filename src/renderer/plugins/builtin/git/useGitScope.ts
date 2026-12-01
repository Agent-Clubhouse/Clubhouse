import { useChromeScope, resolveChromeScope, type ChromeScope } from '../../../chrome/scope';
import { useChromeStore } from '../../../chrome/chromeStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useRemoteProjectStore, isRemoteProjectId } from '../../../stores/remoteProjectStore';

/** Remote selections live in the remote store; never resolve their paths through local IPC. */
export function useGitScope(projectId: string | undefined): (ChromeScope & { blocked?: boolean }) | null {
  const local = useChromeScope(projectId);
  const project = useRemoteProjectStore((s) => Object.values(s.satelliteProjects).flat().find((p) => p.id === projectId));
  const activeAgentId = useAgentStore((s) => s.activeAgentId);
  const agent = useRemoteProjectStore((s) => activeAgentId ? s.remoteAgents[activeAgentId] : undefined);
  const projectScopeId = useChromeStore((s) => s.projectScopeId);
  if (!projectId || !isRemoteProjectId(projectId)) return local;
  return resolveRemoteGitScope(projectId, project, agent, activeAgentId, projectScopeId);
}

export function resolveRemoteGitScope(projectId: string, project: import('../../../../shared/types').Project | undefined,
  agent: import('../../../../shared/types').Agent | undefined, activeAgentId: string | null, projectScopeId: string | null): (ChromeScope & { blocked?: boolean }) | null {
  const blocked: ChromeScope & { blocked: true } = { kind: 'agent', projectId, agentId: activeAgentId ?? undefined, cwd: '', relativeRoot: '.', label: 'Selection unavailable', isWorktree: false, blocked: true };
  if (!project) return blocked;
  if (projectScopeId === projectId) return resolveChromeScope(project, undefined, projectId);
  if (!activeAgentId || !agent || agent.projectId !== projectId) return blocked;
  return resolveChromeScope(project, agent, null);
}
