/**
 * Persisted Annex-independent local machine identity for delivery tracking.
 *
 * Stored in `userData/local-machine-id.json` separately from `annex-identity.json`
 * so turning Annex off or resetting Annex identity never regenerates or erases it.
 * Fails closed for automatic delivery only if unreadable, corrupt, or ephemeral.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { isValidLocalMachineId } from '../../shared/group-project-identity';
import { annexEphemeralSession } from './annex-network-profile';
import { renameWithRetry } from './atomic-rename-retry';
import { appLog } from './log-service';

const MACHINE_ID_FILENAME = 'local-machine-id.json';

interface PersistedLocalMachineId { version: 1; machineId: string; createdAt: string }

export type LocalMachineIdResult =
  | { ok: true; machineId: string }
  | { ok: false; code: 'ephemeral_machine_id' | 'unreadable_machine_id'; reason: string };

const cachedByPath = new Map<string, string>();
const inFlightByPath = new Map<string, Promise<LocalMachineIdResult>>();
const loggedFailureByPath = new Set<string>();

function errorCode(err: unknown): unknown {
  return err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
}

function parsePersisted(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedLocalMachineId> | null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.version === 1 && isValidLocalMachineId(parsed.machineId)
      ? parsed.machineId : null;
  } catch {
    // telemetry-exempt: caller logs unreadable machine id once and fails closed
    return null;
  }
}

async function readExisting(filePath: string): Promise<{ status: 'valid'; machineId: string } | { status: 'missing' } | { status: 'unreadable'; error: string }> {
  try {
    const machineId = parsePersisted(await fsp.readFile(filePath, 'utf-8'));
    return machineId ? { status: 'valid', machineId } : { status: 'unreadable', error: 'Invalid or corrupted local-machine-id.json' };
  } catch (err) {
    // telemetry-exempt: missing/unreadable status returned and logged by loadOrCreate
    if (errorCode(err) === 'ENOENT') return { status: 'missing' };
    return { status: 'unreadable', error: err instanceof Error ? err.message : String(err) };
  }
}

function syncParentDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    // telemetry-exempt: ignore filesystems that do not support directory fsync
    const code = errorCode(err);
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EBADF') throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

async function createAtomically(filePath: string): Promise<string> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const machineId = crypto.randomBytes(16).toString('hex');
  const payload: PersistedLocalMachineId = { version: 1, machineId, createdAt: new Date().toISOString() };
  const body = JSON.stringify(payload, null, 2);
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  let created = false;
  try {
    const handle = await fsp.open(tmpPath, 'wx', 0o600);
    created = true;
    try {
      await handle.writeFile(body, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fsp.link(tmpPath, filePath);
      await fsp.unlink(tmpPath).catch((): undefined => undefined);
      syncParentDirectory(dir);
      return machineId;
    } catch (linkErr) {
      if (errorCode(linkErr) === 'EEXIST') {
        await fsp.unlink(tmpPath).catch((): undefined => undefined);
        const existing = await readExisting(filePath);
        if (existing.status === 'valid') return existing.machineId;
        throw new Error(existing.status === 'unreadable' ? existing.error : 'local-machine-id.json disappeared during creation');
      }
      // telemetry-exempt: filesystems without hard-link support fall back to atomic rename
      await renameWithRetry(tmpPath, filePath);
      syncParentDirectory(dir);
      return machineId;
    }
  } catch (err) {
    if (created) await fsp.unlink(tmpPath).catch((): undefined => undefined);
    throw err;
  }
}

function failUnreadable(filePath: string, logMsg: string, error: string, reason: string): LocalMachineIdResult {
  if (!loggedFailureByPath.has(filePath)) {
    loggedFailureByPath.add(filePath);
    appLog('core:group-project', 'error', logMsg, { meta: { error } });
  }
  return { ok: false, code: 'unreadable_machine_id', reason };
}

async function loadOrCreate(filePath: string): Promise<LocalMachineIdResult> {
  const existing = await readExisting(filePath);
  if (existing.status === 'valid') {
    cachedByPath.set(filePath, existing.machineId);
    loggedFailureByPath.delete(filePath);
    return { ok: true, machineId: existing.machineId };
  }
  if (existing.status === 'unreadable') {
    return failUnreadable(
      filePath,
      'Persisted local machine id could not be read; holding automatic delivery',
      existing.error,
      'Automatic delivery is held because this computer’s persisted machine identity could not be read.',
    );
  }
  try {
    const machineId = await createAtomically(filePath);
    cachedByPath.set(filePath, machineId);
    loggedFailureByPath.delete(filePath);
    return { ok: true, machineId };
  } catch (err) {
    // telemetry-exempt: failUnreadable logs once and returns fail-closed hold status
    return failUnreadable(
      filePath,
      'Could not persist local machine id; holding automatic delivery',
      err instanceof Error ? err.message : String(err),
      'Automatic delivery is held because this computer’s persisted machine identity could not be created.',
    );
  }
}

function isEphemeral(): boolean {
  try {
    return annexEphemeralSession();
  } catch {
    // telemetry-exempt: misconfigured ephemeral env fails closed as ephemeral
    return process.env.CLUBHOUSE_ANNEX_EPHEMERAL === '1';
  }
}

/** Return this computer's persisted Annex-independent 128-bit machine id. Fails closed if corrupt, unreadable, or ephemeral. */
export async function getLocalMachineId(): Promise<LocalMachineIdResult> {
  if (isEphemeral()) {
    return {
      ok: false,
      code: 'ephemeral_machine_id',
      reason: 'Automatic delivery is held in an ephemeral session because this computer has no persisted machine identity.',
    };
  }
  let filePath: string;
  try {
    filePath = path.join(app.getPath('userData'), MACHINE_ID_FILENAME);
  } catch (err) {
    // telemetry-exempt: fail-closed delivery hold returned to caller
    return {
      ok: false,
      code: 'unreadable_machine_id',
      reason: err instanceof Error
        ? `Automatic delivery is held because this computer’s persisted machine identity path is unavailable (${err.message}).`
        : 'Automatic delivery is held because this computer’s persisted machine identity path is unavailable.',
    };
  }
  const cached = cachedByPath.get(filePath);
  if (cached) return { ok: true, machineId: cached };
  let pending = inFlightByPath.get(filePath);
  if (!pending) {
    pending = loadOrCreate(filePath).finally(() => {
      if (inFlightByPath.get(filePath) === pending) inFlightByPath.delete(filePath);
    });
    inFlightByPath.set(filePath, pending);
  }
  return pending;
}

/** Reset cached local machine id state (for testing only). */
export function _resetLocalMachineIdForTesting(): void {
  cachedByPath.clear();
  inFlightByPath.clear();
  loggedFailureByPath.clear();
}
