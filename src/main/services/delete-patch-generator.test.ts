/** Disposable real Git producer/consumer fixtures only; never calls a delete or user Save. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateDeletePatch, type DeletePatchPackage } from './delete-patch-generator';

const exec = promisify(execFile);
let fixture: string, source: string;
async function git(root: string, ...args: string[]) {
  const env = { ...process.env }; for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  Object.assign(env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await exec('git', ['-c', 'core.hooksPath=' + os.devNull, '-c', 'core.autocrlf=false', ...args], { cwd: root, env, encoding: 'buffer' })).stdout;
}
beforeEach(async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'delete-patch-git-')); source = path.join(fixture, 'source'); await fs.mkdir(source);
  await git(source, 'init', '--template=', '-b', 'fixture');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'base\n'); await fs.writeFile(path.join(source, '.gitignore'), 'ignored.bin\n');
  await git(source, 'add', '.'); await git(source, 'commit', '-m', 'original commit');
});
afterEach(async () => { await fs.rm(fixture, { recursive: true, force: true }); });

/** Consumer contract: recover exact original commits/index, then working bytes WITHOUT restaging them. */
async function restore(bytes: Buffer) {
  const archive = JSON.parse(bytes.toString('utf8')) as DeletePatchPackage;
  const destination = path.join(fixture, 'restored'); await fs.mkdir(destination);
  await git(destination, 'init', '--template=');
  const bundle = path.join(fixture, 'history.bundle'); await fs.writeFile(bundle, Buffer.from(archive.bundle, 'base64'));
  await git(destination, 'bundle', 'unbundle', bundle);
  await git(destination, 'update-ref', 'HEAD', archive.head);
  await git(destination, 'read-tree', 'HEAD');
  if (archive.indexPatch) {
    const index = path.join(fixture, 'index.patch'); await fs.writeFile(index, Buffer.from(archive.indexPatch, 'base64'));
    await git(destination, 'apply', '--cached', '--binary', '--whitespace=nowarn', index);
  }
  for (const file of archive.files) {
    const target = path.join(destination, file.path); await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.from(file.content, 'base64'), { mode: file.mode === '100755' ? 0o755 : 0o644 });
  }
  return { archive, destination };
}
it('round trips original commit identities, distinct staged/working bytes, binary untracked and ignored files without touching the source index', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'second commit\n'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'second');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'staged bytes\n'); await git(source, 'add', 'tracked.txt');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'working bytes\n');
  const binary = Buffer.from([0, 255, 128, 1, 0, 13, 10]);
  await fs.writeFile(path.join(source, 'untracked.bin'), binary); await fs.writeFile(path.join(source, 'ignored.bin'), binary);
  const beforeIndex = await fs.readFile(path.join(source, '.git', 'index')), beforeStatus = await git(source, 'status', '--porcelain', '-z');
  const generated = await generateDeletePatch(source, () => {});
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(beforeIndex);
  expect(await git(source, 'status', '--porcelain', '-z')).toEqual(beforeStatus);
  const { destination, archive } = await restore(generated.bytes);
  expect(await git(destination, 'rev-list', 'HEAD')).toEqual(await git(source, 'rev-list', 'HEAD'));
  expect(await git(destination, 'ls-files', '--stage', '-z')).toEqual(await git(source, 'ls-files', '--stage', '-z'));
  expect(await git(destination, 'show', ':tracked.txt')).toEqual(Buffer.from('staged bytes\n'));
  expect(await fs.readFile(path.join(destination, 'tracked.txt'))).toEqual(Buffer.from('working bytes\n'));
  expect(await fs.readFile(path.join(destination, 'untracked.bin'))).toEqual(binary);
  expect(await fs.readFile(path.join(destination, 'ignored.bin'))).toEqual(binary);
  expect(archive.sourceVersion).toBe(generated.version);
  expect(await git(destination, 'status', '--porcelain', '-z')).toEqual(beforeStatus);
});
it('preserves staged deletes, renames and executable working mode', async () => {
  await git(source, 'mv', 'tracked.txt', 'renamed file.txt');
  await fs.writeFile(path.join(source, 'script.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { destination } = await restore((await generateDeletePatch(source, () => {})).bytes);
  expect(await git(destination, 'ls-files', '--stage', '-z')).toEqual(await git(source, 'ls-files', '--stage', '-z'));
  expect(await fs.readFile(path.join(destination, 'renamed file.txt'), 'utf8')).toBe('base\n');
  expect((await fs.stat(path.join(destination, 'script.sh'))).mode & 0o111).toBeTruthy();
});
it.each(['working', 'index', 'commit', 'root'] as const)('refuses original %s drift after generation', async kind => {
  const generated = await generateDeletePatch(source, () => {});
  if (kind === 'working') await fs.writeFile(path.join(source, 'tracked.txt'), 'newer');
  if (kind === 'index') { await fs.writeFile(path.join(source, 'tracked.txt'), 'newer'); await git(source, 'add', 'tracked.txt'); await fs.writeFile(path.join(source, 'tracked.txt'), 'base\n'); }
  if (kind === 'commit') await git(source, 'commit', '--allow-empty', '-m', 'new commit');
  if (kind === 'root') { await fs.rename(source, source + '.retained'); await fs.cp(source + '.retained', source, { recursive: true }); }
  await expect(generated.assertCurrent()).rejects.toThrow('patch_source_changed');
});
it.each(['symlink', 'nested', 'intent-to-add', 'skip-worktree'] as const)('refuses unsupported %s without a placeholder package', async kind => {
  if (kind === 'symlink') await fs.symlink('tracked.txt', path.join(source, 'link'));
  if (kind === 'nested') { await fs.mkdir(path.join(source, 'nested')); await git(source, 'init', '--template=', 'nested'); }
  if (kind === 'intent-to-add') { await fs.writeFile(path.join(source, 'new.txt'), 'new'); await git(source, 'add', '-N', 'new.txt'); }
  if (kind === 'skip-worktree') await git(source, 'update-index', '--skip-worktree', 'tracked.txt');
  await expect(generateDeletePatch(source, () => {})).rejects.toThrow(/patch_.*unsupported/);
});
