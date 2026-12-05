import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../test/temp-dir';
import { changedFiles, parseArguments, runChangedTests } from './related-tests.mjs';

let root: string;
let env: NodeJS.ProcessEnv;
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Related fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'core.hooksPath=disabled-hooks', ...args,
], { cwd: root, env, encoding: 'utf8' }).trim();
const write = (name: string, content = 'changed') => fs.writeFile(path.join(root, name), content);
const commit = () => { git('add', '--all'); git('commit', '-qm', 'Fixture'); };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'related-tests-'));
  root = await fs.realpath(root);
  const config = path.join(root, '.git-config-empty');
  await fs.writeFile(config, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_SYSTEM: config, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  git('init', '-b', 'main', '--template=');
  await write('.gitignore', '.git-config-empty\nignored.txt\n');
  await write('staged.ts', 'initial'); await write('unstaged.ts', 'initial');
  commit();
});
afterEach(async () => { await removeTestTempDir(root); });

it('skips Vitest entirely on an empty selection', () => {
  const run = vi.fn(); const log = vi.fn();
  expect(runChangedTests({ cwd: root, run, log })).toBe(0);
  expect(run).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith('No changed files; related tests skipped.');
});

it('includes staged, unstaged and untracked files once, excluding ignored files, from a nested cwd', async () => {
  await write('staged.ts'); git('add', 'staged.ts'); await write('staged.ts', 'edited again');
  await write('unstaged.ts'); await write('new file.ts'); await write('ignored.txt');
  await fs.mkdir(path.join(root, 'nested'));
  expect(changedFiles(path.join(root, 'nested'))).toEqual({
    root, files: ['new file.ts', 'staged.ts', 'unstaged.ts'],
  });
});

it('uses the merge base rather than including changes made only on the base branch', async () => {
  git('checkout', '-b', 'feature'); await write('branch.ts'); commit();
  git('checkout', 'main'); await write('base-only.ts'); commit();
  git('checkout', 'feature'); await write('unstaged.ts'); await write('untracked.ts');
  expect(changedFiles(root, 'main').files).toEqual(['branch.ts', 'unstaged.ts', 'untracked.ts']);
});

it('passes spaces and option-like names as individual safe arguments and returns the test failure', async () => {
  await write('file with spaces.ts'); await write('--help');
  const run = vi.fn(() => ({ status: 7 }));
  expect(runChangedTests({ cwd: root, run, log: vi.fn() })).toBe(7);
  expect(run).toHaveBeenCalledExactlyOnceWith(process.execPath, [
    path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'related', '--run', '--passWithNoTests',
    './--help', './file with spaces.ts',
  ], { cwd: root, stdio: 'inherit' });
});

it('fails on an invalid base without launching tests or treating it as empty changes', () => {
  const run = vi.fn();
  expect(() => runChangedTests({ cwd: root, base: 'missing-ref', run })).toThrow();
  expect(run).not.toHaveBeenCalled();
});

it('keeps deleted tracked paths in the selection', async () => {
  await fs.unlink(path.join(root, 'staged.ts'));
  expect(changedFiles(root).files).toEqual(['staged.ts']);
});

it('propagates launch errors and refuses an interrupted runner', async () => {
  await write('untracked.ts');
  const error = new Error('Runner unavailable');
  expect(() => runChangedTests({ cwd: root, run: () => ({ status: null, error }), log: vi.fn() })).toThrow(error);
  expect(() => runChangedTests({ cwd: root, run: () => ({ status: null, signal: 'SIGTERM' }), log: vi.fn() })).toThrow('Related tests interrupted (SIGTERM).');
});

it('accepts only the documented optional base argument', () => {
  expect(parseArguments([])).toBeUndefined();
  expect(parseArguments(['--base', 'origin/main'])).toBe('origin/main');
  for (const args of [['--base'], ['--base', ''], ['--base', '--help'], ['extra'], ['--base', 'main', 'extra']]) {
    expect(() => parseArguments(args)).toThrow('Usage:');
  }
});
