/** Independent ordinary-Git consumer in disposable repositories; no lifecycle/delete ports. */
import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateDeletePatch } from './delete-patch-generator';
import { prepareLegacyPlainPatch } from './legacy-plain-patch';
const temp = vi.hoisted(() => ({ root: '' }));
vi.mock('node:os', async original => { const actual = await original<typeof import('node:os')>(); return { ...actual, tmpdir: () => temp.root ? path.join(temp.root, 'scratch') : actual.tmpdir() }; });
vi.mock('./delete-patch-generator', async original => { const actual = await original<typeof import('./delete-patch-generator')>(); return { ...actual, generateDeletePatch: vi.fn(actual.generateDeletePatch) }; });
const exec = promisify(execFile), nativeIt = it.skipIf(process.platform === 'win32');
let source: string, restored: string, base: string;
async function git(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|DYLD_|LD_)/i.test(key)));
  Object.assign(env, { GIT_CONFIG_GLOBAL: path.join(temp.root, 'empty-config'), GIT_CONFIG_SYSTEM: path.join(temp.root, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await exec('git', ['-c', `core.hooksPath=${path.join(temp.root, 'empty-hooks')}`, '-c', 'core.autocrlf=false', ...args], { cwd: root, env, encoding: 'buffer' })).stdout;
}
beforeEach(async () => {
  vi.clearAllMocks();
  if (process.platform === 'win32') return;
  temp.root = ''; temp.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-plain-replay-')));
  source = path.join(temp.root, 'source'); restored = path.join(temp.root, 'restored');
  await fs.mkdir(path.join(temp.root, 'scratch')); await fs.mkdir(path.join(temp.root, 'empty-hooks')); await fs.writeFile(path.join(temp.root, 'empty-config'), '');
  await fs.mkdir(source); await git(source, 'init', '--template=', '-b', 'main');
  await fs.writeFile(path.join(source, 'tracked'), 'base\n'); await fs.writeFile(path.join(source, 'deleted'), 'remove this working file\n'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'base');
  base = (await git(source, 'rev-parse', 'HEAD')).toString().trim();
});
afterEach(async () => { if (temp.root) { const root = temp.root; temp.root = ''; await removeTestTempDir(root); } });
async function consume() {
  const index = await fs.readFile(path.join(source, '.git', 'index'));
  const generated = await generateDeletePatch(source, () => {}, base);
  expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(index);
  const chosen = path.join(temp.root, 'chosen.patch'); await fs.writeFile(chosen, generated.plainPatch.bytes);
  await git(temp.root, 'clone', '--no-hardlinks', '--no-checkout', source, restored);
  await git(restored, 'checkout', '--detach', base); await git(restored, 'apply', '--binary', chosen);
  return generated;
}
async function inventory(root: string, relative = ''): Promise<Array<{ path: string; mode: number; bytes: string }>> {
  const rows: Array<{ path: string; mode: number; bytes: string }> = [];
  for (const name of (await fs.readdir(path.join(root, relative))).sort()) {
    if (!relative && name === '.git') continue;
    const key = relative ? `${relative}/${name}` : name, file = path.join(root, key), stat = await fs.lstat(file);
    if (stat.isDirectory()) rows.push(...await inventory(root, key));
    else rows.push({ path: key, mode: stat.mode & 0o111, bytes: (await fs.readFile(file)).toString('base64') });
  }
  return rows;
}
nativeIt('ordinary Git consumes the nonempty plain patch for binary/untracked/mode working changes without changing the original index', async () => {
  await fs.writeFile(path.join(source, 'tracked'), 'working\n'); await fs.writeFile(path.join(source, 'binary'), Buffer.from([0, 255, 128, 13, 10]));
  await fs.writeFile(path.join(source, 'script'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await fs.unlink(path.join(source, 'deleted'));
  expect((await consume()).plainPatch.bytes.length).toBeGreaterThan(0);
  for (const name of ['tracked', 'binary', 'script']) expect(await fs.readFile(path.join(restored, name))).toEqual(await fs.readFile(path.join(source, name)));
  expect((await fs.stat(path.join(restored, 'script'))).mode & 0o111).toBe((await fs.stat(path.join(source, 'script'))).mode & 0o111);
  expect(await inventory(restored)).toEqual(await inventory(source));
});
nativeIt('a net plain patch cannot restore the distinct original staged bytes or original commit identity', async () => {
  await fs.writeFile(path.join(source, 'committed'), 'committed\n'); await git(source, 'add', '.'); await git(source, 'commit', '-m', 'later commit');
  await fs.writeFile(path.join(source, 'tracked'), 'staged\n'); await git(source, 'add', 'tracked'); await fs.writeFile(path.join(source, 'tracked'), 'working\n');
  await consume();
  // Original equality oracle failures remain in a7f370bca and the preserved red log.
  expect(await git(restored, 'show', ':tracked')).not.toEqual(await git(source, 'show', ':tracked'));
  expect(await git(restored, 'rev-parse', 'HEAD')).not.toEqual(await git(source, 'rev-parse', 'HEAD'));
  expect(await fs.readFile(path.join(restored, 'tracked'))).toEqual(Buffer.from('working\n'));
  const prepared = await prepareLegacyPlainPatch(source, base, () => {});
  expect(prepared.bytes).toBeGreaterThan(0);
  const chosen = path.join(temp.root, 'actual-chosen.patch'), saved = await prepared.save(chosen); saved.assertBeforeEffectSync();
  const actual = path.join(temp.root, 'actual-plain-consumer');
  await git(temp.root, 'clone', '--no-hardlinks', '--no-checkout', source, actual); await git(actual, 'checkout', '--detach', base); await git(actual, 'apply', '--binary', chosen);
  expect(await inventory(actual)).toEqual(await inventory(source));
});
nativeIt('saves staged and working content as one net plain patch without changing the original staged state', async () => {
  await fs.writeFile(path.join(source, 'tracked'), 'staged\n'); await git(source, 'add', 'tracked'); await fs.writeFile(path.join(source, 'tracked'), 'working\n');
  const before = await fs.readFile(path.join(source, '.git/index'));
  const chosen = path.join(temp.root, 'chosen.patch');
  const prepared = await prepareLegacyPlainPatch(source, base, () => {}), saved = await prepared.save(chosen); saved.assertBeforeEffectSync();
  expect(await fs.readFile(path.join(source, '.git/index'))).toEqual(before);
  await git(temp.root, 'clone', '--no-hardlinks', source, restored); await git(restored, 'apply', '--binary', chosen);
  expect(await fs.readFile(path.join(restored, 'tracked'), 'utf8')).toBe('working\n');
  expect(await git(restored, 'show', ':tracked')).toEqual(Buffer.from('base\n'));
});
nativeIt('saves and verifies only the chosen plain output before authorizing an inert effect', async () => {
  await fs.writeFile(path.join(source, 'tracked'), 'working\n'); let active = true;
  const prepared = await prepareLegacyPlainPatch(source, base, () => { if (!active) throw new Error('original authority retired'); });
  const chosen = path.join(temp.root, 'chosen.patch'), saved = await prepared.save(chosen);
  saved.assertBeforeEffectSync();
  const verified = await vi.mocked(generateDeletePatch).mock.results.at(-1)!.value;
  expect(await fs.readFile(chosen)).toEqual(verified.plainPatch.bytes);
  expect(await fs.readFile(chosen, 'utf8')).toContain('# Scope: working-file contents are preserved; commit history and staging are not preserved\n');
  expect(await fs.readFile(chosen, 'utf8')).not.toContain('companion JSON');
  await git(temp.root, 'clone', '--no-hardlinks', source, restored); await git(restored, 'apply', '--binary', chosen);
  expect(await fs.readFile(path.join(restored, 'tracked'), 'utf8')).toBe('working\n');
  active = false; expect(saved.assertBeforeEffectSync).toThrow('original authority retired');
  expect((await fs.stat(chosen)).size).toBe(prepared.bytes);
});
nativeIt('keeps the default paired-output header byte-identical and constructs the working-only header before its replay', async () => {
  await fs.writeFile(path.join(source, 'tracked'), 'working\n');
  const paired = await generateDeletePatch(source, () => {}, base), working = await generateDeletePatch(source, () => {}, base, 'working-only');
  const pairedHeader = Buffer.from(`# Clubhouse patch: apply to ${base}\n# Scope: net raw working bytes; exact commits and staged state require the companion JSON.\n`);
  const workingHeader = Buffer.from(`# Clubhouse patch: apply to ${base}\n# Scope: working-file contents are preserved; commit history and staging are not preserved\n`);
  expect(paired.plainPatch.bytes.subarray(0, pairedHeader.length)).toEqual(pairedHeader);
  expect(working.plainPatch.bytes.subarray(0, workingHeader.length)).toEqual(workingHeader);
  expect(paired.plainPatch.bytes).toEqual(Buffer.concat([pairedHeader, working.plainPatch.bytes.subarray(workingHeader.length)]));
  expect(working.roundTrip).toMatchObject({ head: paired.head, base });
});
nativeIt('refuses an empty net working patch even when staged-only state exists', async () => {
  await fs.writeFile(path.join(source, 'tracked'), 'staged\n'); await git(source, 'add', 'tracked'); await fs.writeFile(path.join(source, 'tracked'), 'base\n');
  const index = await fs.readFile(path.join(source, '.git/index'));
  await expect(prepareLegacyPlainPatch(source, base, () => {})).rejects.toThrow('patch_no_net_working_patch');
  expect(await fs.readFile(path.join(source, '.git/index'))).toEqual(index);
  await expect(fs.stat(path.join(temp.root, 'chosen.patch'))).rejects.toMatchObject({ code: 'ENOENT' });
});
nativeIt('refuses an unsupported symlink instead of omitting it from the chosen patch', async () => {
  await fs.writeFile(path.join(source, 'tracked'), 'working\n'); await fs.symlink('tracked', path.join(source, 'unsupported-link'));
  const index = await fs.readFile(path.join(source, '.git/index'));
  await expect(prepareLegacyPlainPatch(source, base, () => {})).rejects.toThrow();
  expect(await fs.readFile(path.join(source, '.git/index'))).toEqual(index);
  await expect(fs.stat(path.join(temp.root, 'chosen.patch'))).rejects.toMatchObject({ code: 'ENOENT' });
});
nativeIt.each(['source', 'destination', 'invalid-parent', 'in-source', 'retired'] as const)('refuses %s drift/failure without consuming the saved output or source', async kind => {
  await fs.writeFile(path.join(source, 'tracked'), 'working\n'); let active = true;
  const prepared = await prepareLegacyPlainPatch(source, base, () => { if (!active) throw new Error('original authority retired'); });
  const chosen = path.join(temp.root, 'chosen.patch');
  if (kind === 'invalid-parent') { await expect(prepared.save(path.join(temp.root, 'missing', 'chosen.patch'))).rejects.toThrow(); return; }
  if (kind === 'in-source') { await expect(prepared.save(path.join(source, 'chosen.patch'))).rejects.toThrow('legacy_patch_destination_inside_source'); return; }
  if (kind === 'retired') { active = false; await expect(prepared.save(chosen)).rejects.toThrow('original authority retired'); await expect(fs.stat(chosen)).rejects.toMatchObject({ code: 'ENOENT' }); return; }
  const saved = await prepared.save(chosen), output = await fs.readFile(chosen);
  if (kind === 'source') await fs.writeFile(path.join(source, 'tracked'), 'newer draft\n');
  else await fs.writeFile(chosen, 'replaced output\n');
  expect(saved.assertBeforeEffectSync).toThrow();
  if (kind === 'source') expect(await fs.readFile(chosen)).toEqual(output);
  expect(await fs.readFile(path.join(source, 'tracked'), 'utf8')).toBe(kind === 'source' ? 'newer draft\n' : 'working\n');
});
