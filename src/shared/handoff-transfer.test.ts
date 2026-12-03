import { expect, it } from 'vitest';
import { isHandoffBase64, parseHandoffTransferRequest } from './handoff-transfer';
const id = '17551191-93a4-4c8b-82d2-22629701d891';
it('accepts bounded indexed reads and manifest requests without accepting filesystem paths', () => {
  expect(parseHandoffTransferRequest({ op: 'manifest', id })).toEqual({ op: 'manifest', id });
  expect(parseHandoffTransferRequest({ op: 'read', id, file: -1, offset: 256 * 1024 })).toEqual({ op: 'read', id, file: -1, offset: 256 * 1024 });
});
it.each([
  null, [], { op: 'manifest', id, path: '../outside' }, { op: 'manifest', id: '../outside' },
  { op: 'read', id, file: 0, offset: -1 }, { op: 'read', id, file: -2, offset: 0 },
  { op: 'read', id, file: 10000, offset: 0 }, { op: 'read', id, file: 0, offset: Infinity },
  { op: 'read', id, file: 0, offset: 1.5 }, { op: 'read', id, file: 0, offset: 0, path: 'file.txt' },
  { op: 'write', id, file: 0, offset: 0 },
])('refuses malformed transfer request %j', (value) => expect(() => parseHandoffTransferRequest(value)).toThrow());

it('checks large base64 without a recursive/backtracking group', () => {
  const encoded = Buffer.alloc(4 * 1024 ** 2).toString('base64');
  expect(isHandoffBase64(encoded)).toBe(true);
  expect(isHandoffBase64(encoded + '!')).toBe(false);
});
it.each(['A', 'AA=', 'AAAA=', 'A===', 'AA=A', 'AAAA\n', '____', '!!!!'])('rejects invalid base64 shape %j', value => {
  expect(isHandoffBase64(value)).toBe(false);
});
