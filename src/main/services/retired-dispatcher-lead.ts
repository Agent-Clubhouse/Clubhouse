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
 * matches does the run remove the originals; if any copy fails or differs, the
 * run removes nothing and logs one fixed failure kind. Symlinks and folders
 * with these names are left alone. Once the originals are gone later starts do
 * nothing; if an older build writes them again, the next start copies them
 * into a new folder. Any other name, such as `dispatcher-lead.json.bak`, was not
 * written by the app and stays.
 */
export const RETIRED_DISPATCHER_LEAD_FILES = ['dispatcher-lead.json', 'dispatcher-lead-outbox.json'] as const;

/** The folder in the app data folder that holds one subfolder per run that copied anything. */
export const RETIRED_RECOVERY_DIR = 'retired-recovery';

const FILES = RETIRED_DISPATCHER_LEAD_FILES.map((name) => name.replace(/[.-]/g, '\\$&')).join('|');
/** Each file, `.unreadable` and `.unreadable.<n>` (recoveryCopyPath), and the temp names `<name>.tmp-<pid>-<n>` with or without the leading dot (replaceFile, sweepTempFiles). */
const RETIRED_NAME = new RegExp(`^(?:(?:${FILES})(?:\\.unreadable(?:\\.[1-9]\\d*)?)?|\\.?(?:${FILES})\\.tmp-[1-9]\\d*-[1-9]\\d*)$`);

export const isRetiredDispatcherLeadName = (name: string): boolean => RETIRED_NAME.test(name);

export type RetiredLeadFailure = 'list_failed' | 'archive_unavailable' | 'copy_failed' | 'copy_mismatch' | 'remove_failed';

export interface RetiredLeadResult {
  /** The run's folder under `retired-recovery/`, when anything was copied. */
  archive?: string;
  /** Names copied and verified. */
  archived: string[];
  /** Names removed after every copy was verified. */
  removed: string[];
  failure?: RetiredLeadFailure;
}

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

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

/** Never throws. Copies, verifies, then removes; removes nothing unless every copy matched. */
export async function archiveSavedDispatcherLead(userDataDir: string): Promise<RetiredLeadResult> {
  const result: RetiredLeadResult = { archived: [], removed: [] };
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

  for (const name of plain) {
    try {
      await fsp.unlink(path.join(userDataDir, name));
      result.removed.push(name);
    } catch {
      // telemetry-exempt: startup migration; the caller logs one fixed failure kind
      // Its copy is already in the archive; the original stays and the next start copies it again.
      result.failure = 'remove_failed';
    }
  }
  if (result.failure) fail(result.failure);
  appLog('core:dispatcher', 'info', 'Moved retired Lead files to the recovery folder', {
    meta: { archived: result.archived.length, removed: result.removed.length },
  });
  return result;
}
