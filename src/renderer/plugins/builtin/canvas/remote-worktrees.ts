import type { GitWorktreeEntry } from '../../../../shared/types';
import { isValidRemoteWorktreeId, type RemoteWorktreeEntry } from '../../../../shared/remote-worktree';

/** The host's worktrees of a remote project (#4669). Rejects when the host can't list them. */
export async function listRemoteWorktrees(satelliteId: string, projectId: string): Promise<RemoteWorktreeEntry[]> {
  const res = await window.clubhouse.annexClient.gitOperation(satelliteId, projectId, { operation: 'list-worktrees' });
  const entries = Array.isArray(res) ? res : (res as { entries?: unknown } | null | undefined)?.entries;
  return Array.isArray(entries) ? entries as RemoteWorktreeEntry[] : [];
}

/** A worktree this computer can open through an owning agent (files & legacy hosts). */
export type OpenableWorktree = GitWorktreeEntry & { agentId: string; agentRoot: string };

export const openableWorktrees = (entries: RemoteWorktreeEntry[]): OpenableWorktree[] =>
  entries.filter((w): w is OpenableWorktree => typeof w.agentId === 'string' && typeof w.agentRoot === 'string');

/** A host worktree addressable by its opaque host-derived `worktreeId` (owned or unowned) (#4669). */
export type SelectableRemoteWorktree = RemoteWorktreeEntry & { worktreeId: string };

export const selectableWorktrees = (entries: RemoteWorktreeEntry[]): SelectableRemoteWorktree[] =>
  entries.filter((w): w is SelectableRemoteWorktree => isValidRemoteWorktreeId(w.worktreeId));

/** Host worktrees with no owning agent (excluding the main checkout), selectable by `worktreeId`. */
export const unownedWorktrees = (entries: RemoteWorktreeEntry[]): SelectableRemoteWorktree[] =>
  selectableWorktrees(entries).filter((w) => !w.agentId && !w.isMain);

/** The openable agent-owned worktree a host folder names, by either of its spellings. */
export const findRemoteWorktree = (entries: RemoteWorktreeEntry[], dir: string): OpenableWorktree | undefined =>
  openableWorktrees(entries).find((w) => w.agentRoot === dir || w.path === dir);

/** Any listed host worktree matching a worktreeId or host path spelling. */
export const findRemoteWorktreeByRef = (entries: RemoteWorktreeEntry[], ref: string): RemoteWorktreeEntry | undefined =>
  entries.find((w) => w.worktreeId === ref || w.agentRoot === ref || w.path === ref || w.displayPath === ref);
