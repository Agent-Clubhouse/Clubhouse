import * as fs from 'fs/promises';
import { readStateFile, setAsideStateFile } from '../util/state-file-backup';
import * as path from 'path';
import { app } from 'electron';
import type {
  PluginStorageReadRequest,
  PluginStorageWriteRequest,
  PluginStorageDeleteRequest,
  PluginStorageListRequest,
} from '../../shared/plugin-types';
import { appLog } from './log-service';
import { persist } from '../telemetry/persist';
import { withCanvasWriteBarrier } from './canvas-write-barrier';
import { isGroupProjectCanvasKey, stripDeletedGroupProjectsFromCanvasKey } from '../../shared/group-project-canvas-cascade';

const NS = 'core:plugin-storage';

/**
 * Filesystem error codes that may appear in a log as they are. Any other code,
 * or none, is logged as `unknown`, so no free text reaches the log.
 */
const LOGGED_ERRNO_CODES: ReadonlySet<string> = new Set([
  'EACCES', 'EAGAIN', 'EBUSY', 'EDQUOT', 'EEXIST', 'EINVAL', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE',
  'ENAMETOOLONG', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY', 'EPERM', 'EROFS', 'ETIMEDOUT', 'EXDEV',
]);

function loggedErrnoCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && LOGGED_ERRNO_CODES.has(code) ? code : 'unknown';
}

// Track which projects have already had .gitignore updated this session
const gitignoreEnsured = new Set<string>();

async function ensurePluginDataLocalGitignored(projectPath: string): Promise<void> {
  if (gitignoreEnsured.has(projectPath)) return;
  gitignoreEnsured.add(projectPath);

  const pattern = '.clubhouse/plugin-data-local/';
  const gitignorePath = path.join(projectPath, '.gitignore');

  try {
    let content = '';
    try {
      content = await fs.readFile(gitignorePath, 'utf-8');
    } catch (err) {
      // Only a missing file starts empty. Any other read failure skips the write,
      // which would otherwise replace the whole .gitignore with this one line.
      if (!isMissingFileError(err)) throw err;
    }
    if (content.includes(pattern)) return;
    const separator = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
    await fs.writeFile(gitignorePath, content + separator + pattern + '\n', 'utf-8');
  } catch (err) {
    // Best-effort — don't break storage if .gitignore can't be written. Logged,
    // and forgotten so the next write to this project tries again.
    gitignoreEnsured.delete(projectPath);
    appLog(NS, 'warn', 'Could not add local plugin data to .gitignore', {
      meta: { op: 'gitignore_write', code: loggedErrnoCode(err) },
    });
  }
}

export function getGlobalPluginDataDir(): string {
  return path.join(app.getPath('home'), '.clubhouse', 'plugin-data');
}

function getStorageDir(pluginId: string, scope: 'project' | 'project-local' | 'global', projectPath?: string): string {
  if (pluginId.includes('/') || pluginId.includes('\\') || pluginId.includes('..') || pluginId.includes('\0')) {
    throw new Error(`Invalid plugin ID: ${pluginId}`);
  }
  if (scope === 'project' && projectPath) {
    return path.join(projectPath, '.clubhouse', 'plugin-data', pluginId);
  }
  if (scope === 'project-local' && projectPath) {
    return path.join(projectPath, '.clubhouse', 'plugin-data-local', pluginId);
  }
  return path.join(getGlobalPluginDataDir(), pluginId);
}

async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

class PluginStoragePathTraversalError extends Error {
  constructor(target: string) {
    super(`Path traversal detected: ${target}`);
    this.name = 'PluginStoragePathTraversalError';
  }
}

async function assertSafePath(base: string, target: string): Promise<void> {
  const resolvedBase = path.resolve(base);
  const resolved = path.resolve(base, target);
  if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
    appLog('core:plugin-storage', 'error', 'Path traversal attempt blocked', {
      meta: { base, target, resolved },
    });
    throw new PluginStoragePathTraversalError(target);
  }
  // Follow symlinks to verify the canonical path stays within bounds
  try {
    const realBase = await fs.realpath(resolvedBase);
    const realTarget = await fs.realpath(resolved);
    if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
      appLog('core:plugin-storage', 'error', 'Symlink path traversal attempt blocked', {
        meta: { base, target, resolved, realTarget },
      });
      throw new PluginStoragePathTraversalError(target);
    }
  } catch (err: unknown) {
    if (err instanceof PluginStoragePathTraversalError) throw err;
    // Path doesn't exist yet — the logical check above is sufficient
  }
}

// ── Key-Value Storage ──────────────────────────────────────────────────
//
// writeKey/readKey use an ordered double-write (primary + `.bak` sibling)
// rather than a temp-file-plus-rename. A crash can tear at most one of the
// two files, so the other is always a complete (old-or-new) copy readKey
// can fall back to. This mirrors canvas-store.ts's saveCanvas, which
// documents why: a temp+rename here generates extra filesystem events that
// regressed the Ubuntu find-replace E2E suite (the #1548/#1551 history that
// #1627 traces back to) via file-watch-service.ts's recursive project
// watcher. An ordered pair of plain writes gives the same crash-safety
// guarantee without that churn.

function getBackupPath(file: string): string {
  return `${file}.bak`;
}

function getCorruptQuarantinePath(file: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(path.dirname(file), `.corrupt-${stamp}-${path.basename(file)}`);
}

/**
 * Only these mean "there is no file here". Anything else (EACCES, EIO, EBUSY,
 * EMFILE, a transiently unmounted/locked directory…) means the file may well
 * exist but could not be read right now — reporting that as "missing" lets a
 * caller hydrate an empty state and autosave it over the real data.
 */
function isMissingFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

type JsonFileRead = { found: boolean; value?: unknown; error?: unknown };

/**
 * Read and parse one JSON file, quarantining it if it exists but is corrupt.
 * A read that fails for any reason other than the file being absent is
 * reported via `error` so callers can distinguish "missing" from "unreadable".
 */
async function readJsonFileOrQuarantine(file: string): Promise<JsonFileRead> {
  const result = await readStateFile(file, {
    read: (filePath) => fs.readFile(filePath, 'utf-8'),
    parse: (raw): unknown => JSON.parse(raw),
    isMissing: isMissingFileError,
  });
  if (result.state === 'good') return { found: true, value: result.value };
  if (result.state === 'io-failed') return { found: false, error: result.error };
  if (result.state === 'missing') return { found: false };
  const quarantinePath = getCorruptQuarantinePath(file);
  let quarantined = false;
  try {
    await setAsideStateFile(file, {
      setAsidePath: (attempt) => attempt === 0 ? quarantinePath : `${quarantinePath}-${attempt}`,
    });
    quarantined = true;
  } catch (err) {
    // If the file vanished or is already quarantined, keep the read as absent.
    // Any other failure leaves the corrupt file in place; the read is still absent.
    if (!isMissingFileError(err)) {
      appLog(NS, 'warn', 'Could not quarantine a corrupt plugin storage file', {
        meta: { op: 'quarantine_rename', code: loggedErrnoCode(err) },
      });
    }
  }
  // Reported only for a file actually moved aside.
  if (quarantined) persist.recovery('plugin_kv', 'quarantined');
  return { found: false };
}

/** Keys whose backup fallback was already reported this session. */
const reportedBackupReads = new Set<string>();

/** Values kept by `reuseUnchanged` reads. Past this many the oldest goes. */
const UNCHANGED_READS_MAX = 256;
const unchangedReads = new Map<string, { signature: string; value: unknown }>();

/** What tells one version of a file from the next without reading it. Undefined when it can't be told. */
async function fileSignature(file: string): Promise<string | undefined> {
  try {
    const { mtimeNs, ctimeNs, size, ino } = await fs.stat(file, { bigint: true });
    return [mtimeNs, ctimeNs, size, ino].join(':');
  } catch {
    // telemetry-exempt: the read itself follows, and reports what's wrong.
    return undefined;
  }
}

export interface PluginStorageReadOptions {
  /** The last value read, when the file hasn't changed since. It's shared: never change what comes back. */
  reuseUnchanged?: boolean;
}

export async function readKey(req: PluginStorageReadRequest, options: PluginStorageReadOptions = {}): Promise<unknown> {
  const dir = path.join(getStorageDir(req.pluginId, req.scope, req.projectPath), 'kv');
  const file = path.join(dir, `${req.key}.json`);
  await assertSafePath(dir, `${req.key}.json`);

  const signature = options.reuseUnchanged ? await fileSignature(file) : undefined;
  const kept = signature ? unchangedReads.get(file) : undefined;
  if (kept && kept.signature === signature) return kept.value;

  const primary = await readJsonFileOrQuarantine(file);
  if (options.reuseUnchanged) {
    unchangedReads.delete(file);
    // A write during the read leaves it unsure which version this is, so it isn't kept. Nor is a backup's value.
    if (primary.found && signature && await fileSignature(file) === signature) {
      unchangedReads.set(file, { signature, value: primary.value });
      if (unchangedReads.size > UNCHANGED_READS_MAX) unchangedReads.delete(unchangedReads.keys().next().value!);
    }
  }
  if (primary.found) return primary.value;

  // Primary missing, corrupt (and now quarantined) or unreadable — fall back
  // to the backup.
  const backup = await readJsonFileOrQuarantine(getBackupPath(file));
  if (backup.found) {
    // Writes always produce both copies, so any fallback to the backup means
    // the primary was lost, torn or unreadable. Reported once per key per
    // session: until the next write, every read takes this path.
    if (!reportedBackupReads.has(file)) {
      reportedBackupReads.add(file);
      persist.recovery('plugin_kv', 'restored_from_backup');
    }
    return backup.value;
  }

  // Neither copy could be used. Only report "absent" when nothing was
  // unreadable; otherwise throw so the caller does not mistake an I/O failure
  // for an empty key and overwrite real data with defaults.
  const error = primary.error ?? backup.error;
  if (error) {
    persist.recovery('plugin_kv', 'unreadable');
    appLog('core:plugin-storage', 'warn', 'Plugin storage key is unreadable', {
      meta: { pluginId: req.pluginId, key: req.key, error: error instanceof Error ? error.message : String(error) },
    });
    throw error;
  }
  return undefined;
}

/** `beforeCommit` runs after every queue and preparation step, right before the first byte is written; throwing writes nothing. */
export interface PluginStorageWriteOptions { beforeCommit?: () => void }

export async function writeKey(req: PluginStorageWriteRequest, options?: PluginStorageWriteOptions): Promise<void> {
  if (req.pluginId === 'canvas' && isGroupProjectCanvasKey(req.key)) {
    return withCanvasWriteBarrier(() => writeKeyWithinCanvasBarrier(req, options));
  }
  await writeKeyWithinCanvasBarrier(req, options);
}

/** For a deletion cascade that already holds the canvas write barrier. */
export async function writeKeyWithinCanvasBarrier(req: PluginStorageWriteRequest, options?: PluginStorageWriteOptions): Promise<void> {
  if (req.pluginId === 'canvas' && isGroupProjectCanvasKey(req.key)) {
    const { groupProjectHost } = await import('./group-project-host');
    // Deleted here, or a dropped copy of another computer's (#3363): a stale save can't bring its card back.
    req = { ...req, value: stripDeletedGroupProjectsFromCanvasKey(req.key, req.value, await groupProjectHost.removedGroupProjectIds()) };
  }
  if (req.scope === 'project-local' && req.projectPath) {
    await ensurePluginDataLocalGitignored(req.projectPath);
  }
  const dir = path.join(getStorageDir(req.pluginId, req.scope, req.projectPath), 'kv');
  await assertSafePath(dir, `${req.key}.json`);
  await ensureDir(dir);
  const file = path.join(dir, `${req.key}.json`);
  const json = JSON.stringify(req.value);

  // Backup first, then primary. A crash between the two leaves one intact,
  // complete copy on disk for readKey to recover from either way.
  await persist.timed('plugin_kv', async () => {
    options?.beforeCommit?.();
    await fs.writeFile(getBackupPath(file), json, 'utf-8');
    await fs.writeFile(file, json, 'utf-8');
  });
}

export async function deleteKey(req: PluginStorageDeleteRequest): Promise<void> {
  const dir = path.join(getStorageDir(req.pluginId, req.scope, req.projectPath), 'kv');
  const file = path.join(dir, `${req.key}.json`);
  await assertSafePath(dir, `${req.key}.json`);
  // Backup first, then primary, sequentially. The backup is deleted first so a
  // failure can never leave a backup behind with the primary gone: readKey would
  // fall back to it and resurrect the deleted key. A failed backup unlink skips
  // the primary entirely, so the key stays intact and readable.
  const ops: Array<[string, string]> = [[getBackupPath(file), 'delete_backup'], [file, 'delete_primary']];
  for (const [f, op] of ops) {
    try {
      await fs.unlink(f);
    } catch (err) {
      // File doesn't exist, that's fine. Anything else leaves a copy behind:
      // logged, and the delete fails rather than reporting success.
      if (isMissingFileError(err)) continue;
      appLog(NS, 'warn', 'Could not delete a plugin storage file', {
        meta: { op, code: loggedErrnoCode(err) },
      });
      throw err;
    }
  }
}

export async function listKeys(req: PluginStorageListRequest): Promise<string[]> {
  const dir = path.join(getStorageDir(req.pluginId, req.scope, req.projectPath), 'kv');
  try {
    const entries = await fs.readdir(dir);
    return entries
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}

export async function mkdirPlugin(pluginId: string, scope: 'project' | 'global', relativePath: string, projectPath?: string): Promise<void> {
  const base = getStorageDir(pluginId, scope, projectPath);
  await assertSafePath(base, relativePath);
  const dirPath = path.join(base, relativePath);
  await ensureDir(dirPath);
}
