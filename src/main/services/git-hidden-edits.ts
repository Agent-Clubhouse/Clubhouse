/**
 * Detect tracked files whose local edits are hidden from `git status` because
 * their Git index entry is marked `--skip-worktree` or `--assume-unchanged`.
 *
 * Read-only: never clears index flags, never mutates `.git/index`, never writes
 * Git objects, and never follows symlinks when inspecting the working tree.
 * Sparse-checkout files marked `skip-worktree` that do not exist on disk are
 * ignored (they have no local edit to lose).
 */
import { execFile, spawn } from 'child_process';
import { projectGitEnv } from './project-git-env';
import { createHash } from 'crypto';
import { constants, type Stats } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

export type HiddenByGit = 'skip-worktree' | 'assume-unchanged';

export interface HiddenGitEdit {
  path: string;
  status: 'M' | 'D';
  hiddenByGit: HiddenByGit;
  /** All active index hide marks on this entry (e.g. both when tag is `s`). */
  marks: readonly HiddenByGit[];
}

interface FlaggedIndexEntry {
  path: string;
  mode: string;
  oid: string;
  hiddenByGit: HiddenByGit;
  marks: readonly HiddenByGit[];
}

const LS_FILES_MAX_BUFFER = 64 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const HASH_OBJECT_TIMEOUT_MS = 30_000;

function gitText(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: projectGitEnv(), encoding: 'utf-8', maxBuffer: LS_FILES_MAX_BUFFER, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function readCoreFileMode(cwd: string): Promise<boolean> {
  try {
    const value = (await gitText(['config', '--bool', '--get', 'core.filemode'], cwd)).trim();
    if (value === 'true') return true;
    if (value === 'false') return false;
  } catch (err) {
    // telemetry-exempt: exit 1 means unset; any other git error fails closed
    if ((err as { code?: unknown } | null)?.code !== 1) throw err;
  }
  return process.platform !== 'win32';
}

function parseFlaggedIndexEntries(output: string): FlaggedIndexEntry[] {
  const entries: FlaggedIndexEntry[] = [];
  for (const item of output.split('\0')) {
    if (!item) continue;
    const match = /^(\S) (\d+) ([0-9a-f]{40,64}) ([0-3])\t([\s\S]+)$/.exec(item);
    if (!match) continue;
    const [, tag, mode, oid, stage, filePath] = match;
    if (stage !== '0' || mode === '040000') continue;
    const isSkipWorktree = tag === 'S' || tag === 's';
    const isAssumeUnchanged = /^[a-z]$/.test(tag);
    if (!isSkipWorktree && !isAssumeUnchanged) continue;
    const marks: HiddenByGit[] = [
      ...(isSkipWorktree ? (['skip-worktree'] as const) : []),
      ...(isAssumeUnchanged ? (['assume-unchanged'] as const) : []),
    ];
    entries.push({
      path: filePath,
      mode,
      oid: oid.toLowerCase(),
      hiddenByGit: isSkipWorktree ? 'skip-worktree' : 'assume-unchanged',
      marks,
    });
  }
  return entries;
}

function hashAlgorithmFor(oid: string): 'sha1' | 'sha256' {
  return oid.length === 64 ? 'sha256' : 'sha1';
}

function blobDigest(bytes: Buffer, algo: 'sha1' | 'sha256'): string {
  return createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || path.isAbsolute(rel) || rel.includes('\0') || (process.platform === 'win32' && rel.includes('\\'))) return false;
  return !rel.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg === '.git');
}

type PathLookup =
  | { state: 'missing' }
  | { state: 'type-changed' }
  | { state: 'ok'; fullPath: string; stat: Stats };

/**
 * Inspect `rel` beneath `cwd` without following symlinks in any ancestor
 * directory or at the leaf itself.
 */
async function lstatWorktreeEntry(cwd: string, rel: string): Promise<PathLookup> {
  const segments = rel.split('/');
  let current = cwd;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]);
    let st: Stats;
    try {
      st = await fsp.lstat(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { state: 'type-changed' };
  }
  const fullPath = path.join(current, segments[segments.length - 1]);
  try {
    const stat = await fsp.lstat(fullPath);
    return { state: 'ok', fullPath, stat };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
    throw err;
  }
}

/**
 * Hash a regular file from an already-open descriptor, returning its raw Git
 * blob OID or null if the file's size changed mid-read.
 */
async function rawBlobOidFromHandle(handle: fsp.FileHandle, expectedSize: number, algo: 'sha1' | 'sha256'): Promise<string | null> {
  const hash = createHash(algo).update(`blob ${expectedSize}\0`);
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(expectedSize, 1)));
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
    if (bytesRead === 0) break;
    hash.update(buf.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return offset === expectedSize ? hash.digest('hex') : null;
}

/**
 * Ask Git what blob OID it would store for the bytes read from `handle` at
 * path `rel` (applying CRLF / eol / text / ident / encoding / clean filters),
 * without writing any object (`hash-object --stdin`, no `-w`) and without
 * letting Git open paths on disk. Returns null on any Git failure.
 */
async function gitNormalizedBlobOid(cwd: string, rel: string, handle: fsp.FileHandle): Promise<string | null> {
  const child = spawn('git', ['hash-object', '--stdin', `--path=${rel}`], {
    cwd,
    env: projectGitEnv(),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: HASH_OBJECT_TIMEOUT_MS,
  });
  const chunks: Buffer[] = [];
  let done = false;
  let resolveOutcome!: (value: string | null) => void;
  const outcome = new Promise<string | null>((resolve) => {
    resolveOutcome = resolve;
  });
  const finish = (value: string | null) => {
    if (done) return;
    done = true;
    resolveOutcome(value);
  };
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stdin.on('error', () => {
    // telemetry-exempt: exit status determines the outcome
  });
  child.once('error', () => finish(null));
  // Handle non-zero or signal exit immediately so a hung filter keeping stdout open cannot leak.
  child.once('exit', (code, signal) => {
    if (code !== 0 || signal !== null) finish(null);
  });
  child.once('close', (code) => {
    if (code !== 0) return finish(null);
    const oid = Buffer.concat(chunks).toString('utf-8').trim().toLowerCase();
    finish(/^[0-9a-f]{40,64}$/.test(oid) ? oid : null);
  });

  const writer = (async () => {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let offset = 0;
    try {
      for (;;) {
        if (done || child.stdin.destroyed) return;
        const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        if (done || child.stdin.destroyed) return;
        const slice = Buffer.from(buf.subarray(0, bytesRead));
        if (!child.stdin.write(slice)) {
          await new Promise<void>((res) => {
            const onDone = () => {
              child.stdin.off('drain', onDone);
              child.stdin.off('close', onDone);
              child.stdin.off('error', onDone);
              res();
            };
            child.stdin.once('drain', onDone);
            child.stdin.once('close', onDone);
            child.stdin.once('error', onDone);
          });
        }
      }
      if (!child.stdin.destroyed) child.stdin.end();
    } catch {
      // telemetry-exempt: close/exit handler reports failure via null
      child.kill();
      finish(null);
    }
  })();

  const result = await outcome;
  // Unblock any pending drain wait and finish reading before caller closes `handle`.
  if (!child.stdin.destroyed) child.stdin.destroy();
  await writer;
  return result;
}

async function isSubmoduleModified(fullPath: string, expectedOid: string): Promise<boolean> {
  const entries = await fsp.readdir(fullPath);
  if (entries.length === 0) return false;
  try {
    const head = (await gitText(['rev-parse', '--verify', '--quiet', 'HEAD'], fullPath)).trim().toLowerCase();
    if (head !== expectedOid) return true;
    const status = (await gitText(['status', '--porcelain', '--untracked-files=normal'], fullPath)).trim();
    return status.length > 0;
  } catch {
    // telemetry-exempt: non-empty submodule directory that git can't inspect fails closed as modified
    return true;
  }
}

async function classifyEntryOnDisk(cwd: string, entry: FlaggedIndexEntry, fileMode: boolean): Promise<'M' | 'D' | null> {
  if (entry.path.includes('\ufffd') || !isSafeRelativePath(entry.path)) return 'M';
  // Sparse checkout (and manual --skip-worktree) marks omitted files with S/s;
  // bare --assume-unchanged does not, so a missing bare assume-unchanged file is a local deletion.
  const missingStatus = entry.marks.includes('skip-worktree') ? null : 'D';
  const lookup = await lstatWorktreeEntry(cwd, entry.path);
  if (lookup.state === 'missing') return missingStatus;
  if (lookup.state === 'type-changed') return 'M';

  const { fullPath, stat } = lookup;
  const algo = hashAlgorithmFor(entry.oid);

  if (entry.mode === '120000') {
    if (!stat.isSymbolicLink()) return 'M';
    const target = await fsp.readlink(fullPath, { encoding: 'buffer' });
    return blobDigest(target, algo) !== entry.oid ? 'M' : null;
  }

  if (entry.mode === '160000') {
    if (!stat.isDirectory()) return 'M';
    return (await isSubmoduleModified(fullPath, entry.oid)) ? 'M' : null;
  }

  if (entry.mode !== '100644' && entry.mode !== '100755') return 'M';
  if (stat.isSymbolicLink() || !stat.isFile()) return 'M';

  if (fileMode) {
    const diskMode = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
    if (diskMode !== entry.mode) return 'M';
  }

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(fullPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return missingStatus;
    if (code === 'ELOOP') return 'M';
    throw err;
  }

  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return 'M';
    const rawOid = await rawBlobOidFromHandle(handle, opened.size, algo);
    if (rawOid === entry.oid) return null;
    const normalizedOid = await gitNormalizedBlobOid(cwd, entry.path, handle);
    return normalizedOid !== entry.oid ? 'M' : null;
  } finally {
    await handle.close();
  }
}

/**
 * Find tracked files in `cwd` marked `--skip-worktree` or `--assume-unchanged`
 * whose on-disk content, type, mode, or (for bare `--assume-unchanged`) deletion
 * differs from the Git index.
 * Throws if Git cannot read the index (callers fail closed).
 */
export async function findHiddenGitEdits(cwd: string): Promise<HiddenGitEdit[]> {
  const indexRaw = await gitText(['ls-files', '--stage', '-v', '-z'], cwd);
  const flagged = parseFlaggedIndexEntries(indexRaw);
  if (flagged.length === 0) return [];

  const needsFileMode = flagged.some((e) => e.mode === '100644' || e.mode === '100755');
  const fileMode = needsFileMode ? await readCoreFileMode(cwd) : false;

  const edits: HiddenGitEdit[] = [];
  for (const entry of flagged) {
    const status = await classifyEntryOnDisk(cwd, entry, fileMode);
    if (status) {
      edits.push({
        path: entry.path,
        status,
        hiddenByGit: entry.hiddenByGit,
        marks: entry.marks,
      });
    }
  }
  return edits;
}
