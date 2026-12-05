/** Small binary fixtures exercise the real receiver, durable writes and full-file verification. */
import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { HANDOFF_ARTIFACT_CHUNK_BYTES as chunk, HANDOFF_ARTIFACT_TRANSFER, canonicalHandoffArtifactManifest } from '../../shared/handoff-artifacts';
import { sealArtifactManifest } from './handoff-artifact-files';
import { receiveHandoffArtifact } from './handoff-artifact-receiver';
import { Staging } from './handoff-transfer-receiver';
import type { HandoffTransferRequest } from '../../shared/handoff-transfer';

let root: string;
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-pipeline-'))); });
afterEach(async () => { vi.restoreAllMocks(); await removeTestTempDir(root); });
function fixture(size: number) {
  const data = Buffer.alloc(size, 0x87), id = randomUUID();
  const manifest = sealArtifactManifest({ v: 1, kind: 'artifact', file: { name: 'fixture.bin', size, sha256: createHash('sha256').update(data).digest('hex') },
    inspection: { detected: 'binary', archive: false, coverage: 'path-only' } });
  const reply = (offset: number) => { const bytes = data.subarray(offset, offset + chunk); return { offset, totalBytes: size, data: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'), eof: offset + bytes.length === size }; };
  const options = { id, stagingRoot: root, manifest, authorize: async () => {}, current() {} };
  return { data, id, manifest, reply, options };
}
it('bounds four out-of-order replies and syncs each contiguous verified chunk before progress', async () => {
  const f = fixture(4 * chunk + 17), held = new Map<number, () => void>(), syncs: number[] = [];
  const original = Staging.prototype.open;
  vi.spyOn(Staging.prototype, 'open').mockImplementation(async function(name) {
    const file = await original.call(this, name), sync = file.sync.bind(file);
    file.sync = async () => { await sync(); syncs.push(Number((await file.stat()).size)); }; return file;
  });
  const progress = vi.fn(async (done: number) => { expect(syncs.at(-1)).toBe(done); expect((await fs.readFile(path.join(root, f.id, 'payload'))).equals(f.data.subarray(0, done))).toBe(true); });
  const request = vi.fn(async (q: HandoffTransferRequest) => {
    if (q.op === 'manifest') return { manifest: f.manifest, transfer: HANDOFF_ARTIFACT_TRANSFER };
    await new Promise<void>(resolve => held.set(q.offset, resolve)); return f.reply(q.offset);
  });
  const work = receiveHandoffArtifact({ ...f.options, request, progress });
  // The fifth read opens only after chunk 0 is written, fsynced and reported, which can take
  // over vitest's default 1s waitFor on a loaded Windows runner. Wait on that state, within the test budget.
  const readWindow = { timeout: 10_000 };
  await vi.waitFor(() => expect(held.size).toBe(4), readWindow); held.get(3 * chunk)!();
  await new Promise(resolve => setTimeout(resolve, 10)); expect(progress).not.toHaveBeenCalled(); expect(held.size).toBe(4);
  held.get(0)!(); await vi.waitFor(() => expect(held.size).toBe(5), readWindow);
  held.get(2 * chunk)!(); held.get(chunk)!(); held.get(4 * chunk)!();
  const received = await work;
  expect(syncs).toEqual([chunk, 2 * chunk, 3 * chunk, 4 * chunk, f.data.length]);
  expect(request.mock.calls.filter(([q]) => q.op === 'read')).toHaveLength(5); expect((await fs.readFile(path.join(received.root, 'payload'))).equals(f.data)).toBe(true);
}, 15_000);
it('resumes a legacy 256 KiB verified prefix from its actual length', async () => {
  const f = fixture(2 * chunk + 17), offset = 256 * 1024, stage = path.join(root, f.id); await fs.mkdir(stage, { mode: 0o700 });
  await fs.writeFile(path.join(stage, 'manifest.json'), JSON.stringify({ manifest_sha256: f.manifest.manifest_sha256, canonical: canonicalHandoffArtifactManifest(f.manifest) }));
  await fs.writeFile(path.join(stage, 'payload'), f.data.subarray(0, offset));
  const offsets = new Set<number>();
  await receiveHandoffArtifact({ ...f.options, request: async q => {
    if (q.op === 'manifest') return { manifest: f.manifest, transfer: HANDOFF_ARTIFACT_TRANSFER };
    offsets.add(q.offset); return f.reply(q.offset);
  } });
  expect(offsets).toEqual(new Set([offset, offset + chunk])); expect((await fs.readFile(path.join(stage, 'payload'))).equals(f.data)).toBe(true);
});
it.each([undefined, { ...HANDOFF_ARTIFACT_TRANSFER, v: 1 }, { ...HANDOFF_ARTIFACT_TRANSFER, chunkBytes: 262144 }])('refuses incompatible manifest capabilities before writes %j', async transfer => {
  const f = fixture(17), request = vi.fn(async () => ({ manifest: f.manifest, ...(transfer && { transfer }) }));
  await expect(receiveHandoffArtifact({ ...f.options, request })).rejects.toMatchObject({ code: 'incompatible_peer' });
  expect(request).toHaveBeenCalledOnce(); expect(await fs.readdir(root)).toEqual([]);
});
it('aborts and drains later requests before cleaning a corrupt first chunk', async () => {
  const f = fixture(4 * chunk), pending = new Map<number, () => void>(); let aborted = 0;
  const request = async (q: HandoffTransferRequest, signal?: AbortSignal) => {
    if (q.op === 'manifest') return { manifest: f.manifest, transfer: HANDOFF_ARTIFACT_TRANSFER };
    return new Promise((resolve, reject) => {
      if (q.offset === 0) pending.set(q.offset, () => resolve({ ...f.reply(0), sha256: '0'.repeat(64) }));
      else { pending.set(q.offset, () => {}); signal!.addEventListener('abort', () => { aborted++; reject(Error('aborted')); }, { once: true }); }
    });
  };
  const work = receiveHandoffArtifact({ ...f.options, request }), rejected = expect(work).rejects.toMatchObject({ code: 'hash_mismatch' });
  await vi.waitFor(() => expect(pending.size).toBe(4)); pending.get(0)!(); await rejected;
  expect(aborted).toBe(3); expect(await fs.readdir(root)).toEqual([]);
});
it.each(['short', 'noncanonical'] as const)('refuses %s chunks before a write', async kind => {
  const f = fixture(kind === 'short' ? 17 : 1);
  await expect(receiveHandoffArtifact({ ...f.options, request: async q => q.op === 'manifest'
    ? { manifest: f.manifest, transfer: HANDOFF_ARTIFACT_TRANSFER }
    : { ...f.reply(0), data: kind === 'short' ? f.data.subarray(0, 1).toString('base64') : 'h/==' } })).rejects.toMatchObject({ code: 'hash_mismatch' });
  expect(await fs.readdir(root)).toEqual([]);
});
