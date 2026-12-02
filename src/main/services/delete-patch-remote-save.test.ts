import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES as CHUNK } from '../../shared/delete-patch-recovery';
/** Required native/window/remote ports are inert. No real picker, file write, pairing or deletion occurs. */
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { saveRemoteDeletePatch } from './delete-patch-remote-save';
import { deletePatchPreviewFixture } from '../../shared/__test-utils__/delete-patch-fixture';
import type { DeletePatchRetainedOutput } from '../../shared/delete-patch-command';
let now: number, active: boolean, paired: boolean, focused: boolean;
function fixture(size = CHUNK + 17) {
  const data = Buffer.alloc(size, 1), preview = deletePatchPreviewFixture(); preview.expiresAt = now - 1; // Review expiry never extends or destroys retained-byte availability.
  preview.outputs[0].plain = { bytes: size, sha256: createHash('sha256').update(data).digest('hex'), scope: 'base-to-working' };
  const output: DeletePatchRetainedOutput = { format: 'plain-patch', target: { projectId: preview.selection.projectId, agentId: preview.selection.agentId }, artifact: {
    id: '22222222-2222-4222-8222-222222222222', bytes: size, sha256: preview.outputs[0].plain.sha256, expiresAt: now + 60_000 } };
  const human = { key: {}, current: vi.fn(() => { if (!active) throw new Error('/private/window'); }), focused: () => focused, pick: vi.fn(async () => '/human-picked/fixture.patch' as string | undefined) };
  const remote = { assertCurrent: vi.fn(() => { if (!paired) throw new Error('/private/pair'); }), readArtifact: vi.fn(async (reference: typeof output.artifact, offset: number, length: number) => ({
    artifact: { ...reference }, offset, data: data.subarray(offset, offset + length).toString('base64'), eof: offset + length === size,
  })) };
  let observed: Buffer | undefined;
  const native = { protectDestination: vi.fn(async (_path: string) => {}), write: vi.fn(async (_path: string, bytes: Uint8Array) => { observed = Buffer.from(bytes); }) };
  const run = () => saveRemoteDeletePatch(preview, output, human, remote, native, () => now);
  return { preview, output, human, remote, native, data, run, written: () => observed };
}
// These fixtures allocate 4 MiB chunks and exercise real encoding/digest work on Windows.
beforeEach(() => { now = Date.now(); active = paired = focused = true; });
it('verifies original host refs/chunks/digest, uses the original picker name and fences after the last lookup before writing once', async () => {
  const f = fixture(), order: string[] = [];
  f.native.protectDestination.mockImplementationOnce(async () => { order.push('lookup'); });
  f.human.current.mockImplementation(() => { if (!active) throw new Error('retired'); order.push('human'); });
  f.remote.assertCurrent.mockImplementation(() => { if (!paired) throw new Error('retired'); order.push('host'); });
  const write = f.native.write.getMockImplementation()!; f.native.write.mockImplementationOnce(async (...args) => { order.push('write'); return write(...args); });
  expect(await f.run()).toEqual({ state: 'saved' }); expect(f.written()).toEqual(f.data);
  expect(f.remote.readArtifact.mock.calls.map(call => [call[1], call[2]])).toEqual([[0, 1], [0, CHUNK], [CHUNK, 17]]);
  expect(f.human.pick).toHaveBeenCalledExactlyOnceWith(`${f.output.artifact.id}.patch`); expect(f.native.write).toHaveBeenCalledOnce();
  const final = order.slice(order.indexOf('lookup')); expect(final).toEqual(['lookup', 'human', 'host', 'human', 'host', 'write', 'human', 'host']);
  const passed = f.native.write.mock.calls[0][1]; expect(Buffer.from(passed)).toEqual(Buffer.alloc(f.data.length)); // Service releases materialized bytes, without changing the host source.
}, 30_000);
it('cancel follows only the original-ref probe, preserves host bytes and releases the shared window reservation', async () => {
  const f = fixture(); f.human.pick.mockResolvedValueOnce(undefined);
  expect(await f.run()).toEqual({ state: 'cancelled' }); expect(f.remote.readArtifact).toHaveBeenCalledOnce(); expect(f.native.write).not.toHaveBeenCalled();
  expect(await f.run()).toEqual({ state: 'saved' }); expect(f.written()).toEqual(f.data);
}, 30_000);
it.each(['window', 'pairing', 'expiry'] as const)('refuses %s retirement while the original picker is pending, preserving source bytes with no write', async reason => {
  const f = fixture(), picked = deferred<string | undefined>(); f.human.pick.mockReturnValueOnce(picked.promise);
  const pending = f.run(); await vi.waitFor(() => expect(f.human.pick).toHaveBeenCalledOnce());
  if (reason === 'window') active = false; if (reason === 'pairing') paired = false; if (reason === 'expiry') now = f.output.artifact.expiresAt;
  picked.resolve('/human-picked/fixture.patch'); expect(await pending).toEqual({ state: 'failed', reason: 'delete_patch_save_unavailable' });
  expect(f.remote.readArtifact).toHaveBeenCalledOnce(); expect(f.native.write).not.toHaveBeenCalled(); expect(f.data.every(byte => byte === 1)).toBe(true);
}, 30_000);
it.each(['window', 'pairing', 'expiry', 'destination', 'method-replacement'] as const)('refuses %s after the last awaited destination lookup immediately before write', async reason => {
  const f = fixture(); f.native.protectDestination.mockImplementationOnce(async () => {
    if (reason === 'window') active = false; if (reason === 'pairing') paired = false; if (reason === 'expiry') now = f.output.artifact.expiresAt;
    if (reason === 'destination') throw new Error('/private/local/retention');
    if (reason === 'method-replacement') { active = false; f.human.current = vi.fn(() => {}); f.remote.assertCurrent = vi.fn(() => {}); }
  });
  expect((await f.run()).state).toBe('failed'); expect(f.native.write).not.toHaveBeenCalled();
}, 30_000);
it('refuses an accidentally asynchronous native authority check before host bytes or picker', async () => {
  const f = fixture(); f.human.current.mockImplementationOnce(() => Promise.resolve() as unknown as void);
  expect((await f.run()).state).toBe('failed'); expect(f.remote.readArtifact).not.toHaveBeenCalled(); expect(f.human.pick).not.toHaveBeenCalled(); expect(f.native.write).not.toHaveBeenCalled();
}, 30_000);
it.each(['digest', 'reference', 'offset', 'encoding', 'eof'] as const)('refuses changed %s without a local write or replay', async reason => {
  const f = fixture(), read = f.remote.readArtifact.getMockImplementation()!;
  f.remote.readArtifact.mockImplementation(async (...args) => {
    const part = await read(...args); if (args[2] === 1) return part;
    if (reason === 'digest') part.data = Buffer.alloc(args[2], 2).toString('base64');
    if (reason === 'reference') part.artifact.id = '33333333-3333-4333-8333-333333333333';
    if (reason === 'offset') part.offset++;
    if (reason === 'encoding') part.data = '@'.repeat(part.data.length);
    if (reason === 'eof') part.eof = !part.eof; return part;
  });
  expect((await f.run()).state).toBe('failed'); expect(f.native.write).not.toHaveBeenCalled();
}, 30_000);
it.each(['write-failure', 'window-after-write', 'pairing-after-write'] as const)('keeps %s unknown after dispatch and releases admission without replay', async reason => {
  const f = fixture(); f.native.write.mockImplementationOnce(async () => {
    if (reason === 'write-failure') throw new Error('/private/native/write'); if (reason === 'window-after-write') active = false; if (reason === 'pairing-after-write') paired = false;
  });
  expect(await f.run()).toEqual({ state: 'unknown', reason: 'delete_patch_save_outcome_unknown' }); expect(f.native.write).toHaveBeenCalledOnce();
  active = paired = true; expect(await f.run()).toEqual({ state: 'saved' }); expect(f.native.write).toHaveBeenCalledTimes(2); // A distinct explicit Save, never an automatic retry.
}, 30_000);
it('requires the original focused window and verified host ref before showing any picker', async () => {
  const f = fixture(); focused = false; expect((await f.run()).state).toBe('failed'); expect(f.remote.readArtifact).not.toHaveBeenCalled(); expect(f.human.pick).not.toHaveBeenCalled();
  focused = true; f.remote.readArtifact.mockRejectedValueOnce(new Error('/private/owner refused')); expect((await f.run()).state).toBe('failed'); expect(f.human.pick).not.toHaveBeenCalled();
}, 30_000);
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }
