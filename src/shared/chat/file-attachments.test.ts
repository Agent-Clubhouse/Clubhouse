import { expect, it } from 'vitest';
import { sentFileName } from './file-attachments';

it('strips C1 controls, bidi overrides and invisible format characters from attachment labels', () => {
  expect(sentFileName('C:\\private\\invoice\u202Etxt\u200B.\u0085exe')).toBe('invoicetxt.exe');
  expect(sentFileName('\u202E\u0085\u200B')).toBe('attachment');
});

it('limits names by code points without splitting a surrogate pair', () => {
  const name = sentFileName('😀'.repeat(201));
  expect(name).toBe('😀'.repeat(200));
  expect([...name]).toHaveLength(200);
});
