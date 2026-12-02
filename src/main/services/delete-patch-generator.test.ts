/** Disposable real Git producer/consumer fixtures only; never calls a delete or user Save. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateDeletePatch, type DeletePatchPackage } from './delete-patch-generator';
import { parseDeletePatchPackage } from './delete-patch-package';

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
nativeIt('round trips original commit identities, distinct staged/working bytes, binary untracked and ignored files without touching the source index', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'second commit\n'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'second');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'staged bytes\n'); await git(source, 'add', 'tracked.txt');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'working bytes\n');
  const binary = Buffer.from([0, 255, 128, 1, 0, 13, 10]);
  await fs.writeFile(path.join(source, 'untracked.bin'), binary); await fs.writeFile(path.join(source, 'ignored.bin'), binary);
  const beforeIndex = await fs.readFile(path.join(source, '.git', 'index')), beforeStatus = await git(source, 'status', '--porcelain', '-z');
  const generated = await generateDeletePatch(source, () => {}, base);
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
nativeIt('preserves staged deletes, renames and executable working mode', async () => {
  await git(source, 'mv', 'tracked.txt', 'renamed file.txt');
  await fs.writeFile(path.join(source, 'script.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { destination } = await restore((await generateDeletePatch(source, () => {}, base)).bytes);
  expect(await git(destination, 'ls-files', '--stage', '-z')).toEqual(await git(source, 'ls-files', '--stage', '-z'));
  expect(await fs.readFile(path.join(destination, 'renamed file.txt'), 'utf8')).toBe('base\n');
  expect((await fs.stat(path.join(destination, 'script.sh'))).mode & 0o111).toBeTruthy();
});
nativeIt.each(['working', 'index', 'commit', 'root'] as const)('refuses original %s drift after generation', async kind => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft before review');
  const generated = await generateDeletePatch(source, () => {}, base);
  if (kind === 'working') await fs.writeFile(path.join(source, 'tracked.txt'), 'newer');
  if (kind === 'index') { await fs.writeFile(path.join(source, 'tracked.txt'), 'newer'); await git(source, 'add', 'tracked.txt'); await fs.writeFile(path.join(source, 'tracked.txt'), 'base\n'); }
  if (kind === 'commit') await git(source, 'commit', '--allow-empty', '-m', 'new commit');
  if (kind === 'root') { await fs.rename(source, source + '.retained'); await fs.cp(source + '.retained', source, { recursive: true }); }
  await expect(generated.assertCurrent()).rejects.toThrow('patch_source_changed');
});
nativeIt.each(['symlink', 'nested', 'intent-to-add', 'skip-worktree', 'empty-directory'] as const)('refuses unsupported %s without a placeholder package', async kind => {
  if (kind === 'empty-directory') await fs.mkdir(path.join(source, 'empty'));
  if (kind === 'symlink') await fs.symlink('tracked.txt', path.join(source, 'link'));
  if (kind === 'nested') { await fs.mkdir(path.join(source, 'nested')); await git(source, 'init', '--template=', 'nested'); }
  if (kind === 'intent-to-add') { await fs.writeFile(path.join(source, 'new.txt'), 'new'); await git(source, 'add', '-N', 'new.txt'); }
  if (kind === 'skip-worktree') await git(source, 'update-index', '--skip-worktree', 'tracked.txt');
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow(/patch_.*unsupported/);
});

nativeIt.each(['working', 'index', 'commit', 'root'] as const)('refuses %s drift inside the final awaited directory sample', async kind => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const canonical = await fs.realpath(source); let rootSamples = 0;
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft before review');
  vi.mocked(fs.readdir).mockImplementation(async (directory, options) => {
    const names = await actual.readdir(directory, options);
    if (String(directory) === canonical && ++rootSamples === 4) {
      if (kind === 'working') await fs.writeFile(path.join(source, 'tracked.txt'), 'late edit');
      if (kind === 'index') await git(source, 'update-index', '--assume-unchanged', 'tracked.txt');
      if (kind === 'commit') await git(source, 'commit', '--allow-empty', '-m', 'late commit');
      if (kind === 'root') { await fs.rename(source, source + '.retained'); await fs.cp(source + '.retained', source, { recursive: true }); }
    }
    return names;
  });
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow('patch_source_changed');
  expect(rootSamples).toBe(4);
});
nativeIt('offers a non-yielding final metadata guard without changing source bytes or index', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft before review');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const generated = await generateDeletePatch(source, () => {}, base);
  expect(() => generated.assertCurrentSync()).not.toThrow();
  await fs.writeFile(path.join(source, 'tracked.txt'), 'newer draft');
  expect(() => generated.assertCurrentSync()).toThrow('patch_source_changed');
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});

nativeIt('refuses an unchanged checkout at the reviewed base without producing a placeholder', async () => {
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow('patch_no_changes_to_preserve');
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});
nativeIt('preserves clean commits beyond the immutable reviewed base', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'committed work');
  await git(source, 'add', 'tracked.txt'); await git(source, 'commit', '-m', 'reviewed worktree commit');
  const generated = await generateDeletePatch(source, () => {}, base);
  const { destination, archive } = await restore(generated.bytes);
  expect(archive.base).toBe(base);
  expect(await git(destination, 'rev-parse', 'HEAD')).toEqual(await git(source, 'rev-parse', 'HEAD'));
  expect(await fs.readFile(path.join(destination, 'tracked.txt'), 'utf8')).toBe('committed work');
});
nativeIt('refuses missing reviewed base instead of guessing a branch', async () => {
  await expect(generateDeletePatch(source, () => {}, undefined as never)).rejects.toThrow('patch_reviewed_base_required');
});
nativeIt('bounds expanded historical objects even when the large file is absent from the working inventory', async () => {
  await fs.writeFile(path.join(source, 'historical.bin'), Buffer.alloc(8 * 1024 ** 2 + 1, 0));
  await git(source, 'add', 'historical.bin'); await git(source, 'commit', '-m', 'oversized history');
  await fs.unlink(path.join(source, 'historical.bin')); await git(source, 'add', '-u'); await git(source, 'commit', '-m', 'remove historical file');
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow('patch_expanded_history_exceeded');
});

nativeIt('bounds a staged-only blob that was removed from the physical working tree', async () => {
  await fs.writeFile(path.join(source, 'staged.bin'), Buffer.alloc(8 * 1024 ** 2 + 1, 0));
  await git(source, 'add', 'staged.bin'); await fs.unlink(path.join(source, 'staged.bin'));
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow('patch_expanded_history_exceeded');
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});

nativeIt('validates canonical package identities, paths, bytes, index entries and bundle integrity before recovery', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'draft to retain');
  const generated = await generateDeletePatch(source, () => {}, base);
  const parsed = parseDeletePatchPackage(generated.bytes);
  expect(parsed.head).toBe(generated.roundTrip.head);
  const alterations: Array<(value: DeletePatchPackage) => void> = [
    value => { value.version = 2 as never; },
    value => { value.files[0].path = '../outside'; },
    value => { value.files.push({ ...value.files[0] }); },
    value => { value.files[0].content = 'broken base64'; },
    value => { value.files[0].sha256 = '0'.repeat(64); },
    value => { value.indexEntries += value.indexEntries; },
    value => { value.bundle = Buffer.from('truncated').toString('base64'); },
    value => { value.head = '0'.repeat(40); },
  ];
  for (const alter of alterations) {
    const candidate = structuredClone(parsed); alter(candidate);
    expect(() => parseDeletePatchPackage(Buffer.from(JSON.stringify(candidate)))).toThrow('patch_package_invalid');
  }
  for (const invalid of ['null', '[]', '1', 'true', '"text"', '{', generated.bytes.toString() + ' ']) expect(() => parseDeletePatchPackage(Buffer.from(invalid))).toThrow('patch_package_invalid');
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
      if (failure === 'write-failure' && String(file).endsWith('index.patch')) throw new Error('injected disposable replay write failure');
      if (failure === 'changed-replay-bytes' && String(file).endsWith('recovered/tracked.txt')) return actual.writeFile(file, 'different recovery bytes', options);
    }
    return actual.writeFile(file, data, options);
  });
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow(failure === 'write-failure' ? 'injected disposable replay write failure' : 'patch_round_trip_mismatch');
  expect(scratch).toHaveLength(1);
  await expect(fs.access(scratch[0])).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
  expect(await fs.readFile(path.join(source, 'tracked.txt'), 'utf8')).toBe('working draft');
});

nativeIt('round trips a registered linked helper worktree without modifying either original index', async () => {
  const helper = path.join(fixture, 'helper'); await git(source, 'worktree', 'add', '--detach', helper, 'HEAD');
  await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper staged'); await git(helper, 'add', 'tracked.txt');
  await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper working');
  const helperIndex = (await git(helper, 'rev-parse', '--git-path', 'index')).toString().trim();
  const parentIndex = await fs.readFile(path.join(source, '.git', 'index')), before = await fs.readFile(helperIndex);
  const generated = await generateDeletePatch(helper, () => {}, base);
  const { destination } = await restore(generated.bytes);
  expect(await git(destination, 'show', ':tracked.txt')).toEqual(Buffer.from('helper staged'));
  expect(await fs.readFile(path.join(destination, 'tracked.txt'), 'utf8')).toBe('helper working');
  expect(await fs.readFile(helperIndex)).toEqual(before);
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(parentIndex);
});
nativeIt('round trips binary index bytes separately from working bytes and an indexed-only missing working file', async () => {
  const staged = Buffer.from([0, 255, 128, 13, 10]), working = Buffer.from([255, 0, 10, 0]);
  await fs.writeFile(path.join(source, 'binary.bin'), staged); await fs.writeFile(path.join(source, 'index-only.txt'), 'only in index');
  await git(source, 'add', 'binary.bin', 'index-only.txt');
  await fs.writeFile(path.join(source, 'binary.bin'), working); await fs.unlink(path.join(source, 'index-only.txt'));
  const generated = await generateDeletePatch(source, () => {}, base);
  const { destination } = await restore(generated.bytes);
  expect(await git(destination, 'show', ':binary.bin')).toEqual(staged);
  expect(await fs.readFile(path.join(destination, 'binary.bin'))).toEqual(working);
  expect(await git(destination, 'show', ':index-only.txt')).toEqual(Buffer.from('only in index'));
  await expect(fs.access(path.join(destination, 'index-only.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});
nativeIt('preserves raw working bytes without invoking repository clean or smudge filters', async () => {
  await fs.writeFile(path.join(source, '.gitattributes'), 'tracked.txt filter=fixture\n');
  await git(source, 'config', 'filter.fixture.clean', 'false'); await git(source, 'config', 'filter.fixture.smudge', 'false');
  await git(source, 'config', 'filter.fixture.required', 'true');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'raw working bytes\r\n');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const generated = await generateDeletePatch(source, () => {}, base);
  const { destination } = await restore(generated.bytes);
  expect(await fs.readFile(path.join(destination, 'tracked.txt'))).toEqual(Buffer.from('raw working bytes\r\n'));
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});

nativeIt('ordinary Git consumes the plain patch from the recorded base; only JSON recovers commit and index separation', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'committed work\n'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'worktree commit');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'staged work\n'); await git(source, 'add', 'tracked.txt');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'working work\n');
  const binary = Buffer.from([0, 255, 128, 0, 10]); await fs.writeFile(path.join(source, 'untracked.bin'), binary); await fs.writeFile(path.join(source, 'ignored.bin'), binary);
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const generated = await generateDeletePatch(source, () => {}, base);
  expect(generated.plainPatch.scope).toBe('base-to-working');
  const archive = parseDeletePatchPackage(generated.bytes), plain = path.join(fixture, 'plain-consumer'); await fs.mkdir(plain);
  await git(plain, 'init', '--template=');
  const bundle = path.join(fixture, 'plain-history.bundle'); await fs.writeFile(bundle, Buffer.from(archive.bundle, 'base64'));
  await git(plain, 'bundle', 'unbundle', bundle); await git(plain, 'checkout', '--detach', base);
  const patch = path.join(fixture, 'ordinary.patch'); await fs.writeFile(patch, generated.plainPatch.bytes);
  await git(plain, 'apply', '--check', patch); await git(plain, 'apply', patch);
  expect(await fs.readFile(path.join(plain, 'tracked.txt'), 'utf8')).toBe('working work\n');
  expect(await fs.readFile(path.join(plain, 'untracked.bin'))).toEqual(binary); expect(await fs.readFile(path.join(plain, 'ignored.bin'))).toEqual(binary);
  expect(await git(plain, 'show', ':tracked.txt')).toEqual(Buffer.from('base\n'));
  const exact = await restore(generated.bytes);
  expect(await git(exact.destination, 'show', ':tracked.txt')).toEqual(Buffer.from('staged work\n'));
  expect(await git(exact.destination, 'rev-parse', 'HEAD')).toEqual(await git(source, 'rev-parse', 'HEAD'));
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});
nativeIt('refuses empty net working output even when the index alone would need exact JSON recovery', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'staged work'); await git(source, 'add', 'tracked.txt');
  await fs.writeFile(path.join(source, 'tracked.txt'), 'base\n');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow('patch_no_net_working_patch');
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});
nativeIt('withholds both outputs if ordinary Git cannot consume the plain patch', async () => {
  await fs.writeFile(path.join(source, 'tracked.txt'), 'working work');
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.spyOn(fs, 'writeFile').mockImplementation((file, data, options) => actual.writeFile(file, String(file).endsWith('working.patch') ? 'injected invalid patch' : data, options));
  await expect(generateDeletePatch(source, () => {}, base)).rejects.toThrow();
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
});

it.runIf(process.platform === 'win32')('refuses unsupported Windows private replay before reading or changing a source', async () => {
  await expect(generateDeletePatch('unread-source', () => {}, 'a'.repeat(40))).rejects.toThrow('patch_private_replay_unsupported_on_this_platform');
});
