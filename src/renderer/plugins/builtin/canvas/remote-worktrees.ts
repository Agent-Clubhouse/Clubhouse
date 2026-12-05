import type { GitWorktreeEntry } from '../../../../shared/types';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';

/** The host's worktrees of a remote project (#4669). Rejects when the host can't list them. */
export async function listRemoteWorktrees(satelliteId: string, projectId: string): Promise<RemoteWorktreeEntry[]> {
  const entries = await window.clubhouse.annexClient.gitOperation(satelliteId, projectId, { operation: 'list-worktrees' });
  return Array.isArray(entries) ? entries as RemoteWorktreeEntry[] : [];
}

/** A worktree this computer can open: the host takes one only as the agent that owns it. */
export type OpenableWorktree = GitWorktreeEntry & { agentId: string; agentRoot: string };

export const openableWorktrees = (entries: RemoteWorktreeEntry[]): OpenableWorktree[] =>
  entries.filter((w): w is OpenableWorktree => typeof w.agentId === 'string' && typeof w.agentRoot === 'string');

/** The openable worktree a host folder names, by either of its spellings. */
export const findRemoteWorktree = (entries: RemoteWorktreeEntry[], dir: string): OpenableWorktree | undefined =>
  openableWorktrees(entries).find((w) => w.agentRoot === dir || w.path === dir);
