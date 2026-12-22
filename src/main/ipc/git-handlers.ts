import { shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as gitService from '../services/git-service';
import { getGithubRef } from '../services/github-ref-service';
import type { GithubRefKind } from '../../shared/github-ref';
import { booleanArg, numberArg, stringArg } from './validation';
import { handle } from './handle';

function deferInvocation<Result>(operation: () => Promise<Result> | Result): Promise<Result> {
  return new Promise((resolve, reject) => {
    setImmediate(() => {
      void Promise.resolve()
        .then(operation)
        .then(resolve, reject);
    });
  });
}

export function registerGitHandlers(): void {
  // Only the profiled local UI reads coalesce; remote and effect reads stay independent.
  handle(IPC.GIT.INFO, [stringArg()], (dirPath) => deferInvocation(() => gitService.getGitInfo(dirPath, undefined, true)));
  handle(IPC.GIT.CHECKOUT, [stringArg(), stringArg()], gitService.checkout);
  handle(IPC.GIT.STAGE, [stringArg(), stringArg()], gitService.stage);
  handle(IPC.GIT.UNSTAGE, [stringArg(), stringArg()], gitService.unstage);
  handle(IPC.GIT.STAGE_ALL, [stringArg()], gitService.stageAll);
  handle(IPC.GIT.UNSTAGE_ALL, [stringArg()], gitService.unstageAll);
  handle(IPC.GIT.DISCARD, [stringArg(), stringArg(), booleanArg()], gitService.discardFile);
  handle(IPC.GIT.COMMIT, [stringArg(), stringArg({ minLength: 0 })], gitService.commit);
  handle(IPC.GIT.PUSH, [stringArg()], gitService.push);
  handle(IPC.GIT.PULL, [stringArg()], gitService.pull);

  handle(IPC.GIT.DIFF, [
    stringArg(),
    stringArg(),
    booleanArg(),
    stringArg({ optional: true }),
    (value, argName): 'repo' | 'cwd' | undefined => {
      if (value === undefined) return undefined;
      if (value === 'repo' || value === 'cwd') return value;
      throw new Error(`${argName} must be 'repo' or 'cwd'`);
    },
  ], (dirPath, filePath, staged, base, pathScope?: 'repo' | 'cwd') => pathScope
      ? gitService.getFileDiff(dirPath, filePath, staged, base, undefined, pathScope)
      : gitService.getFileDiff(dirPath, filePath, staged, base));

  handle(IPC.GIT.STASH, [stringArg()], gitService.stash);
  handle(IPC.GIT.STASH_POP, [stringArg()], gitService.stashPop);
  handle(IPC.GIT.LIST_WORKTREES, [stringArg()], (dirPath) => deferInvocation(() => gitService.listWorktrees(dirPath)));

  handle(IPC.GIT.LOG,
    [stringArg(), numberArg({ integer: true, min: 1, optional: true }), numberArg({ integer: true, min: 0, optional: true })],
    (dirPath, limit, offset) => deferInvocation(() => gitService.getLog(dirPath, limit, offset)));

  handle(IPC.GIT.SHOW_COMMIT, [stringArg(), stringArg()], (dirPath, hash) => deferInvocation(() => gitService.showCommit(dirPath, hash)));

  handle(IPC.GIT.COMMIT_DIFF,
    [stringArg(), stringArg(), stringArg()],
    (dirPath, hash, filePath) => deferInvocation(() => gitService.getCommitFileDiff(dirPath, hash, filePath)));

  handle(IPC.GIT.HEAD_SHA, [stringArg()], (dirPath) => deferInvocation(() => gitService.getHeadSha(dirPath)));

  handle(IPC.GIT.DIFF_NUMSTAT,
    [stringArg(), stringArg({ optional: true, maxLength: 256 })],
    (dirPath, base) => deferInvocation(() => gitService.getDiffNumstat(dirPath, base, undefined, true)));
  handle(IPC.GIT.BRANCH_CHANGES,
    [stringArg(), stringArg({ optional: true, maxLength: 256 }), booleanArg({ optional: true })],
    (dirPath, base, counts) => deferInvocation(() => gitService.getBranchChanges(dirPath, base, !!counts, undefined, true)));

  handle(IPC.GIT.BRANCH_LOG,
    [stringArg(), stringArg({ optional: true, maxLength: 256 })],
    (dirPath, base) => deferInvocation(() => gitService.getBranchLog(dirPath, base)));

  handle(IPC.GIT.BRANCH_FILE_PATCH,
    [stringArg(), stringArg(), stringArg({ optional: true, maxLength: 256 })],
    (dirPath, filePath, base) => deferInvocation(() => gitService.getBranchFilePatch(dirPath, filePath, base)));

  handle(IPC.GIT.PULL_REQUEST_INFO, [stringArg()], (dirPath) => deferInvocation(() => gitService.getPullRequestInfo(dirPath)));
  handle(IPC.GIT.PUSH_BRANCH, [stringArg()], gitService.pushUpstream);

  // Opens only this repo's GitHub pull request or compare page (checked in openPullRequest).
  handle(IPC.GIT.OPEN_PULL_REQUEST,
    [stringArg(), stringArg({ maxLength: 2048 })],
    (dirPath, url) => gitService.openPullRequest(dirPath, url, (u) => shell.openExternal(u)));

  handle(IPC.GIT.GITHUB_REPO, [stringArg()], (dirPath) => deferInvocation(() => gitService.getGithubRepo(dirPath, true)));

  // The service validates repo, kind and id before anything reaches gh.
  handle(IPC.GIT.GITHUB_REF, [stringArg({ maxLength: 201 }), stringArg({ maxLength: 16 }), stringArg({ maxLength: 40 })],
    (repo, kind, id) => getGithubRef(repo, kind as GithubRefKind, id));
}
