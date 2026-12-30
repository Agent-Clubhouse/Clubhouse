import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import type { BranchChanges, BranchFilePatch, PullRequestInfo } from '../shared/git-branch';
import type { GithubRefKind, GithubRefResult } from '../shared/github-ref';
import type { ProjectOverview } from '../shared/project-overview';
import type { GitLogEntry, GitNumstatEntry, GitOpResult } from '../shared/types';

export const git = {
  git: {
  info: request<[dirPath: string]>(IPC.GIT.INFO, 1),
  stage: request<[dirPath: string, filePath: string]>(IPC.GIT.STAGE, 2),
  unstage: request<[dirPath: string, filePath: string]>(IPC.GIT.UNSTAGE, 2),
  stageAll: request<[dirPath: string]>(IPC.GIT.STAGE_ALL, 1),
  discard: request<[dirPath: string, filePath: string, isUntracked: boolean]>(IPC.GIT.DISCARD, 3),
  commit: request<[dirPath: string, message: string]>(IPC.GIT.COMMIT, 2),
  /** `base` (a sha) replaces HEAD as the original side. */
  diff: (dirPath: string, filePath: string, staged: boolean, base?: string, pathScope?: 'repo' | 'cwd') =>
    pathScope
      ? ipcRenderer.invoke(IPC.GIT.DIFF, dirPath, filePath, staged, base, pathScope)
      : ipcRenderer.invoke(IPC.GIT.DIFF, dirPath, filePath, staged, base),
  listWorktrees: request<[dirPath: string]>(IPC.GIT.LIST_WORKTREES, 1),
  showCommit: request<[dirPath: string, hash: string]>(IPC.GIT.SHOW_COMMIT, 2),
  commitDiff: request<[dirPath: string, hash: string, filePath: string]>(IPC.GIT.COMMIT_DIFF, 3),
  /** HEAD sha of the repo containing `dirPath`, or null. */
  headSha: request<[dirPath: string], string | null>(IPC.GIT.HEAD_SHA, 1),
  /** Working tree vs `base` (default HEAD) line counts, plus untracked files. */
  diffNumstat: (dirPath: string, base?: string): Promise<GitNumstatEntry[]> =>
    ipcRenderer.invoke(IPC.GIT.DIFF_NUMSTAT, dirPath, base ?? undefined),
  /** The branch against its merge base with main, uncommitted work included (#2032). */
  branchChanges: request<[dirPath: string, base?: string, counts?: boolean], BranchChanges>(IPC.GIT.BRANCH_CHANGES, 3),
  branchFilePatch: request<[dirPath: string, filePath: string, base?: string], BranchFilePatch>(IPC.GIT.BRANCH_FILE_PATCH, 3),
  branchLog: request<[dirPath: string, base?: string], GitLogEntry[]>(IPC.GIT.BRANCH_LOG, 2),
  pullRequestInfo: request<[dirPath: string], PullRequestInfo>(IPC.GIT.PULL_REQUEST_INFO, 1),
  projectOverview: request<[dirPath: string, forceRefresh?: boolean], ProjectOverview>(IPC.GIT.PROJECT_OVERVIEW, 2),
  /** Push HEAD to origin and set its upstream. */
  pushBranch: request<[dirPath: string], GitOpResult>(IPC.GIT.PUSH_BRANCH, 1),
  /** Open the branch's pull request or compare page; refused unless it's this repo's on GitHub. */
  openPullRequest: request<[dirPath: string, url: string], GitOpResult>(IPC.GIT.OPEN_PULL_REQUEST, 2),
  /** "owner/repo" of the directory's GitHub remote, or null. */
  githubRepo: request<[dirPath: string], string | null>(IPC.GIT.GITHUB_REPO, 1),
  /** A GitHub pull request, issue or commit, through gh; cached in main. `id` is the number or sha. */
  githubRef: request<[repo: string, kind: GithubRefKind, id: string], GithubRefResult>(IPC.GIT.GITHUB_REF, 3),
  },
};
