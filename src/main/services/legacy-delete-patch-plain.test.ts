/** Independent ordinary-Git consumer in disposable repositories; no lifecycle/delete ports. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateDeletePatch } from './delete-patch-generator';
const temp = vi.hoisted(() => ({ root: '' }));
vi.mock('node:os', async original => { const actual = await original<typeof import('node:os')>(); return { ...actual, tmpdir: () => temp.root ? path.join(temp.root, 'scratch') : actual.tmpdir() }; });
const exec = promisify(execFile), nativeIt = it.skipIf(process.platform === 'win32');
let source: string, restored: string, base: string;
async function git(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|DYLD_|LD_)/i.test(key)));
  Object.assign(env, { GIT_CONFIG_GLOBAL: path.join(temp.root, 'empty-config'), GIT_CONFIG_SYSTEM: path.join(temp.root, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await exec('git', ['-c', `core.hooksPath=${path.join(temp.root, 'empty-hooks')}`, '-c', 'core.autocrlf=false', ...args], { cwd: root, env, encoding: 'buffer' })).stdout;
}
beforeEach(async () => {
  if (process.platform === 'win32') return;
  temp.root = ''; temp.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-plain-replay-')));
  source = path.join(temp.root, 'source'); restored = path.join(temp.root, 'restored');
  await fs.mkdir(path.join(temp.root, 'scratch')); await fs.mkdir(path.join(temp.root, 'empty-hooks')); await fs.writeFile(path.join(temp.root, 'empty-config'), '');
  await fs.mkdir(source); await git(source, 'init', '--template=', '-b', 'main');
  await fs.writeFile(path.join(source, 'tracked'), 'base\n'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'base');
  base = (await git(source, 'rev-parse', 'HEAD')).toString().trim();
});
afterEach(async () => { if (temp.root) { const root = temp.root; temp.root = ''; await fs.rm(root, { recursive: true, force: true }); } });
async function consume() {
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const generated = await generateDeletePatch(source, () => {}, base);
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
  const chosen = path.join(temp.root, 'chosen.patch'); await fs.writeFile(chosen, generated.plainPatch.bytes);
  await git(temp.root, 'clone', '--no-hardlinks', '--no-checkout', source, restored);
  await git(restored, 'checkout', '--detach', base); await git(restored, 'apply', '--binary', chosen);
  return generated;
}
nativeIt('ordinary Git consumes the nonempty plain patch for binary/untracked/mode working changes without changing the original index', async () => {
  await fs.writeFile(path.join(source, 'tracked'), 'working\n'); await fs.writeFile(path.join(source, 'binary'), Buffer.from([0, 255, 128, 13, 10]));
  await fs.writeFile(path.join(source, 'script'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  expect((await consume()).plainPatch.bytes.length).toBeGreaterThan(0);
  for (const name of ['tracked', 'binary', 'script']) expect(await fs.readFile(path.join(restored, name))).toEqual(await fs.readFile(path.join(source, name)));
  expect((await fs.stat(path.join(restored, 'script'))).mode & 0o111).toBe((await fs.stat(path.join(source, 'script'))).mode & 0o111);
});
nativeIt('a net plain patch cannot restore the distinct original staged bytes or original commit identity', async () => {
  await fs.writeFile(path.join(source, 'committed'), 'committed\n'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'later commit');
  await fs.writeFile(path.join(source, 'tracked'), 'staged\n'); await git(source, 'add', 'tracked'); await fs.writeFile(path.join(source, 'tracked'), 'working\n');
  await consume();
  expect.soft(await git(restored, 'show', ':tracked')).toEqual(await git(source, 'show', ':tracked'));
  expect.soft(await git(restored, 'rev-parse', 'HEAD')).toEqual(await git(source, 'rev-parse', 'HEAD'));
  expect(await fs.readFile(path.join(restored, 'tracked'))).toEqual(Buffer.from('working\n'));
});
