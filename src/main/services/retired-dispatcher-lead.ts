import * as fsp from 'fs/promises';
import * as path from 'path';
import { appLog } from './log-service';

/**
 * Lead is retired (#5646): every computer runs its own Dispatcher. Older builds
 * saved the Lead record in `dispatcher-lead.json` and messages waiting for a
 * lead in `dispatcher-lead-outbox.json`, both in the app data folder; nothing
 * reads them now. Remove them at startup, with the exact recovery and temp
 * copies the settings store (settings-store.ts) writes beside them. The files
 * are never opened, so an unreadable or malformed one goes the same way. Once
 * they're gone no name matches and later starts do nothing; if an older build
 * writes them again, the next start removes them again. Any other name, such
 * as `dispatcher-lead.json.bak`, was not written by the app and stays.
 */
export const RETIRED_DISPATCHER_LEAD_FILES = ['dispatcher-lead.json', 'dispatcher-lead-outbox.json'] as const;

const FILES = RETIRED_DISPATCHER_LEAD_FILES.map((name) => name.replace(/[.-]/g, '\\$&')).join('|');
/** Each file, `.unreadable` and `.unreadable.<n>` (recoveryCopyPath), and the temp names `<name>.tmp-<pid>-<n>` with or without the leading dot (replaceFile, sweepTempFiles). */
const RETIRED_NAME = new RegExp(`^(?:(?:${FILES})(?:\\.unreadable(?:\\.[1-9]\\d*)?)?|\\.?(?:${FILES})\\.tmp-[1-9]\\d*-[1-9]\\d*)$`);

export const isRetiredDispatcherLeadName = (name: string): boolean => RETIRED_NAME.test(name);

/** Best-effort, one file at a time: a failure on one is logged and the rest still go. Returns the removed names. */
export async function removeSavedDispatcherLead(userDataDir: string): Promise<string[]> {
  const removed: string[] = [];
  let names: string[];
  try {
    names = (await fsp.readdir(userDataDir)).filter(isRetiredDispatcherLeadName);
  } catch (err) {
    // telemetry-exempt: best-effort startup cleanup, logged to the app log
    appLog('core:dispatcher', 'warn', 'Could not look for saved Lead state', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return removed;
  }
  for (const name of names) {
    const file = path.join(userDataDir, name);
    try {
      const stat = await fsp.lstat(file);
      // A folder with one of these names is not ours; a symlink is unlinked, never followed.
      if (stat.isDirectory()) continue;
      await fsp.rm(file, { force: true });
      removed.push(name);
    } catch (err) {
      // telemetry-exempt: best-effort startup cleanup, logged to the app log
      appLog('core:dispatcher', 'warn', 'Could not remove a saved Lead file', {
        meta: { name, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  if (removed.length > 0) {
    appLog('core:dispatcher', 'info', 'Removed saved Lead state; every computer runs its own Dispatcher', {
      meta: { removed },
    });
  }
  return removed;
}
