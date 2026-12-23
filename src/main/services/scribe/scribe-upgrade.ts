/**
 * Ends what the first version of Scribe left running, once: its Scribes, its
 * inactivity rules and the hidden Actions that woke them. Only the log says so.
 * Its files stay as they are; nothing reads them after this. A helper it left
 * is a Scribe with no run saved, which scribe-service.ts ends like any other.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { actionsReady, appActionNames, OLD_SCRIBE_WAKE, removeAppAction } from '../actions';
import { errorText } from '../../../shared/error-text';
import { appLog } from '../log-service';
import { getScribeRootPath } from './scribe-paths';

/** Says it is done, beside the old files. */
const DONE_FILE = 'first-version-ended.json';

/** An object saved as JSON; null when there is none or it can't be read. */
async function readObject(file: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await fsp.readFile(file, 'utf8'));
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    // telemetry-exempt: no file, or one nothing can use: there is nothing in it to end
    return null;
  }
}

export async function endOldScribes(): Promise<void> {
  try {
    if (actionsReady()) for (const name of appActionNames(OLD_SCRIBE_WAKE)) removeAppAction(name);
    const root = getScribeRootPath();
    const done = path.join(root, DONE_FILE);
    if (await readObject(done)) return;
    const [registry, rules] = await Promise.all([
      readObject(path.join(root, 'scribes.json')),
      readObject(path.join(app.getPath('userData'), 'scribe-inactivity-waits.json')),
    ]);
    if (!registry && !rules) return;
    const saved = Object.values((registry?.scribes ?? {}) as Record<string, { status?: unknown } | null>);
    const scribes = saved.filter((scribe) => scribe?.status === 'active' || scribe?.status === 'paused').length;
    const savedRules = rules?.rules;
    const alerts = Array.isArray(savedRules) ? savedRules.length : 0;
    if (scribes || alerts) {
      appLog('core:scribe', 'info', 'Ended the Scribes and inactivity alerts of an earlier version. Their files were kept.', { meta: { scribes, alerts, folder: root } });
    }
    await fsp.mkdir(root, { recursive: true, mode: 0o700 });
    await fsp.writeFile(done, JSON.stringify({ endedAt: new Date().toISOString(), scribes, alerts }), { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    // telemetry-exempt: logged; tried again at the next start
    appLog('core:scribe', 'warn', 'Could not finish ending the Scribes of an earlier version', { meta: { error: errorText(err) } });
  }
}
