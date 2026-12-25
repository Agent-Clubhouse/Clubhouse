/**
 * An agent's worktree and branch: what deleting them would lose, and removing them. Nothing is removed once
 * another folder has taken the worktree's place, and only a branch Clubhouse made and nobody moved is deleted.
 * Import these from `agent-config.ts`.
 */
import { assertRemoteManagementAuthority } from './remote-management-authority';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { DurableAgentConfig, WorktreeStatus, DeleteResult, GitStatusFile, GitLogEntry } from '../../shared/types';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { pathExists } from './fs-utils';
import { isInsideGitRepo } from './git-service';
import { stepUnderFlow } from '../telemetry/workspace';
import { uncommittedChanges, type UncommittedChange } from './clubhouse-owned-files';
import { assertSameWorktree, forgetDeliveredFiles, witnessWorktree, type WorktreeWitness } from './clubhouse-delivered-files';
import { commitsLostWith, probeGitWorkTree, SHA_PATTERN } from './agent-loss-checks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertDeleteReview, noteDeleteReviewEffect } from './delete-review-guard';
import { errorText } from '../../shared/error-text';
import { ownsAgentBranch, execGitFileAsync } from './agent-git';
import { isInsideDispatcherHelpersDir } from './agent-worktree-plan';
import { orIfMissing } from '../util/missing-file';
import { peekDurableConfigs } from './agent-config-queries';

/**
 * Delete an agent's branch if Clubhouse owns it (see ownsAgentBranch), and
 * only while it still points at its start commit or its tip is preserved in
 * its remote-tracking upstream, so work on it is never lost. The delete is
 * `git branch -D`, which refuses a branch that is checked out anywhere (a user may have checked out an agent's branch);
 * then the branch is kept. Records from before #2226 have no start commit and
 * use `git branch -d`, which also refuses unmerged work. A recorded start
 * commit that is not a full SHA is not trusted. Returns true when the branch
 * was deleted. Without an opt-in current fence this never throws; a retired
 * opt-in fence propagates so later membership writes cannot proceed.
 */
export async function deleteAgentBranch(
  projectPath: string,
  agent: Pick<DurableAgentConfig, 'id' | 'branch' | 'branchOwned' | 'branchStartSha' | 'worktreePath'>,
  report?: (outcome: NonNullable<DeleteResult['branch']>) => void,
  stillCurrent?: () => void,
): Promise<boolean> {
  const branch = agent.branch;
  const keep = (why: string, error?: unknown) => {
    appLog('core:agent-config', error ? 'warn' : 'info', `Kept the agent branch: ${why}`, {
      meta: { agentId: agent.id, branch, ...(error ? { error: errorText(error) } : {}) },
    });
    report?.({ status: 'kept', reason: why });
    return false;
  };
  if (!branch) return false;
  if (!ownsAgentBranch(agent)) return keep('Clubhouse did not create it');
  if (agent.branchStartSha !== undefined && !SHA_PATTERN.test(agent.branchStartSha)) return keep('its recorded start commit is not a commit id');
  let guardFailure: unknown, guardFailed = false;
  const check = () => { try { stillCurrent?.(); } catch (error) { guardFailure = error; guardFailed = true; report?.({ status: 'kept', reason: 'original authority changed before branch deletion' }); throw error; } };
  try {
    if (agent.branchStartSha) {
      let tip = '';
      try {
        tip = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], projectPath)).trim();
      } catch {
        check();
        if (stillCurrent) return keep('its recorded start commit could not be verified');
        // telemetry-exempt: a branch that no longer exists has nothing to delete.
        report?.({ status: 'removed' });
        return false;
      }
      check();
      if (tip.toLowerCase() !== agent.branchStartSha.toLowerCase()) {
        const read = async (args: string[]): Promise<string> => {
          try {
            return (await execGitFileAsync(['--no-replace-objects', ...args], projectPath)).trim();
          } finally {
            check();
          }
        };
        try {
          if (!SHA_PATTERN.test(tip)) return keep('its branch tip is not a commit id');
          const upstream = await read(['rev-parse', '--symbolic-full-name', '--verify', '--quiet', '--end-of-options', `${branch}@{upstream}`]);
          // Local (including self) upstreams do not prove the work was pushed.
          if (!upstream.startsWith('refs/remotes/')) return keep('it has moved since the agent was created');
          const remoteTip = await read(['rev-parse', '--verify', '--quiet', `${upstream}^{commit}`]);
          if (!SHA_PATTERN.test(remoteTip)) return keep('its upstream commit could not be verified');
          await read(['merge-base', '--is-ancestor', tip, remoteTip]);
          // Do not delete a different tip from the one whose preservation we proved.
          if (await read(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== tip) return keep('its branch tip changed before deletion');
        } catch (error) {
          if (guardFailed) throw guardFailure;
          // telemetry-exempt: no verified remote copy means the branch is kept.
          return keep('it has moved since the agent was created', error);
        }
      }
    }
    check();
    await execGitFileAsync(['branch', agent.branchStartSha ? '-D' : '-d', '--', branch], projectPath);
    report?.({ status: 'removed' });
    return true;
  } catch (err) {
    if (guardFailed) throw guardFailure;
    // telemetry-exempt: a kept branch is the safe outcome; logged for diagnosis.
    return keep('git refused (checked out, or unmerged)', err);
  }
}

/** Remove an agent's worktree, its branch and any leftover directory, and then what was recorded about its files. */
/**
 * `admitted` is the folder as the caller's checks saw it; without it, as it is
 * now. Nothing is removed once another folder has taken its place.
 */
export async function removeAgentWorktree(
  projectPath: string, agent: DurableAgentConfig, admitted?: WorktreeWitness | null,
): Promise<DeleteResult['branch']> {
  const witness = admitted !== undefined ? admitted : agent.worktreePath ? await witnessWorktree(agent.worktreePath) : null;
  try {
    return await removeAgentWorktreeFiles(projectPath, agent, witness);
  } finally {
    // Only drops it when that worktree is really gone.
    await forgetDeliveredFiles(witness);
  }
}

async function removeAgentWorktreeFiles(
  projectPath: string, agent: DurableAgentConfig, witness: WorktreeWitness | null,
): Promise<DeleteResult['branch']> {
  const worktreePath = agent.worktreePath;
  if (!worktreePath) return;
  const agentId = agent.id;
  // Non-project controller helpers use an isolated non-git scratch dir under `<baseDir>/dispatcher-helpers/<helperId>` (#4749).
  if (agent.controllerHelper && !agent.targetProjectPath && !agent.branch) {
    if (isInsideDispatcherHelpersDir(worktreePath) && await pathExists(worktreePath)) {
      await assertDeleteReview(projectPath, agentId);
      noteDeleteReviewEffect();
      assertRemoteManagementAuthority();
      await assertSameWorktree(witness, worktreePath, { goneIsFine: true });
      await fsp.rm(worktreePath, { recursive: true, force: true });
    }
    return;
  }
  const gitRoot = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  const patch = savePatchScope.getStore();
  patch?.check(projectPath, agentId, agent);
  const hasGit = await isInsideGitRepo(gitRoot);
  await assertDeleteReview(projectPath, agentId);
  if (hasGit) await patch?.beforeRemoval();
  await assertSameWorktree(witness, worktreePath, { goneIsFine: true });
  if (hasGit) {
    noteDeleteReviewEffect();
    if (patch) patch.removalAttempted = true;
    try {
      await stepUnderFlow('clubhouse.git.worktree_remove', () => execGitFileAsync(['worktree', 'remove', '--force', '--', worktreePath], gitRoot));
    } catch (err) {
      logFailure('core:agent-config', 'Git worktree removal failed, will clean up manually', err, { agentId, worktreePath });
    }
  }

  // Remove the folder if it is still there. A failure (EBUSY on Windows)
  // throws before the branch goes, so a half-removed agent keeps its branch.
  if (await pathExists(worktreePath)) {
    await assertDeleteReview(projectPath, agentId);
    // Also refuses when git removed only some of it.
    await patch?.beforeRemoval();
    await assertSameWorktree(witness, worktreePath, { goneIsFine: true, folderOnly: true });
    noteDeleteReviewEffect();
    assertRemoteManagementAuthority();
    if (patch) patch.removalAttempted = true;
    await fsp.rm(worktreePath, { recursive: true, force: true });
  }
  if (patch) patch.worktreeRemoved = !await orIfMissing(fsp.lstat(worktreePath), null);

  // Remove the enclosing `<baseDir>/dispatcher-helpers/<helperId>` directory for project-targeted controller helpers.
  if (agent.controllerHelper) {
    const enclosing = path.dirname(worktreePath);
    if (isInsideDispatcherHelpersDir(enclosing) && await pathExists(enclosing)) {
      // Only an empty folder goes: anything in it now was not part of the worktree just removed.
      await fsp.rmdir(enclosing).catch(() => { /* telemetry-exempt: it still holds something */ });
    }
  }

  // Delete the branch only if Clubhouse created it, it has not moved and it is
  // not checked out anywhere (#2226). Never throws; a kept branch is logged.
  if (hasGit && agent.branch) {
    let outcome: DeleteResult['branch'];
    await deleteAgentBranch(gitRoot, agent, (value) => {
      outcome = value;
      if (patch) patch.branch = value;
    }, patch && (() => patch.check(projectPath, agentId, agent)));
    return outcome;
  }
}

function toGitStatusFile(change: UncommittedChange): GitStatusFile {
  return {
    path: change.path,
    status: change.status,
    staged: change.staged,
    ...(change.hiddenByGit && { hiddenByGit: change.hiddenByGit }),
  };
}

export async function getWorktreeStatus(projectPath: string, agentId: string, alsoDeletedBranches: string[] = []): Promise<WorktreeStatus> {
  const agentsById = new Map((await peekDurableConfigs(projectPath)).map((agent) => [agent.id, agent]));
  const agent = agentsById.get(agentId);
  // Non-worktree agents have no worktree to inspect
  if (!agent?.worktreePath) {
    return { isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false };
  }

  // Fails closed like the dispose checks (#2245): a check that can't run is
  // reported as such, never as a clean or already-removed worktree.
  const wt = agent.worktreePath;
  const branch = agent.branch || '';
  const [wtExists, wtGitExists] = await Promise.all([
    pathExists(wt),
    pathExists(path.join(wt, '.git')),
  ]);
  const nothing = { branch, uncommittedFiles: [] as GitStatusFile[], unpushedCommits: [] as GitLogEntry[], hasRemote: false };
  const couldNotCheck = (why: string, err: unknown): WorktreeStatus => {
    const error = errorText(err);
    appLog('core:agent-config', 'warn', 'Could not check worktree before delete', { meta: { agentId, error } });
    return { isValid: wtExists, ...nothing, ...(!wtExists && { worktreeMissing: true }), checkError: `${why}: ${error}` };
  };
  if (wtExists && !wtGitExists) {
    return couldNotCheck('its folder is not a git worktree', new Error(`${wt} has no .git`));
  }
  if (!wtExists) {
    try {
      // No worktree and no repository: nothing on disk to lose.
      if (!(await probeGitWorkTree(projectPath))) return { isValid: false, ...nothing };
    } catch (err) {
      return couldNotCheck("couldn't read the project's repository", err);
    }
  }
  // With the folder gone, the branch is checked from the project.
  const cwd = wtExists ? wt : projectPath;

  // Clubhouse's own config in the worktree is not the agent's work.
  const [statusResult, commitsResult] = await Promise.allSettled([
    wtExists ? uncommittedChanges(wt) : Promise.resolve([] as UncommittedChange[]),
    commitsLostWith(agent, cwd, wtExists, alsoDeletedBranches),
  ]);
  if (statusResult.status === 'rejected') return couldNotCheck("couldn't read its uncommitted files", statusResult.reason);
  if (commitsResult.status === 'rejected') return couldNotCheck("couldn't list the commits deleting it would lose", commitsResult.reason);
  // The worktree folder and the branch are both gone already.
  if (!commitsResult.value) return { isValid: false, ...nothing };

  return {
    isValid: true,
    branch,
    uncommittedFiles: statusResult.value.map(toGitStatusFile),
    unpushedCommits: commitsResult.value.commits,
    hasRemote: commitsResult.value.hasRemote,
    ...(!wtExists && { worktreeMissing: true }),
  };
}

/** A "Save as patch, then delete" under way, once its patch is written and proven. */
export interface SavePatchScope {
  savePath: string;
  /** The worktree folder as it was when the person was asked. */
  witness: WorktreeWitness;
  removalAttempted: boolean;
  worktreeRemoved: boolean;
  recordRemoved: boolean;
  branch?: DeleteResult['branch'];
  /**
   * Throws unless this is the agent the patch was made for, unchanged and
   * stopped, and the patch is on disk as proven. `row` is its record as just
   * read, null when it's gone.
   */
  check(projectPath: string, agentId: string, row?: DurableAgentConfig | null): void;
  /** Whether the patch on disk is still the proven one. */
  patchIntact(): boolean;
  /** Runs right before each removal: also throws when anything in the worktree changed since the patch. */
  beforeRemoval(): Promise<void>;
}

export const savePatchScope = new AsyncLocalStorage<SavePatchScope>();
