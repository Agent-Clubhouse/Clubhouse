#!/usr/bin/env node
// Developer feedback only: full hosted test gates remain unchanged.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

export function parseArguments(args) {
  if (args.length === 0) return undefined;
  if (args.length === 2 && args[0] === '--base' && args[1] && !args[1].startsWith('-')) return args[1];
  throw new Error('Usage: npm run test:changed [-- --base <ref>]');
}

/** @param {string} cwd @param {string} [base] */
export function changedFiles(cwd, base) {
  // Git for Windows prints forward slashes; return/pass a native Node path,
  // consistently with path.join when locating the installed Vitest entrypoint.
  const root = path.normalize(git(cwd, 'rev-parse', '--show-toplevel').trim());
  // Comparing the merge base directly with the working tree includes branch
  // commits, staged changes and unstaged changes in the same selection.
  const against = base === undefined ? 'HEAD' : git(root, 'merge-base', 'HEAD',
    git(root, 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim()).trim();
  const tracked = git(root, 'diff', '--name-only', '-z', '--no-renames', against, '--');
  const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z');
  return { root, files: [...new Set([...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean))].sort() };
}

/** @param {{ cwd?: string, base?: string, run?: (command: string, args: string[], options: { cwd: string, stdio: 'inherit' }) => { status: number | null, signal?: string | null, error?: Error }, log?: (message: string) => void }} options */
export function runChangedTests({ cwd = process.cwd(), base, run = spawnSync, log = console.log } = {}) {
  const { root, files } = changedFiles(cwd, base);
  if (files.length === 0) {
    log('No changed files; related tests skipped.');
    return 0;
  }
  log(`Running related tests for ${files.length} changed file(s).`);
  // No shell splitting (spaces/newlines survive); ./ also prevents a filename
  // starting with '-' from being interpreted as a Vitest option.
  const result = run(process.execPath, [path.join(root, 'node_modules', 'vitest', 'vitest.mjs'),
    'related', '--run', '--passWithNoTests', ...files.map(file => `./${file}`)], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error(`Related tests interrupted (${result.signal ?? 'no exit status'}).`);
  return result.status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runChangedTests({ base: parseArguments(process.argv.slice(2)) });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
