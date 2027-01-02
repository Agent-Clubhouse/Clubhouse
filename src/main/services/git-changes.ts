/** Changing a checkout: staging, committing, stashing, discarding, and switching branch. */
import { execFile as nodeExecFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ATTR, type GitOp } from '../../shared/telemetry/attributes';
import { GitOpResult } from '../../shared/types';
import { isTelemetryActive, tel } from '../telemetry/facade';
import { classifyGitFailure } from '../telemetry/workspace';
import {
  filterSessionConfigSide, filterSessionConfigSideOrThrow, isEmptySessionConfigSkeleton, isSessionConfigPath, SESSION_CONFIG_EXCLUDE_SPECS,
  SessionConfigRefusalError,
} from './clubhouse-session-config';
import { validateBranchName, validateFilePath } from './git-arguments';
import { type Attempt, extractGitError, gitExec, gitOp, invalidateGitQueryCache, NUMSTAT_MAX_BUFFER, opRun, refused, runResultDetailed, tryGitExec } from './git-exec';
import { readSessionConfigSide, readSessionConfigTreeSide, reconcileSessionConfigSides, type SessionConfigSide, touchesSessionConfig } from './git-session-config';
import { logFailure } from './log-failure';
import { CONFLICT_CODES, indexMarkOptions, isGoneFromWorktree, parseStatusZ, type StatusZEntry } from './session-config-git';

export const unknownBranch = () => refused('Could not determine the current branch. Refresh git status and try again.');

export async function checkout(dirPath: string, branchName: string): Promise<GitOpResult> {
  return gitOp('checkout', async () => {
    validateBranchName(branchName);
    // The trailing `--` makes the name a branch only: a name that matches a file but
    // no branch is refused, never taken as a file to restore.
    const attempt = await runResultDetailed(['checkout', branchName, '--'], dirPath, undefined, 'checkout');
    if (!attempt.value.ok && /^fatal: invalid reference: /m.test(attempt.value.message)) {
      return { ...attempt, value: { ok: false, message: `There's no branch named ${branchName}.` } };
    }
    return attempt;
  });
}

/** One index change that stages a session config file's own content without what Clubhouse generated in it. */
type SessionConfigStageStep =
  | { kind: 'add'; path: string }
  | { kind: 'remove'; path: string }
  | { kind: 'head'; path: string; mode: string; oid: string }
  | { kind: 'content'; path: string; mode: string; content: string };

/** Whether `git add` passes over `rel` because it is outside the sparse checkout. A dry run is the only answer every git version gives. */
async function isOutsideSparseCheckout(topRoot: string, rel: string, op: GitOp): Promise<boolean> {
  try {
    await gitExec(['add', '--dry-run', '--', rel], topRoot, undefined, op, undefined, true);
    return false;
  } catch (err) {
    // telemetry-exempt: exit 1 is the answer; any other failure comes back when the file is staged.
    return (err as { code?: unknown } | null)?.code === 1;
  }
}

/** What `planSessionConfigStaging` found: index changes to make, and files only git can answer for, by refusing them. */
interface SessionConfigStagePlan {
  steps: SessionConfigStageStep[];
  refused: string[];
}

/**
 * What to stage for the session config files among `rows`, read before anything
 * changes. Throws `SessionConfigRefusalError` for one that has something left to
 * stage and can't be classified.
 *
 * Git's status decides what is left to stage, never the disk alone: a file can be
 * missing because a sparse checkout or skip-worktree left it out. Where git has
 * nothing to stage from the worktree, only what the index already holds is
 * checked, so generated entries staged earlier still come out.
 */
async function planSessionConfigStaging(topRoot: string, rows: StatusZEntry[], sparse: boolean, named: boolean, op: GitOp): Promise<SessionConfigStagePlan> {
  const steps: SessionConfigStageStep[] = [];
  const refused: string[] = [];
  const outside = async (rel: string) => sparse && await isOutsideSparseCheckout(topRoot, rel, op);
  for (const { x, y, path: rel, origPath } of rows) {
    const passedOver = y !== ' ' && await outside(rel);
    const fromIndex = y === ' ' || passedOver;
    if (origPath && isSessionConfigPath(origPath)) {
      if (!isSessionConfigPath(rel) && (fromIndex || !isGoneFromWorktree(x, y))) {
        // Under another name the status shows the file as it is, so its generated entries must go first.
        const moved = await readOwnSessionConfig(topRoot, origPath, rel, fromIndex);
        if (moved?.kind === 'omit' || moved?.kind === 'replace') throw new SessionConfigRefusalError('session_config_renamed', rel);
      }
      if (y === 'R' && !await outside(origPath)) steps.push({ kind: 'remove', path: origPath });
    }
    if (!isSessionConfigPath(rel)) continue;
    if (x === '?') {
      if (passedOver) {
        // Git names an untracked file it won't stage. One the status hides is not worth naming.
        const side = await readSessionConfigSide(topRoot, rel, 'worktree');
        const own = filterSessionConfigSide(rel, side.raw);
        if (side.link !== null || (own.kind !== 'omit' && own.kind !== 'absent')) refused.push(rel);
        continue;
      }
    } else if (passedOver && named) {
      refused.push(rel);
      continue;
    }
    // Already out of the index. A file still there is either ignored, or has an untracked row of its own.
    if (x === 'D' && y === ' ') continue;
    if (!fromIndex && isGoneFromWorktree(x, y)) {
      steps.push({ kind: 'remove', path: rel });
      continue;
    }

    const own = await readOwnSessionConfig(topRoot, rel, rel, fromIndex);
    if (!own) continue;
    if (own.kind === 'absent') {
      // Missing during a merge conflict resolves it as a deletion. Any other status means the file went after git looked.
      if (CONFLICT_CODES.has(`${x}${y}`)) steps.push({ kind: 'remove', path: rel });
      continue;
    }
    // The file Clubhouse leaves when it takes its entries out of one it wrote over has no entries at all.
    const emptied = !fromIndex && isEmptiedSessionConfig(rel, own);
    if (own.kind === 'unchanged' && !emptied) {
      if (!fromIndex) steps.push({ kind: 'add', path: rel });
      continue;
    }
    const head = await readSessionConfigTreeSide(topRoot, 'HEAD', rel);
    let diff = reconcileSessionConfigSides(rel, head, { link: null, raw: own.raw });
    // Naming a file whose entries in HEAD are gone from it asks for that change, unless something else is staged for it.
    const asked = named && x === ' ' && head?.link === null && diff.changed && (emptied || !diff.afterPresent);
    if (!fromIndex && (emptied || own.kind === 'omit')) {
      // Clubhouse can write its file over the user's, so one without entries of theirs doesn't say they were removed. What they staged does.
      if (CONFLICT_CODES.has(`${x}${y}`)) {
        // Naming a file without entries resolves its conflict that way. One with only generated entries has no answer of the user's in it.
        if (!named || !emptied) throw new SessionConfigRefusalError('session_config_conflicted', rel);
        steps.push({ kind: 'add', path: rel });
        continue;
      }
      // `git add --intent-to-add` stages a name without content.
      const nameOnly = y === 'A' && head === null;
      let keep = !asked && !nameOnly;
      if (keep) {
        const kept = await readOwnSessionConfig(topRoot, rel, rel, true);
        if (!kept) continue;
        const staged = reconcileSessionConfigSides(rel, head, { link: null, raw: kept.raw });
        // An empty file is only passed over for entries or a link of the user's.
        if (emptied) keep = kept.kind === 'omit' ? staged.changed : kept.kind !== 'absent' && !isEmptiedSessionConfig(rel, kept);
        if (keep && (kept.kind === 'absent' || kept.kind === 'unchanged')) continue;
        if (keep) diff = staged;
      }
      if (emptied && !keep) {
        steps.push({ kind: 'add', path: rel });
        continue;
      }
    }
    if (diff.changed && diff.afterPresent) steps.push({ kind: 'content', path: rel, mode: head?.mode === '100755' ? head.mode : '100644', content: diff.modified });
    else if (head && !asked) {
      if (x !== ' ') steps.push({ kind: 'head', path: rel, mode: head.mode, oid: head.oid });
    } else if (x !== '?') steps.push({ kind: 'remove', path: rel });
  }
  return { steps, refused };
}

/** Whether a file that `readOwnSessionConfig` read is a config file without any entries. */
function isEmptiedSessionConfig(rel: string, own: { kind: string; raw: SessionConfigSide['raw'] }): boolean {
  return own.kind === 'unchanged' && own.raw !== null && isEmptySessionConfigSkeleton(rel, String(own.raw));
}

/**
 * Reads `rel` from the index or the worktree and classifies it as `configPath`.
 * One that can't be classified throws from the worktree, and is null from the
 * index, where there is nothing left to stage.
 */
async function readOwnSessionConfig(
  topRoot: string,
  configPath: string,
  rel: string,
  fromIndex: boolean,
): Promise<{ kind: 'absent' | 'unchanged' | 'omit' | 'replace'; raw: SessionConfigSide['raw'] } | null> {
  try {
    const { link, raw } = await readSessionConfigSide(topRoot, rel, fromIndex ? 'index' : 'worktree', configPath);
    // A link is staged as it is, like a file of the user's own.
    if (link !== null) return { kind: 'unchanged', raw };
    return { kind: filterSessionConfigSideOrThrow(configPath, raw, rel).kind, raw };
  } catch (err) {
    if (fromIndex && err instanceof SessionConfigRefusalError && err.reason !== 'session_config_git_read_failed') return null;
    throw err;
  }
}

/** Writes `content` as the blob `git add` would make for `rel`, with its line-ending and other filters applied. */
function writeBlobFor(topRoot: string, rel: string, content: string, op: GitOp): Promise<string> {
  const startMs = Date.now();
  return new Promise((resolve, reject) => {
    const child = nodeExecFile('git', ['hash-object', '-w', '--stdin', '--path', rel], { cwd: topRoot, encoding: 'utf-8', timeout: 30000 }, (error, stdout, stderr) => {
      if (isTelemetryActive()) tel.count('clubhouse.git.subprocess.duration', (Date.now() - startMs) / 1000, [ATTR.gitOp(op)]);
      if (error) reject(Object.assign(error, { stderr }));
      else resolve(stdout.trim());
    });
    child.stdin?.on('error', () => {
      // telemetry-exempt: git's exit status is reported by the callback above.
    });
    child.stdin?.end(content);
  });
}

/**
 * Stages everything, or only `filePath`, without the session config Clubhouse
 * generated, which the status leaves out too. A file that also has the user's
 * own entries is staged with just those. All of them are read, and any blob
 * written, before the index changes, so a refusal leaves it as it was.
 */
async function stageOwnChanges(op: GitOp, dirPath: string, filePath?: string): Promise<Attempt<GitOpResult>> {
  const top = await runResultDetailed(['rev-parse', '--show-toplevel'], dirPath, undefined, op);
  if (!top.value.ok) return top;
  const topRoot = path.isAbsolute(top.value.message) ? top.value.message : dirPath;
  const oneConfig = filePath !== undefined && isSessionConfigPath(filePath);
  const cwd = filePath === undefined ? topRoot : dirPath;
  const scope = filePath === undefined ? '.' : `:(literal)${filePath}`;

  const status = await runResultDetailed(['status', '--porcelain=v1', '-z', '-uall', '--', scope], cwd, undefined, op, true, NUMSTAT_MAX_BUFFER);
  if (!status.value.ok) return status;
  const rows = parseStatusZ(status.value.message)
    .filter((row) => touchesSessionConfig(row.path, row.origPath));
  // Unchanged, ignored or missing: git's own answer is the right one.
  if (oneConfig && rows.length === 0) return runResultDetailed(['add', '--', filePath], dirPath, undefined, op, false, undefined, true);

  const sparse = rows.length > 0 && await tryGitExec(['config', '--type=bool', '--get', 'core.sparseCheckout'], topRoot, op) === 'true';
  const commands: string[][] = [];
  try {
    const { steps, refused } = await planSessionConfigStaging(topRoot, rows, sparse, oneConfig, op);
    // Git won't stage a file outside the sparse checkout, and its error says how to.
    if (oneConfig && refused.length > 0) return runResultDetailed(['add', '--', ...refused], topRoot, undefined, op, false, undefined, true);
    if (oneConfig && steps.length === 0) {
      if (rows.every((row) => row.y === ' ')) return { value: { ok: true, message: '' } };
      return {
        value: { ok: false, message: `Nothing left to stage in "${filePath}": what isn't staged is session config that Clubhouse generated.` },
        failure: { errorType: 'validation', timedOut: false },
      };
    }
    for (const step of steps) {
      if (step.kind === 'add') commands.push(['add', '--', step.path]);
      else if (step.kind === 'remove') commands.push(['update-index', '--force-remove', '--', step.path]);
      else {
        const oid = step.kind === 'content' ? await writeBlobFor(topRoot, step.path, step.content, op) : step.oid;
        // A new entry loses its marks, and a file left out of the worktree would then look deleted.
        const marks = indexMarkOptions(await gitExec(['ls-files', '-v', '-z', '--', step.path], topRoot, undefined, op, undefined, true));
        commands.push(['update-index', '--add', '--cacheinfo', `${step.mode},${oid},${step.path}`], ...marks.map((mark) => ['update-index', mark, '--', step.path]));
      }
    }
    if (refused.length > 0) commands.push(['add', '--', ...refused]);
  } catch (err) {
    // telemetry-exempt: staging failure is returned as a classified result; the gitOp span records it
    const refused = err instanceof SessionConfigRefusalError;
    return {
      value: { ok: false, message: `${extractGitError(err)} Nothing was staged.` },
      failure: refused ? { errorType: 'validation', timedOut: false } : classifyGitFailure(err),
    };
  }

  let result: Attempt<GitOpResult> = { value: { ok: true, message: '' } };
  let passedOver: Attempt<GitOpResult> | undefined;
  if (!oneConfig) result = await runResultDetailed(['add', '-A', '--', scope, ...SESSION_CONFIG_EXCLUDE_SPECS], cwd, undefined, op);
  if (sparse && result.failure?.exitCode === 1) {
    // Git staged the rest and named the untracked files outside the sparse checkout, so carry on and report them last.
    passedOver = result;
    result = { value: { ok: true, message: '' } };
  }
  for (const args of commands) {
    if (!result.value.ok) break;
    result = await runResultDetailed(args, topRoot, undefined, op, false, undefined, true);
  }
  if (!passedOver) return result;
  return result.value.ok ? passedOver : { ...result, value: { ok: false, message: `${passedOver.value.message}\n${result.value.message}` } };
}

async function isDirectory(dirPath: string, filePath: string): Promise<boolean> {
  try {
    return (await fs.promises.lstat(path.join(dirPath, filePath)))?.isDirectory() ?? false;
  } catch {
    // telemetry-exempt: a missing file can still be staged, as a deletion.
    return false;
  }
}

// Stage, unstage and discard take a file's name as a literal pathspec: a name
// with `*`, `?`, `[` or a leading `:` means that one file, never a pattern or magic.
const fileOp = (op: GitOp, ...command: string[]) => (dirPath: string, filePath: string): Promise<GitOpResult> => gitOp(op, () => {
  validateFilePath(filePath);
  return runResultDetailed([...command, '--', filePath], dirPath, undefined, op, false, undefined, true);
});
export async function stage(dirPath: string, filePath: string): Promise<GitOpResult> {
  return gitOp('stage', async () => {
    validateFilePath(filePath);
    if (isSessionConfigPath(filePath) || await isDirectory(dirPath, filePath)) return stageOwnChanges('stage', dirPath, filePath);
    return runResultDetailed(['add', '--', filePath], dirPath, undefined, 'stage', false, undefined, true);
  });
}
export const unstage = fileOp('unstage', 'reset', 'HEAD');

export async function commit(dirPath: string, message: string): Promise<GitOpResult> {
  return opRun('commit', ['commit', '-m', message], dirPath);
}

export async function stageAll(dirPath: string): Promise<GitOpResult> {
  return gitOp('stage_all', () => stageOwnChanges('stage_all', dirPath));
}

const plainOp = (op: GitOp, ...args: string[]) => (dirPath: string): Promise<GitOpResult> => opRun(op, args, dirPath);
export const unstageAll = plainOp('unstage_all', 'reset', 'HEAD');
export const stash = plainOp('stash', 'stash');
export const stashPop = plainOp('stash_pop', 'stash', 'pop');

export async function discardFile(dirPath: string, filePath: string, isUntracked: boolean): Promise<GitOpResult> {
  return gitOp('discard', async () => {
    validateFilePath(filePath);
    if (isUntracked) {
      // Remove untracked file from disk
      invalidateGitQueryCache();
      try {
        await fs.promises.unlink(path.join(dirPath, filePath));
        return { value: { ok: true, message: 'Deleted untracked file' } };
      } catch (err: any) {
        // telemetry-exempt: delete failure is returned as a refusal; the gitOp span records it
        // A filesystem error, not a git exit; the span still records the failure.
        logFailure('core:git', 'Failed to delete untracked file', err);
        return refused(err?.message || 'Failed to delete file', 'nonzero_exit');
      } finally {
        invalidateGitQueryCache();
      }
    }
    return runResultDetailed(['restore', '--', filePath], dirPath, undefined, 'discard', false, undefined, true);
  });
}
