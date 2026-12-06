import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const terminal = vi.hoisted(() => ({ write: vi.fn(), getBuffer: vi.fn(() => 'unchanged'), isStopping: vi.fn(() => false) }));
vi.mock('../pty-manager', () => terminal);
import { injectPtyText, submitAfterPaste, writeChunkedBracketedPaste } from './pty-input';

beforeEach(() => { vi.useFakeTimers(); terminal.write.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

it.each([
  { stopAfter: '\x1b[200~', expected: ['\x1b[200~', '\x1b[201~'] },
  { stopAfter: 'abcd', expected: ['\x1b[200~', 'abcd', '\x1b[201~'] },
  { stopAfter: 'efgh', expected: ['\x1b[200~', 'abcd', 'efgh', '\x1b[201~'] },
])('checks scoped authority before every delayed paste write after $stopAfter and closes bracketed paste', async ({ stopAfter, expected }) => {
  let live = true;
  terminal.write.mockImplementation((_id, text) => { if (text === stopAfter) live = false; });
  const pending = writeChunkedBracketedPaste('agent', 'abcdefgh', 4, 1, 1, () => { if (!live) throw new Error('input authority retired'); });
  const refused = expect(pending).rejects.toThrow('input authority retired');
  await vi.runAllTimersAsync(); await refused;
  expect(terminal.write.mock.calls.map(call => call[1])).toEqual(expected);
});

it('writes nothing and no end marker if beforeInput throws before bracketed paste starts', async () => {
  const pending = writeChunkedBracketedPaste('agent', 'abcdefgh', 4, 1, 1, () => { throw new Error('input authority retired'); });
  await expect(pending).rejects.toThrow('input authority retired');
  expect(terminal.write).not.toHaveBeenCalled();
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

it('injectPtyText stops multi-line paste chunks on chunk 2, closes bracketed paste, and never sends Enter', async () => {
  let live = true;
  terminal.write.mockImplementation((_id, text) => { if (text === 'line1\n') live = false; });
  const pending = injectPtyText(
    'agent',
    'line1\nline2',
    { initialDelayMs: 1, retryDelayMs: 1, finalCheckDelayMs: 1, chunkSize: 6, chunkDelayMs: 1 },
    () => { if (!live) throw new Error('input authority retired'); },
  );
  const refused = expect(pending).rejects.toThrow('input authority retired');
  await vi.runAllTimersAsync(); await refused;
  expect(terminal.write.mock.calls.map(call => call[1])).toEqual(['\x1b[200~', 'line1\n', '\x1b[201~']);
});

it('injectPtyText checks beforeInput before single-line text and before Enter, while keeping unscoped calls unchanged', async () => {
  let live = true;
  terminal.write.mockImplementation((_id, text) => { if (text === 'single') live = false; });
  await expect(injectPtyText(
    'agent',
    'single',
    { initialDelayMs: 1, retryDelayMs: 1, finalCheckDelayMs: 1 },
    () => { if (!live) throw new Error('input authority retired'); },
  )).rejects.toThrow('input authority retired');
  expect(terminal.write.mock.calls.map(call => call[1])).toEqual(['single']);

  terminal.write.mockReset();
  await injectPtyText('agent', 'single', { initialDelayMs: 1, retryDelayMs: 1, finalCheckDelayMs: 1 });
  expect(terminal.write.mock.calls.map(call => call[1])).toEqual(['single', '\r']);
});
