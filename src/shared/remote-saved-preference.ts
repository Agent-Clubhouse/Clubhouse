/** One preference as another computer's saved settings file has it, for the pages that show such files. */
import { isRecord } from './records';

export type PreferenceReason = 'unreadable' | 'invalid' | 'limit' | 'changed';
export interface UnavailablePreferences { version: 1; state: 'unavailable'; reason: PreferenceReason }
export type StoredPreference<T> = { state: 'stored'; value: T } | { state: 'absent'; source: 'missing' | 'field' } | { state: 'unavailable'; reason: PreferenceReason };
/** The settings store behind the file exposes no passive read of what the running host uses. */
export interface UnobservedPreference { state: 'unavailable'; reason: 'host-cache-unobserved' }
export interface SavedPreference<T> {
  stored: StoredPreference<T>;
  default: T;
  /** Resolution from the verified primary, not an observation of the running host's settings cache. */
  resolved: { state: 'resolved'; value: T; source: 'stored' | 'default' } | { state: 'unavailable'; reason: PreferenceReason };
  effective: UnobservedPreference;
}

export const exactKeys = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k));
const reason = (v: unknown) => ['unreadable', 'invalid', 'limit', 'changed'].includes(v as string);
export const isUnavailable = (v: Record<string, unknown>) => v.state === 'unavailable' && exactKeys(v, ['state', 'reason']) && reason(v.reason);
export const isUnavailablePreferences = (v: Record<string, unknown>) => v.state === 'unavailable' && exactKeys(v, ['version', 'state', 'reason']) && reason(v.reason);
export const isUnobserved = (v: Record<string, unknown>) => exactKeys(v, ['state', 'reason']) && v.state === 'unavailable' && v.reason === 'host-cache-unobserved';

export function isSavedPreference<T>(v: unknown, check: (value: unknown) => value is T): v is SavedPreference<T> {
  if (!isRecord(v) || !exactKeys(v, ['stored', 'default', 'resolved', 'effective']) || !check(v.default) || !isRecord(v.stored) || !isRecord(v.resolved) || !isRecord(v.effective)) return false;
  const s = v.stored, r = v.resolved;
  if (!isUnobserved(v.effective)) return false;
  // Unknown source data must never be rendered as a resolved false (or a guessed default).
  if (isUnavailable(s)) return isUnavailable(r) && r.reason === s.reason;
  if (!exactKeys(r, ['state', 'value', 'source']) || r.state !== 'resolved' || !check(r.value)) return false;
  if (s.state === 'stored') return exactKeys(s, ['state', 'value']) && check(s.value) && r.source === 'stored' && r.value === s.value;
  return s.state === 'absent' && exactKeys(s, ['state', 'source']) && ['missing', 'field'].includes(s.source as string) && r.source === 'default' && r.value === v.default;
}
