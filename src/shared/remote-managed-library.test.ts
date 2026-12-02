import { describe, expect, it } from 'vitest';
import { isManagedLibraryQuery, isManagedLibraryRow, isManagedLibraryPage, MANAGED_LIBRARY_LIMITS } from './remote-managed-library';
const selection = 'a'.repeat(64);
const row = (i = 0) => ({ id: `part-${i}`, kind: 'block', name: `Part ${i}`, description: null, revision: 2, builtin: false, source: 'user' });
const page = { version: 1, state: 'recorded', kind: 'block', offset: 0, selection, total: 30, next: 25, rows: Array.from({ length: 25 }, (_, i) => row(i)), payloadsVerified: false };
describe('bounded recorded managed-library metadata', () => {
  it('accepts only kind and a source-bound page offset, never paths or payload requests', () => {
    expect(isManagedLibraryQuery({ kind: 'block' })).toBe(true); expect(isManagedLibraryQuery({ kind: 'template', offset: 25, selection })).toBe(true);
    for (const q of [{ kind: 'block', path: '/private' }, { kind: 'mcp', payload: true }, { kind: 'block', offset: 25 }, { kind: 'block', offset: 1, selection }, { kind: 'other' }, { kind: 'block', offset: 5000, selection }]) expect(isManagedLibraryQuery(q)).toBe(false);
  });
  it('distinguishes recorded revisions from templates with no numeric revision', () => {
    expect(isManagedLibraryRow(row())).toBe(true);
    expect(isManagedLibraryRow({ ...row(), kind: 'template', revision: null, source: 'primary' })).toBe(true);
    for (const r of [{ ...row(), content: 'PRIVATE' }, { ...row(), usedBy: 0 }, { ...row(), path: '/private' }, { ...row(), name: '' }, { ...row(), builtin: true }, { ...row(), revision: null }, { ...row(), kind: 'template' }, { ...row(), id: '../escape' }]) expect(isManagedLibraryRow(r)).toBe(false);
  });
  it('requires exact page cardinality, source token and unverified payload evidence', () => {
    expect(isManagedLibraryPage(page)).toBe(true);
    expect(isManagedLibraryPage({ ...page, offset: 25, rows: [25, 26, 27, 28, 29].map(row), next: null })).toBe(true);
    for (const p of [{ ...page, payloadsVerified: true }, { ...page, usedBy: 0 }, { ...page, rows: page.rows.slice(1) }, { ...page, rows: [row(), ...page.rows.slice(0, 24)] }, { ...page, next: null }, { ...page, total: 9000 }, { ...page, selection: 'path' }]) expect(isManagedLibraryPage(p)).toBe(false);
    expect(isManagedLibraryPage({ version: 1, state: 'unavailable', reason: 'unreadable' })).toBe(true);
    expect(isManagedLibraryPage({ version: 1, state: 'unavailable', reason: 'PRIVATE_ERROR', rows: [] })).toBe(false);
  });
  it('bounds the complete UTF-8 page without truncating names or descriptions', () => {
    const rows = page.rows.map(r => ({ ...r, name: '界'.repeat(MANAGED_LIBRARY_LIMITS.nameChars), description: '界'.repeat(MANAGED_LIBRARY_LIMITS.descriptionChars) }));
    expect(isManagedLibraryRow(rows[0])).toBe(true); expect(isManagedLibraryPage({ ...page, rows })).toBe(false);
  });
});
