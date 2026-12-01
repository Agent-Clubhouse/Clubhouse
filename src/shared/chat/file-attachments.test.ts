import { expect, it } from 'vitest';
import { FILE_ATTACHMENTS_CAPABILITY, sentFileName } from './file-attachments';
import contract from '../../../test/fixtures/annex-mobile/file-attachments-v1.json';

it('advertises the exact sent-file capability vendored by the phone', () => {
  expect(FILE_ATTACHMENTS_CAPABILITY).toEqual(contract.capability);
});

it('strips C1 controls, bidi overrides and invisible format characters from attachment labels', () => {
  expect(sentFileName('C:\\private\\invoice\u202Etxt\u200B.\u0085exe')).toBe('invoicetxt.exe');
  expect(sentFileName('\u202E\u0085\u200B')).toBe('attachment');
});

it('limits names by code points without splitting a surrogate pair', () => {
  const name = sentFileName('😀'.repeat(201));
  expect(name).toBe('😀'.repeat(200));
  expect([...name]).toHaveLength(200);
});
