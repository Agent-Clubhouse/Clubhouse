/** What a repository is and where it stands: its folders, worktrees, branches, commits and remote. */
import * as fs from 'fs';
import { projectGitEnv } from './project-git-env';
import * as path from 'path';
import type { GitOp } from '../../shared/telemetry/attributes';
import { GitWorktreeEntry } from '../../shared/types';
import { classifyGitFailure, type GitFailure } from '../telemetry/workspace';
import { gitExec, gitOp, readBlobBytes, tryGitExec } from './git-exec';
import { type IndexEntry, readIndexEntries as readGitIndexEntries, type SessionConfigGit } from './session-config-git';

export const sessionGit = (cwd: string): SessionConfigGit => ({
  text: (args) => gitExec(args, cwd, undefined, 'diff', undefined, true),
  blob: (oid) => readBlobBytes(cwd, oid),
  hasCommit: async (ref) => (await resolveTreeCommit(cwd, ref)) !== null,
});

export async function resolveRepoTopRoot(dirPath: string, op: GitOp): Promise<string> {
  const top = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, op);
  return top && path.isAbsolute(top) ? top : dirPath;
}

/**
 * Check whether a directory is inside a git work tree.
 * Uses `git rev-parse --is-inside-work-tree` which naturally walks up parent
 * directories, so a project that is a subfolder of a repo is correctly detected.
 */
export async function isInsideGitRepo(dirPath: string, discoverFromDirectory = false): Promise<boolean> {
  return (await tryGitExec(['rev-parse', '--is-inside-work-tree'], dirPath, 'other', false, false, discoverFromDirectory ? projectGitEnv() : undefined)) === 'true';
}

/** Status reads must distinguish a missing repository from an unavailable probe. */
export async function probeGitRepo(dirPath: string, coalesceReads = false, discoverFromDirectory = false): Promise<
  { inside: boolean; outsideWorktree?: true } | { error: GitFailure; detail?: string }
> {
  try {
    const out = await gitExec(['rev-parse', '--is-inside-work-tree'], dirPath, undefined, 'other', undefined, false, coalesceReads, discoverFromDirectory ? projectGitEnv() : undefined);
    if (out.trim() === 'true') return { inside: true };
    if (out.trim() === 'false') return { inside: false, outsideWorktree: true };
    return { error: { errorType: 'nonzero_exit', timedOut: false }, detail: 'Git returned an unexpected worktree status.' };
  } catch (error) {
    // telemetry-exempt: git probe; not-a-repo or a classified failure is returned to the caller
    const failure = classifyGitFailure(error);
    if (failure.errorType === 'not_a_repo' && typeof (error as { code?: unknown } | null)?.code !== 'string') return { inside: false };
    const detail = gitCreationFailureDetail(error);
    return { error: failure, ...(detail && { detail }) };
  }
}

/** Closed diagnostic strings. Raw Git output can include paths, config contents, and credentials. */
export function gitCreationFailureDetail(error: unknown): string | undefined {
  const { code, stderr } = (error ?? {}) as { code?: string | number; stderr?: string };
  if (code === 'ENOENT') return 'Git could not start because the executable or working directory is missing.';
  if (code === 'EACCES' || code === 'EPERM') return 'Permission to run Git or read the repository was denied.';
  if (/dubious ownership/i.test(stderr ?? '')) return 'Git refused the repository because of its ownership.';
  if (/bad config|bad line|invalid gitfile|invalid ref|corrupt|unable to resolve reference/i.test(stderr ?? '')) return 'Git reported invalid repository configuration or metadata.';
  if (/\.lock\b|unable to lock/i.test(stderr ?? '')) return 'Git reported a lock conflict.';
  // The record can hold unfinished work of a deleted agent (agent-folder-removal.ts), so prune is not the first advice.
  if (/is a missing but (locked|already registered) worktree/i.test(stderr ?? '')) {
    return 'Git still has a record of a deleted folder with this name. Choose another name, or put that folder back. To drop the record, and what only it holds, unlock it with "git worktree unlock" if it is locked, then run "git worktree prune".';
  }
  if (/already (checked out|used by worktree)/i.test(stderr ?? '')) return 'Git reported that the branch is already checked out.';
  if (/branch .*already exists/i.test(stderr ?? '')) return 'Git reported that the branch already exists.';
  if (/permission denied|operation not permitted/i.test(stderr ?? '')) return 'Git reported a repository permission error.';
  return undefined;
}

/**
 * The repository work tree root (`git rev-parse --show-toplevel`) for `dirPath`.
 * Distinguishes a folder outside a repository from other git failures.
 */
export async function probeRepoTopLevel(dirPath: string): Promise<{ top: string } | { notRepo: true } | { error: GitFailure }> {
  try {
    const out = (await gitExec(['rev-parse', '--show-toplevel'], dirPath, undefined, 'status')).trim();
    return out ? { top: out } : { notRepo: true };
  } catch (error) {
    // telemetry-exempt: git probe; not-a-repo or a classified failure is returned to the caller
    const failure = classifyGitFailure(error);
    return failure.errorType === 'not_a_repo' ? { notRepo: true } : { error: failure };
  }
}

/**
 * The repository's shared git directory (`git rev-parse --git-common-dir`),
 * absolute and with symlinks resolved, or null when `dirPath` is not in a git
 * work tree. Every worktree of one repository gives the same answer, so two
 * projects with the same common dir are the same repository (#2511).
 */
export async function findGitCommonDir(dirPath: string, discoverFromDirectory = false): Promise<string | null> {
  const out = await tryGitExec(['rev-parse', '--git-common-dir'], dirPath, 'other', false, false, discoverFromDirectory ? projectGitEnv() : undefined);
  if (!out) return null;
  const resolved = path.resolve(dirPath, out);
  try {
    return await fs.promises.realpath(resolved);
  } catch {
    // telemetry-exempt: git named it, so it exists; a failed realpath keeps the plain path.
    return resolved;
  }
}

/**
 * A repository's default branch: origin's (origin/HEAD) when known, else the
 * branch checked out in `dirPath`. Null when neither is there (not a
 * repository, or a detached HEAD with no origin/HEAD).
 */
export async function getDefaultBranch(dirPath: string): Promise<string | null> {
  const originHead = await tryGitExec(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], dirPath, 'other');
  if (originHead) return originHead.replace(/^origin\//, '');
  return (await tryGitExec(['symbolic-ref', '--quiet', '--short', 'HEAD'], dirPath, 'other')) || null;
}

/**
 * The repository's origin URL, with any user name or token taken out, or null
 * when there is no origin (or no repository).
 */
export async function getOriginUrl(dirPath: string): Promise<string | null> {
  const url = await tryGitExec(['config', '--get', 'remote.origin.url'], dirPath, 'other');
  return url ? stripUrlCredentials(url) : null;
}

/**
 * A remote URL without the secrets some carry: a URL's password, query and
 * fragment (where tokens go), and its user name except over ssh, where the
 * user (usually `git`) is no secret. An scp-style `user@host:path` or a local
 * path has none of these and is kept as it is.
 */
export function stripUrlCredentials(url: string): string {
  const trimmed = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (!scheme) return trimmed;
  const keepsUser = /(^|\+)ssh(\+|$)/i.test(scheme[1]);
  // Everything before the last @ of the authority is user info, even with an unencoded @ in a token.
  const rest = trimmed.slice(scheme[0].length);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const pathPart = (authorityEnd === -1 ? '' : rest.slice(authorityEnd)).replace(/[?#].*$/s, '');
  const at = authority.lastIndexOf('@');
  const host = at === -1 ? authority : authority.slice(at + 1);
  const user = at === -1 ? '' : authority.slice(0, at).split(':')[0];
  return `${scheme[0]}${keepsUser && user ? `${user}@` : ''}${host}${pathPart}`;
}

/**
 * List git worktrees for a repository.
 * Returns the main worktree plus any linked worktrees.
 */
export async function listWorktrees(dirPath: string): Promise<GitWorktreeEntry[]> {
  return gitOp('worktree_list', async () => ({ value: await readWorktrees(dirPath) }));
}

async function readWorktrees(dirPath: string): Promise<GitWorktreeEntry[]> {
  const output = await gitExec(['worktree', 'list', '--porcelain'], dirPath, undefined, 'worktree_list');
  const entries: GitWorktreeEntry[] = [];
  let current: Partial<GitWorktreeEntry> = {};

  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      current.path = line.slice('worktree '.length);
    } else if (line === 'bare') {
      current.isBare = true;
    } else if (line.startsWith('branch ')) {
      // branch refs/heads/main → main
      const ref = line.slice('branch '.length);
      current.branch = ref.replace('refs/heads/', '');
    } else if (line === '') {
      // Empty line terminates a worktree block
      const { path: wtPath, branch = '', isBare = false } = current;
      if (wtPath) entries.push({ path: wtPath, label: wtPath.replace(/\/+$/, '').split('/').pop() || wtPath, branch, isBare });
      current = {};
    }
  }

  return entries;
}

/** The checked-out branch, or null when there is none (not a repository, or a detached HEAD). */
export async function getCurrentBranch(dirPath: string): Promise<string | null> {
  const head = await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, 'status');
  return head && head !== 'HEAD' ? head : null;
}

/**
 * The branch HEAD is on, by its full ref, so it names the branch as the git watcher reports it
 * (#5627): `rev-parse --abbrev-ref` answers `heads/x` when a tag `x` also exists. Linked worktrees
 * read their own HEAD. Null when detached, not a repository, or git can't say.
 */
export async function getCheckedOutBranch(dirPath: string): Promise<string | null> {
  const ref = await tryGitExec(['symbolic-ref', '-q', 'HEAD'], dirPath, 'status');
  if (!ref?.startsWith('refs/heads/')) return null;
  const branch = ref.slice('refs/heads/'.length);
  // Reftable's placeholder HEAD, as the watcher's parseHead.
  return branch && branch !== '.invalid' ? branch : null;
}

/**
 * A folder's branch as getGitInfo reports it, in one git process: 'HEAD' when
 * detached, null outside a work tree. Throws when git can't say, which includes
 * a repository with no commits.
 */
export async function readWorkTreeBranch(dirPath: string): Promise<string | null> {
  try {
    const out = await gitExec(['rev-parse', '--is-inside-work-tree', '--abbrev-ref', 'HEAD'], dirPath, undefined, 'status');
    const [inside, branch = ''] = out.split('\n').map((line) => line.trim());
    return inside === 'true' ? branch : null;
  } catch (error) {
    if (classifyGitFailure(error).errorType === 'not_a_repo') return null;
    throw error;
  }
}

/**
 * HEAD commit sha of the repository containing `dirPath`, or null when it is
 * not a repository or has no commits yet.
 */
export async function getHeadSha(dirPath: string): Promise<string | null> {
  const sha = await tryGitExec(['rev-parse', '--verify', 'HEAD'], dirPath, 'head_sha');
  return sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

/** Resolve a ref expression (such as `HEAD` or `<sha>^`) to a commit sha, or null when absent. */
export async function resolveTreeCommit(dirPath: string, ref: string): Promise<string | null> {
  if (!ref || ref.startsWith('-') || ref.includes(':') || ref.includes('\0')) return null;
  const sha = await tryGitExec(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dirPath, 'diff');
  return sha && /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
}

/** Read one exact tree entry (`mode` and `oid`) at `commitSha` using a literal pathspec. */
export async function readTreeEntry(dirPath: string, commitSha: string, repoRel: string): Promise<{ mode: string; oid: string } | null> {
  if (!/^[0-9a-f]{40,64}$/i.test(commitSha)) throw new Error('Invalid commit sha');
  const raw = await gitExec(['ls-tree', '-z', commitSha, '--', repoRel], dirPath, undefined, 'diff', undefined, true);
  for (const item of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(item);
    if (match && match[4] === repoRel) return { mode: match[1], oid: match[3] };
  }
  return null;
}

/** Read index stage entries for `repoRel` using a literal pathspec. */
export function readIndexEntries(dirPath: string, repoRel: string): Promise<IndexEntry[]> {
  return readGitIndexEntries(sessionGit(dirPath), repoRel);
}

/** Read the exact raw blob content for `oid` without trimming whitespace. */
export async function readBlobRaw(dirPath: string, oid: string): Promise<string> {
  if (!/^[0-9a-f]{40,64}$/i.test(oid)) throw new Error('Invalid blob oid');
  return gitExec(['cat-file', 'blob', oid], dirPath, undefined, 'diff');
}

/**
 * The full sha of the commit that `sha` (a full or short hex object name) names
 * in the repository at `dirPath`, or null. Revision expressions are refused, and
 * so is a ref spelled like a sha: the commit it names doesn't start with it.
 */
export async function resolveCommitSha(dirPath: string, sha: string): Promise<string | null> {
  if (!/^[0-9a-f]{4,64}$/i.test(sha)) return null;
  const full = await tryGitExec(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], dirPath, 'head_sha');
  return full && full.toLowerCase().startsWith(sha.toLowerCase()) ? full : null;
}
