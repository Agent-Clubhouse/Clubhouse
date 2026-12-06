import type { GitWorktreeEntry } from '../../../../shared/types';
import type { RemoteGitListResult, RemoteWorktreeEntry } from '../../../../shared/remote-worktree';

/** The host's worktrees of a remote project with truncation metadata (#4669). Rejects when the host can't list them. */
export async function listRemoteWorktreesResult(
  satelliteId: string,
  projectId: string,
): Promise<RemoteGitListResult<RemoteWorktreeEntry>> {
  const res = await window.clubhouse.annexClient.gitOperation(satelliteId, projectId, { operation: 'list-worktrees' });
  if (Array.isArray(res)) return { entries: res as RemoteWorktreeEntry[], truncated: false };
  if (res && typeof res === 'object' && Array.isArray((res as { entries?: unknown }).entries)) {
    const { entries, truncated } = res as { entries: RemoteWorktreeEntry[]; truncated?: unknown };
    return { entries, truncated: truncated === true };
  }
  return { entries: [], truncated: false };
}

/** The host's worktrees of a remote project (#4669). Rejects when the host can't list them. */
export async function listRemoteWorktrees(satelliteId: string, projectId: string): Promise<RemoteWorktreeEntry[]> {
  return (await listRemoteWorktreesResult(satelliteId, projectId)).entries;
}

/** A worktree this computer can open: the host takes one only as the agent that owns it. */
export type OpenableWorktree = GitWorktreeEntry & { agentId: string; agentRoot: string };

export const openableWorktrees = (entries: RemoteWorktreeEntry[]): OpenableWorktree[] =>
  entries.filter((w): w is OpenableWorktree => typeof w.agentId === 'string' && typeof w.agentRoot === 'string');

/** The openable worktree a host folder names, by either of its spellings. */
export const findRemoteWorktree = (entries: RemoteWorktreeEntry[], dir: string): OpenableWorktree | undefined =>
  openableWorktrees(entries).find((w) => w.agentRoot === dir || w.path === dir);
