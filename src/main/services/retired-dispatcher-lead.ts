import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { appLog } from './log-service';

/**
 * Lead is retired (#5646): every computer runs its own Dispatcher. Older builds
 * saved the Lead record in `dispatcher-lead.json` and messages waiting for a
 * lead in `dispatcher-lead-outbox.json`, both in the app data folder, with the
 * settings store's `.unreadable` and temp copies beside them. Nothing reads
 * them now, but the outbox and its copies can hold text the person typed.
 *
 * At startup each of these files is copied byte for byte, without being parsed,
 * into a new folder under `retired-recovery/` in the app data folder. Each run
 * gets a folder of its own, files are created exclusively and nothing there is
 * ever overwritten or removed. Only when every copy has been read back and
 * matches, and the folders are flushed, does the run move each original into
 * the same folder as `<name>.moved` with a rename, never an unlink. The rename
 * is atomic on one volume, so bytes a writer adds after the copy (an older
 * build sharing this app data folder) are in `.moved` beside the earlier copy,
 * and both stay. If any copy fails or differs, nothing is moved; a rename that
 * fails leaves that original where it was. Each case logs one fixed failure
 * kind. Symlinks and folders with these names are left alone. Once the
 * originals are gone later starts do nothing; if an older build writes them
 * again, the next start copies them into a new folder. Any other name, such as `dispatcher-lead.json.bak`, was not
 * written by the app and stays.
 */
export const RETIRED_DISPATCHER_LEAD_FILES = ['dispatcher-lead.json', 'dispatcher-lead-outbox.json'] as const;

/** The folder in the app data folder that holds one subfolder per run that copied anything. */
export const RETIRED_RECOVERY_DIR = 'retired-recovery';

const FILES = RETIRED_DISPATCHER_LEAD_FILES.map((name) => name.replace(/[.-]/g, '\\$&')).join('|');
/** Each file, `.unreadable` and `.unreadable.<n>` (recoveryCopyPath), and the temp names `<name>.tmp-<pid>-<n>` with or without the leading dot (replaceFile, sweepTempFiles). */
const RETIRED_NAME = new RegExp(`^(?:(?:${FILES})(?:\\.unreadable(?:\\.[1-9]\\d*)?)?|\\.?(?:${FILES})\\.tmp-[1-9]\\d*-[1-9]\\d*)$`);

export const isRetiredDispatcherLeadName = (name: string): boolean => RETIRED_NAME.test(name);

export type RetiredLeadFailure = 'list_failed' | 'archive_unavailable' | 'copy_failed' | 'copy_mismatch' | 'sync_failed' | 'remove_failed';

export interface RetiredLeadResult {
  /** The run's folder under `retired-recovery/`, when anything was copied. */
  archive?: string;
  /** Names copied and verified. */
  archived: string[];
  /** Names moved into the archive as `<name>.moved` after every copy was verified. */
  moved: string[];
  /** Moved names whose `.moved` bytes differ from the copy: written after it was taken. Both are kept. */
  changed: string[];
  failure?: RetiredLeadFailure;
}

/**
 * Windows has no O_NOFOLLOW, so there only the lstat check before copying
 * keeps a symlink from being followed. Swapping one in between needs write
 * access to this user's app data folder, so it is limited to the same user.
 */
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** Flush a folder's entries to disk. Not supported for folders on Windows, where it is skipped. */
async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fsp.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function fail(kind: RetiredLeadFailure): void {
  // telemetry-exempt: startup migration, logged to the app log with a fixed kind only
  appLog('core:dispatcher', 'warn', 'Retired Lead files kept', { meta: { kind } });
}

/** Read a regular file's bytes without following a symlink; null when it is not a plain file. */
async function readPlainFile(file: string): Promise<Buffer | null> {
  const handle = await fsp.open(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) return null;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Create `file` exclusively with `bytes`, flushed to disk. Throws if the name exists. */
async function writeNewFile(file: string, bytes: Buffer): Promise<void> {
  const handle = await fsp.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** A plain folder at `dir` (created if missing); false for a symlink or anything else. */
async function ensurePlainDir(dir: string): Promise<boolean> {
  try {
    await fsp.mkdir(dir, { mode: 0o700 });
  } catch (err) {
    // telemetry-exempt: startup migration; the caller logs one fixed failure kind
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
  }
  try {
    return (await fsp.lstat(dir)).isDirectory();
  } catch {
    // telemetry-exempt: startup migration; the caller logs one fixed failure kind
    return false;
  }
}

/** Never throws. Copies, verifies, flushes, then moves each original into the archive; moves nothing unless every copy matched. */
export async function archiveSavedDispatcherLead(userDataDir: string): Promise<RetiredLeadResult> {
  const result: RetiredLeadResult = { archived: [], moved: [], changed: [] };
  let names: string[];
  try {
    names = (await fsp.readdir(userDataDir)).filter(isRetiredDispatcherLeadName).sort();
  } catch {
    // telemetry-exempt: startup migration; the caller logs one fixed failure kind
    fail('list_failed');
    return { ...result, failure: 'list_failed' };
  }

  // Only plain files are ours; a symlink or folder with one of these names is left as it is.
  const plain: string[] = [];
  for (const name of names) {
    try {
      if ((await fsp.lstat(path.join(userDataDir, name))).isFile()) plain.push(name);
    } catch {
      // telemetry-exempt: startup migration; the caller logs one fixed failure kind
      fail('copy_failed');
      return { ...result, failure: 'copy_failed' };
    }
  }
  if (plain.length === 0) return result;

  const root = path.join(userDataDir, RETIRED_RECOVERY_DIR);
  let archive: string;
  try {
    if (!(await ensurePlainDir(root))) throw new Error('not a folder');
    archive = await fsp.mkdtemp(path.join(root, 'dispatcher-lead-'));
  } catch {
    // telemetry-exempt: startup migration; the caller logs one fixed failure kind
    fail('archive_unavailable');
    return { ...result, failure: 'archive_unavailable' };
  }
  result.archive = archive;

  for (const name of plain) {
    const target = path.join(archive, name);
    try {
      const bytes = await readPlainFile(path.join(userDataDir, name));
      if (bytes === null) throw new Error('not a plain file');
      await writeNewFile(target, bytes);
      const back = await readPlainFile(target);
      if (back === null || !back.equals(bytes)) {
        fail('copy_mismatch');
        return { ...result, failure: 'copy_mismatch' };
      }
      // The source must still hold what was copied; a writer in between means keep it.
      const again = await readPlainFile(path.join(userDataDir, name));
      if (again === null || !again.equals(bytes)) {
        fail('copy_mismatch');
        return { ...result, failure: 'copy_mismatch' };
      }
      result.archived.push(name);
    } catch {
      // telemetry-exempt: startup migration; the caller logs one fixed failure kind
      fail('copy_failed');
      return { ...result, failure: 'copy_failed' };
    }
  }

  try {
    await syncDir(archive);
    await syncDir(root);
  } catch {
    // telemetry-exempt: startup migration; the caller logs one fixed failure kind
    fail('sync_failed');
    return { ...result, failure: 'sync_failed' };
  }

  for (const name of plain) {
    const moved = path.join(archive, `${name}.moved`);
    try {
      // The run's own folder, so the name is free; checked so a rename never replaces anything.
      if (await fsp.lstat(moved).then(() => true, () => false)) throw new Error('name taken');
      await fsp.rename(path.join(userDataDir, name), moved);
    } catch {
      // telemetry-exempt: startup migration; the caller logs one fixed failure kind
      // Across volumes (EXDEV) or a locked file: the original stays, its copy is archived, the next start copies it again.
      result.failure = 'remove_failed';
      continue;
    }
    result.moved.push(name);
    try {
      const copy = await readPlainFile(path.join(archive, name));
      const now = await readPlainFile(moved);
      if (!copy || !now || !copy.equals(now)) result.changed.push(name);
    } catch {
      // telemetry-exempt: startup migration; both files stay, so it is only counted as changed
      result.changed.push(name);
    }
  }
  try {
    await syncDir(archive);
    await syncDir(userDataDir);
  } catch {
    // telemetry-exempt: startup migration; the renames are done and both folders keep what they hold
  }
  if (result.failure) fail(result.failure);
  appLog('core:dispatcher', 'info', 'Moved retired Lead files to the recovery folder', {
    meta: { archived: result.archived.length, moved: result.moved.length, changed: result.changed.length },
  });
  return result;
}
