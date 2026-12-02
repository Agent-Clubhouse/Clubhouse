/** Preferences only. This does not report an update check, download, installation or build eligibility. */
export const UPDATE_PREFERENCES_LIMITS = { primaryBytes: 64 * 1024, responseBytes: 4096 } as const;
export type UpdatePreferenceReason = 'unreadable' | 'invalid' | 'limit' | 'changed';
export interface UpdatePreference {
  stored: { state: 'stored'; value: boolean } | { state: 'absent'; source: 'missing' | 'field' } | { state: 'unavailable'; reason: UpdatePreferenceReason };
  default: boolean;
  /** Resolution from the verified primary, not an observation of the running updater's settings cache. */
  resolved: { state: 'resolved'; value: boolean; source: 'stored' | 'default' } | { state: 'unavailable'; reason: UpdatePreferenceReason };
  /** The local update-settings store currently exposes no passive cache reader. */
  effective: { state: 'unavailable'; reason: 'host-cache-unobserved' };
}
export interface UpdatePreferencesView {
  version: 1; state: 'recorded'; scope: 'preferences'; updaterObserved: false;
  autoUpdate: UpdatePreference;
  previewChannel: UpdatePreference;
}
export type UpdatePreferencesSnapshot = UpdatePreferencesView | { version: 1; state: 'unavailable'; reason: UpdatePreferenceReason };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k));
const reason = (v: unknown) => ['unreadable', 'invalid', 'limit', 'changed'].includes(v as string);
const unavailable = (v: Record<string, unknown>) => v.state === 'unavailable' && exact(v, ['state', 'reason']) && reason(v.reason);
function preference(v: unknown): v is UpdatePreference {
  if (!object(v) || !exact(v, ['stored', 'default', 'resolved', 'effective']) || typeof v.default !== 'boolean' || !object(v.stored) || !object(v.resolved) || !object(v.effective)) return false;
  const s = v.stored, r = v.resolved, e = v.effective;
  if (!exact(e, ['state', 'reason']) || e.state !== 'unavailable' || e.reason !== 'host-cache-unobserved') return false;
  // Unknown source data must never be rendered as a resolved false (or a guessed default).
  if (unavailable(s)) return unavailable(r) && r.reason === s.reason;
  if (!exact(r, ['state', 'value', 'source']) || r.state !== 'resolved' || typeof r.value !== 'boolean') return false;
  if (s.state === 'stored') return exact(s, ['state', 'value']) && typeof s.value === 'boolean' && r.source === 'stored' && r.value === s.value;
  return s.state === 'absent' && exact(s, ['state', 'source']) && ['missing', 'field'].includes(s.source as string) && r.source === 'default' && r.value === v.default;
}
export function isUpdatePreferencesSnapshot(v: unknown): v is UpdatePreferencesSnapshot {
  if (!object(v) || v.version !== 1) return false;
  if (v.state === 'unavailable') return exact(v, ['version', 'state', 'reason']) && reason(v.reason);
  return exact(v, ['version', 'state', 'scope', 'updaterObserved', 'autoUpdate', 'previewChannel']) && v.state === 'recorded' && v.scope === 'preferences' && v.updaterObserved === false
    && preference(v.autoUpdate) && v.autoUpdate.default === true && preference(v.previewChannel) && v.previewChannel.default === false
    && new TextEncoder().encode(JSON.stringify(v)).length <= UPDATE_PREFERENCES_LIMITS.responseBytes;
}
