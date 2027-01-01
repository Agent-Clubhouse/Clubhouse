import { removeTestTempDirSync } from '../../../test/temp-dir';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { createHash, randomUUID } from 'crypto';
import { afterAll, afterEach, beforeEach as rawBeforeEach, expect, it as rawIt, vi } from 'vitest';
import { CheckpointFixtureLifetime } from '../../../test/checkpoint-fixture-lifetime';
import { ownedRegistration } from '../../../test/dispatcher-work-owner';
import { copyGitFixture } from '../../../test/git-fixture';
import { HANDOFF_TRANSFER_DEFAULTS, canonicalHandoffManifest } from '../../shared/handoff-manifest';
import { prepareHandoffTransfer } from './handoff-transfer-preparation';
import { receiveHandoffCommit } from './handoff-git-receive';
import { applyHandoffSnapshot, handoffApplyPaths, recoverPendingHandoffApply } from './handoff-apply';
import * as logging from './log-service';
import { HandoffSnapshotError } from './handoff-snapshot';
const lifetime = vi.hoisted(() => ({ current: undefined as CheckpointFixtureLifetime | undefined, directory: '' }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { ownCheckpointExecFile } = await import('../../../test/checkpoint-fixture-lifetime');
  return { ...actual, execFile: ownCheckpointExecFile(actual.execFile, () => lifetime.current) };
});
function owner(): CheckpointFixtureLifetime {
  if (!lifetime.current) throw new Error('Handoff fixture is missing');
  return lifetime.current;
}
const it = ownedRegistration(rawIt, 1, (promise) => { owner().observeRaw(promise); });
const beforeEach = ownedRegistration(rawBeforeEach, 0, (promise) => { owner().observeRaw(promise); });
const exec = promisify(execFile);
let root: string; let sender: string; let receiver: string; let staging: string;
const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: { ...process.env, GIT_ATTR_NOSYSTEM: '1' } });
async function initialize(repo: string, title: string) {
  // Keep first preparation and every private copy inside the existing owned
  // beforeEach. These fixtures start committed; no unborn control uses a seed.
  await copyGitFixture(repo, {
    files: { 'public.txt': title, 'removed.txt': 'remove on receiver', '.gitignore': 'fixtures/\n.clubhouse/\n' },
    message: title, origin: 'https://example.invalid/project.git',
  });
}
beforeEach(async () => {
  lifetime.current?.assertRetired(); lifetime.current = new CheckpointFixtureLifetime();
  lifetime.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-apply-'));
  // Async realpath expands Windows DOS 8.3 aliases just as the production roots do.
  root = await fs.promises.realpath(lifetime.directory); sender = path.join(root, 'sender'); receiver = path.join(root, 'receiver'); staging = path.join(root, 'stage'); fs.mkdirSync(staging);
  const config = path.join(root, 'empty-config'); fs.writeFileSync(config, ''); vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_SYSTEM', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  await initialize(sender, 'Sender base'); await initialize(receiver, 'Receiver original');
  await git(receiver, 'config', `url.${pathToFileURL(path.join(root, 'absent.git')).href}.insteadOf`, 'https://example.invalid/project.git');
});
afterEach(async () => {
  await owner().close(() => Promise.resolve(), () => {
    vi.unstubAllEnvs(); removeTestTempDirSync(lifetime.directory);
  });
});
afterAll(() => { lifetime.current?.assertRetired(); });
/** Fails removal of one kind of temporary hooks directory, as a scanner holding it would. */
function refuseHooksRemoval(prefix: 'empty-hooks-' | 'recovery-hooks-') {
  const log = vi.spyOn(logging, 'appLog').mockImplementation(() => {});
  const rm = fs.promises.rm;
  const refused: string[] = [];
  vi.spyOn(fs.promises, 'rm').mockImplementation(async (...args: Parameters<typeof rm>) => {
    if (!path.basename(args[0].toString()).startsWith(prefix)) return rm(...args);
    refused.push(args[0].toString());
    throw Object.assign(new Error('private detail'), { code: 'EBUSY' });
  });
  const reported = (temporary: string) => expect(log).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff temporary cleanup failed', { meta: { temporary, failure: 'busy' } });
  return { refused, reported };
}
async function prepare(mode: 'branch' | 'worktree' = 'worktree') {
  const id = randomUUID(); const bounds = HANDOFF_TRANSFER_DEFAULTS;
  const snapshot = await prepareHandoffTransfer({ worktreeRoot: sender, stagingRoot: staging, handoffId: id, bounds, mode, include: { ignored: ['fixtures/*.bin'] } });
  await receiveHandoffCommit({ projectRoot: receiver, snapshot, bounds, handoffId: id, authorize: async () => {} });
  return { id, projectId: 'registered', projectRoot: receiver, snapshot, bounds, authorize: async () => {}, checkpoint: vi.fn(async () => {}) };
}
it('leaves dirty receiving work intact and publishes byte-exact changes on a fresh uncommitted branch', async () => {
  fs.writeFileSync(path.join(sender, 'public.txt'), 'final tracked bytes'); fs.rmSync(path.join(sender, 'removed.txt')); fs.writeFileSync(path.join(sender, 'new.txt'), 'untracked');
  fs.mkdirSync(path.join(sender, 'fixtures')); const large = Buffer.alloc(600 * 1024, 17); fs.writeFileSync(path.join(sender, 'fixtures', 'selected.bin'), large); fs.writeFileSync(path.join(sender, 'fixtures', 'unselected.dat'), 'excluded');
  fs.writeFileSync(path.join(receiver, 'public.txt'), 'person dirty work');
  const options = await prepare(); const oldHead = (await git(receiver, 'rev-parse', 'HEAD')).stdout.trim();
  const result = await applyHandoffSnapshot(options);
  expect(options.checkpoint).toHaveBeenCalledWith({ projectId: 'registered', worktree: result.worktree, branch: result.branch, stagingId: options.id });
  expect(fs.readFileSync(path.join(receiver, 'public.txt'), 'utf8')).toBe('person dirty work'); expect((await git(receiver, 'rev-parse', 'HEAD')).stdout.trim()).toBe(oldHead);
  expect(fs.readFileSync(path.join(result.worktree, 'public.txt'), 'utf8')).toBe('final tracked bytes'); expect(fs.existsSync(path.join(result.worktree, 'removed.txt'))).toBe(false);
  expect(fs.readFileSync(path.join(result.worktree, 'new.txt'), 'utf8')).toBe('untracked'); expect(fs.readFileSync(path.join(result.worktree, 'fixtures', 'selected.bin'))).toEqual(large);
  expect(fs.existsSync(path.join(result.worktree, 'fixtures', 'unselected.dat'))).toBe(false); expect((await git(result.worktree, 'rev-parse', 'HEAD')).stdout.trim()).toBe(options.snapshot.manifest.repo.base);
  expect((await git(result.worktree, 'status', '--porcelain')).stdout).toContain(' M public.txt'); expect(fs.existsSync(handoffApplyPaths(receiver, options.id).pending)).toBe(false);
}, 60_000); // real Git prepare, receive and apply into a fresh worktree, with a 600 KiB selected file
it('applies branch mode at the exact commit without creating a commit of its own', async () => {
  const options = await prepare('branch'); const result = await applyHandoffSnapshot(options);
  expect((await git(result.worktree, 'rev-parse', 'HEAD')).stdout.trim()).toBe(options.snapshot.manifest.repo.base); expect((await git(result.worktree, 'status', '--porcelain')).stdout).toBe('');
}, 60_000); // real Git prepare, receive and branch-mode worktree apply
it('rejects a combined base/overlay link escape before allocating a worktree', async () => {
  fs.mkdirSync(path.join(sender, 'dir')); fs.mkdirSync(path.join(sender, 'outside')); fs.writeFileSync(path.join(sender, 'outside', 'keep.txt'), 'inside');
  // Create the base link with a regular index payload; no platform symlink privilege is required.
  fs.writeFileSync(path.join(root, 'link-payload'), '../outside'); const oid = (await git(sender, 'hash-object', '-w', path.join(root, 'link-payload'))).stdout.trim();
  await git(sender, 'update-index', '--add', '--cacheinfo', `120000,${oid},dir/portal`); await git(sender, '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, 'commit', '-qm', 'Internal base link');
  await git(sender, 'config', 'core.symlinks', 'false'); fs.writeFileSync(path.join(sender, 'dir', 'portal'), '../outside');
  const options = await prepare(); const payload = 'dir/portal/../..'; fs.writeFileSync(path.join(options.snapshot.root, 'files', 'bridge'), payload);
  options.snapshot.manifest.files.push({ path: 'bridge', mode: '120000', size: Buffer.byteLength(payload), sha256: createHash('sha256').update(payload).digest('hex') }); options.snapshot.manifest.total_bytes += Buffer.byteLength(payload);
  options.snapshot.manifest.manifest_sha256 = createHash('sha256').update(canonicalHandoffManifest(options.snapshot.manifest)).digest('hex');
  await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'unsafe_entry' }); expect(options.checkpoint).not.toHaveBeenCalled();
  expect(fs.existsSync(handoffApplyPaths(receiver, options.id).worktree)).toBe(false);
}, 60_000); // real Git link commit, then prepare and receive before the refused apply
it('cleans its own fresh worktree after authorization is revoked during copying', async () => {
  const options = await prepare(); const paths = handoffApplyPaths(receiver, options.id);
  options.authorize = async () => { if (fs.existsSync(path.join(paths.pending, 'public.txt'))) throw new Error('revoked'); };
  await expect(applyHandoffSnapshot(options)).rejects.toThrow();
  expect(fs.existsSync(paths.pending)).toBe(false); expect(fs.existsSync(paths.worktree)).toBe(false);
  await expect(git(receiver, 'show-ref', '--verify', `refs/heads/${paths.branch}`)).rejects.toThrow();
  expect(fs.readFileSync(path.join(receiver, 'public.txt'), 'utf8')).toBe('Receiver original');
}, 60_000); // real Git prepare and receive, then an apply that removes its own worktree and branch

it('still returns the published worktree when its temporary hooks directory cannot be removed', async () => {
  const options = await prepare('branch'); const cleanup = refuseHooksRemoval('empty-hooks-');
  const result = await applyHandoffSnapshot(options);
  const paths = handoffApplyPaths(receiver, options.id);
  expect(result).toMatchObject({ branch: paths.branch, commit: options.snapshot.manifest.repo.base });
  expect(path.relative(paths.worktree, result.worktree)).toBe('');
  expect((await git(result.worktree, 'rev-parse', 'HEAD')).stdout.trim()).toBe(result.commit);
  expect(cleanup.refused).toHaveLength(1);
  // Left inside staging, which the worker removes once the record is final.
  expect(path.relative(options.snapshot.root, path.dirname(cleanup.refused[0]))).toBe('');
  cleanup.reported('apply_hooks');
}, 60_000); // real Git prepare, receive and apply
it('keeps the apply error when its temporary hooks directory also cannot be removed', async () => {
  const options = await prepare(); const paths = handoffApplyPaths(receiver, options.id); const cleanup = refuseHooksRemoval('empty-hooks-');
  options.authorize = async () => { if (fs.existsSync(path.join(paths.pending, 'public.txt'))) throw new HandoffSnapshotError('source_changed'); };
  await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'source_changed' });
  expect(fs.existsSync(paths.pending)).toBe(false); expect(fs.existsSync(paths.worktree)).toBe(false);
  expect(cleanup.refused).toHaveLength(1); cleanup.reported('apply_hooks');
}, 60_000); // real Git prepare, receive and apply
it('reports a completed recovery even when its temporary hooks directory cannot be removed', async () => {
  const options = await prepare('branch'); const paths = handoffApplyPaths(receiver, options.id); fs.mkdirSync(paths.parent, { recursive: true });
  await git(receiver, '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, 'worktree', 'add', '--no-checkout', '-b', paths.branch, '--', paths.pending, options.snapshot.manifest.repo.base);
  const cleanup = refuseHooksRemoval('recovery-hooks-');
  expect(await recoverPendingHandoffApply(receiver, options.id, { projectId: 'registered', stagingId: options.id, worktree: paths.worktree, branch: paths.branch })).toBe('removed');
  expect(fs.existsSync(paths.pending)).toBe(false);
  expect(cleanup.refused).toHaveLength(1); cleanup.reported('recovery_hooks');
}, 60_000); // real Git prepare, receive and recovery
it('removes only an unpublished checkpoint-owned worktree during crash recovery', async () => {
  const options = await prepare('branch'); const paths = handoffApplyPaths(receiver, options.id); fs.mkdirSync(paths.parent, { recursive: true });
  await git(receiver, '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, 'worktree', 'add', '--no-checkout', '-b', paths.branch, '--', paths.pending, options.snapshot.manifest.repo.base);
  fs.writeFileSync(path.join(paths.pending, 'partial.txt'), 'partial apply');
  const checkpoint = { projectId: 'registered', stagingId: options.id, worktree: paths.worktree + path.sep, branch: paths.branch };
  // Equivalent native spelling is valid, but a different checkpoint must never remove it.
  await expect(recoverPendingHandoffApply(receiver, options.id, { ...checkpoint, worktree: paths.pending })).rejects.toMatchObject({ code: 'invalid_staging' });
  expect(fs.existsSync(paths.pending)).toBe(true);
  expect(await recoverPendingHandoffApply(receiver, options.id, checkpoint)).toBe('removed');
  expect(fs.existsSync(paths.pending)).toBe(false); await expect(git(receiver, 'show-ref', '--verify', `refs/heads/${paths.branch}`)).rejects.toThrow();
  expect(fs.readFileSync(path.join(receiver, 'public.txt'), 'utf8')).toBe('Receiver original');
}, 60_000); // real Git prepare, receive and worktree add, then two recovery passes
it('preserves a fully published worktree when recovery cannot know whether its mission was delivered', async () => {
  const options = await prepare('branch'); const result = await applyHandoffSnapshot(options);
  expect(await recoverPendingHandoffApply(receiver, options.id, { projectId: 'registered', stagingId: options.id, worktree: result.worktree, branch: result.branch })).toBe('published');
  expect((await git(result.worktree, 'rev-parse', 'HEAD')).stdout.trim()).toBe(result.commit);
}, 60_000); // real Git prepare, receive and apply, then a recovery check

it('preserves unstaged CRLF worktree edits while the index and HEAD keep LF with Windows autocrlf enabled', async () => {
  // Restore one representative of the inherited Windows configuration without
  // changing the shared seed or any global/system/user Git configuration.
  for (const repo of [sender, receiver]) {
    await git(repo, 'config', '--local', 'core.autocrlf', 'true');
    expect((await git(repo, 'config', '--local', 'core.autocrlf')).stdout.trim()).toBe('true');
  }
  const name = 'line-endings.txt';
  const baseLF = 'first\nsecond\n';
  const baseCRLF = Buffer.from('first\r\nsecond\r\n');
  fs.writeFileSync(path.join(sender, name), baseCRLF);
  await git(sender, 'add', '--', name);
  await git(sender, '-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, 'commit', '-qm', 'CRLF base');
  const base = (await git(sender, 'rev-parse', 'HEAD')).stdout.trim();
  expect((await git(sender, 'show', `:${name}`)).stdout).toBe(baseLF);
  expect((await git(sender, 'show', `HEAD:${name}`)).stdout).toBe(baseLF);
  // Force a real Git checkout from the LF index, not just a fixture write.
  fs.unlinkSync(path.join(sender, name));
  await git(sender, 'checkout-index', '--force', '--', name);
  expect(fs.readFileSync(path.join(sender, name))).toEqual(baseCRLF);
  expect((await git(sender, 'status', '--porcelain')).stdout).toBe('');

  const edited = Buffer.from('first\r\nchanged second\r\n');
  fs.writeFileSync(path.join(sender, name), edited);
  expect((await git(sender, 'status', '--porcelain', '-z')).stdout).toBe(` M ${name}\0`);
  expect((await git(sender, 'show', `:${name}`)).stdout).toBe(baseLF);
  const options = await prepare();
  expect(options.snapshot.manifest.repo.base).toBe(base);
  expect(options.snapshot.manifest.files).toContainEqual(expect.objectContaining({
    path: name, size: edited.length, sha256: createHash('sha256').update(edited).digest('hex'),
  }));
  const result = await applyHandoffSnapshot(options);
  expect(fs.readFileSync(path.join(result.worktree, name))).toEqual(edited);
  expect((await git(result.worktree, 'show', `:${name}`)).stdout).toBe(baseLF);
  expect((await git(result.worktree, 'show', `HEAD:${name}`)).stdout).toBe(baseLF);
  expect((await git(result.worktree, 'rev-parse', 'HEAD')).stdout.trim()).toBe(base);
  expect((await git(result.worktree, 'status', '--porcelain', '-z')).stdout).toBe(` M ${name}\0`);
  expect((await git(sender, 'status', '--porcelain', '-z')).stdout).toBe(` M ${name}\0`);
}, 60_000); // real Git autocrlf commit and checkout, then prepare, receive and apply
