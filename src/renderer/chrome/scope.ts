import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore } from './chromeStore';

/** `path` relative to `root`, or '.' when they are the same or `path` is outside `root`. */
export function relativeTo(root: string, path: string): string {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const r = norm(root);
  const p = norm(path);
  if (!r || p === r || !p.startsWith(`${r}/`)) return '.';
  return p.slice(r.length + 1) || '.';
}

/**
 * What the sidebar has selected in `projectId` (docs/chrome-redesign-spec.md
 * §4.5): an agent's row, or the project itself when its header is selected or
 * no agent in it is. Null when it is not the active local project.
 */
export function useChromeScope(projectId: string | undefined | null): 'agent' | 'project' | null {
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const isLocalProject = useProjectStore((s) => s.projects.some((p) => p.id === projectId));
  const activeAgentProjectId = useAgentStore((s) => (s.activeAgentId ? s.agents[s.activeAgentId]?.projectId : undefined));
  const projectScopeId = useChromeStore((s) => s.projectScopeId);
  if (!projectId || projectId !== activeProjectId || !isLocalProject) return null;
  return projectScopeId === projectId || activeAgentProjectId !== projectId ? 'project' : 'agent';
}
