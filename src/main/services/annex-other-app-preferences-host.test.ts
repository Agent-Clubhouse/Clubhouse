import { expect, it, vi } from 'vitest';
import { createAnnexOtherAppPreferencesRead } from './annex-other-app-preferences-host';
import { sendPrivateJson } from './annex-private-read';
import { otherPreferencesFixture, otherPreferencesUnavailable } from '../../../test/other-app-preferences-fixture';
it.each(['update', 'clipboard', 'editor'] as const)('keeps the recorded %s witness through final publication', key => {
  let live = true; const value = otherPreferencesFixture();
  const read = createAnnexOtherAppPreferencesRead({
    update: () => ({ snapshot: () => value.update, current: () => key !== 'update' || live }),
    clipboard: () => ({ snapshot: () => value.clipboard, current: () => key !== 'clipboard' || live }),
    editor: () => ({ snapshot: () => value.editor, current: () => key !== 'editor' || live }),
  });
  const answer = read(() => {}), res = { destroyed: false, statusCode: 0, setHeader: vi.fn(() => { live = false; }), end: vi.fn() };
  expect(sendPrivateJson(res, 200, answer.data, answer.assertRecoveryCurrent)).toBe(false); expect(res.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
});
it('checks authority before any capture and keeps a failed source independent of valid siblings', () => {
  const value = otherPreferencesFixture(), failed = otherPreferencesUnavailable(), update = vi.fn(() => ({ snapshot: () => failed.update, current: () => false }));
  const read = createAnnexOtherAppPreferencesRead({ update, clipboard: () => ({ snapshot: () => value.clipboard, current: () => true }), editor: () => ({ snapshot: () => value.editor, current: () => true }) });
  expect(() => read(() => { throw new Error('retired'); })).toThrow('retired'); expect(update).not.toHaveBeenCalled();
  const answer = read(() => {}); answer.assertRecoveryCurrent(); expect(answer.data.update).toEqual(failed.update); expect(answer.data.clipboard).toEqual(value.clipboard); expect(answer.data.editor).toEqual(value.editor);
});
