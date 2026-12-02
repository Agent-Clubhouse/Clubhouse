/** Fixed editor metadata only: no process launch, executable discovery, path expansion or settings-store load. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { app } from 'electron';
import { EDITOR_SETTINGS } from '../../shared/settings-definitions';
import { EDITOR_PREFERENCES_LIMITS, isEditorPreferenceText, isEditorPreferencesSnapshot, type EditorTextPreference, type EditorPreferenceReason, type EditorPreferencesSnapshot, type EditorPreferencesView } from '../../shared/remote-editor-preferences';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':');
type Primary = { raw: Record<string, unknown>; missing: boolean; key: string } | { reason: EditorPreferenceReason; key: string };
function primary(root: string): Primary {
  const file = path.join(root, EDITOR_SETTINGS.filename);
  const states = () => [root, file].map((p, i) => {
    try {
      const s = fs.lstatSync(p, { bigint: true });
      if (s.isSymbolicLink() || (i === 0 ? !s.isDirectory() : !s.isFile())) throw new Error('unreadable');
      return stamp(s);
    } catch (error) {
      // telemetry-exempt: native errors and private paths remain internal.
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
    if (stat.size > BigInt(EDITOR_PREFERENCES_LIMITS.primaryBytes)) return { reason: 'limit', key };
    const bytes = Buffer.alloc(Number(stat.size)); let offset = 0;
    while (offset < bytes.length) { const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) return { reason: 'changed', key }; offset += count; }
    if (stamp(stat) !== stamp(fs.fstatSync(fd, { bigint: true })) || key !== hash(states())) return { reason: 'changed', key };
    const fullKey = hash([key, createHash('sha256').update(bytes).digest('hex')]);
    try {
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      return object(raw) ? { raw, missing: false, key: fullKey } : { reason: 'invalid', key: fullKey };
    } catch {
      // telemetry-exempt: malformed metadata never becomes verified defaults.
      return { reason: 'invalid', key: fullKey };
    }
  } catch {
    // telemetry-exempt: denied/filesystem reads stay unavailable without recovery or writes.
    return { reason: 'unreadable', key: 'unreadable' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function preference(file: Primary, key: 'editorCommand' | 'editorName', maximum: number): EditorTextPreference {
  const fallback = EDITOR_SETTINGS.defaults[key];
  const value = 'raw' in file && Object.prototype.hasOwnProperty.call(file.raw, key) ? file.raw[key] : undefined;
  const stored: EditorTextPreference['stored'] = 'reason' in file ? { state: 'unavailable', reason: file.reason }
    : value === undefined ? { state: 'absent', source: file.missing ? 'missing' : 'field' }
      : isEditorPreferenceText(value, maximum) ? { state: 'stored', value } : { state: 'unavailable', reason: typeof value === 'string' && value.length > maximum ? 'limit' : 'invalid' };
  return { stored, default: fallback, resolved: stored.state === 'unavailable' ? { ...stored }
    : { state: 'resolved', value: stored.state === 'stored' ? stored.value : fallback, source: stored.state === 'stored' ? 'stored' : 'default' },
  effective: { state: 'unavailable', reason: 'host-cache-unobserved' } };
}
function capture(root: string) {
  const file = primary(root);
  const view: EditorPreferencesView = { version: 1, state: 'recorded', scope: 'preferences', editorObserved: false, commandTreatment: 'text',
    editorCommand: preference(file, 'editorCommand', EDITOR_PREFERENCES_LIMITS.commandChars), editorName: preference(file, 'editorName', EDITOR_PREFERENCES_LIMITS.nameChars) };
  if (!isEditorPreferencesSnapshot(view)) throw new Error('invalid projection');
  return { key: hash([root, file.key, EDITOR_SETTINGS.defaults]), view };
}
export interface EditorPreferencesSource { current(): boolean; snapshot(): EditorPreferencesSnapshot }
/** Future transport must bind its original human/window/pair receipt. Command text grants no executable authority. */
export function captureEditorPreferences(): EditorPreferencesSource {
  let root = '', original: ReturnType<typeof capture> | undefined;
  try { root = app.getPath('userData'); original = capture(root); }
  catch { /* telemetry-exempt: no source paths or raw errors leave the capture. */ }
  let retired = false;
  const current = () => {
    if (!original || retired) return false;
    try { if (root !== app.getPath('userData') || capture(root).key !== original.key) retired = true; }
    catch { /* telemetry-exempt: lost evidence permanently retires the capture. */ retired = true; }
    return !retired;
  };
  return { current, snapshot() {
    if (!original) return { version: 1, state: 'unavailable', reason: 'unreadable' };
    if (!current()) return { version: 1, state: 'unavailable', reason: 'changed' };
    return structuredClone(original.view);
  } };
}
