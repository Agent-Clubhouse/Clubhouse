/** Two fake computers share only bounded transport replies; files are disposable and no Git is called. */
import { removeTestTempDir } from '../../../test/temp-dir';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
const leaves = vi.hoisted(() => ({ deny: vi.fn(() => { throw new Error('No process in artifact receiver fixture'); }) }));
vi.mock('child_process', () => ({ exec: leaves.deny, execFile: leaves.deny, execSync: leaves.deny, execFileSync: leaves.deny, spawn: leaves.deny }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { freezeHandoffArtifact, artifactInspection, sealArtifactManifest, HandoffArtifactError } from './handoff-artifact-files';
import { receiveHandoffArtifact } from './handoff-artifact-receiver';
import { HandoffTransferInterrupted } from './handoff-transfer-receiver';
import { handoffArtifactZip } from '../../../test/fixtures/handoff-artifact-zip';
import type { HandoffTransferRequest } from '../../shared/handoff-transfer';
import { HANDOFF_ARTIFACT_CHUNK_BYTES, HANDOFF_ARTIFACT_TRANSFER } from '../../shared/handoff-artifacts';
import type { HandoffArtifactManifest } from '../../shared/handoff-artifacts';

let root: string, sender: string, receiver: string, live: boolean;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-resume-'))); sender = path.join(root, 'sender'); receiver = path.join(root, 'receiver');
  await fs.mkdir(sender, { mode: 0o700 }); await fs.mkdir(receiver, { mode: 0o700 }); live = true;
});
afterEach(async () => { await removeTestTempDir(root); expect(leaves.deny).not.toHaveBeenCalled(); });
const current = () => { if (!live) throw new HandoffArtifactError('cancelled'); };
const authorize = async () => current();
const bytes = () => handoffArtifactZip(HANDOFF_ARTIFACT_CHUNK_BYTES + 128);
function requestFor(manifest: HandoffArtifactManifest, data: Buffer) {
  return vi.fn(async (request: HandoffTransferRequest) => {
    if (request.op === 'manifest') return { manifest, transfer: HANDOFF_ARTIFACT_TRANSFER };
    const chunk = data.subarray(request.offset, request.offset + HANDOFF_ARTIFACT_CHUNK_BYTES);
    return { offset: request.offset, totalBytes: data.length, data: chunk.toString('base64'), sha256: createHash('sha256').update(chunk).digest('hex'), eof: request.offset + chunk.length === data.length };
  });
}
async function source(data = bytes(), name = 'sample.zip') {
  const file = path.join(root, name); await fs.writeFile(file, data);
  return freezeHandoffArtifact({ source: file, stagingRoot: sender, id: randomUUID(), current, authorize });
}
it('resumes a disconnected 2 MiB ZIP and independently verifies the complete exact bytes', async () => {
  const data = bytes(), frozen = await source(data), id = randomUUID();
  const transport = requestFor(frozen.manifest, data);
  const interrupted = vi.fn(async (request: HandoffTransferRequest) => { if (request.op === 'read' && request.offset === HANDOFF_ARTIFACT_CHUNK_BYTES) throw new HandoffTransferInterrupted(); return transport(request); });
  const options = { id, stagingRoot: receiver, manifest: frozen.manifest, current, authorize };
  await expect(receiveHandoffArtifact({ ...options, request: interrupted })).rejects.toBeInstanceOf(HandoffTransferInterrupted);
  expect((await fs.stat(path.join(receiver, id, 'payload'))).size).toBe(HANDOFF_ARTIFACT_CHUNK_BYTES);
  transport.mockClear();
  const received = await receiveHandoffArtifact({ ...options, request: transport });
  try {
    expect(transport.mock.calls.find(([request]) => request.op === 'read')![0]).toMatchObject({ offset: HANDOFF_ARTIFACT_CHUNK_BYTES });
    expect(await fs.readFile(path.join(received.root, 'payload'))).toEqual(data);
    expect(received.manifest.manifest_sha256).toBe(frozen.manifest.manifest_sha256);
  } finally { await received.cleanup(); await frozen.cleanup(); }
});
it.each(['secret.txt', '.env', '.npmrc'])('independently refuses a bypassed sender secret in %s and removes its partial', async name => {
  const data = name === '.npmrc' ? Buffer.from([0, 0xff]) : Buffer.from('-----BEGIN PRIVATE KEY-----\nSYNTHETIC_RECEIVER_SECRET');
  const manifest = sealArtifactManifest({ v: 1, kind: 'artifact', file: { name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') }, inspection: artifactInspection(name, data, data.length) });
  const transport = requestFor(manifest, data);
  const failed = await receiveHandoffArtifact({ id: randomUUID(), stagingRoot: receiver, manifest, current, authorize, request: transport }).then(() => undefined, error => error);
  expect(failed).toMatchObject({ code: 'secret_blocked' }); expect(failed.findingClasses.length).toBeGreaterThan(0);
  expect(JSON.stringify(failed)).not.toContain('SYNTHETIC_RECEIVER_SECRET'); expect(await fs.readdir(receiver)).toEqual([]);
  if (name === '.env' || name === '.npmrc') expect(transport).not.toHaveBeenCalled();
});
it.each(['chunk-hash', 'complete-hash', 'offset', 'overrun', 'inspection'] as const)('refuses %s corruption before publication and removes the partial', async kind => {
  const data = bytes(), frozen = await source(data), base = frozen.manifest;
  const manifest = kind === 'complete-hash' ? sealArtifactManifest({ ...base, file: { ...base.file, sha256: '0'.repeat(64) } })
    : kind === 'inspection' ? sealArtifactManifest({ ...base, inspection: { detected: 'binary', archive: false, coverage: 'path-only' } }) : base;
  const transport = requestFor(manifest, data);
  try {
    const request = async (request: HandoffTransferRequest) => {
      const value = await transport(request);
      return request.op === 'manifest' ? value : kind === 'offset' ? { ...value, offset: request.offset + 1 }
        : kind === 'overrun' ? { ...value, totalBytes: data.length + 1 } : kind === 'chunk-hash' ? { ...value, sha256: '0'.repeat(64) } : value;
    };
    await expect(receiveHandoffArtifact({ id: randomUUID(), stagingRoot: receiver, manifest, current, authorize, request })).rejects.toThrow();
    expect(await fs.readdir(receiver)).toEqual([]);
  } finally { await frozen.cleanup(); }
});
it('checks cancellation after an awaited chunk response and never leaves a verified delivery', async () => {
  const frozen = await source(), transport = requestFor(frozen.manifest, bytes());
  try {
    await expect(receiveHandoffArtifact({ id: randomUUID(), stagingRoot: receiver, manifest: frozen.manifest, current, authorize,
      request: async request => { const reply = await transport(request); if (request.op === 'read') live = false; return reply; } })).rejects.toMatchObject({ code: 'cancelled' });
    expect(await fs.readdir(receiver)).toEqual([]);
  } finally { live = true; await frozen.cleanup(); }
});
it('accepts zero bytes without requesting a data chunk', async () => {
  const frozen = await source(Buffer.alloc(0), 'empty.bin'), transport = requestFor(frozen.manifest, Buffer.alloc(0));
  const received = await receiveHandoffArtifact({ id: randomUUID(), stagingRoot: receiver, manifest: frozen.manifest, current, authorize, request: transport });
  try { expect(transport).toHaveBeenCalledOnce(); expect((await fs.stat(path.join(received.root, 'payload'))).size).toBe(0); }
  finally { await received.cleanup(); await frozen.cleanup(); }
});
