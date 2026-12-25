/** The commit log, and what one commit changed. */
import { GitCommitDetail, GitCommitFileEntry, GitLogEntry } from '../../shared/types';
import { filterSessionConfigSideOrThrow, isSessionConfigPath } from './clubhouse-session-config';
import { matchesPathPrefix, normalizeGitRelPath, pathScopeArgs, validateCommitHash, validateFilePath } from './git-arguments';
import { gitOp, NUMSTAT_MAX_BUFFER, run, runResultDetailed } from './git-exec';
import { showText } from './git-file-diff';
import { resolveRepoTopRoot } from './git-repo';
import { readSessionConfigTreeSide, reconcileSessionConfigSides, touchesSessionConfig } from './git-session-config';
import { parseLogLines } from './git-status';

/**
 * Get paginated git log with optional offset.
 * Returns an array of GitLogEntry objects.
 */
export async function getLog(
  dirPath: string,
  limit: number = 50,
  offset: number = 0,
  pathPrefix?: string,
): Promise<GitLogEntry[]> {
  const scopeArgs = pathScopeArgs(pathPrefix);
  const safeLimit = Math.max(1, Math.min(limit, 500));
  const safeOffset = Math.max(0, offset);
  const raw = await run(
    ['log', '--format=%H|||%h|||%s|||%an|||%ar', `-${safeLimit}`, `--skip=${safeOffset}`, '-M', ...scopeArgs],
    dirPath,
    'other',
    !!pathPrefix,
  );
  return parseLogLines(raw);
}

/**
 * Show the files changed in a specific commit.
 * Returns a GitCommitDetail with the list of affected files.
 */
export async function showCommit(dirPath: string, hash: string, pathPrefix?: string): Promise<GitCommitDetail> {
  return gitOp('show_commit', async () => ({ value: await readCommit(dirPath, hash, pathPrefix) }));
}

/** Records of `--name-status -z` output; a rename or copy has its old path too. */
export function* nameStatusRecords(raw: string): Generator<{ status: string; path: string; origPath?: string }> {
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    const origPath = /^[RC]/.test(status) ? parts[i++] ?? '' : undefined;
    const filePath = parts[i++] || origPath;
    if (filePath) yield { status, path: filePath, origPath };
  }
}

async function readCommit(dirPath: string, hash: string, pathPrefix?: string): Promise<GitCommitDetail> {
  validateCommitHash(hash);
  const scopeArgs = pathScopeArgs(pathPrefix);
  const { value } = await runResultDetailed(
    ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', '-z', hash, ...scopeArgs],
    dirPath,
    undefined,
    'show_commit',
    true,
    NUMSTAT_MAX_BUFFER,
    !!pathPrefix,
  );
  // git's own text stays in the log above; callers only learn the commit couldn't be read.
  if (!value.ok) return { hash, files: [], unreadable: true };
  const rawFiles: GitCommitFileEntry[] = [];
  for (const { status, origPath, path: filePath } of nameStatusRecords(value.message)) {
    if (!matchesPathPrefix(filePath, pathPrefix)) continue;
    if (origPath === undefined) {
      rawFiles.push({ status, path: filePath });
    } else if (origPath && !matchesPathPrefix(origPath, pathPrefix)) {
      rawFiles.push({ status: 'A', path: filePath });
    } else {
      rawFiles.push({ status, origPath, path: filePath });
    }
  }

  if (!rawFiles.some((entry) => touchesSessionConfig(entry.path, entry.origPath))) return { hash, files: rawFiles };

  const topRoot = await resolveRepoTopRoot(dirPath, 'show_commit');
  const files: GitCommitFileEntry[] = [];
  for (const entry of rawFiles) {
    const pathIsSession = isSessionConfigPath(entry.path);
    const origIsSession = entry.origPath !== undefined && isSessionConfigPath(entry.origPath);
    if (!pathIsSession && !origIsSession) {
      files.push(entry);
      continue;
    }
    const beforeTarget = entry.origPath ?? entry.path;
    const before = await readSessionConfigTreeSide(topRoot, `${hash}^`, beforeTarget);
    const after = await readSessionConfigTreeSide(topRoot, hash, entry.path);
    if (pathIsSession && (!entry.origPath || origIsSession)) {
      // A link that moved leads to the same path, so only its name tells.
      const movedLink = entry.origPath !== undefined && typeof before?.link === 'string';
      if (!reconcileSessionConfigSides(entry.path, before, after).changed && !movedLink) continue;
    } else {
      // Renamed between a session config path and a non-session-config path.
      const sessionPath = origIsSession ? entry.origPath! : entry.path;
      filterSessionConfigSideOrThrow(sessionPath, before?.raw ?? null, beforeTarget);
      filterSessionConfigSideOrThrow(sessionPath, after?.raw ?? null, entry.path);
    }
    files.push(entry);
  }
  return { hash, files };
}

/**
 * Get the diff of a single file within a specific commit.
 * Returns the before/after content for use in a diff editor.
 */
export async function getCommitFileDiff(...args: Parameters<typeof readCommitFileDiff>): Promise<{ original: string; modified: string }> {
  return gitOp('diff', async () => ({ value: await readCommitFileDiff(...args) }));
}

async function readCommitFileDiff(dirPath: string, hash: string, filePath: string): Promise<{ original: string; modified: string }> {
  validateCommitHash(hash);
  validateFilePath(filePath);
  const repoRel = normalizeGitRelPath(filePath);

  if (isSessionConfigPath(repoRel)) {
    const topRoot = await resolveRepoTopRoot(dirPath, 'diff');
    const before = await readSessionConfigTreeSide(topRoot, `${hash}^`, repoRel);
    const after = await readSessionConfigTreeSide(topRoot, hash, repoRel);
    const { original, modified } = reconcileSessionConfigSides(repoRel, before, after);
    return { original, modified };
  }

  const original = await showText(`${hash}^:${repoRel}`, dirPath);
  const modified = await showText(`${hash}:${repoRel}`, dirPath);
  return { original, modified };
}
