/** Fixed allowlisted preference only. No clipboard contents, Browser KV, policy changes or settings-store loads. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { app } from 'electron';
import { CLIPBOARD_SETTINGS, isClipboardCompatPlatform } from '../../shared/settings-definitions';
import { CLIPBOARD_PREFERENCES_LIMITS, isClipboardSecurityPreferencesSnapshot, type ClipboardPreference, type ClipboardPreferenceReason, type ClipboardSecurityPreferencesSnapshot, type ClipboardSecurityPreferencesView } from '../../shared/remote-clipboard-security-preferences';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':');
type Primary = { raw: Record<string, unknown>; missing: boolean; key: string } | { reason: ClipboardPreferenceReason; key: string };
function primary(root: string): Primary {
  const file = path.join(root, CLIPBOARD_SETTINGS.filename);
  const states = () => [root, file].map((p, i) => {
    try {
      const s = fs.lstatSync(p, { bigint: true });
      if (s.isSymbolicLink() || (i === 0 ? !s.isDirectory() : !s.isFile())) throw new Error('unreadable');
      return stamp(s);
    } catch (error) {
      // telemetry-exempt: native errors and private paths stay internal.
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
    if (stat.size > BigInt(CLIPBOARD_PREFERENCES_LIMITS.primaryBytes)) return { reason: 'limit', key };
    const bytes = Buffer.alloc(Number(stat.size)); let offset = 0;
    while (offset < bytes.length) { const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) return { reason: 'changed', key }; offset += count; }
    if (stamp(stat) !== stamp(fs.fstatSync(fd, { bigint: true })) || key !== hash(states())) return { reason: 'changed', key };
    const fullKey = hash([key, createHash('sha256').update(bytes).digest('hex')]);
    try {
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      return object(raw) ? { raw, missing: false, key: fullKey } : { reason: 'invalid', key: fullKey };
    } catch {
      // telemetry-exempt: malformed primaries remain unavailable, never guessed defaults.
      return { reason: 'invalid', key: fullKey };
    }
  } catch {
    // telemetry-exempt: permission/filesystem failures must not trigger recovery or writes.
    return { reason: 'unreadable', key: 'unreadable' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function capture(root: string) {
  const file = primary(root), platform = process.platform;
  const fallback = isClipboardCompatPlatform(platform);
  const value = 'raw' in file && Object.prototype.hasOwnProperty.call(file.raw, 'clipboardCompat') ? file.raw.clipboardCompat : undefined;
  const stored: ClipboardPreference['stored'] = 'reason' in file ? { state: 'unavailable', reason: file.reason }
    : value === undefined ? { state: 'absent', source: file.missing ? 'missing' : 'field' }
      : typeof value === 'boolean' ? { state: 'stored', value } : { state: 'unavailable', reason: 'invalid' };
  const view: ClipboardSecurityPreferencesView = { version: 1, state: 'recorded', scope: 'clipboard', clipboardObserved: false, clipboardCompat: {
    stored, default: { value: fallback, source: 'default', reason: 'platform' }, resolved: stored.state === 'unavailable' ? { ...stored }
      : stored.state === 'stored' ? { state: 'resolved', value: stored.value, source: 'stored' } : { state: 'resolved', value: fallback, source: 'default', reason: 'platform' },
    effective: { state: 'unavailable', reason: 'host-cache-unobserved' },
  } };
  if (!isClipboardSecurityPreferencesSnapshot(view)) throw new Error('invalid projection');
  return { key: hash([root, platform, file.key]), view };
}
export interface ClipboardSecurityPreferencesSource { current(): boolean; snapshot(): ClipboardSecurityPreferencesSnapshot }
/** The future adapter must add its original human/window/pair authority receipt. */
export function captureClipboardSecurityPreferences(): ClipboardSecurityPreferencesSource {
  let root = '', original: ReturnType<typeof capture> | undefined;
  try { root = app.getPath('userData'); original = capture(root); }
  catch { /* telemetry-exempt: no private source details leave the capture. */ }
  let retired = false;
  const current = () => {
    if (!original || retired) return false;
    try { if (root !== app.getPath('userData') || capture(root).key !== original.key) retired = true; }
    catch { /* telemetry-exempt: lost evidence permanently retires the receipt. */ retired = true; }
    return !retired;
  };
  return { current, snapshot() {
    if (!original) return { version: 1, state: 'unavailable', reason: 'unreadable' };
    if (!current()) return { version: 1, state: 'unavailable', reason: 'changed' };
    return structuredClone(original.view);
  } };
}
