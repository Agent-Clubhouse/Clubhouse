/** Actual disposable Git/rule files and owned read-process termination; no Save/delete port. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ mode: 'normal', child: undefined as undefined | import('node:child_process').ChildProcess }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: ((file: string, args: string[], options: import('node:child_process').SpawnOptions) => {
    if (m.mode === 'normal' || !args.includes('ls-files')) return actual.spawn(file, args, options);
    const code = m.mode === 'hang' ? 'process.stdout.write("unterminated");setInterval(()=>{},1000)'
      : m.mode === 'incomplete' ? 'process.stdout.write("unterminated")' : 'process.exit(2)';
    m.child = actual.spawn(process.execPath, ['-e', code], options); vi.spyOn(m.child, 'kill'); return m.child;
  }) as typeof actual.spawn };
});
import { captureLegacyIgnoredSource } from './legacy-ignored-source';
import { LEGACY_IGNORED_LIST_REFUSAL } from '../../shared/legacy-patch-export';
const nativeIt = it.skipIf(process.platform === 'win32'), exec = promisify(execFile);
let temporary: string, root: string, home: string, allowed: boolean;
const current = () => { if (!allowed) throw new Error('original_request_retired'); };
async function git(...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await exec('git', ['-c', `core.hooksPath=${path.join(temporary, 'empty-hooks')}`, ...args], { cwd: root, env })).stdout.trim();
}
beforeEach(async () => {
  m.mode = 'normal'; m.child = undefined; allowed = true;
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ignored-source-proof-'))); root = path.join(temporary, 'repo'); home = path.join(temporary, 'home');
  await fs.mkdir(root); await fs.mkdir(home); await fs.mkdir(path.join(temporary, 'empty-hooks')); await fs.mkdir(path.join(temporary, 'xdg/git'), { recursive: true });
  vi.stubEnv('HOME', home); vi.stubEnv('XDG_CONFIG_HOME', path.join(temporary, 'xdg'));
  await git('init', '--template=', '-b', 'main'); await fs.writeFile(path.join(root, 'tracked'), 'nonignored bytes\n');
  await fs.writeFile(path.join(root, '.gitignore'), '.env\nnode_modules/\n'); await git('add', 'tracked', '.gitignore'); await git('commit', '-m', 'fixture');
  await fs.writeFile(path.join(root, '.env'), 'PRIVATE_CONTENT_NEVER_RETURNED'); await fs.mkdir(path.join(root, 'node_modules')); await fs.writeFile(path.join(root, 'node_modules/ignored.bin'), 'PRIVATE_BULKY_CONTENT');
});
afterEach(async () => { m.child?.kill('SIGKILL'); vi.unstubAllEnvs(); await removeTestTempDir(temporary); });
nativeIt('uses pinned Git listing, collapses the ignored tree and returns metadata without contents', async () => {
  const result = await captureLegacyIgnoredSource(root, current); result.assertCurrentSync(); await result.recheck();
  expect(result.summary).toMatchObject({ files: 1, folders: 1, namedFiles: ['.env'], folderNames: ['node_modules/'] });
  expect(JSON.stringify(result.summary)).not.toContain('PRIVATE'); expect(result.excludes('tracked')).toBe(false); expect(result.excludes('node_modules/deep/new')).toBe(true);
});
nativeIt('returns a zero summary when Git classifies no ignored entries', async () => {
  await fs.writeFile(path.join(root, '.gitignore'), '');
  const result = await captureLegacyIgnoredSource(root, current); result.assertCurrentSync();
  expect(result.summary.files + result.summary.folders).toBe(0); expect(result.summary.namedFiles).toEqual([]); expect(result.summary.folderNames).toEqual([]);
});
nativeIt.each(['gitignore', 'info-exclude', 'existing-info-exclude', 'global-excludes', 'absent-global-config', 'replace-config', 'empty-include', 'absent-include'] as const)('refuses original %s rule drift before exclusions can authorize a later effect', async mode => {
  const global = path.join(home, '.gitconfig'), excludes = path.join(home, 'global.ignore'), include = path.join(home, 'child.config');
  if (mode === 'global-excludes') { await fs.writeFile(excludes, '*.private\n'); await fs.writeFile(global, `[core]\nexcludesFile = ${excludes}\n`); }
  if (mode === 'replace-config') await fs.writeFile(global, '[core]\nfilemode = true\n');
  if (mode === 'empty-include') { await fs.writeFile(include, ''); await fs.writeFile(global, '[include]\npath = child.config\n'); }
  if (mode === 'absent-include') await fs.writeFile(global, '[include]\npath = child.config\n');
  if (mode === 'existing-info-exclude') { await fs.mkdir(path.join(root, '.git/info'), { recursive: true }); await fs.writeFile(path.join(root, '.git/info/exclude'), '*.private\n'); }
  const result = await captureLegacyIgnoredSource(root, current);
  if (mode === 'gitignore') { const stat = await fs.stat(path.join(root, '.gitignore')); await fs.writeFile(path.join(root, '.gitignore'), 'other\nnode_modules/\n'); await fs.utimes(path.join(root, '.gitignore'), stat.atime, stat.mtime); }
  if (mode === 'info-exclude') { await fs.mkdir(path.join(root, '.git/info'), { recursive: true }); await fs.writeFile(path.join(root, '.git/info/exclude'), '*.private\n'); }
  if (mode === 'global-excludes') await fs.writeFile(excludes, '*.changed\n');
  if (mode === 'absent-global-config') await fs.writeFile(global, '[core]\nexcludesFile = newly-created\n');
  if (mode === 'replace-config') { await fs.rename(global, `${global}.old`); await fs.copyFile(`${global}.old`, global); }
  if (mode === 'empty-include') await fs.writeFile(include, '[core]\nexcludesFile = newly-created\n');
  if (mode === 'absent-include') await fs.writeFile(include, '[core]\nexcludesFile = newly-created\n');
  if (mode === 'existing-info-exclude') await fs.writeFile(path.join(root, '.git/info/exclude'), '*.changed\n');
  expect(result.assertCurrentSync).toThrow(LEGACY_IGNORED_LIST_REFUSAL); await expect(result.recheck()).rejects.toThrow(LEGACY_IGNORED_LIST_REFUSAL);
});
nativeIt('keeps the original linked-worktree marker and refuses a same-path replacement', async () => {
  const linked = path.join(temporary, 'linked'); await git('worktree', 'add', '-b', 'linked', linked); await fs.writeFile(path.join(linked, '.env'), 'PRIVATE_LINKED');
  const result = await captureLegacyIgnoredSource(linked, current), marker = path.join(linked, '.git'), original = await fs.readFile(marker);
  await fs.rename(marker, `${marker}.old`); await fs.writeFile(marker, original);
  expect(result.assertCurrentSync).toThrow(LEGACY_IGNORED_LIST_REFUSAL);
});
nativeIt('pins nested applicable gitignore rules without entering a wholly ignored folder', async () => {
  await fs.mkdir(path.join(root, 'nested')); await fs.writeFile(path.join(root, 'nested/.gitignore'), '.env\n'); await fs.writeFile(path.join(root, 'nested/.env'), 'PRIVATE_NESTED');
  const result = await captureLegacyIgnoredSource(root, current); await result.observeDirectory(path.join(root, 'nested')); await result.recheck();
  await fs.writeFile(path.join(root, 'nested/.gitignore'), 'else\n'); expect(result.assertCurrentSync).toThrow();
});
nativeIt.each(['incomplete', 'error'] as const)('withholds every result on actual owned process %s output', async mode => {
  m.mode = mode; await expect(captureLegacyIgnoredSource(root, current)).rejects.toThrow(LEGACY_IGNORED_LIST_REFUSAL);
});
nativeIt('terminates the actual owned stalled read process at the fifteen-second wall boundary', async () => {
  m.mode = 'hang'; const started = performance.now(); await expect(captureLegacyIgnoredSource(root, current)).rejects.toThrow(LEGACY_IGNORED_LIST_REFUSAL);
  expect(performance.now() - started).toBeGreaterThan(14_000); expect(performance.now() - started).toBeLessThan(18_000);
  expect(m.child?.kill).toHaveBeenCalledWith('SIGKILL'); expect(m.child?.signalCode).toBe('SIGKILL');
}, 20_000);
