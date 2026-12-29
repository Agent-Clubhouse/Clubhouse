import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyGitFixture, GIT_FIXTURE_FORMAT, prepareGitFixture } from './git-fixture';
import { removeTestTempDir } from './temp-dir';

const commands = vi.hoisted(() => [] as string[][]);
const failure = vi.hoisted(() => ({ next: undefined as Error | undefined, cwd: '' }));
const attributes = vi.hoisted(() => ({ xdg: '', environments: [] as NodeJS.ProcessEnv[] }));
const trace = vi.hoisted(() => ({ file: '' }));
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  return { ...actual, execFile: Object.assign(actual.execFile.bind(null), {
    [promisify.custom]: (file: string, args: string[], options: import('child_process').ExecFileOptions) => {
      if (file === 'git') commands.push(args);
      if (file === 'git' && attributes.xdg) {
        const env = { ...options.env, XDG_CONFIG_HOME: attributes.xdg };
        options = { ...options, env };
        attributes.environments.push(env);
      }
      if (file === 'git' && trace.file) options = { ...options, env: { ...options.env, GIT_TRACE2_EVENT: trace.file } };
      if (failure.next) {
        const error = failure.next; failure.next = undefined; failure.cwd = String(options.cwd);
        return Promise.reject(error);
      }
      return run(file, args, options);
    },
  }) };
});
const exec = promisify(execFile);
const fixtureEnv = () => ({ ...process.env, GIT_ATTR_NOSYSTEM: '1' });
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, encoding: 'utf8', env: fixtureEnv() })).stdout.trim();
const base = { files: { 'file.txt': 'original\r\nbytes\n', 'nested/space file.bin': { contents: new Uint8Array([0, 255, 128]) } }, message: 'Fixture base' };
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'gft-'));
  const config = path.join(root, 'empty-config'); await fs.writeFile(config, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_SYSTEM', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  commands.length = 0;
  failure.next = undefined; failure.cwd = '';
  attributes.xdg = ''; attributes.environments.length = 0;
  trace.file = '';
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

it('can push to a matching remote even when the host defaults to another object format', async () => {
  vi.stubEnv('GIT_DEFAULT_HASH', 'sha256');
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  await copyGitFixture(repo, base);
  await git(root, 'init', '--bare', GIT_FIXTURE_FORMAT, remote);
  await git(repo, 'push', remote, 'HEAD:refs/heads/main');
  expect(await git(remote, 'rev-parse', 'refs/heads/main')).toBe(await git(repo, 'rev-parse', 'HEAD'));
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

it('keeps Git from starting background maintenance for the seed commit, and leaves private copies without that setting', async () => {
  const seed = { files: { 'maintenance.txt': 'maintenance trace seed' }, message: 'Maintenance trace seed' };
  trace.file = path.join(root, 'trace2.jsonl');
  await prepareGitFixture(seed);
  trace.file = '';
  const events = (await fs.readFile(path.join(root, 'trace2.jsonl'), 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { event?: string; sid?: string; argv?: string[] });
  // Identify the seed's own commit session first, so an absent child cannot mean a missing trace.
  const commits = events.filter(entry => entry.event === 'start' && entry.argv?.[1] === 'commit');
  expect(commits.length).toBe(1);
  const session = commits[0].sid;
  expect(session).toBeTruthy();
  const maintenanceChildren = events.filter(entry => entry.sid === session && entry.event === 'child_start' && entry.argv?.includes('maintenance'));
  expect(maintenanceChildren.length).toBe(0);
  const copy = path.join(root, 'copy'); await copyGitFixture(copy, seed);
  // Git's own exit status 1 means the key is absent; any other failure must not pass.
  const lookup = await exec('git', ['config', '--local', '--get', 'maintenance.auto'], { cwd: copy, encoding: 'utf8', env: fixtureEnv() })
    .then(() => 'found', (error: { code?: number | string }) => error.code);
  expect(lookup).toBe(1);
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

it('ignores disposable XDG attributes during seed construction and later private commits', async () => {
  const xdg = path.join(root, 'xdg'); await fs.mkdir(path.join(xdg, 'git'), { recursive: true });
  await fs.writeFile(path.join(xdg, 'git', 'attributes'), '*.txt text eol=lf\n');
  attributes.xdg = xdg; // Child environments only; no process/user environment changes.
  const bytes = Buffer.from('first\r\nsecond\r\n');
  const seed = { files: { 'lines.txt': { contents: bytes } }, message: 'XDG attribute isolation' };
  const repo = path.join(root, 'repo'); await copyGitFixture(repo, seed);
  const show = async () => (await exec('git', ['show', 'HEAD:lines.txt'], { cwd: repo, encoding: 'buffer', env: fixtureEnv() })).stdout;
  expect(await show()).toEqual(bytes);
  const empty = await git(repo, 'config', 'core.attributesFile');
  expect(await fs.readFile(path.resolve(repo, empty), 'utf8')).toBe('');
  // Negative control: the disposable default really would apply without the
  // owned override. Restore it before the next commit; user files are untouched.
  await git(repo, 'config', '--unset', 'core.attributesFile');
  expect(await git(repo, 'check-attr', 'text', 'eol', '--', 'lines.txt')).toBe('lines.txt: text: set\nlines.txt: eol: lf');
  await git(repo, 'config', 'core.attributesFile', empty);
  const next = Buffer.from('private\r\nmutation\r\n'); await fs.writeFile(path.join(repo, 'lines.txt'), next);
  await git(repo, 'add', 'lines.txt'); await git(repo, 'commit', '-qm', 'Private CRLF commit');
  expect(await show()).toEqual(next);
  expect(attributes.environments.every(env => env.GIT_ATTR_NOSYSTEM === '1')).toBe(true);
  expect(attributes.environments.slice(0, 3).every(env => env.GIT_CONFIG_KEY_0 === 'core.attributesFile' && !!env.GIT_CONFIG_VALUE_0)).toBe(true);
});

it('cleans the raw owned directory if realpath rejects after mkdtemp has created it', async () => {
  const error = new Error('Owned temp realpath failed');
  let raw: string | undefined;
  vi.spyOn(fs, 'realpath').mockImplementationOnce(async directory => {
    raw = String(directory);
    expect((await fs.stat(directory)).isDirectory()).toBe(true);
    throw error;
  });
  const keep = path.join(root, 'caller.txt'); await fs.writeFile(keep, 'caller-owned');
  const seed = { files: { 'raw.txt': 'base' }, message: 'Failed realpath' };
  await expect(prepareGitFixture(seed)).rejects.toBe(error);
  if (!raw) throw new Error('Owned mkdtemp path was not captured');
  await expect(fs.stat(raw)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(commands).toEqual([]);
  expect(await fs.readFile(keep, 'utf8')).toBe('caller-owned');
  await expect(copyGitFixture(path.join(root, 'destination'), seed)).rejects.toBe(error);
  await expect(fs.stat(path.join(root, 'destination'))).rejects.toMatchObject({ code: 'ENOENT' });
});
