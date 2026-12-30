/** A branch's pull request on GitHub: finding it, its state, and opening one. */
import { execFile as nodeExecFile } from 'child_process';
import type { PullRequestInfo } from '../../shared/git-branch';
import type { GitOp } from '../../shared/telemetry/attributes';
import { GitOpResult } from '../../shared/types';
import { getShellEnvironment } from '../util/shell';
import { resolveMergeBase } from './git-branch-changes';
import { gitOp, refused, tryGitExec } from './git-exec';
import { resolvePushRemote } from './git-remotes';

/**
 * Turn a GitHub remote URL into "owner/repo": https://github.com/o/r(.git),
 * git@github.com:o/r(.git) or ssh://git@github.com/o/r(.git). Null for any
 * other host or shape; owner and repo are limited to [\w.-].
 */
export function githubRepoOf(remoteUrl: string): string | null {
  const m = remoteUrl.trim().match(/^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (!m || m[1] === '.' || m[1] === '..' || m[2] === '.' || m[2] === '..') return null;
  return `${m[1]}/${m[2]}`;
}

/**
 * The "owner/repo" of the GitHub remote of the repo at `dirPath` (origin, else
 * the only remote), or null when it has none on github.com (#2351).
 */
export async function getGithubRepo(dirPath: string, coalesceReads = false): Promise<string | null> {
  const remote = await resolvePushRemote(dirPath, undefined, 'pr_info', coalesceReads).catch((): null => null);
  const remoteUrl = remote ? await tryGitExec(['remote', 'get-url', '--', remote], dirPath, 'pr_info', false, coalesceReads) : null;
  return remoteUrl ? githubRepoOf(remoteUrl) : null;
}

/**
 * Whether `url` is a GitHub pull request or compare page of `repo`
 * ("owner/repo"), the only pages the review opens.
 */
export function isPullRequestUrlFor(url: string, repo: string): boolean {
  return pullRequestHref(url, repo) !== null;
}

/** The normalized href of a GitHub pull request or compare page of `repo`, or null for anything else. */
function pullRequestHref(url: string, repo: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    // telemetry-exempt: not a URL at all; the caller refuses it as a validation failure, which its span records.
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.username || u.password || u.port) return null;
  const [owner, name, kind, ...rest] = u.pathname.split('/').filter(Boolean);
  const [wantOwner, wantName] = repo.split('/');
  if (!owner || !name || owner.toLowerCase() !== wantOwner.toLowerCase() || name.toLowerCase() !== wantName.toLowerCase()) return null;
  const ok = kind === 'pull' ? rest.length >= 1 && /^\d+$/.test(rest[0]) : kind === 'compare' && rest.length >= 1;
  return ok ? u.href : null;
}

/**
 * Open a verified pull request or compare page for this checkout. Branch review
 * uses the branch's upstream, while project Overview uses the default remote.
 * `open` is shell.openExternal, passed in by the handler.
 */
export async function openPullRequest(dirPath: string, url: string, open: (url: string) => Promise<void>, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp<GitOpResult>('open_pr', async () => {
    // The same remote getPullRequestInfo built the URL from: the branch's upstream first.
    const branch = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, 'open_pr');
    const remote = await resolvePushRemote(dirPath, branch && branch !== 'HEAD' ? branch : undefined);
    const remoteUrl = remote ? await tryGitExec(['remote', 'get-url', '--', remote], dirPath, 'open_pr') : null;
    const repo = remoteUrl ? githubRepoOf(remoteUrl) : null;
    let href = repo ? pullRequestHref(url, repo) : null;
    if (!href && branch && branch !== 'HEAD') {
      const projectRepo = await getGithubRepo(dirPath);
      if (projectRepo) href = pullRequestHref(url, projectRepo);
    }
    if (!href) return refused('That page isn\u2019t this repository\u2019s pull request on GitHub.');
    // The parsed, normalized URL, never the raw string that was checked.
    await beforeEffect?.();
    await open(href);
    return { value: { ok: true, message: '' } };
  });
}

/** Run `gh`; null when it's missing, signed out or fails. */
export function ghExec(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    nodeExecFile('gh', args, { cwd, encoding: 'utf-8', timeout: 10_000, env: getShellEnvironment() }, (err, stdout) => {
      // gh is optional; without it (or signed out) the review offers the compare page instead.
      if (err) resolve(null);
      else resolve((stdout as string).trim());
    });
  });
}

/**
 * Where the branch stands with its remote and pull request, for the review's
 * footer: whether it's pushed, an open PR if `gh` can find one, and the
 * GitHub page that opens a new one.
 */
export async function getPullRequestInfo(dirPath: string): Promise<PullRequestInfo> {
  const op: GitOp = 'pr_info';
  const root = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  if (!root) return { available: false };
  const branch = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], root, op);
  if (!branch || branch === 'HEAD') return { available: true };
  if (branch.startsWith('-') || branch.includes('\0')) return { available: true };
  const remote = await resolvePushRemote(root, branch);
  const [resolved, remoteUrl, remoteRef] = await Promise.all([
    resolveMergeBase(root),
    remote ? tryGitExec(['remote', 'get-url', '--', remote], root, op) : Promise.resolve(null),
    remote ? tryGitExec(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`], root, op) : Promise.resolve(null),
  ]);
  const unpushed = remote && remoteRef ? Number(await tryGitExec(['rev-list', '--count', `refs/remotes/${remote}/${branch}..HEAD`], root, op)) || 0 : undefined;
  const repo = remoteUrl ? githubRepoOf(remoteUrl) : null;
  const info: PullRequestInfo = {
    available: true, branch, base: resolved?.name, remote: remote ?? undefined, hasRemote: !!remoteUrl, github: !!repo, pushed: !!remoteRef, unpushed,
  };
  if (repo && resolved) {
    const [owner, name] = repo.split('/').map(encodeURIComponent);
    info.compareUrl = `https://github.com/${owner}/${name}/compare/${encodeURIComponent(resolved.name)}...${encodeURIComponent(branch)}?expand=1`;
  }
  if (repo) {
    // --head=<branch> and --repo=<repo> keep both values out of option position; only open PRs count.
    const raw = await ghExec(root, ['pr', 'list', `--repo=${repo}`, `--head=${branch}`, '--state=open', '--limit=1', '--json=url,number,state']);
    if (raw) {
      try {
        const [pr] = JSON.parse(raw) as Array<{ url?: string; number?: number; state?: string }>;
        if (pr?.url && isPullRequestUrlFor(pr.url, repo)) info.pr = { url: pr.url, number: pr.number ?? 0, state: (pr.state ?? 'OPEN').toLowerCase() };
      } catch {
        // telemetry-exempt: unexpected gh output; the footer just offers to open a PR.
      }
    }
  }
  return info;
}
