import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const terminal = vi.hoisted(() => ({ write: vi.fn(), getBuffer: vi.fn(() => 'unchanged') }));
vi.mock('../pty-manager', () => terminal);
import { submitAfterPaste, writeChunkedBracketedPaste } from './pty-input';

beforeEach(() => { vi.useFakeTimers(); terminal.write.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

it.each([
  { stopAfter: '\x1b[200~', expected: ['\x1b[200~'] },
  { stopAfter: 'abcd', expected: ['\x1b[200~', 'abcd'] },
  { stopAfter: 'efgh', expected: ['\x1b[200~', 'abcd', 'efgh'] },
])('checks scoped authority before every delayed paste write after $stopAfter', async ({ stopAfter, expected }) => {
  let live = true;
  terminal.write.mockImplementation((_id, text) => { if (text === stopAfter) live = false; });
  const pending = writeChunkedBracketedPaste('agent', 'abcdefgh', 4, 1, 1, () => { if (!live) throw new Error('input authority retired'); });
  const refused = expect(pending).rejects.toThrow('input authority retired');
  await vi.runAllTimersAsync(); await refused;
  expect(terminal.write.mock.calls.map(call => call[1])).toEqual(expected);
});

it.each([0, 1])('checks authority before delayed Enter %s', async allowedEnters => {
  let writes = 0;
  terminal.write.mockImplementation(() => { writes++; });
  const pending = submitAfterPaste('agent', { initialDelayMs: 1, retryDelayMs: 1, finalCheckDelayMs: 1 }, () => {
    if (writes >= allowedEnters) throw new Error('input authority retired');
  });
  const refused = expect(pending).rejects.toThrow('input authority retired');
  await vi.runAllTimersAsync(); await refused;
  expect(terminal.write.mock.calls.map(call => call[1])).toEqual(Array(allowedEnters).fill('\r'));
});

it('keeps unscoped local paste and Enter bytes unchanged', async () => {
  const pending = (async () => {
    await writeChunkedBracketedPaste('agent', 'abcdefgh', 4, 1, 1);
    await submitAfterPaste('agent', { initialDelayMs: 1, retryDelayMs: 1, finalCheckDelayMs: 1 });
  })();
  await vi.runAllTimersAsync(); await pending;
  expect(terminal.write.mock.calls.map(call => call[1])).toEqual(['\x1b[200~', 'abcd', 'efgh', '\x1b[201~', '\r', '\r']);
});
