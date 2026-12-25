/** A checkout's branch, changed files and latest commits. */
import { ATTR, countBucket } from '../../shared/telemetry/attributes';
import { GitInfo, GitLogEntry, GitStatusFile } from '../../shared/types';
import { isTelemetryActive, replaySpan, tel } from '../telemetry/facade';
import type { GitFailure } from '../telemetry/workspace';
import { matchesPathPrefix, pathScopeArgs } from './git-arguments';
import { NUMSTAT_MAX_BUFFER, run, runResultDetailed } from './git-exec';
import { chooseRemote } from './git-remotes';
import { probeGitRepo, resolveRepoTopRoot } from './git-repo';
import { classifyStatusSessionConfigRow, touchesSessionConfig } from './git-session-config';
import { CONFLICT_CODES, parseStatusZ } from './session-config-git';

/**
 * Polled every few seconds per git widget. Never a span (spec §4.8): a
 * duration histogram bucketed by changed-file count, a poll counter, and a
 * Detailed-level exemplar span only when one poll takes over 2 s.
 */
export async function getGitInfo(dirPath: string, pathPrefix?: string, coalesceReads = false): Promise<GitInfo> {
  if (!isTelemetryActive()) return readGitInfo(dirPath, pathPrefix, coalesceReads);
  const startMs = Date.now();
  const info = await readGitInfo(dirPath, pathPrefix, coalesceReads);
  const endMs = Date.now();
  const files = [ATTR.gitStatusFileCount(countBucket(info.status.length))];
  tel.count('clubhouse.git.status.polls');
  tel.count('clubhouse.git.status.duration', (endMs - startMs) / 1000, files);
  if (endMs - startMs > SLOW_STATUS_MS) {
    replaySpan({ name: 'clubhouse.git.status.slow', startMs, endMs, attrs: files, outcome: 'ok' });
  }
  return info;
}

const SLOW_STATUS_MS = 2000;

function statusReadError(failure?: GitFailure): NonNullable<GitInfo['statusError']> {
  return failure?.errorType === 'timeout' ? 'timeout' : failure?.errorType === 'max_buffer' ? 'too_large' : 'failed';
}

const emptyGitInfo = (hasGit: boolean): GitInfo => ({ branch: '', branches: [], status: [], log: [], hasGit, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false });

/** Entries of a `git log` printed as `%H|||%h|||%s|||%an|||%ar`. */
export function parseLogLines(raw: string): GitLogEntry[] {
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, shortHash, subject, author, date] = line.split('|||');
      return { hash, shortHash, subject, author, date };
    });
}

async function readGitInfo(dirPath: string, pathPrefix?: string, coalesceReads = false): Promise<GitInfo> {
  const scopeArgs = pathScopeArgs(pathPrefix);
  const probe = await probeGitRepo(dirPath, coalesceReads);
  if ('error' in probe) {
    return { ...emptyGitInfo(true), statusError: statusReadError(probe.error) };
  }
  const hasGit = probe.inside;
  if (!hasGit) {
    return emptyGitInfo(false);
  }

  const literal = !!pathPrefix;

  // Run independent git commands in parallel
  const [branchRead, branchesRaw, statusRead, logRaw, remoteRaw, stashRaw] = await Promise.all([
    runResultDetailed(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, undefined, 'status', false, undefined, false, coalesceReads),
    run(['branch', '--no-color'], dirPath, 'status', false, coalesceReads),
    runResultDetailed(['status', '--porcelain=v1', '-z', '-uall', ...scopeArgs], dirPath, undefined, 'status', true, NUMSTAT_MAX_BUFFER, literal, coalesceReads),
    run(['log', '--oneline', '--format=%H|||%h|||%s|||%an|||%ar', '-20', ...scopeArgs], dirPath, 'status', literal, coalesceReads),
    run(['remote'], dirPath, 'status', false, coalesceReads),
    run(['stash', 'list'], dirPath, 'status', false, coalesceReads),
  ]);

  const branch = branchRead.value.ok ? branchRead.value.message : '';
  const statusError = !statusRead.value.ok ? statusReadError(statusRead.failure)
    : !branchRead.value.ok ? statusReadError(branchRead.failure) : undefined;
  const statusRaw = !statusError && statusRead.value.ok ? statusRead.value.message : '';

  const branches = branchesRaw
    .split('\n')
    .map((b) => b.replace(/^\*?\s+/, '').trim())
    .filter(Boolean);

  let hasConflicts = false;
  const status: GitStatusFile[] = [];
  let topRoot: string | undefined;
  for (const { x, y, path: filePath, origPath: from } of parseStatusZ(statusRaw)) {
    if (!matchesPathPrefix(filePath, pathPrefix)) continue;
    const origPath = from && !matchesPathPrefix(from, pathPrefix) ? undefined : from;
    const statusCode = `${x}${y}`.trim();
    if (touchesSessionConfig(filePath, origPath)) {
      topRoot ??= await resolveRepoTopRoot(dirPath, 'status');
      const keep = await classifyStatusSessionConfigRow(topRoot, x, y, statusCode, filePath, origPath);
      if (!keep) continue;
    }
    if (CONFLICT_CODES.has(statusCode)) hasConflicts = true;
    status.push({ path: filePath, status: statusCode, staged: x !== ' ' && x !== '?', ...(origPath ? { origPath } : {}) });
  }

  const log = parseLogLines(logRaw);

  // Remote tracking info: the remote Push and Pull use (#4459).
  const remote = branch ? await chooseRemote(dirPath, remoteRaw, branch, 'status', coalesceReads).catch((): null => null) ?? '' : '';
  let ahead = 0;
  let behind = 0;
  if (remote && branch) {
    const abRaw = await run(['rev-list', '--left-right', '--count', `${remote}/${branch}...HEAD`], dirPath, 'status', false, coalesceReads);
    if (abRaw) {
      const parts = abRaw.split(/\s+/);
      behind = parseInt(parts[0], 10) || 0;
      ahead = parseInt(parts[1], 10) || 0;
    }
  }

  // Stash count
  const stashCount = stashRaw ? stashRaw.split('\n').filter(Boolean).length : 0;

  return { branch, branches, status, log, hasGit, ahead, behind, remote, stashCount, hasConflicts, ...(statusError && { statusError }) };
}
