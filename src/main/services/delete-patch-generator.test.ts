/** Disposable real Git producer/consumer fixtures only; never calls a delete or user Save. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateLegacyNonignoredPatch } from './delete-patch-generator';
import { captureLegacyIgnoredSource } from './legacy-ignored-source';

vi.mock('node:fs/promises', async original => { const actual = await original<typeof import('node:fs/promises')>(); return { ...actual, readdir: vi.fn(actual.readdir) }; });
const exec = promisify(execFile);
const nativeIt = it.skipIf(process.platform === 'win32');
let fixture: string, source: string, base: string;
async function git(root: string, ...args: string[]) {
  const env = { ...process.env }; for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  Object.assign(env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await exec('git', ['-c', 'core.hooksPath=' + os.devNull, '-c', 'core.autocrlf=false', ...args], { cwd: root, env, encoding: 'buffer' })).stdout;
}
beforeEach(async () => {
  if (process.platform === 'win32') { fixture = ''; source = ''; base = 'a'.repeat(40); return; }
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'delete-patch-git-')); source = path.join(fixture, 'source'); await fs.mkdir(source);
  await git(source, 'init', '--template=', '-b', 'fixture');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'base\n'); await fs.writeFile(path.join(source, '.gitignore'), 'ignored.bin\n');
  await git(source, 'add', '.'); await git(source, 'commit', '-m', 'original commit');
  base = (await git(source, 'rev-parse', 'HEAD')).toString().trim();
});
afterEach(async () => { if (fixture) await fs.rm(fixture, { recursive: true, force: true }); });

const generate = async (root = source, reviewedBase = base) => generateLegacyNonignoredPatch(await fs.realpath(root), () => {}, reviewedBase, await captureLegacyIgnoredSource(await fs.realpath(root), () => {}));
/** What a person does with the file: check out the recorded base and apply the patch with ordinary Git. */
async function apply(patchBytes: Buffer, from = source) {
  const destination = path.join(fixture, 'restored'), patch = path.join(fixture, 'chosen.patch'); await fs.writeFile(patch, patchBytes);
  await git(fixture, 'clone', '--no-hardlinks', '--no-checkout', from, destination); await git(destination, 'checkout', '--detach', base);
  await git(destination, 'apply', '--binary', patch); return destination;
}
nativeIt.each(['working', 'index', 'commit', 'root'] as const)('refuses original %s drift after generation', async kind => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft before review');
  const generated = await generate();
  if (kind === 'working') await fs.writeFile(path.join(source, 'tracked.txt'), 'newer');
  if (kind === 'index') { await fs.writeFile(path.join(source, 'tracked.txt'), 'newer'); await git(source, 'add', 'tracked.txt'); await fs.writeFile(path.join(source, 'tracked.txt'), 'base\n'); }
  if (kind === 'commit') await git(source, 'commit', '--allow-empty', '-m', 'new commit');
  if (kind === 'root') { await fs.rename(source, source + '.retained'); await fs.cp(source + '.retained', source, { recursive: true }); }
  expect(() => generated.assertCurrentSync()).toThrow();
});
nativeIt.each(['symlink', 'nested', 'intent-to-add', 'skip-worktree', 'empty-directory'] as const)('refuses unsupported %s without a partial patch', async kind => {
  if (kind === 'empty-directory') await fs.mkdir(path.join(source, 'empty'));
  if (kind === 'symlink') await fs.symlink('tracked.txt', path.join(source, 'link'));
  if (kind === 'nested') { await fs.mkdir(path.join(source, 'nested')); await git(source, 'init', '--template=', 'nested'); }
  if (kind === 'intent-to-add') { await fs.writeFile(path.join(source, 'new.txt'), 'new'); await git(source, 'add', '-N', 'new.txt'); }
  if (kind === 'skip-worktree') await git(source, 'update-index', '--skip-worktree', 'tracked.txt');
  await expect(generate()).rejects.toThrow(/patch_.*unsupported/);
});

nativeIt.each(['working', 'index', 'commit', 'root'] as const)('refuses %s drift inside the final awaited directory sample', async kind => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const canonical = await fs.realpath(source); let rootSamples = 0;
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft before review');
  vi.mocked(fs.readdir).mockImplementation(async (directory, options) => {
    const names = await actual.readdir(directory, options);
    if (String(directory) === canonical && ++rootSamples === 2) {
      if (kind === 'working') await fs.writeFile(path.join(source, 'tracked.txt'), 'late edit');
      if (kind === 'index') await git(source, 'update-index', '--assume-unchanged', 'tracked.txt');
      if (kind === 'commit') await git(source, 'commit', '--allow-empty', '-m', 'late commit');
      if (kind === 'root') { await fs.rename(source, source + '.retained'); await fs.cp(source + '.retained', source, { recursive: true }); }
    }
    return names;
  });
  await expect(generate()).rejects.toThrow();
  expect(rootSamples).toBeGreaterThanOrEqual(2);
});
nativeIt('offers a non-yielding final metadata guard without changing source bytes or index', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft before review');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const generated = await generate();
  expect(() => generated.assertCurrentSync()).not.toThrow();
  await fs.writeFile(path.join(source, 'tracked.txt'), 'newer draft');
  expect(() => generated.assertCurrentSync()).toThrow('patch_source_changed');
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});

nativeIt.each(['', 'main', 'b'.repeat(40)])('refuses the reviewed base "%s" instead of guessing one', async reviewedBase => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft');
  await expect(generate(source, reviewedBase)).rejects.toThrow(/^patch_reviewed_base_/);
});
nativeIt('keeps renames, deletes, binary bytes, executable files and commits beyond the base, and leaves the index alone', async () => {
  await fs.writeFile(path.join(source, 'committed.txt'), 'committed work'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'later commit');
  await git(source, 'mv', 'tracked.txt', 'renamed file.txt');
  const binary = Buffer.from([0, 255, 128, 13, 10]); await fs.writeFile(path.join(source, 'untracked.bin'), binary);
  await fs.writeFile(path.join(source, 'script.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const destination = await apply((await generate()).plainPatch.bytes);
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
  expect((await fs.readdir(destination)).sort()).toEqual((await fs.readdir(source)).sort());
  expect(await fs.readFile(path.join(destination, 'renamed file.txt'), 'utf8')).toBe('base\n');
  expect(await fs.readFile(path.join(destination, 'committed.txt'), 'utf8')).toBe('committed work');
  expect(await fs.readFile(path.join(destination, 'untracked.bin'))).toEqual(binary);
  expect((await fs.stat(path.join(destination, 'script.sh'))).mode & 0o111).toBeTruthy();
});
nativeIt.each(['write-failure', 'changed-replay-bytes'] as const)('refuses %s in the independent disposable replay and cleans only its scratch tree', async failure => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'staged work'); await git(source, 'add', 'tracked.txt');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'working draft');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const scratch: string[] = [];
  vi.spyOn(fs, 'mkdtemp').mockImplementation(async (...args) => {
    const result = await actual.mkdtemp(...args); if (String(result).includes('clubhouse-patch-proof-')) scratch.push(String(result)); return result;
  });
  vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
    if (String(file).includes('clubhouse-patch-proof-')) {
      if (failure === 'write-failure' && String(file).endsWith('working.patch')) throw new Error('injected disposable replay write failure');
      if (failure === 'changed-replay-bytes' && String(file).endsWith('recovered/tracked.txt')) return actual.writeFile(file, 'different recovery bytes', options);
    }
    return actual.writeFile(file, data, options);
  });
  await expect(generate()).rejects.toThrow(failure === 'write-failure' ? 'injected disposable replay write failure' : undefined);
  expect(scratch).toHaveLength(1);
  await expect(fs.access(scratch[0])).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
  expect(await fs.readFile(path.join(source, 'tracked.txt'), 'utf8')).toBe('working draft');
});

nativeIt('exports a registered linked helper worktree without modifying either original index', async () => {
  const helper = path.join(fixture, 'helper'); await git(source, 'worktree', 'add', '--detach', helper, 'HEAD');
  await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper staged'); await git(helper, 'add', 'tracked.txt');
  await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper working');
  const helperIndex = (await git(helper, 'rev-parse', '--git-path', 'index')).toString().trim();
  const parentIndex = await fs.readFile(path.join(source, '.git', 'index')), before = await fs.readFile(helperIndex);
  const destination = await apply((await generate(helper)).plainPatch.bytes);
  expect(await fs.readFile(path.join(destination, 'tracked.txt'), 'utf8')).toBe('helper working');
  expect(await fs.readFile(helperIndex)).toEqual(before);
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(parentIndex);
});
nativeIt('preserves raw working bytes without invoking repository clean or smudge filters', async () => {
  await fs.writeFile(path.join(source, '.gitattributes'), 'tracked.txt filter=fixture\n');
  await git(source, 'config', 'filter.fixture.clean', 'false'); await git(source, 'config', 'filter.fixture.smudge', 'false');
  await git(source, 'config', 'filter.fixture.required', 'true');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'raw working bytes\r\n');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const destination = await apply((await generate()).plainPatch.bytes);
  expect(await fs.readFile(path.join(destination, 'tracked.txt'))).toEqual(Buffer.from('raw working bytes\r\n'));
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});

nativeIt('withholds the patch if ordinary Git cannot consume the plain patch', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'working work');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.spyOn(fs, 'writeFile').mockImplementation((file, data, options) => actual.writeFile(file, String(file).endsWith('working.patch') ? 'injected invalid patch' : data, options));
  await expect(generate()).rejects.toThrow();
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});

it.runIf(process.platform === 'win32')('refuses unsupported Windows private replay before reading or changing a source', async () => {
  await expect(generateLegacyNonignoredPatch('unread-source', () => {}, 'a'.repeat(40), undefined as never)).rejects.toThrow('patch_reviewed_base_required');
});
