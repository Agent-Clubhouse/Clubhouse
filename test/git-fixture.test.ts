import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyGitFixture, prepareGitFixture } from './git-fixture';
import { removeTestTempDir } from './temp-dir';

const commands = vi.hoisted(() => [] as string[][]);
const failure = vi.hoisted(() => ({ next: undefined as Error | undefined, cwd: '' }));
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  return { ...actual, execFile: Object.assign(actual.execFile.bind(null), {
    [promisify.custom]: (file: string, args: string[], options: import('child_process').ExecFileOptions) => {
      if (file === 'git') commands.push(args);
      if (failure.next) {
        const error = failure.next; failure.next = undefined; failure.cwd = String(options.cwd);
        return Promise.reject(error);
      }
      return run(file, args, options);
    },
  }) };
});
const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
const base = { files: { 'file.txt': 'original\r\nbytes\n', 'nested/space file.bin': { contents: new Uint8Array([0, 255, 128]) } }, message: 'Fixture base' };
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'gft-'));
  const config = path.join(root, 'empty-config'); await fs.writeFile(config, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_SYSTEM', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  commands.length = 0;
  failure.next = undefined; failure.cwd = '';
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await removeTestTempDir(root);
});

it('initializes one seed with three Git calls and performs no Git calls for subsequent private copies', async () => {
  const seed = { files: { 'count.txt': 'same initial bytes' }, message: 'Process count seed' };
  await Promise.all([prepareGitFixture(seed), prepareGitFixture(seed)]);
  expect(commands.map(args => args[0])).toEqual(['init', 'add', 'commit']);
  await copyGitFixture(path.join(root, 'a'), seed);
  await copyGitFixture(path.join(root, 'b'), seed);
  expect(commands.map(args => args[0])).toEqual(['init', 'add', 'commit']);
});

it('preserves exact worktree bytes, a clean index, main and one initial commit without an origin', async () => {
  const repo = path.join(root, 'repo'); await copyGitFixture(repo, base);
  expect(await fs.readFile(path.join(repo, 'file.txt'), 'utf8')).toBe('original\r\nbytes\n');
  expect(await fs.readFile(path.join(repo, 'nested', 'space file.bin'))).toEqual(Buffer.from([0, 255, 128]));
  expect(await git(repo, 'branch', '--show-current')).toBe('main');
  expect(await git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');
  expect(await git(repo, 'log', '-1', '--format=%s')).toBe('Fixture base');
  expect(await git(repo, 'status', '--porcelain')).toBe('');
  expect(await git(repo, 'remote')).toBe('');
  expect(await git(repo, 'config', 'user.name')).toBe('Fixture');
  expect(await git(repo, 'config', 'user.email')).toBe('test@example.invalid');
  expect(await git(repo, 'config', 'core.autocrlf')).toBe('false');
  expect(await git(repo, 'config', 'core.hooksPath')).toBe('.git/no-hooks');
});

it('keeps staging, worktree mutations and new commits private instead of corrupting later copies', async () => {
  const first = path.join(root, 'first'), second = path.join(root, 'second'), later = path.join(root, 'later');
  await Promise.all([copyGitFixture(first, base), copyGitFixture(second, base)]);
  const originalHead = await git(second, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(first, 'file.txt'), 'staged'); await git(first, 'add', 'file.txt');
  await fs.writeFile(path.join(first, 'file.txt'), 'unstaged');
  expect(await git(first, 'show', ':file.txt')).toBe('staged');
  expect(await git(second, 'show', ':file.txt')).toBe('original\r\nbytes');
  expect(await git(second, 'status', '--porcelain')).toBe('');
  await git(first, 'commit', '-qm', 'Private mutation');
  await copyGitFixture(later, base);
  expect(await git(first, 'rev-list', '--count', 'HEAD')).toBe('2');
  expect(await git(later, 'rev-parse', 'HEAD')).toBe(originalHead);
  expect(await git(later, 'status', '--porcelain')).toBe('');
  expect(await fs.readFile(path.join(later, 'file.txt'), 'utf8')).toBe('original\r\nbytes\n');
  const object = path.join('.git', 'objects', originalHead.slice(0, 2), originalHead.slice(2));
  expect((await fs.stat(path.join(first, object))).nlink).toBe(1);
  expect((await fs.stat(path.join(second, object))).nlink).toBe(1);
  await expect(fs.stat(path.join(later, '.git', 'objects', 'info', 'alternates'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('retains executable Git modes on Windows too, with independent index changes', async () => {
  const seed = { files: { 'run.sh': { contents: '#!/bin/sh\nexit 0\n', executable: true } }, message: 'Executable base' };
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  await copyGitFixture(first, seed); await copyGitFixture(second, seed);
  expect(await git(first, 'ls-files', '--stage')).toMatch(/^100755 /);
  await git(first, 'update-index', '--chmod=-x', 'run.sh');
  expect(await git(first, 'ls-files', '--stage')).toMatch(/^100644 /);
  expect(await git(second, 'ls-files', '--stage')).toMatch(/^100755 /);
  if (process.platform !== 'win32') expect((await fs.stat(path.join(second, 'run.sh'))).mode & 0o100).toBe(0o100);
});

it('makes the unexposed seed read-only while preserving writable private files', async () => {
  let originalFile: string | undefined;
  const copy = fs.copyFile.bind(fs);
  vi.spyOn(fs, 'copyFile').mockImplementation(async (source, destination, mode) => {
    if (path.basename(String(source)) === 'file.txt') originalFile = String(source);
    await copy(source, destination, mode);
  });
  const repo = path.join(root, 'repo'); await copyGitFixture(repo, base);
  if (!originalFile) throw new Error('Seed file was not copied');
  await expect(fs.writeFile(originalFile, 'seed mutation')).rejects.toBeDefined();
  await fs.writeFile(path.join(repo, 'file.txt'), 'private writable bytes');
  const later = path.join(root, 'later'); await copyGitFixture(later, base);
  expect(await fs.readFile(path.join(later, 'file.txt'), 'utf8')).toBe('original\r\nbytes\n');
});

it('isolates an optional origin and configuration changes', async () => {
  const seed = { files: { 'public.txt': 'base' }, message: 'Origin base', origin: 'https://example.invalid/project.git' };
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  await copyGitFixture(first, seed); await git(first, 'config', 'remote.origin.url', 'https://example.invalid/changed.git');
  await copyGitFixture(second, seed);
  expect(await git(second, 'config', 'remote.origin.url')).toBe(seed.origin);
});

it('cleans an interrupted private copy using the existing retry helper and leaves the seed reusable', async () => {
  await prepareGitFixture(base);
  vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(new Error('Fixture copy failed'));
  const repo = path.join(root, 'repo');
  await expect(copyGitFixture(repo, base)).rejects.toThrow('Fixture copy failed');
  await expect(fs.stat(repo)).rejects.toMatchObject({ code: 'ENOENT' });
  await copyGitFixture(repo, base);
  expect(await git(repo, 'status', '--porcelain')).toBe('');
});

it('refuses an existing destination and seed paths that could replace Git metadata', async () => {
  const repo = path.join(root, 'repo'); await fs.mkdir(repo); await fs.writeFile(path.join(repo, 'keep'), 'untouched');
  await expect(copyGitFixture(repo, base)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await fs.readFile(path.join(repo, 'keep'), 'utf8')).toBe('untouched');
  for (const name of ['../escape', '.git/config', 'nested/../escape', 'C:\\escape']) {
    await expect(copyGitFixture(path.join(root, 'unsafe'), { files: { [name]: 'bad' }, message: 'Invalid' })).rejects.toThrow('relative paths');
  }
});

it('cleans failed preparation and shares the original rejection instead of exposing a partial seed', async () => {
  const seed = { files: { 'failure.txt': 'initial' }, message: 'Failed preparation' };
  const error = new Error('Seed Git initialization failed'); failure.next = error;
  await expect(prepareGitFixture(seed)).rejects.toBe(error);
  expect(commands.map(args => args[0])).toEqual(['init']);
  await expect(fs.stat(path.dirname(failure.cwd))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(prepareGitFixture(seed)).rejects.toBe(error);
  await expect(copyGitFixture(path.join(root, 'partial'), seed)).rejects.toBe(error);
  expect(commands.map(args => args[0])).toEqual(['init']);
  await expect(fs.stat(path.join(root, 'partial'))).rejects.toMatchObject({ code: 'ENOENT' });
});
