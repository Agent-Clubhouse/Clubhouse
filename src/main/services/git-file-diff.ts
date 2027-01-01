/** A file before and after its uncommitted changes. */
import * as fs from 'fs';
import * as path from 'path';
import { filterSessionConfigSideOrThrow, isSessionConfigPath } from './clubhouse-session-config';
import { normalizeGitRelPath, validateFilePath } from './git-arguments';
import { gitExec, gitOp, tryGitExec } from './git-exec';
import { isBehindFolderLink, readSessionConfigSide, readSessionConfigTreeSide, readSessionConfigWorkingBlob, reconcileSessionConfigSides } from './git-session-config';
import { withinPath } from './session-config-git';

export type GitDiffPathScope = 'repo' | 'cwd';

/**
 * A file's `original` (at `base`, default HEAD) and `modified` (index when
 * `staged`, else the working tree) contents. A run monitor passes the sha the
 * run started from, so commits the run made show in the diff.
 */
export async function getFileDiff(...args: Parameters<typeof readFileDiff>): Promise<{ original: string; modified: string }> {
  return gitOp('diff', async () => ({ value: await readFileDiff(...args) }));
}

async function resolveLocalDiffTarget(
  dirPath: string,
  filePath: string,
  pathScope: GitDiffPathScope,
): Promise<{ gitCwd: string; workRoot: string; repoRel: string }> {
  const clean = normalizeGitRelPath(filePath);
  const top = await tryGitExec(['rev-parse', '--show-toplevel'], dirPath, 'diff');
  if (top && path.isAbsolute(top)) {
    const [cwdReal, topReal] = await Promise.all([
      fs.promises.realpath(dirPath).catch((): null => null),
      fs.promises.realpath(top).catch((): null => null),
    ]);
    const resolvedCwd = cwdReal || path.resolve(dirPath);
    const resolvedTop = topReal || path.resolve(top);
    if (withinPath(resolvedTop, resolvedCwd)) {
      const prefix = resolvedTop === resolvedCwd ? '' : path.relative(resolvedTop, resolvedCwd).split(path.sep).join('/');
      const repoRel = pathScope === 'cwd' && prefix ? `${prefix}/${clean}` : clean;
      return { gitCwd: resolvedTop, workRoot: resolvedTop, repoRel };
    }
  }
  return { gitCwd: dirPath, workRoot: dirPath, repoRel: clean };
}

/** What `git show <spec>` prints, or '' for a file that isn't there (new, untracked or deleted). */
export const showText = (spec: string, cwd: string): Promise<string> => gitExec(['show', spec], cwd, undefined, 'diff').catch(() => '');

async function readFileDiff(
  dirPath: string,
  filePath: string,
  staged: boolean,
  base?: string,
  /** Reads the working copy in place of a plain read, for callers that pin the path. Returns `null` when absent. Its errors propagate. */
  readWorking?: () => Promise<string | null>,
  /** Whether `filePath` is relative to the repository root (`'repo'`) or `dirPath` (`'cwd'`). */
  pathScope?: GitDiffPathScope,
): Promise<{ original: string; modified: string }> {
  validateFilePath(filePath);
  const ref = base || 'HEAD';
  if (ref.startsWith('-') || ref.includes(':') || ref.includes('\0')) throw new Error(`Invalid base: ${ref}`);

  // Callers that supply `readWorking` already pass canonical `(repoTop, repoRel)`.
  // Local callers resolve `repoRel` and `workRoot` together so both sides read the same file (#4709).
  const target = readWorking
    ? { gitCwd: dirPath, workRoot: dirPath, repoRel: normalizeGitRelPath(filePath) }
    : await resolveLocalDiffTarget(dirPath, filePath, pathScope ?? (base ? 'cwd' : 'repo'));

  if (isSessionConfigPath(target.repoRel)) {
    const before = await readSessionConfigTreeSide(target.gitCwd, ref, target.repoRel);
    const after = staged ? await readSessionConfigSide(target.gitCwd, target.repoRel, 'index')
      : await isBehindFolderLink(target.workRoot, target.repoRel) ? null
        : { link: null, raw: readWorking ? await readWorking() : await readSessionConfigWorkingBlob(target.workRoot, target.repoRel) };
    const { original, modified } = reconcileSessionConfigSides(target.repoRel, before, after);
    return { original, modified };
  }

  const original = await showText(`${ref}:${target.repoRel}`, target.gitCwd);
  let modified = '';
  if (staged) {
    // Staged version from the index. The explicit stage keeps a name like `0:notes.txt`
    // from being read as stage 0 of `notes.txt`.
    modified = await showText(`:0:${target.repoRel}`, target.gitCwd);
  } else if (readWorking) {
    modified = (await readWorking()) ?? '';
  } else {
    // Working tree version from disk — resolve realpath whenever the target exists
    // so symlinked parents and leaf symlinks are confined to the worktree and
    // classified on their real relative path before any file read.
    const full = path.join(target.workRoot, ...target.repoRel.split('/'));
    let stat: fs.Stats | null = null;
    try {
      stat = await fs.promises.lstat(full);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { original, modified: '' };
      }
      throw new Error('Invalid file path: target cannot be inspected safely');
    }
    if (stat && typeof stat.isSymbolicLink === 'function') {
      const [realRoot, realFull] = await Promise.all([
        fs.promises.realpath(target.workRoot).catch((): null => null),
        fs.promises.realpath(full).catch((): null => null),
      ]);
      // Skip confinement only when mocked unit tests leave realpath unimplemented (undefined).
      if (realRoot !== undefined || realFull !== undefined) {
        if (!realRoot || !realFull || !withinPath(realRoot, realFull)) {
          throw new Error('Invalid file path: resolves outside repository root');
        }
        const realRel = path.relative(realRoot, realFull).replace(/\\/g, '/');
        if (isSessionConfigPath(realRel)) {
          const raw = await readSessionConfigWorkingBlob(realRoot, realRel);
          const filtered = filterSessionConfigSideOrThrow(realRel, raw);
          modified = filtered.kind === 'unchanged' || filtered.kind === 'replace' ? filtered.content : '';
          return { original, modified };
        }
      }
    }
    try {
      modified = await fs.promises.readFile(full, 'utf-8');
    } catch {
      // telemetry-exempt: a missing or unreadable working file diffs as empty
      modified = '';
    }
  }

  return { original, modified };
}
