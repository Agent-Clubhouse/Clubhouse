import { expect, it, vi } from 'vitest';
import { createAnnexManagedLibraryRead } from './annex-managed-library-host';
import { sendPrivateJson } from './annex-private-read';
import type { ManagedLibraryPage } from '../../shared/remote-managed-library';
const page: ManagedLibraryPage = { version: 1, state: 'recorded', kind: 'block', offset: 0, selection: 'a'.repeat(64), total: 1, next: null,
  rows: [{ id: 'first', kind: 'block', name: 'First', description: null, revision: 1, builtin: false, source: 'user' }], payloadsVerified: false };
it('retains a detached exact metadata page and checks its source through the final write', () => {
  let live = true;
  const source = { current: () => live, page: vi.fn(() => structuredClone(page)) }, authorized = vi.fn();
  const answer = createAnnexManagedLibraryRead(() => source)({ kind: 'block' }, authorized);
  expect(answer.data).toEqual(page); expect(source.page).toHaveBeenCalledWith({ kind: 'block' });
  const res = { destroyed: false, statusCode: 0, setHeader: vi.fn(() => { live = false; }), end: vi.fn() };
  expect(sendPrivateJson(res, 200, answer.data, answer.assertRecoveryCurrent)).toBe(false);
  expect(res.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
});
it('checks authorization and query before capturing disk state', () => {
  const capture = vi.fn(() => ({ current: () => true, page: () => page })), read = createAnnexManagedLibraryRead(capture);
  expect(() => read({ kind: 'block' }, () => { throw new Error('retired'); })).toThrow('retired');
  expect(() => read({ kind: 'block', payload: true }, () => {})).toThrow('managed_library_invalid'); expect(capture).not.toHaveBeenCalled();
});
it('does not turn missing, changed or unreadable metadata into invented empty counts', () => {
  for (const reason of ['missing', 'changed', 'unreadable'] as const) {
    const read = createAnnexManagedLibraryRead(() => ({ current: () => false, page: () => ({ version: 1, state: 'unavailable', reason }) }));
    expect(read({ kind: 'skill' }, () => {}).data).toEqual({ version: 1, state: 'unavailable', reason });
  }
});
