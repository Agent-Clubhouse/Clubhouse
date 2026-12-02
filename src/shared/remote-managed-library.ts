/** Recorded library metadata only. This contract conveys neither payload integrity nor use/applicability. */
export const MANAGED_LIBRARY_KINDS = ['block', 'skill', 'mcp', 'template'] as const;
export type ManagedLibraryKind = typeof MANAGED_LIBRARY_KINDS[number];
export const MANAGED_LIBRARY_LIMITS = { catalogBytes: 4 * 1024 * 1024, stateBytes: 512 * 1024, items: 4096, pageSize: 25, responseBytes: 256 * 1024, nameChars: 2048, descriptionChars: 4096 } as const;
export interface ManagedLibraryQuery { kind: ManagedLibraryKind; offset?: number; selection?: string }
export interface ManagedLibraryRow {
  id: string; kind: ManagedLibraryKind; name: string; description: string | null;
  /** Templates have no recorded numeric revision. Never derive one from an update time. */
  revision: number | null; builtin: boolean;
  source: 'builtin' | 'primary' | 'user' | 'import' | 'plugin' | 'project' | 'copy';
}
export type ManagedLibraryPage =
  | { version: 1; state: 'recorded'; kind: ManagedLibraryKind; offset: number; selection: string; total: number; next: number | null; rows: ManagedLibraryRow[]; payloadsVerified: false }
  | { version: 1; state: 'unavailable'; reason: 'missing' | 'unreadable' | 'invalid' | 'unsupported' | 'limit' | 'changed' };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: readonly string[]) => Object.keys(v).every(k => allowed.includes(k));
const kind = (v: unknown): v is ManagedLibraryKind => MANAGED_LIBRARY_KINDS.includes(v as ManagedLibraryKind);
const selection = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const offset = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) < MANAGED_LIBRARY_LIMITS.items && Number(v) % MANAGED_LIBRARY_LIMITS.pageSize === 0;
export const isManagedLibraryId = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
const text = (v: unknown, max: number, multiline = false): v is string => typeof v === 'string' && v.length <= max && !/[\ud800-\udfff]/u.test(v)
  && [...v].every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127 || multiline && ['\n', '\r', '\t'].includes(c));
export function isManagedLibraryQuery(v: unknown): v is ManagedLibraryQuery {
  return object(v) && keys(v, ['kind', 'offset', 'selection']) && kind(v.kind) && (v.offset === undefined || offset(v.offset))
    && (v.selection === undefined || selection(v.selection)) && (!v.offset || selection(v.selection));
}
export function isManagedLibraryRow(v: unknown): v is ManagedLibraryRow {
  return object(v) && keys(v, ['id', 'kind', 'name', 'description', 'revision', 'builtin', 'source']) && isManagedLibraryId(v.id) && kind(v.kind)
    && text(v.name, MANAGED_LIBRARY_LIMITS.nameChars) && !!v.name.trim() && (v.description === null || text(v.description, MANAGED_LIBRARY_LIMITS.descriptionChars, true))
    && (v.kind === 'template' ? v.revision === null : Number.isSafeInteger(v.revision) && Number(v.revision) >= 1)
    && typeof v.builtin === 'boolean' && ['builtin', 'primary', 'user', 'import', 'plugin', 'project', 'copy'].includes(v.source as string) && v.builtin === (v.source === 'builtin');
}
export function isManagedLibraryPage(v: unknown): v is ManagedLibraryPage {
  if (!object(v) || v.version !== 1) return false;
  if (v.state === 'unavailable') return keys(v, ['version', 'state', 'reason']) && ['missing', 'unreadable', 'invalid', 'unsupported', 'limit', 'changed'].includes(v.reason as string);
  if (v.state !== 'recorded' || !keys(v, ['version', 'state', 'kind', 'offset', 'selection', 'total', 'next', 'rows', 'payloadsVerified']) || !kind(v.kind)
    || !offset(v.offset) || !selection(v.selection) || v.payloadsVerified !== false || !Number.isSafeInteger(v.total) || Number(v.total) < 0 || Number(v.total) > MANAGED_LIBRARY_LIMITS.items
    || v.offset !== 0 && v.offset >= Number(v.total) || !Array.isArray(v.rows) || v.rows.length !== Math.min(MANAGED_LIBRARY_LIMITS.pageSize, Number(v.total) - v.offset)
    || !v.rows.every(row => isManagedLibraryRow(row) && row.kind === v.kind) || new Set(v.rows.map(row => row.id)).size !== v.rows.length
    || v.next !== (v.offset + v.rows.length < Number(v.total) ? v.offset + MANAGED_LIBRARY_LIMITS.pageSize : null)) return false;
  return new TextEncoder().encode(JSON.stringify(v)).length <= MANAGED_LIBRARY_LIMITS.responseBytes;
}
