import { useEffect, useRef, useState } from 'react';
import type { Agent, Project } from '../../../../shared/types';
import type { BranchChanges } from '../../../../shared/git-branch';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { useLocalProject } from '../../dispatcher/dispatcherStore';
import { useReadFor } from '../../../hooks/useRead';

/** A worktree inside the project, as a path relative to it; null when it lives elsewhere. */
export function relativeFolder(worktree: string | undefined, projectPath: string | undefined): string | null {
  if (!worktree || !projectPath) return null;
  const root = projectPath.replace(/[\\/]+$/, '');
  if (worktree.length <= root.length + 1 || !worktree.startsWith(root)) return null;
  const sep = worktree[root.length];
  return sep === '/' || sep === '\\' ? worktree.slice(root.length + 1) : null;
}

/** The agent's folder on this machine, for git; none for agents on another machine. */
export function agentCwd(agent: Agent, projectPath: string | undefined): string | undefined {
  if (isRemoteProjectId(agent.projectId)) return undefined;
  return agent.worktreePath || projectPath;
}

/**
 * The agent's project folder. A popout window has no project list of its own,
 * so it asks main for one when the store doesn't know the project.
 */
export function useProjectPath(projectId: string | undefined): string | undefined {
  // The Dispatcher's folder too (#2538): it's in no project.
  const known = useLocalProject(projectId)?.path;
  // When it can't be read, the cards that need the folder say so; the rest work without it.
  const fetched = useReadFor(
    !known && !!projectId && !isRemoteProjectId(projectId) && !!window.clubhouse.window?.isPopout?.(), [projectId],
    async () => (await window.clubhouse.project.list() as Project[]).find((p) => p.id === projectId)?.path, undefined,
  );
  return known ?? fetched ?? undefined;
}

/** The branch read, or the fact that it failed: a failed read is not "not a git repository". */
export type BranchRead = BranchChanges & { readFailed?: true };
export const BRANCH_READ_FAILED: BranchRead = { available: false, files: [], readFailed: true };
export const BRANCH_READ_FAILED_MESSAGE = 'Couldn’t read this branch’s changes.';

/** Minimum gap between branch reads while an agent is busy (each tool event bumps the refresh key). */
export const BRANCH_REFRESH_MS = 2_000;

/**
 * The branch against main, re-read when `refreshKey` changes (turn end, hook
 * status). Reads are throttled to one per BRANCH_REFRESH_MS and never
 * overlap: a change during a read runs once more after it.
 */
export function useBranchChanges(cwd: string | undefined, refreshKey: unknown): BranchRead | null {
  const [changes, setChanges] = useState<BranchRead | null>(null);
  const lastRun = useRef(0);
  const inFlight = useRef(false);
  const pending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  /** The current effect's scheduler, so a read that ends after a newer change still runs once more. */
  const scheduleRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!cwd) { setChanges(null); return; }
    let alive = true;
    const run = () => {
      timer.current = null;
      if (inFlight.current) { pending.current = true; return; }
      inFlight.current = true;
      pending.current = false;
      lastRun.current = Date.now();
      const dir = cwd;
      Promise.resolve().then(() => window.clubhouse.git.branchChanges(dir, undefined)).then(
        (r) => { if (alive && cwdRef.current === dir) setChanges(r); },
        // telemetry-exempt: said where the changes would show; the rest of details keeps working.
        () => { if (alive && cwdRef.current === dir) setChanges(BRANCH_READ_FAILED); },
      ).finally(() => {
        inFlight.current = false;
        if (pending.current) scheduleRef.current?.();
      });
    };
    const schedule = () => {
      if (timer.current) return;
      const wait = Math.max(0, BRANCH_REFRESH_MS - (Date.now() - lastRun.current));
      timer.current = setTimeout(run, wait);
    };
    scheduleRef.current = schedule;
    schedule();
    return () => {
      alive = false;
      if (scheduleRef.current === schedule) scheduleRef.current = null;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [cwd, refreshKey]);
  return changes;
}
