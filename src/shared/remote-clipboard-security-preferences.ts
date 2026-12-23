import { isRecord } from './records';
import { exactKeys, isUnavailable, isUnavailablePreferences, isUnobserved, type PreferenceReason, type StoredPreference, type UnavailablePreferences, type UnobservedPreference } from './remote-saved-preference';
/** Only the clipboard boolean still rendered by local Settings. Retired security keys are omitted. */
export const CLIPBOARD_PREFERENCES_LIMITS = { primaryBytes: 64 * 1024, responseBytes: 4096 } as const;
export interface ClipboardPreference {
  stored: StoredPreference<boolean>;
  default: { value: boolean; source: 'default'; reason: 'platform' };
  /** Primary resolution only. A platform default is never a stored value or forced policy. */
  resolved: { state: 'resolved'; value: boolean; source: 'stored' } | { state: 'resolved'; value: boolean; source: 'default'; reason: 'platform' } | { state: 'unavailable'; reason: PreferenceReason };
  effective: UnobservedPreference;
}
export interface ClipboardSecurityPreferencesView {
  version: 1; state: 'recorded'; scope: 'clipboard'; clipboardObserved: false;
  clipboardCompat: ClipboardPreference;
}
export type ClipboardSecurityPreferencesSnapshot = ClipboardSecurityPreferencesView | UnavailablePreferences;
function preference(v: unknown): v is ClipboardPreference {
  if (!isRecord(v) || !exactKeys(v, ['stored', 'default', 'resolved', 'effective']) || !isRecord(v.stored) || !isRecord(v.default) || !isRecord(v.resolved) || !isRecord(v.effective)) return false;
  const s = v.stored, d = v.default, r = v.resolved;
  if (!exactKeys(d, ['value', 'source', 'reason']) || typeof d.value !== 'boolean' || d.source !== 'default' || d.reason !== 'platform'
    || !isUnobserved(v.effective)) return false;
  if (isUnavailable(s)) return isUnavailable(r) && s.reason === r.reason;
  if (r.state !== 'resolved' || typeof r.value !== 'boolean') return false;
  if (s.state === 'stored') return exactKeys(s, ['state', 'value']) && typeof s.value === 'boolean' && exactKeys(r, ['state', 'value', 'source']) && r.source === 'stored' && r.value === s.value;
  return s.state === 'absent' && exactKeys(s, ['state', 'source']) && ['missing', 'field'].includes(s.source as string)
    && exactKeys(r, ['state', 'value', 'source', 'reason']) && r.source === 'default' && r.reason === 'platform' && r.value === d.value;
}
export function isClipboardSecurityPreferencesSnapshot(v: unknown): v is ClipboardSecurityPreferencesSnapshot {
  if (!isRecord(v) || v.version !== 1) return false;
  return isUnavailablePreferences(v) || exactKeys(v, ['version', 'state', 'scope', 'clipboardObserved', 'clipboardCompat']) && v.state === 'recorded' && v.scope === 'clipboard' && v.clipboardObserved === false
    && preference(v.clipboardCompat) && new TextEncoder().encode(JSON.stringify(v)).length <= CLIPBOARD_PREFERENCES_LIMITS.responseBytes;
}
