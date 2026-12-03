/** Disposable ordinary/binary files, no Git/provider/native dialog/network operations. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { randomUUID, createHash } from 'crypto';
const leaves = vi.hoisted(() => ({ deny: vi.fn(() => { throw new Error('No external process in artifact fixture'); }) }));
vi.mock('child_process', () => ({ exec: leaves.deny, execFile: leaves.deny, execSync: leaves.deny, execFileSync: leaves.deny, spawn: leaves.deny }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
import { freezeHandoffArtifact, artifactInspection, verifyArtifactManifest, HandoffArtifactError } from './handoff-artifact-files';
import { HANDOFF_ARTIFACT_BOUNDS } from '../../shared/handoff-artifacts';
import { HANDOFF_ARTIFACT_CHUNK_BYTES } from '../../shared/handoff-artifacts';
import { handoffArtifactZip } from '../../../test/fixtures/handoff-artifact-zip';

let root: string, source: string, staging: string, live: boolean;
beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'artifact-files-'))); source = path.join(root, 'sample.zip'); staging = path.join(root, 'staging');
  await fsp.mkdir(staging, { mode: 0o700 }); live = true;
});
afterEach(async () => { await fsp.rm(root, { recursive: true, force: true }); expect(leaves.deny).not.toHaveBeenCalled(); });
const current = () => { if (!live) throw new Error('retired'); };
const freeze = () => freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), authorize: async () => current(), current });

it('freezes a 2 MiB ZIP outside any Git project and reads identical bounded chunks', async () => {
  const bytes = handoffArtifactZip(); await fsp.writeFile(source, bytes);
  const snapshot = await freeze();
  try {
    expect(snapshot.manifest).toMatchObject({ kind: 'artifact', file: { name: 'sample.zip', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, inspection: { detected: 'zip', archive: true, coverage: 'path-only' } });
    verifyArtifactManifest(snapshot.manifest);
    const received: Buffer[] = [];
    for (let offset = 0; offset < bytes.length; offset += HANDOFF_ARTIFACT_CHUNK_BYTES) received.push(await snapshot.read(offset, current));
    expect(Buffer.concat(received)).toEqual(bytes); expect(await fsp.readdir(snapshot.root)).toEqual(['payload']);
    expect(fs.existsSync(path.join(root, '.git'))).toBe(false);
  } finally { await snapshot.cleanup(); }
});
it('freezes original bytes rather than rereading a changed user file later', async () => {
  await fsp.writeFile(source, 'Original human-selected bytes'); const snapshot = await freeze();
  try { await fsp.writeFile(source, 'Changed after selection'); expect((await snapshot.read(0, current)).toString()).toBe('Original human-selected bytes'); }
  finally { await snapshot.cleanup(); }
});
it.each(['secret.txt', '.env', '.npmrc'])('refuses source secret findings in %s with class-only errors and no retained partial', async name => {
  source = path.join(root, name);
  await fsp.writeFile(source, name === '.npmrc' ? Buffer.from([0, 0xff]) : '-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PRIVATE_VALUE');
  const failed = await freeze().then(() => undefined, error => error);
  expect(failed).toMatchObject({ code: 'secret_blocked' }); expect(failed.findingClasses.length).toBeGreaterThan(0);
  expect(JSON.stringify(failed)).not.toContain('SYNTHETIC_PRIVATE_VALUE'); expect(String(failed)).not.toContain(name);
  expect(await fsp.readdir(staging)).toEqual([]);
});
it('checks native auth-directory context without disclosing a source parent path', async () => {
  const parent = path.join(root, '.aws'); await fsp.mkdir(parent); source = path.join(parent, 'config'); await fsp.writeFile(source, 'innocent-looking bytes');
  const error = await freeze().catch(value => value);
  expect(error).toMatchObject({ code: 'secret_blocked', findingClasses: expect.arrayContaining(['path.aws']) });
  expect(JSON.stringify(error)).not.toContain(root); expect(String(error)).not.toContain('.aws'); expect(await fsp.readdir(staging)).toEqual([]);
});
/** Model only the size boundary; keep the physical fixture tiny on every filesystem. */
function sourceSize(size: number) {
  const original = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = original(file, options as { bigint: true });
    return file === source && options?.bigint ? new Proxy(stat, { get(target, key) { return key === 'size' ? BigInt(size) : Reflect.get(target, key); } }) : stat;
  }) as typeof fs.lstatSync);
}
it('refuses oversized selection before staging or transfer calls', async () => {
  await fsp.writeFile(source, Buffer.alloc(17)); sourceSize(HANDOFF_ARTIFACT_BOUNDS.perFileBytes + 1);
  const transfer = vi.fn();
  await expect(freeze().then(transfer)).rejects.toMatchObject({ code: 'bounds_exceeded' });
  expect(transfer).not.toHaveBeenCalled(); expect(await fsp.readdir(staging)).toEqual([]);
});
it('accepts an empty ordinary file and computes its exact digest', async () => {
  await fsp.writeFile(source, ''); const snapshot = await freeze();
  try { expect(snapshot.manifest.file).toMatchObject({ size: 0, sha256: createHash('sha256').digest('hex') }); expect(snapshot.manifest.inspection.coverage).toBe('raw-text'); }
  finally { await snapshot.cleanup(); }
});
it('refuses a directory before staging', async () => {
  await fsp.mkdir(source); await expect(freeze()).rejects.toMatchObject({ code: 'unsafe_entry' }); expect(await fsp.readdir(staging)).toEqual([]);
});
it.skipIf(process.platform === 'win32')('refuses a symlink before following it', async () => {
  const target = path.join(root, 'outside'); await fsp.writeFile(target, 'Outside'); await fsp.symlink(target, source);
  await expect(freeze()).rejects.toMatchObject({ code: 'unsafe_entry' }); expect(await fsp.readdir(staging)).toEqual([]);
});
it('withholds frozen reads after original caller retirement or frozen-file modification', async () => {
  await fsp.writeFile(source, 'Original'); const snapshot = await freeze();
  try {
    live = false; await expect(snapshot.read(0, current)).rejects.toThrow('retired'); live = true;
    await fsp.writeFile(path.join(snapshot.root, 'payload'), 'Modified'); await expect(snapshot.read(0, current)).rejects.toMatchObject({ code: 'changed' });
  } finally { await snapshot.cleanup(); }
});
it('sniffs a disguised archive and labels raw binary or oversized content as path-only', () => {
  expect(artifactInspection('image.bin', Uint8Array.from([0x50, 0x4b, 3, 4]), 4)).toMatchObject({ archive: true, detected: 'zip' });
  expect(artifactInspection('notes.txt', Buffer.from('plain'), 5)).toMatchObject({ coverage: 'raw-text', detected: 'text' });
  expect(artifactInspection('notes.txt', Buffer.from('plain'), 2 * 1024 ** 2).coverage).toBe('path-only');
});

it('reauthorizes the resolved final source before opening and reading', async () => {
  await fsp.writeFile(source, 'File bytes'); const seen: string[] = [];
  const snapshot = await freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), current,
    authorize: async resolved => { expect(resolved).toBe(source); seen.push(resolved); } });
  try { expect(seen.length).toBeGreaterThan(2); } finally { await snapshot.cleanup(); }
});
it('does not open a source or stage it when resolved-source authorization refuses', async () => {
  await fsp.writeFile(source, 'File bytes'); const open = vi.spyOn(fs.promises, 'open');
  await expect(freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), current,
    authorize: async () => { throw new Error('Outside Files sandbox'); } })).rejects.toThrow('Outside Files sandbox');
  expect(open).not.toHaveBeenCalled(); expect(await fsp.readdir(staging)).toEqual([]);
});

it('admits an 8 GiB size boundary before content copying with a tiny physical fixture', async () => {
  await fsp.writeFile(source, Buffer.alloc(17)); sourceSize(HANDOFF_ARTIFACT_BOUNDS.perFileBytes);
  const admitted = vi.fn((size: number) => { expect(size).toBe(8 * 1024 ** 3); throw new HandoffArtifactError('cancelled'); });
  await expect(freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), current, authorize: async () => {}, admit: admitted })).rejects.toMatchObject({ code: 'cancelled' });
  expect(admitted).toHaveBeenCalledOnce(); expect(await fsp.readdir(staging)).toEqual([]);
});
