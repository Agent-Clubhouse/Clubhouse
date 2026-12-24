import { useEffect, useState } from 'react';
import type { GitWorktreeEntry } from '../../../../shared/types';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';
import { listRemoteWorktrees } from './remote-worktrees';

/** What `read` lists for `key`: null until it answers, and nothing if it can't. A missing key reads nothing. */
function useWorktreeList<T>(key: string | null, read: () => Promise<T[]>): T[] | null {
  const [list, setList] = useState<{ key: string; entries: T[] } | null>(null);
  useEffect(() => {
    if (!key) return undefined;
    let active = true;
    read()
      // telemetry-exempt: a folder without Git, or an offline or older host, offers no worktree choice; the project root still opens.
      .catch((): T[] => [])
      .then((entries) => { if (active) setList({ key, entries }); });
    return () => {
      active = false;
      setList(null);
    };
    // `read` only names what `key` already says.
  }, [key]);
  return list?.key === key ? list.entries : null;
}

/** The worktrees of a project on this computer; null while they load, or without a path. */
export function useLocalWorktrees(projectPath: string | null | undefined): GitWorktreeEntry[] | null {
  return useWorktreeList(projectPath || null, async () => window.clubhouse.git.listWorktrees(projectPath!));
}

/** The worktrees a host lists for its project (#4669); null while they load, or without a project. */
export function useRemoteWorktrees(satelliteId: string | null | undefined, projectId: string | null | undefined): RemoteWorktreeEntry[] | null {
  return useWorktreeList(
    satelliteId && projectId ? `${satelliteId}\u0000${projectId}` : null,
    () => listRemoteWorktrees(satelliteId!, projectId!),
  );
}
