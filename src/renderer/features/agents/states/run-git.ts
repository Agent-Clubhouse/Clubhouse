import { createReviewGit } from '../review/review-git';
import { isRemoteProjectId, parseNamespacedId, useRemoteProjectStore } from '../../../stores/remoteProjectStore';

/** The agent whose worktree a run works in when that isn't the project folder: a quick run's parent, else itself. */
export function runTargetAgentId(run: { id: string; kind?: string; parentAgentId?: string }): string {
  return run.kind === 'durable' ? run.id : run.parentAgentId ?? run.id;
}

/**
 * Git for a run's folder: this computer's, or the host's for a run in a remote
 * project (#4669). The host takes its own project folder without an agent, and
 * any other folder only as that agent's registered worktree.
 */
export function createRunGit(cwd: string, projectId?: string, agentId?: string): ReturnType<typeof createReviewGit> {
  const remote = projectId && isRemoteProjectId(projectId) ? parseNamespacedId(projectId) : null;
  const root = remote && useRemoteProjectStore.getState().satelliteProjects[remote.satelliteId]?.find((p) => p.id === projectId)?.path;
  return createReviewGit(cwd, projectId, cwd === root ? undefined : agentId, { diffPathScope: 'cwd' });
}
