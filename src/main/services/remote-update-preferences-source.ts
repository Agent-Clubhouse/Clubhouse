/** Passive fixed-primary evidence. Never import the updater, initialize its settings store or check a feed. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { app } from 'electron';
import { UPDATE_PREFERENCES_LIMITS, isUpdatePreferencesSnapshot, type UpdatePreference, type UpdatePreferenceReason, type UpdatePreferencesSnapshot, type UpdatePreferencesView } from '../../shared/remote-update-preferences';

const FILENAME = 'update-settings.json';
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':');
type Primary = { raw: Record<string, unknown>; missing: boolean; key: string } | { reason: UpdatePreferenceReason; key: string };
function primary(root: string): Primary {
  const file = path.join(root, FILENAME);
  const states = () => [root, file].map((p, i) => {
    try {
      const s = fs.lstatSync(p, { bigint: true });
      if (s.isSymbolicLink() || (i === 0 ? !s.isDirectory() : !s.isFile())) throw new Error('unreadable');
      return stamp(s);
    } catch (error) {
      // telemetry-exempt: private paths and native errors remain internal.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error;
    }
  });
  let fd: number | undefined;
  try {
    const before = states(), key = hash(before);
    if (before[1] === 'missing') return { raw: {}, missing: true, key };
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stamp(stat) !== before[1]) return { reason: 'changed', key };
    if (stat.size > BigInt(UPDATE_PREFERENCES_LIMITS.primaryBytes)) return { reason: 'limit', key };
    const bytes = Buffer.alloc(Number(stat.size)); let offset = 0;
    while (offset < bytes.length) { const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) return { reason: 'changed', key }; offset += count; }
    if (stamp(stat) !== stamp(fs.fstatSync(fd, { bigint: true })) || key !== hash(states())) return { reason: 'changed', key };
    const fullKey = hash([key, createHash('sha256').update(bytes).digest('hex')]);
    try {
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      return object(raw) ? { raw, missing: false, key: fullKey } : { reason: 'invalid', key: fullKey };
    } catch {
      // telemetry-exempt: unreadable JSON must not become an off preference or verified defaults.
      return { reason: 'invalid', key: fullKey };
    }
  } catch {
    // telemetry-exempt: permission and filesystem failures stay explicit, without recovery or writes.
    return { reason: 'unreadable', key: 'unreadable' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function preference(file: Primary, key: 'autoUpdate' | 'previewChannel', fallback: boolean): UpdatePreference {
  const value = 'raw' in file && Object.prototype.hasOwnProperty.call(file.raw, key) ? file.raw[key] : undefined;
  const stored: UpdatePreference['stored'] = 'reason' in file ? { state: 'unavailable', reason: file.reason }
    : value === undefined ? { state: 'absent', source: file.missing ? 'missing' : 'field' }
      : typeof value === 'boolean' ? { state: 'stored', value } : { state: 'unavailable', reason: 'invalid' };
  return { stored, default: fallback, resolved: stored.state === 'unavailable' ? { ...stored }
    : { state: 'resolved', value: stored.state === 'stored' ? stored.value : fallback, source: stored.state === 'stored' ? 'stored' : 'default' },
  effective: { state: 'unavailable', reason: 'host-cache-unobserved' } };
}
function capture(root: string) {
  const file = primary(root);
  const view: UpdatePreferencesView = { version: 1, state: 'recorded', scope: 'preferences', updaterObserved: false,
    autoUpdate: preference(file, 'autoUpdate', true), previewChannel: preference(file, 'previewChannel', false) };
  if (!isUpdatePreferencesSnapshot(view)) throw new Error('invalid projection');
  return { key: hash([root, file.key]), view };
}
export interface UpdatePreferencesSource { current(): boolean; snapshot(): UpdatePreferencesSnapshot }
/** The eventual host adapter must also bind its original human/window/pair receipt. */
export function captureUpdatePreferences(): UpdatePreferencesSource {
  let root = '', original: ReturnType<typeof capture> | undefined;
  try { root = app.getPath('userData'); original = capture(root); }
  catch { /* telemetry-exempt: no host path or native error leaves the source. */ }
  let retired = false;
  const current = () => {
    if (!original || retired) return false;
    try { if (root !== app.getPath('userData') || capture(root).key !== original.key) retired = true; }
    catch { /* telemetry-exempt: lost evidence permanently retires this capture. */ retired = true; }
    return !retired;
  };
  return { current, snapshot() {
    if (!original) return { version: 1, state: 'unavailable', reason: 'unreadable' };
    if (!current()) return { version: 1, state: 'unavailable', reason: 'changed' };
    return structuredClone(original.view);
  } };
}
