import { ipcMain, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as gitService from '../services/git-service';
import { getGithubRef } from '../services/github-ref-service';
import type { GithubRefKind } from '../../shared/github-ref';
import { booleanArg, numberArg, stringArg, withHostValidatedArgs } from './validation';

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
  ipcMain.handle(IPC.GIT.INFO, withHostValidatedArgs([stringArg()], async (_event, dirPath: string) => {
    return deferInvocation(() => gitService.getGitInfo(dirPath, undefined, true));
  }, IPC.GIT.INFO));

  ipcMain.handle(IPC.GIT.CHECKOUT, withHostValidatedArgs([stringArg(), stringArg()], (_event, dirPath: string, branch: string) => {
    return gitService.checkout(dirPath, branch);
  }, IPC.GIT.CHECKOUT));

  ipcMain.handle(IPC.GIT.STAGE, withHostValidatedArgs([stringArg(), stringArg()], (_event, dirPath: string, filePath: string) => {
    return gitService.stage(dirPath, filePath);
  }, IPC.GIT.STAGE));

  ipcMain.handle(IPC.GIT.UNSTAGE, withHostValidatedArgs([stringArg(), stringArg()], (_event, dirPath: string, filePath: string) => {
    return gitService.unstage(dirPath, filePath);
  }, IPC.GIT.UNSTAGE));

  ipcMain.handle(IPC.GIT.STAGE_ALL, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => {
    return gitService.stageAll(dirPath);
  }, IPC.GIT.STAGE_ALL));

  ipcMain.handle(IPC.GIT.UNSTAGE_ALL, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => {
    return gitService.unstageAll(dirPath);
  }, IPC.GIT.UNSTAGE_ALL));

  ipcMain.handle(IPC.GIT.DISCARD, withHostValidatedArgs([stringArg(), stringArg(), booleanArg()], (_event, dirPath: string, filePath: string, isUntracked: boolean) => {
    return gitService.discardFile(dirPath, filePath, isUntracked);
  }, IPC.GIT.DISCARD));

  ipcMain.handle(IPC.GIT.COMMIT, withHostValidatedArgs([stringArg(), stringArg({ minLength: 0 })], (_event, dirPath: string, message: string) => {
    return gitService.commit(dirPath, message);
  }, IPC.GIT.COMMIT));

  ipcMain.handle(IPC.GIT.PUSH, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => {
    return gitService.push(dirPath);
  }, IPC.GIT.PUSH));

  ipcMain.handle(IPC.GIT.PULL, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => {
    return gitService.pull(dirPath);
  }, IPC.GIT.PULL));

  ipcMain.handle(IPC.GIT.DIFF, withHostValidatedArgs(
    [
      stringArg(),
      stringArg(),
      booleanArg(),
      stringArg({ optional: true }),
      (value, argName): 'repo' | 'cwd' | undefined => {
        if (value === undefined) return undefined;
        if (value === 'repo' || value === 'cwd') return value;
        throw new Error(`${argName} must be 'repo' or 'cwd'`);
      },
    ],
    (_event, dirPath: string, filePath: string, staged: boolean, base?: string, pathScope?: 'repo' | 'cwd') => {
      return pathScope
        ? gitService.getFileDiff(dirPath, filePath, staged, base, undefined, pathScope)
        : gitService.getFileDiff(dirPath, filePath, staged, base);
    }, IPC.GIT.DIFF,
  ));

  ipcMain.handle(IPC.GIT.STASH, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => {
    return gitService.stash(dirPath);
  }, IPC.GIT.STASH));

  ipcMain.handle(IPC.GIT.STASH_POP, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => {
    return gitService.stashPop(dirPath);
  }, IPC.GIT.STASH_POP));

  ipcMain.handle(IPC.GIT.LIST_WORKTREES, withHostValidatedArgs([stringArg()], async (_event, dirPath: string) => {
    return deferInvocation(() => gitService.listWorktrees(dirPath));
  }, IPC.GIT.LIST_WORKTREES));

  ipcMain.handle(IPC.GIT.LOG, withHostValidatedArgs(
    [stringArg(), numberArg({ integer: true, min: 1, optional: true }), numberArg({ integer: true, min: 0, optional: true })],
    async (_event, dirPath: string, limit?: number, offset?: number) => {
      return deferInvocation(() => gitService.getLog(dirPath, limit, offset));
    }, IPC.GIT.LOG,
  ));

  ipcMain.handle(IPC.GIT.SHOW_COMMIT, withHostValidatedArgs([stringArg(), stringArg()], async (_event, dirPath: string, hash: string) => {
    return deferInvocation(() => gitService.showCommit(dirPath, hash));
  }, IPC.GIT.SHOW_COMMIT));

  ipcMain.handle(IPC.GIT.COMMIT_DIFF, withHostValidatedArgs([stringArg(), stringArg(), stringArg()], async (_event, dirPath: string, hash: string, filePath: string) => {
    return deferInvocation(() => gitService.getCommitFileDiff(dirPath, hash, filePath));
  }, IPC.GIT.COMMIT_DIFF));

  ipcMain.handle(IPC.GIT.HEAD_SHA, withHostValidatedArgs([stringArg()], async (_event, dirPath: string) => {
    return deferInvocation(() => gitService.getHeadSha(dirPath));
  }, IPC.GIT.HEAD_SHA));

  ipcMain.handle(IPC.GIT.DIFF_NUMSTAT, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true, maxLength: 256 })],
    async (_event, dirPath: string, base?: string) => {
      return deferInvocation(() => gitService.getDiffNumstat(dirPath, base, undefined, true));
    }, IPC.GIT.DIFF_NUMSTAT,
  ));
  ipcMain.handle(IPC.GIT.BRANCH_CHANGES, withHostValidatedArgs([stringArg(), stringArg({ optional: true, maxLength: 256 }), booleanArg({ optional: true })], async (_event, dirPath: string, base?: string, counts?: boolean) => {
    return deferInvocation(() => gitService.getBranchChanges(dirPath, base, !!counts, undefined, true));
  }, IPC.GIT.BRANCH_CHANGES));

  ipcMain.handle(IPC.GIT.BRANCH_LOG, withHostValidatedArgs([stringArg(), stringArg({ optional: true, maxLength: 256 })], async (_event, dirPath: string, base?: string) => {
    return deferInvocation(() => gitService.getBranchLog(dirPath, base));
  }, IPC.GIT.BRANCH_LOG));

  ipcMain.handle(IPC.GIT.BRANCH_FILE_PATCH, withHostValidatedArgs([stringArg(), stringArg(), stringArg({ optional: true, maxLength: 256 })], async (_event, dirPath: string, filePath: string, base?: string) => {
    return deferInvocation(() => gitService.getBranchFilePatch(dirPath, filePath, base));
  }, IPC.GIT.BRANCH_FILE_PATCH));

  ipcMain.handle(IPC.GIT.PULL_REQUEST_INFO, withHostValidatedArgs([stringArg()], async (_event, dirPath: string) => {
    return deferInvocation(() => gitService.getPullRequestInfo(dirPath));
  }, IPC.GIT.PULL_REQUEST_INFO));

  ipcMain.handle(IPC.GIT.PUSH_BRANCH, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => {
    return gitService.pushUpstream(dirPath);
  }, IPC.GIT.PUSH_BRANCH));

  // Opens only this repo's GitHub pull request or compare page (checked in openPullRequest).
  ipcMain.handle(IPC.GIT.OPEN_PULL_REQUEST, withHostValidatedArgs([stringArg(), stringArg({ maxLength: 2048 })], (_event, dirPath: string, url: string) => {
    return gitService.openPullRequest(dirPath, url, (u) => shell.openExternal(u));
  }, IPC.GIT.OPEN_PULL_REQUEST));

  ipcMain.handle(IPC.GIT.GITHUB_REPO, withHostValidatedArgs([stringArg()], async (_event, dirPath: string) => {
    return deferInvocation(() => gitService.getGithubRepo(dirPath, true));
  }, IPC.GIT.GITHUB_REPO));

  // The service validates repo, kind and id before anything reaches gh.
  ipcMain.handle(IPC.GIT.GITHUB_REF, withHostValidatedArgs(
    [stringArg({ maxLength: 201 }), stringArg({ maxLength: 16 }), stringArg({ maxLength: 40 })],
    (_event, repo: string, kind: string, id: string) => getGithubRef(repo, kind as GithubRefKind, id), IPC.GIT.GITHUB_REF,
  ));
}
