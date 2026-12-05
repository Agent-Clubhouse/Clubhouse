/** Real disposable Git consumer: ignored bytes are absent from both represented inventories. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureLegacyIgnoredSource } from './legacy-ignored-source';
import { generateLegacyNonignoredPatch, generateDeletePatch } from './delete-patch-generator';
import { prepareLegacyPlainPatch } from './legacy-plain-patch';
const execute = promisify(execFile), nativeIt = it.skipIf(process.platform === 'win32');
let temporary: string, root: string, base: string;
async function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await execute('git', ['-c', `core.hooksPath=${path.join(temporary, 'empty-hooks')}`, '-c', 'core.autocrlf=false', ...args], { cwd, env })).stdout.trim();
}
beforeEach(async () => {
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'nonignored-plain-proof-'))); root = path.join(temporary, 'source');
  await fs.mkdir(root); await fs.mkdir(path.join(temporary, 'home')); await fs.mkdir(path.join(temporary, 'empty-hooks')); await fs.mkdir(path.join(temporary, 'xdg/git'), { recursive: true });
  vi.stubEnv('HOME', path.join(temporary, 'home')); vi.stubEnv('XDG_CONFIG_HOME', path.join(temporary, 'xdg'));
  await git(root, 'init', '--template=', '-b', 'main'); await fs.writeFile(path.join(root, 'tracked'), 'base\n'); await fs.writeFile(path.join(root, 'deleted'), 'deleted working file\n');
  await fs.writeFile(path.join(root, '.gitignore'), '.env\nignored.bin\nnode_modules/\n'); await git(root, 'add', '.'); await git(root, 'commit', '-m', 'base'); base = await git(root, 'rev-parse', 'HEAD');
});
afterEach(async () => { vi.unstubAllEnvs(); await removeTestTempDir(temporary); });
async function inventory(directory: string, excluded: (name: string) => boolean, relative = ''): Promise<unknown[]> {
  const result: unknown[] = [];
  for (const name of (await fs.readdir(path.join(directory, relative))).sort()) {
    if (!relative && name === '.git') continue; const key = relative ? `${relative}/${name}` : name; if (excluded(key)) continue;
    const file = path.join(directory, key), stat = await fs.lstat(file);
    if (stat.isDirectory()) result.push(...await inventory(directory, excluded, key)); else result.push([key, stat.mode & 0o111, (await fs.readFile(file)).toString('base64')]);
  }
  return result;
}
nativeIt.each([false, true])('ordinary Git reconstructs every nonignored file without consuming ignored working/history bytes (former tracked=%s)', async formerTracked => {
  if (formerTracked) {
    await fs.writeFile(path.join(root, 'ignored.bin'), Buffer.alloc(9 * 1024 ** 2, 17)); await git(root, 'add', '-f', 'ignored.bin'); await git(root, 'commit', '-m', 'old ignored contents');
    base = await git(root, 'rev-parse', 'HEAD'); await git(root, 'rm', '--cached', '--', 'ignored.bin');
  } else await fs.writeFile(path.join(root, 'ignored.bin'), Buffer.alloc(9 * 1024 ** 2, 17));
  await fs.writeFile(path.join(root, '.env'), 'PRIVATE_IGNORED_CONTENT'); await fs.mkdir(path.join(root, 'node_modules')); await fs.writeFile(path.join(root, 'node_modules/bulky'), Buffer.alloc(9 * 1024 ** 2));
  await fs.writeFile(path.join(root, 'tracked'), 'staged\n'); await git(root, 'add', 'tracked'); await fs.writeFile(path.join(root, 'tracked'), 'working\n');
  await fs.unlink(path.join(root, 'deleted')); await fs.writeFile(path.join(root, 'binary'), Buffer.from([0, 255, 128])); await fs.writeFile(path.join(root, 'script'), 'executable\n', { mode: 0o755 });
  const index = await fs.readFile(path.join(root, '.git/index')), ignored = await captureLegacyIgnoredSource(root, () => {});
  const generated = await generateLegacyNonignoredPatch(root, () => {}, base, ignored); generated.assertCurrentSync();
  expect(ignored.summary).toMatchObject({ files: 2, folders: 1, namedFiles: ['.env'] });
  expect(generated.plainPatch.bytes.toString()).not.toContain('ignored.bin'); expect(generated.plainPatch.bytes.toString()).not.toContain('PRIVATE_IGNORED_CONTENT');
  const chosen = path.join(temporary, 'chosen.patch'), prepared = await prepareLegacyPlainPatch(root, base, () => {}, [], ignored), saved = await prepared.save(chosen);
  saved.assertBeforeEffectSync(); expect(await fs.readFile(chosen)).toEqual(generated.plainPatch.bytes);
  const restored = path.join(temporary, 'restored'); await git(temporary, 'clone', '--no-hardlinks', '--no-checkout', root, restored); await git(restored, 'checkout', '--detach', base); await git(restored, 'apply', '--binary', chosen);
  expect(await inventory(restored, ignored.excludes)).toEqual(await inventory(root, ignored.excludes)); expect(await fs.readFile(path.join(root, '.git/index'))).toEqual(index);
});
nativeIt('refuses .gitignore drift after preparation and keeps the paired-output default unchanged', async () => {
  await fs.writeFile(path.join(root, 'tracked'), 'working\n');
  const paired = await generateDeletePatch(root, () => {}, base), defaultHeader = Buffer.from(`# Clubhouse patch: apply to ${base}\n# Scope: net raw working bytes; exact commits and staged state require the companion JSON.\n`);
  expect(paired.plainPatch.bytes.subarray(0, defaultHeader.length)).toEqual(defaultHeader);
  const ignored = await captureLegacyIgnoredSource(root, () => {}), generated = await generateLegacyNonignoredPatch(root, () => {}, base, ignored);
  await fs.writeFile(path.join(root, '.gitignore'), 'new-ignore\n'); expect(generated.assertCurrentSync).toThrow();
});
nativeIt('refuses an empty nonignored export even when ignored working files exist', async () => {
  await fs.writeFile(path.join(root, '.env'), 'PRIVATE_IGNORED_CONTENT'); const ignored = await captureLegacyIgnoredSource(root, () => {});
  await expect(generateLegacyNonignoredPatch(root, () => {}, base, ignored)).rejects.toThrow('patch_no_net_working_patch');
});
