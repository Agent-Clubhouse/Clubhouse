import { webcrypto, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { uploadTerminalDrop } from './remoteTerminalDrop';
import type { TerminalDropApi } from './remoteTerminalDrop';
function fixture() {
  const operation = randomUUID(), admission = { version: 1 as const, operation, admission: 'b'.repeat(64) };
  const api = { terminalDropCapture: vi.fn(async () => ({ version: 1 as const, intent: randomUUID() })), terminalDropBegin: vi.fn(async () => admission),
    terminalDropChunk: vi.fn(async () => {}), terminalDropCommit: vi.fn(async () => ({ version: 1 as const, operation, state: 'inserted' as const, files: 1 })), terminalDropStatus: vi.fn() } satisfies TerminalDropApi;
  const file = { name: 'a.txt', size: 3, arrayBuffer: vi.fn(async () => new Uint8Array([1, 2, 3]).buffer) } as unknown as File;
  return { api, file };
}
it('captures before reading bytes and hashes/chunks exact bytes without controller paths or a submit', async () => {
  vi.stubGlobal('crypto', webcrypto);
  try {
    const { api, file } = fixture(), committing = vi.fn();
    await uploadTerminalDrop(api, 'host', 'terminal', [file], () => true, committing);
    expect(api.terminalDropCapture.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(file.arrayBuffer).mock.invocationCallOrder[0]);
    expect(api.terminalDropChunk).toHaveBeenCalledWith('host', expect.anything(), 0, 0, 'AQID');
    expect(api.terminalDropBegin.mock.calls[0]).toEqual(['host', 'terminal', expect.anything(), { version: 1, files: [{ name: 'a.txt', bytes: 3, digest: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' }] }]);
    expect(api.terminalDropCommit).toHaveBeenCalledTimes(1); expect(committing).toHaveBeenCalledTimes(1); expect(api.terminalDropStatus).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
it('retires during hashing without begin/chunk/commit and does not resolve local paths', async () => {
  const { api, file } = fixture(); let current = true;
  vi.stubGlobal('crypto', { subtle: { digest: vi.fn(async () => { current = false; return new Uint8Array(32).buffer; }) } });
  try {
    await expect(uploadTerminalDrop(api, 'host', 'terminal', [file], () => current, vi.fn())).rejects.toThrow('view_retired');
    expect(api.terminalDropBegin).not.toHaveBeenCalled(); expect(api.terminalDropCommit).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
it('rejects controls and path separators before capture or reading bytes', async () => {
  const { api, file } = fixture();
  for (const name of ['../file', 'a\\file', 'file\ncommand', '\x1b[201~file']) {
    await expect(uploadTerminalDrop(api, 'host', 'terminal', [{ ...file, name } as File], () => true, vi.fn())).rejects.toThrow('invalid_files');
  }
  expect(api.terminalDropCapture).not.toHaveBeenCalled();
});
it('leaves lost commit reconciliation to GET only; never retries the insertion', async () => {
  vi.stubGlobal('crypto', webcrypto);
  try {
    const { api, file } = fixture(), committing = vi.fn(); api.terminalDropCommit.mockRejectedValueOnce(new Error('lost'));
    await expect(uploadTerminalDrop(api, 'host', 'terminal', [file], () => true, committing)).rejects.toThrow('lost');
    expect(committing).toHaveBeenCalledTimes(1); expect(api.terminalDropCommit).toHaveBeenCalledTimes(1); expect(api.terminalDropStatus).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
