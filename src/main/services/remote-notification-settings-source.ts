/** Passive fixed-file source only. No transport, SettingsStore load, or mutation authority. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { app } from 'electron';
import { NOTIFICATION_SETTINGS_FILENAME, NOTIFICATION_SNAPSHOT_LIMITS, projectNotificationSnapshot, type RemoteNotificationSnapshot } from '../../shared/remote-notification-settings';

interface Observation { value: RemoteNotificationSnapshot; key: string | null }
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':');
const unavailable = (reason: Extract<RemoteNotificationSnapshot, { state: 'unavailable' }>['reason']): Observation => ({ value: { version: 1, state: 'unavailable', reason }, key: null });
function readObservation(root: string): Observation {
  let handle: number | undefined;
  try {
    const parent = fs.lstatSync(root, { bigint: true });
    if (!parent.isDirectory() || parent.isSymbolicLink()) return unavailable('unreadable');
    const file = path.join(root, NOTIFICATION_SETTINGS_FILENAME);
    let named: fs.BigIntStats;
    try { named = fs.lstatSync(file, { bigint: true }); }
    catch (error) {
      // telemetry-exempt: missing and unreadable primaries are explicit snapshot states.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return unavailable('unreadable');
      if (stamp(parent) !== stamp(fs.lstatSync(root, { bigint: true }))) return unavailable('unreadable');
      return { value: projectNotificationSnapshot(null, true), key: `missing:${stamp(parent)}` };
    }
    if (!named.isFile() || named.isSymbolicLink()) return unavailable('unreadable');
    if (named.size > BigInt(NOTIFICATION_SNAPSHOT_LIMITS.primaryBytes)) return unavailable('too_large');
    handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(handle, { bigint: true });
    if (!before.isFile() || stamp(before) !== stamp(named)) return unavailable('unreadable');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(handle, bytes, offset, bytes.length - offset, offset);
      if (!count) return unavailable('unreadable');
      offset += count;
    }
    if (stamp(before) !== stamp(fs.fstatSync(handle, { bigint: true })) || stamp(before) !== stamp(fs.lstatSync(file, { bigint: true }))
      || stamp(parent) !== stamp(fs.lstatSync(root, { bigint: true }))) return unavailable('unreadable');
    let primary: unknown;
    try { primary = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
    catch {
      // telemetry-exempt: no private bytes or parse errors leave the source.
      return unavailable('invalid');
    }
    return { value: projectNotificationSnapshot(primary), key: `${stamp(parent)}:${stamp(before)}:${createHash('sha256').update(bytes).digest('hex')}` };
  } catch {
    // telemetry-exempt: callers receive a bounded unavailable state.
    return unavailable('unreadable');
  }
  finally { if (handle !== undefined) fs.closeSync(handle); }
}

function observe(root: string): Observation {
  try { return readObservation(root); }
  catch {
    // telemetry-exempt: descriptor-close failures also remain bounded.
    return unavailable('unreadable');
  }
}

export interface RemoteNotificationSource {
  value: RemoteNotificationSnapshot;
  /** Synchronous final-publication witness. Once retired it cannot be resurrected. */
  current(): boolean;
}
export function captureRemoteNotificationSettings(): RemoteNotificationSource {
  let root: string;
  try { root = app.getPath('userData'); }
  catch {
    // telemetry-exempt: no native path error is exposed.
    return { value: unavailable('unreadable').value, current: () => false };
  }
  const original = observe(root);
  let retired = false;
  return { value: original.value, current() {
    if (retired || !original.key) { retired = true; return false; }
    try {
      if (app.getPath('userData') !== root || observe(root).key !== original.key) retired = true;
    } catch {
      // telemetry-exempt: lost data-root access retires the witness.
      retired = true;
    }
    return !retired;
  } };
}
