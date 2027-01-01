import { removeTestTempDirSync } from '../../../test/temp-dir';
import { copyGitFixture, prepareGitFixture } from '../../../test/git-fixture';
import { execFile, type ChildProcess } from 'child_process';
import { channel } from 'node:diagnostics_channel';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { HANDOFF_TRANSFER_DEFAULTS, summarizeHandoffManifest } from '../../shared/handoff-manifest';
import { prepareHandoffSnapshot, verifyHandoffSnapshot, openHandoffRepository, openHandoffSnapshotArtifact } from './handoff-snapshot';
import { prepareHandoffBundle, scanHandoffGitHistory } from './handoff-git-bundle';
import { prepareHandoffTransfer } from './handoff-transfer-preparation';

const exec = promisify(execFile);
let root: string; let repo: string; let staging: string;
const git = (...args: string[]) => exec('git', args, { cwd: repo, env: { ...process.env, GIT_ATTR_NOSYSTEM: '1' } });
const commit = async (message = 'Fixture') => { await git('add', '-A'); await git('-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, 'commit', '-qm', message); };
const seed = { files: { 'file.txt': 'committed bytes' }, message: 'Fixture' };
beforeAll(async () => { await prepareGitFixture(seed); });
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bundle-')); repo = path.join(root, 'repo'); staging = path.join(root, 'staging');
  const config = path.join(root, 'empty-git-config'); fs.writeFileSync(config, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_SYSTEM', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  fs.mkdirSync(staging);
  await copyGitFixture(repo, seed);
});
afterEach(() => { vi.unstubAllEnvs(); removeTestTempDirSync(root); });
async function prepared() {
  const handoffId = randomUUID();
  const snapshot = await prepareHandoffSnapshot({ worktreeRoot: repo, stagingRoot: staging, handoffId });
  return { snapshot, handoffId, worktreeRoot: repo, bounds: HANDOFF_TRANSFER_DEFAULTS };
}
it('reads hundreds of distinct sender blobs with bounded Git batches', async () => {
  // The scan reads Git objects only. Import them straight into a pack without
  // materializing hundreds of worktree files or staging hundreds of loose blobs.
  const { stdout: base } = await git('rev-parse', 'HEAD');
  const { stdout: ref } = await git('symbolic-ref', 'HEAD');
  const files = Array.from({ length: 260 }, (_, i) => ({
    name: `item-${i}`, contents: Buffer.from(`Line ${i}\n`),
  }));
  files.push({ name: 'empty', contents: Buffer.alloc(0) }, { name: 'binary', contents: Buffer.from([10, 0, 255, 13, 10]) });
  const input = [Buffer.from(`commit ${ref.trim()}\ncommitter Fixture <test@example.invalid> 1700000000 +0000\ndata 7\nFixture\nfrom ${base.trim()}\n`)];
  for (const { name, contents } of files) {
    input.push(Buffer.from(`M 100644 inline ${name}\ndata ${contents.length}\n`), contents, Buffer.from('\n'));
  }
  input.push(Buffer.from('\ndone\n'));
  const imported = git('fast-import', '--quiet');
  imported.child.stdin!.end(Buffer.concat(input));
  await imported;
  const repository = await openHandoffRepository(repo);
  const children: ChildProcess[] = [];
  const launches = channel('child_process');
  const observe = (event: unknown) => { children.push((event as { process: ChildProcess }).process); };
  launches.subscribe(observe);
  try {
    await scanHandoffGitHistory(repository);
  } finally { launches.unsubscribe(observe); }
  const calls = children.map(child => child.spawnargs).filter(args => args.includes('cat-file'));
  expect(calls).toHaveLength(4);
  expect(calls.map(args => args.at(-1))).toEqual(['--batch-check', '--batch', '--batch-check', '--batch']);
});

it.each([
  ['remote.fixture.promisor', 'true'],
  ['remote.fixture.one.partialCloneFilter', 'blob:none'],
  ['extensions.partialClone', 'fixture'],
])('keeps per-object timeouts for partial clone setting %s', async (key, value) => {
  fs.writeFileSync(path.join(repo, 'other.txt'), 'another blob');
  await commit();
  await git('config', key, value);
  const repository = await openHandoffRepository(repo);
  const read = vi.spyOn(repository, 'read');
  await scanHandoffGitHistory(repository);
  expect(read.mock.calls.filter(([args]) => args[0] === 'cat-file').map(([args]) => args[1])).toEqual(['-s', 'blob', '-s', 'blob']);
});

it('rejects empty batches and invalid object names before asking Git for data', async () => {
  const repository = await openHandoffRepository(repo);
  const readBatch = await repository.blobBatchReader();
  expect(readBatch).toBeDefined();
  await expect(readBatch!('--batch', [])).rejects.toMatchObject({ code: 'git_failed' });
  await expect(readBatch!('--batch-check', [repository.repo.base, 'HEAD'])).rejects.toMatchObject({ code: 'git_failed' });
});

it('transports an exact commit and ancestry through a hash-bound bundle', async () => {
  fs.writeFileSync(path.join(repo, 'file.txt'), 'second committed bytes'); await commit('Second');
  const snapshot = await prepareHandoffBundle(await prepared());
  expect(snapshot.manifest.bundle!.size).toBeGreaterThan(0);
  expect(snapshot.manifest.files).toEqual([]);
  expect(await verifyHandoffSnapshot(snapshot.root, snapshot.manifest, summarizeHandoffManifest(snapshot.manifest))).toEqual(snapshot);
  const clone = path.join(root, 'receiver.git');
  await exec('git', ['clone', '--bare', path.join(snapshot.root, 'bundle.bin'), clone]);
  expect((await exec('git', ['rev-parse', 'HEAD'], { cwd: clone })).stdout.trim()).toBe(snapshot.manifest.repo.base);
  expect((await exec('git', ['show', 'HEAD:file.txt'], { cwd: clone })).stdout).toBe('second committed bytes');
  expect((await exec('git', ['rev-list', '--count', 'HEAD'], { cwd: clone })).stdout.trim()).toBe('2');
}, 30_000); // real Git commit, snapshot, bundle and bare clone from that bundle
it.each(['content', 'historical-name', 'message'])('blocks %s history before creating any bundle bytes', async (cause) => {
  const token = `ghp_${'a'.repeat(36)}`;
  if (cause === 'content') { fs.writeFileSync(path.join(repo, 'retired.txt'), token); await commit(); fs.rmSync(path.join(repo, 'retired.txt')); await commit('Removed'); }
  if (cause === 'historical-name') { fs.writeFileSync(path.join(repo, '.env'), 'dummy fixture'); await commit(); await git('mv', '.env', 'public.txt'); await commit('Renamed'); }
  if (cause === 'message') { fs.writeFileSync(path.join(repo, 'file.txt'), 'changed'); await commit(token); }
  const options = await prepared();
  let failure: unknown;
  try { await prepareHandoffBundle(options); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'secret_blocked' }); expect(JSON.stringify(failure)).not.toContain(token);
  expect(fs.readdirSync(options.snapshot.root).sort()).toEqual(['files', 'manifest.json']);
}, 30_000); // each case makes real Git commits, then snapshots and scans the history
it('enforces the artifact ceiling and removes temporary bundle bytes on failure', async () => {
  const options = await prepared();
  await expect(prepareHandoffBundle({ ...options, bounds: { totalBytes: 1024, perFileBytes: 32, maxFiles: 10 } })).rejects.toMatchObject({ code: 'bounds_exceeded' });
  expect(fs.readdirSync(options.snapshot.root).sort()).toEqual(['files', 'manifest.json']);
}, 30_000); // real Git snapshot, then a bounded bundle attempt
it('never replaces or follows a planted bundle destination', async () => {
  const options = await prepared(); const outside = path.join(root, 'outside.txt'); fs.writeFileSync(outside, 'keep');
  fs.symlinkSync(outside, path.join(options.snapshot.root, 'bundle.bin'));
  await expect(prepareHandoffBundle(options)).rejects.toThrow();
  expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
}, 30_000); // real Git snapshot before the planted bundle attempt

it('refuses dirty branch mode before staging and suggests worktree behavior through its typed code', async () => {
  fs.writeFileSync(path.join(repo, 'file.txt'), 'dirty');
  await expect(prepareHandoffTransfer({ worktreeRoot: repo, stagingRoot: staging, handoffId: randomUUID(), mode: 'branch' })).rejects.toMatchObject({ code: 'uncommitted_branch' });
  expect(fs.readdirSync(staging)).toEqual([]);
  const snapshot = await prepareHandoffTransfer({ worktreeRoot: repo, stagingRoot: staging, handoffId: randomUUID(), mode: 'worktree' });
  expect(snapshot.manifest.files).toMatchObject([{ path: 'file.txt', size: 5 }]);
  expect(await verifyHandoffSnapshot(snapshot.root, snapshot.manifest, summarizeHandoffManifest(snapshot.manifest))).toEqual(snapshot);
}, 30_000); // two real Git transfer preparations: the branch refusal, then a worktree snapshot
it('prepares clean branch mode at its exact commit without copying ignored cache files', async () => {
  fs.writeFileSync(path.join(repo, '.gitignore'), 'cache/\n'); await commit('Ignore cache');
  fs.mkdirSync(path.join(repo, 'cache')); fs.writeFileSync(path.join(repo, 'cache', 'ignored.txt'), 'ignored');
  const snapshot = await prepareHandoffTransfer({ worktreeRoot: repo, stagingRoot: staging, handoffId: randomUUID(), mode: 'branch' });
  expect(snapshot.manifest.files).toEqual([]); expect(snapshot.manifest.bundle).toBeDefined();
  expect(snapshot.manifest.repo.base).toBe((await git('rev-parse', 'HEAD')).stdout.trim());
}, 30_000); // real Git commit, then branch-mode preparation with a bundle

it('blocks credential values embedded in a current file name without returning that value', async () => {
  const token = `ghp_${'a'.repeat(36)}`;
  fs.writeFileSync(path.join(repo, `${token}.txt`), 'safe file bytes');
  let failure: unknown;
  try { await prepareHandoffTransfer({ worktreeRoot: repo, stagingRoot: staging, handoffId: randomUUID(), mode: 'worktree' }); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'secret_blocked' }); expect(JSON.stringify(failure)).not.toContain(token);
  expect(fs.readdirSync(staging)).toEqual([]);
}, 30_000); // real Git status and secret scan during worktree-mode preparation

it('allows historical package configuration without authentication', async () => {
  fs.writeFileSync(path.join(repo, '.npmrc'), 'registry=https://registry.npmjs.org/\nsave-exact=true\n'); await commit('Registry settings');
  const snapshot = await prepareHandoffBundle(await prepared());
  expect(snapshot.manifest.bundle).toBeDefined();
}, 30_000); // real Git commit, snapshot and history-scanned bundle

it('reads a large prepared file by resumable offset, refusing mutation and revocation before returning another chunk', async () => {
  const bytes = Buffer.alloc(768 * 1024, 42); fs.writeFileSync(path.join(repo, 'large.bin'), bytes);
  const options = await prepared(); let allowed = true;
  const artifact = await openHandoffSnapshotArtifact({ snapshot: options.snapshot, file: 0, handoffId: options.handoffId,
    authorize: async () => { if (!allowed) throw new Error('revoked'); } });
  try {
    expect(await artifact.read(0)).toEqual(bytes.subarray(0, 256 * 1024));
    expect(await artifact.read(300 * 1024, 128 * 1024)).toEqual(bytes.subarray(300 * 1024, 428 * 1024));
    allowed = false; await expect(artifact.read(256 * 1024)).rejects.toThrow(); allowed = true;
    fs.writeFileSync(path.join(options.snapshot.root, 'files', 'large.bin'), Buffer.alloc(bytes.length, 43));
    await expect(artifact.read(256 * 1024)).rejects.toMatchObject({ code: 'source_changed' });
  } finally { await artifact.close(); }
}, 30_000); // real Git snapshot of a 768 KiB file before the chunked reads
it('refuses a replacement source path and forged offsets without following the replacement', async () => {
  fs.writeFileSync(path.join(repo, 'changed.txt'), 'original'); const options = await prepared();
  const artifact = await openHandoffSnapshotArtifact({ snapshot: options.snapshot, file: 0, handoffId: options.handoffId, authorize: async () => {} });
  try {
    await expect(artifact.read(-1)).rejects.toMatchObject({ code: 'unsafe_entry' });
    await expect(artifact.read(0, 256 * 1024 + 1)).rejects.toMatchObject({ code: 'unsafe_entry' });
    const staged = path.join(options.snapshot.root, 'files', 'changed.txt'); fs.rmSync(staged); fs.symlinkSync(path.join(repo, 'file.txt'), staged);
    await expect(artifact.read(0)).rejects.toMatchObject({ code: 'source_changed' });
  } finally { await artifact.close(); }
}, 30_000); // real Git snapshot before the artifact reads

it('keeps a relative dangling link inside the worktree but refuses an existing outside ancestor', async () => {
  fs.symlinkSync('missing.txt', path.join(repo, 'link.txt'));
  const safe = await prepared(); expect(safe.snapshot.manifest.files).toMatchObject([{ path: 'link.txt', mode: '120000' }]);
  fs.rmSync(path.join(repo, 'link.txt')); fs.mkdirSync(path.join(root, 'outside'));
  fs.symlinkSync('../outside', path.join(repo, 'outside-link'));
  fs.symlinkSync('outside-link/../missing', path.join(repo, 'link.txt'));
  await expect(prepareHandoffSnapshot({ worktreeRoot: repo, stagingRoot: staging, handoffId: randomUUID(), exclude: ['outside-link'] })).rejects.toMatchObject({ code: 'unsafe_entry' });
}, 30_000); // two real Git snapshot preparations over link entries

it('bounds a compressed branch checkout before bundle allocation and reports its largest files', async () => {
  fs.writeFileSync(path.join(repo, 'large.txt'), 'a'.repeat(4096)); await commit('Highly compressible base');
  await expect(prepareHandoffTransfer({ mode: 'branch', worktreeRoot: repo, stagingRoot: staging, handoffId: randomUUID(), bounds: { totalBytes: 1024, perFileBytes: 512, maxFiles: 10 } })).rejects.toMatchObject({
    code: 'bounds_exceeded', boundsReport: { largestFiles: expect.arrayContaining([expect.objectContaining({ path: 'large.txt', size: 4096 })]) },
  });
  expect(fs.readdirSync(staging)).toEqual([]);
}, 30_000); // real Git commit, then branch-mode preparation up to the bounds check
