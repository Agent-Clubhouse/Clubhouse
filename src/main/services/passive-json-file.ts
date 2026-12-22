/**
 * Saved settings read for another computer: one bounded look at a JSON file, with nothing loaded,
 * created, repaired or followed. A settings store or getter must never be reached from here.
 */
import * as fs from 'fs';
import { createHash } from 'crypto';
import { app } from 'electron';

export type PassiveReason = 'changed' | 'limit' | 'invalid' | 'unreadable';
/** `key` changes whenever the file, one of its folders or its content does. */
export type PassiveJson = { raw: Record<string, unknown>; missing: false | 'file' | 'folder'; key: string } | { reason: PassiveReason; key: string };

export const isJsonObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const passiveKey = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const fileStamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':');

/** `folders` are the ones that must be real folders on the way to `file`. */
export function readPassiveJsonFile(folders: readonly string[], file: string, maxBytes: number): PassiveJson {
  const states = () => [...folders, file].map((p, i) => {
    try {
      const s = fs.lstatSync(p, { bigint: true });
      if (s.isSymbolicLink() || (i < folders.length ? !s.isDirectory() : !s.isFile())) throw new Error('unreadable');
      return fileStamp(s);
    } catch (error) {
      // telemetry-exempt: native errors and private paths remain internal.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error;
    }
  });
  let fd: number | undefined;
  try {
    const before = states(), key = passiveKey(before), named = before[folders.length];
    if (named === 'missing') return { raw: {}, missing: before.indexOf('missing') < folders.length ? 'folder' : 'file', key };
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || fileStamp(stat) !== named) return { reason: 'changed', key };
    if (stat.size > BigInt(maxBytes)) return { reason: 'limit', key };
    const bytes = Buffer.alloc(Number(stat.size)); let offset = 0;
    while (offset < bytes.length) { const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) return { reason: 'changed', key }; offset += count; }
    if (fileStamp(stat) !== fileStamp(fs.fstatSync(fd, { bigint: true })) || key !== passiveKey(states())) return { reason: 'changed', key };
    const fullKey = passiveKey([key, createHash('sha256').update(bytes).digest('hex')]);
    try {
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      return isJsonObject(raw) ? { raw, missing: false, key: fullKey } : { reason: 'invalid', key: fullKey };
    } catch {
      // telemetry-exempt: malformed metadata never becomes verified defaults.
      return { reason: 'invalid', key: fullKey };
    }
  } catch {
    // telemetry-exempt: denied/filesystem reads stay unavailable without recovery or writes.
    return { reason: 'unreadable', key: 'unreadable' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** One capture and its witness. Once anything it read has changed, it stays retired. A null key is never current. */
export function capturePassive<Captured extends { key: string | null }>(where: () => string, read: (root: string) => Captured) {
  let root = '', original: Captured | undefined, failure: unknown, retired = false;
  try { root = where(); original = read(root); }
  // telemetry-exempt: no source paths or raw errors leave the capture.
  catch (error) { failure = error; }
  return { original, failure, current(): boolean {
    if (!original?.key || retired) return false;
    try { if (root !== where() || read(root).key !== original.key) retired = true; }
    catch { /* telemetry-exempt: lost evidence permanently retires the capture. */ retired = true; }
    return !retired;
  } };
}

type Unavailable = { version: 1; state: 'unavailable'; reason: 'unreadable' | 'changed' };
/** Preferences saved in the app's data folder. The host adapter adds the human, window and pairing checks. */
export function capturePassivePreferences<View>(read: (root: string) => { key: string; view: View }) {
  const { original, current } = capturePassive(() => app.getPath('userData'), read);
  return { current, snapshot(): View | Unavailable {
    if (!original) return { version: 1, state: 'unavailable', reason: 'unreadable' };
    if (!current()) return { version: 1, state: 'unavailable', reason: 'changed' };
    return structuredClone(original.view);
  } };
}

export type PassiveField<T, Reason extends string = PassiveReason> = { state: 'stored'; value: T } | { state: 'absent'; source: 'missing' | 'field' } | { state: 'unavailable'; reason: Reason };
/** One saved value as it is in the file. `refuse` says why a value can't be shown. */
export function passiveField<T>(file: PassiveJson, key: string, refuse: (value: unknown) => PassiveReason | undefined): PassiveField<T> {
  if ('reason' in file) return { state: 'unavailable', reason: file.reason };
  const value = Object.prototype.hasOwnProperty.call(file.raw, key) ? file.raw[key] : undefined;
  if (value === undefined) return { state: 'absent', source: file.missing ? 'missing' : 'field' };
  const reason = refuse(value);
  return reason ? { state: 'unavailable', reason } : { state: 'stored', value: value as T };
}
export const unlessBoolean = (value: unknown): PassiveReason | undefined => typeof value === 'boolean' ? undefined : 'invalid';
/** What the app would use after a restart. What it uses now isn't known without asking its settings store. */
export function passivePreference<T, Reason extends string>(stored: PassiveField<T, Reason>, fallback: T) {
  return { stored, default: fallback, resolved: stored.state === 'unavailable' ? { ...stored }
    : { state: 'resolved' as const, value: stored.state === 'stored' ? stored.value : fallback, source: stored.state === 'stored' ? 'stored' as const : 'default' as const },
  effective: { state: 'unavailable' as const, reason: 'host-cache-unobserved' as const } };
}
