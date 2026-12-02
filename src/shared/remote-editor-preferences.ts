/** External editor preferences only. Command text is inert data, never executable or a resolved path. */
import { EDITOR_SETTINGS } from './settings-definitions';
export const EDITOR_PREFERENCES_LIMITS = { primaryBytes: 64 * 1024, responseBytes: 32 * 1024, commandChars: 4096, nameChars: 512 } as const;
export type EditorPreferenceReason = 'unreadable' | 'invalid' | 'limit' | 'changed';
export interface EditorTextPreference {
  stored: { state: 'stored'; value: string } | { state: 'absent'; source: 'missing' | 'field' } | { state: 'unavailable'; reason: EditorPreferenceReason };
  default: string;
  resolved: { state: 'resolved'; value: string; source: 'stored' | 'default' } | { state: 'unavailable'; reason: EditorPreferenceReason };
  /** The local managed-settings wrapper exposes no opted-in passive cache evidence. */
  effective: { state: 'unavailable'; reason: 'host-cache-unobserved' };
}
export interface EditorPreferencesView {
  version: 1; state: 'recorded'; scope: 'preferences'; editorObserved: false; commandTreatment: 'text';
  editorCommand: EditorTextPreference;
  editorName: EditorTextPreference;
}
export type EditorPreferencesSnapshot = EditorPreferencesView | { version: 1; state: 'unavailable'; reason: EditorPreferenceReason };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k));
const reason = (v: unknown) => ['unreadable', 'invalid', 'limit', 'changed'].includes(v as string);
const unavailable = (v: Record<string, unknown>) => v.state === 'unavailable' && exact(v, ['state', 'reason']) && reason(v.reason);
/** No trimming, shell parsing, expansion, executable lookup or path normalization. */
export const isEditorPreferenceText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !/[\ud800-\udfff]/u.test(v)
  && [...v].every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127);
function preference(v: unknown, fallback: string, max: number): v is EditorTextPreference {
  if (!object(v) || !exact(v, ['stored', 'default', 'resolved', 'effective']) || v.default !== fallback || !object(v.stored) || !object(v.resolved) || !object(v.effective)) return false;
  const s = v.stored, r = v.resolved, e = v.effective;
  if (!exact(e, ['state', 'reason']) || e.state !== 'unavailable' || e.reason !== 'host-cache-unobserved') return false;
  if (unavailable(s)) return unavailable(r) && r.reason === s.reason;
  if (!exact(r, ['state', 'value', 'source']) || r.state !== 'resolved' || !isEditorPreferenceText(r.value, max)) return false;
  if (s.state === 'stored') return exact(s, ['state', 'value']) && isEditorPreferenceText(s.value, max) && r.source === 'stored' && r.value === s.value;
  return s.state === 'absent' && exact(s, ['state', 'source']) && ['missing', 'field'].includes(s.source as string) && r.source === 'default' && r.value === fallback;
}
export function isEditorPreferencesSnapshot(v: unknown): v is EditorPreferencesSnapshot {
  if (!object(v) || v.version !== 1) return false;
  if (v.state === 'unavailable') return exact(v, ['version', 'state', 'reason']) && reason(v.reason);
  return exact(v, ['version', 'state', 'scope', 'editorObserved', 'commandTreatment', 'editorCommand', 'editorName']) && v.state === 'recorded' && v.scope === 'preferences' && v.editorObserved === false && v.commandTreatment === 'text'
    && preference(v.editorCommand, EDITOR_SETTINGS.defaults.editorCommand, EDITOR_PREFERENCES_LIMITS.commandChars)
    && preference(v.editorName, EDITOR_SETTINGS.defaults.editorName, EDITOR_PREFERENCES_LIMITS.nameChars)
    && new TextEncoder().encode(JSON.stringify(v)).length <= EDITOR_PREFERENCES_LIMITS.responseBytes;
}
