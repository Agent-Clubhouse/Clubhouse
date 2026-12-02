import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES as CHUNK } from '../../../shared/delete-patch-recovery';
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'crypto';
import type { LocalDeletePatchEntry } from '../../../shared/delete-patch-recovery';
import { downloadRetainedDeletePatch, retainedDeletePatchFilename, validateLocalDeletePatches } from './retained-delete-patch-transfer';
const bytes = Buffer.alloc(CHUNK + 17, 37);
const entry: LocalDeletePatchEntry = { artifact: { id: '11111111-1111-4111-8111-111111111111', bytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'), expiresAt: Date.now() + 86400000 }, output: { format: 'plain-patch', target: { projectId: 'project', agentId: 'agent' } } };
const page = (offset: number, length: number) => ({ artifact: { ...entry.artifact }, data: bytes.subarray(offset, offset + length).toString('base64'), offset, eof: offset + length === bytes.length });
beforeEach(() => { Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle }); });
it('reads only bounded exact ranges, checks full bytes/digest, and returns no Save or delete receipt', async () => {
  const read = vi.fn(async (_id, offset, length) => page(offset, length));
  const result = await downloadRetainedDeletePatch({ read }, entry.artifact, new AbortController().signal, () => {});
  expect(Buffer.from(result)).toEqual(bytes); expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls.map(call => call.slice(0, 3))).toEqual([[entry.artifact.id, 0, CHUNK], [entry.artifact.id, CHUNK, bytes.length - CHUNK]]);
});
it.each(['id', 'digest', 'deadline', 'offset', 'short', 'over-cap', 'eof', 'bytes'] as const)('refuses a changed %s chunk without returning partial bytes', async kind => {
  const read = vi.fn(async (_id, offset, length) => {
    const answer = page(offset, length);
    if (kind === 'id') answer.artifact.id = '22222222-2222-4222-8222-222222222222';
    if (kind === 'digest') answer.artifact.sha256 = 'a'.repeat(64);
    if (kind === 'deadline') answer.artifact.expiresAt++;
    if (kind === 'offset') answer.offset++;
    if (kind === 'over-cap') answer.data = Buffer.alloc(length + 1).toString('base64');
    if (kind === 'short') answer.data = Buffer.from('short').toString('base64');
    if (kind === 'eof') answer.eof = !answer.eof;
    if (kind === 'bytes') answer.data = Buffer.alloc(length, 0).toString('base64');
    return answer;
  });
  await expect(downloadRetainedDeletePatch({ read }, entry.artifact, new AbortController().signal, () => {})).rejects.toThrow(/retained_patch_(chunk|digest)_changed/);
});
it('checks original view retirement after the final asynchronous digest', async () => {
  let active = true;
  const actual = webcrypto.subtle.digest.bind(webcrypto.subtle);
  Object.defineProperty(crypto, 'subtle', { configurable: true, value: { digest: async (...args: Parameters<typeof actual>) => { const hash = await actual(...args); active = false; return hash; } } });
  const read = vi.fn(async (_id, offset, length) => page(offset, length));
  await expect(downloadRetainedDeletePatch({ read }, entry.artifact, new AbortController().signal, () => { if (!active) throw new Error('view_retired'); })).rejects.toThrow('view_retired');
});
it('refuses expired or excessive references before any read', async () => {
  const read = vi.fn();
  for (const reference of [{ ...entry.artifact, bytes: 64 * 1024 * 1024 + 1 }, { ...entry.artifact, expiresAt: 1 }]) {
    await expect(downloadRetainedDeletePatch({ read }, reference, new AbortController().signal, () => {})).rejects.toThrow();
  }
  expect(read).not.toHaveBeenCalled();
});
it('validates bounded detached local presentation without owner details or destination guessing', () => {
  const source = structuredClone(entry), result = validateLocalDeletePatches([source]); source.output!.target.agentId = 'later';
  expect(result).toEqual([entry]); expect(retainedDeletePatchFilename(entry)).toBe(`${entry.artifact.id}.patch`);
  expect(retainedDeletePatchFilename({ artifact: entry.artifact })).toBe(`${entry.artifact.id}.recovery`);
  expect(() => validateLocalDeletePatches(Array.from({ length: 17 }, () => entry))).toThrow('invalid_retained_patch_list');
});
