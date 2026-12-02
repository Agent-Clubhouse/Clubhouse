/** Only the clipboard boolean still rendered by local Settings. Retired security keys are omitted. */
export const CLIPBOARD_PREFERENCES_LIMITS = { primaryBytes: 64 * 1024, responseBytes: 4096 } as const;
export type ClipboardPreferenceReason = 'unreadable' | 'invalid' | 'limit' | 'changed';
export interface ClipboardPreference {
  stored: { state: 'stored'; value: boolean } | { state: 'absent'; source: 'missing' | 'field' } | { state: 'unavailable'; reason: ClipboardPreferenceReason };
  default: { value: boolean; source: 'default'; reason: 'platform' };
  /** Primary resolution only. A platform default is never a stored value or forced policy. */
  resolved: { state: 'resolved'; value: boolean; source: 'stored' } | { state: 'resolved'; value: boolean; source: 'default'; reason: 'platform' } | { state: 'unavailable'; reason: ClipboardPreferenceReason };
  /** The local managed-settings wrapper exposes no opted-in passive cache evidence. */
  effective: { state: 'unavailable'; reason: 'host-cache-unobserved' };
}
export interface ClipboardSecurityPreferencesView {
  version: 1; state: 'recorded'; scope: 'clipboard'; clipboardObserved: false;
  clipboardCompat: ClipboardPreference;
}
export type ClipboardSecurityPreferencesSnapshot = ClipboardSecurityPreferencesView | { version: 1; state: 'unavailable'; reason: ClipboardPreferenceReason };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k));
const reason = (v: unknown) => ['unreadable', 'invalid', 'limit', 'changed'].includes(v as string);
const unavailable = (v: Record<string, unknown>) => v.state === 'unavailable' && exact(v, ['state', 'reason']) && reason(v.reason);
function preference(v: unknown): v is ClipboardPreference {
  if (!object(v) || !exact(v, ['stored', 'default', 'resolved', 'effective']) || !object(v.stored) || !object(v.default) || !object(v.resolved) || !object(v.effective)) return false;
  const s = v.stored, d = v.default, r = v.resolved, e = v.effective;
  if (!exact(d, ['value', 'source', 'reason']) || typeof d.value !== 'boolean' || d.source !== 'default' || d.reason !== 'platform'
    || !exact(e, ['state', 'reason']) || e.state !== 'unavailable' || e.reason !== 'host-cache-unobserved') return false;
  if (unavailable(s)) return unavailable(r) && s.reason === r.reason;
  if (r.state !== 'resolved' || typeof r.value !== 'boolean') return false;
  if (s.state === 'stored') return exact(s, ['state', 'value']) && typeof s.value === 'boolean' && exact(r, ['state', 'value', 'source']) && r.source === 'stored' && r.value === s.value;
  return s.state === 'absent' && exact(s, ['state', 'source']) && ['missing', 'field'].includes(s.source as string)
    && exact(r, ['state', 'value', 'source', 'reason']) && r.source === 'default' && r.reason === 'platform' && r.value === d.value;
}
export function isClipboardSecurityPreferencesSnapshot(v: unknown): v is ClipboardSecurityPreferencesSnapshot {
  if (!object(v) || v.version !== 1) return false;
  if (v.state === 'unavailable') return exact(v, ['version', 'state', 'reason']) && reason(v.reason);
  return exact(v, ['version', 'state', 'scope', 'clipboardObserved', 'clipboardCompat']) && v.state === 'recorded' && v.scope === 'clipboard' && v.clipboardObserved === false
    && preference(v.clipboardCompat) && new TextEncoder().encode(JSON.stringify(v)).length <= CLIPBOARD_PREFERENCES_LIMITS.responseBytes;
}
