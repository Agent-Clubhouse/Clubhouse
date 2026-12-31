import { joinNames } from './join-names';
import type { HelperDisposeChecks, HelperDisposeLandedProof, ScratchWorktreeAtRisk, WorktreeStatus } from './types';

/** Work disposing would lose. A check that couldn't run is handled on its own. */
export function wouldLoseWork(checks: Pick<HelperDisposeChecks, 'dirty' | 'unpushed' | 'unfinished'>): boolean {
  return checks.dirty > 0 || checks.unpushed > 0 || !!checks.unfinished;
}

/** The same for the status of one agent's worktree. */
export function worktreeHasWork(status: Pick<WorktreeStatus, 'uncommittedFiles' | 'unpushedCommits' | 'unfinished' | 'nested'>): boolean {
  return status.uncommittedFiles.length > 0 || status.unpushedCommits.length > 0 || !!status.unfinished || !!status.nested?.length;
}

/** A Git worktree inside an agent's folder and the work in it, as a sentence without its full stop. */
export function nestedWorkText({ path, dirty, unpushed, unfinished }: ScratchWorktreeAtRisk): string {
  const work = [
    dirty > 0 && `${dirty} uncommitted ${dirty === 1 ? 'file' : 'files'}`,
    unpushed > 0 && `${unpushed} ${unpushed === 1 ? 'commit' : 'commits'} on no branch`,
    unfinished && `an unfinished ${unfinished}`,
  ].filter((part): part is string => !!part);
  return `The Git worktree inside it, ${path}, has ${joinNames(work)}`;
}

export function helpersSummary(live: number, maxHelpers: number | undefined, starting: number, waiting = 0): string {
  const parts: string[] = [];
  if (live > 0) parts.push(maxHelpers ? `${live} of ${maxHelpers}` : String(live));
  if (live > 0 && starting > 0) parts.push(`${starting} starting`);
  if (waiting > 0) parts.push(`${waiting} waiting`);
  return parts.length ? parts.join(' · ') : 'none';
}

/** The same short work line in local and remote helper lists. */
export function workSummary(checks: HelperDisposeChecks | undefined): string | null {
  if (!checks) return null;
  if (checks.error) return 'couldn’t check';
  const parts: string[] = [];
  if (checks.dirty > 0) parts.push(`${checks.dirty} uncommitted`);
  if (checks.unpushed > 0) parts.push(`${checks.unpushed > 99 ? '99+' : checks.unpushed} unpushed`);
  if (checks.unfinished) parts.push(`unfinished ${checks.unfinished}`);
  return parts.length ? parts.join(', ') : 'clean';
}

/** Human-readable explanation of git-proven landed content (#5883). */
export function formatLandedProofNote(proof: HelperDisposeLandedProof): string {
  const lead = proof.commitCount === 1
    ? "1 commit isn't on the remote, but its final content is in"
    : `${proof.commitCount} commits aren't on the remote, but their final content is in`;
  return `${lead} ${proof.shortCommit} on ${proof.remoteDefaultBranch} (intermediate commits whose changes were later undone on the same branch aren't checked separately).`;
}
