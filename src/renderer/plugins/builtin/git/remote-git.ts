/**
 * Remote-aware git reads.
 *
 * When the project is a remote satellite project, git operations are
 * proxied through the annex client HTTPS REST API. For local projects the
 * standard window.clubhouse.git IPC methods are used directly.
 */
import { isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';
import { isValidRemoteWorktreeId } from '../../../../shared/remote-worktree';

export { isRemoteProjectId };

export interface RemoteGitOps {
  info(): Promise<any>;
  diff(filePath: string, staged: boolean): Promise<any>;
}

/**
 * Create a git operations object that routes to the appropriate backend
 * based on whether the project is local or remote.
 */
export function createGitOps(projectPath: string, projectId?: string, agentId?: string, worktreeId?: string): RemoteGitOps {
  if (projectId && isRemoteProjectId(projectId)) {
    const parsed = parseNamespacedId(projectId);
    if (!parsed || !parsed.satelliteId || !parsed.agentId || parsed.agentId.includes('||')) throw new Error('Invalid remote project ID');
    const { satelliteId, agentId: origProjectId } = parsed;
    let target: Record<string, unknown>;
    if (worktreeId !== undefined) {
      if (!isValidRemoteWorktreeId(worktreeId)) throw new Error('Invalid remote worktree ID');
      target = { worktreeId };
    } else {
      const selected = agentId ? parseNamespacedId(agentId) : null;
      if (agentId && (!selected || !selected.agentId || selected.agentId.includes('||') || selected.satelliteId !== satelliteId)) throw new Error('Git agent belongs to another host');
      target = selected ? { agentId: selected.agentId, expectedWorktreePath: projectPath } : {};
    }
    const git = (operation: string, extra?: Record<string, unknown>) =>
      window.clubhouse.annexClient.gitOperation(satelliteId, origProjectId, { operation, ...target, ...extra });

    return {
      info: () => git('info'),
      diff: (file, staged) => git('diff', { file, staged }),
    };
  }

  // Local operations
  return {
    info: () => window.clubhouse.git.info(projectPath),
    diff: (file, staged) => window.clubhouse.git.diff(projectPath, file, staged),
  };
}
