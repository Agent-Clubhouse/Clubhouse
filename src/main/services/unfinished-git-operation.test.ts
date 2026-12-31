import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyGitFixture } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { unfinishedGitOperation, unfinishedInRecord } from './unfinished-git-operation';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const ENV = { GIT_CONFIG_GLOBAL: '', GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };
const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
let base: string;
let project: string;
let wt: string;

const git = (args: string[], cwd = wt) =>
  execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, ...ENV } }).trim();
const stops = (...args: string[]) => expect(() => git(args)).toThrow();
function commit(content: string) {
  fs.writeFileSync(path.join(wt, 'README.md'), `${content}\n`);
  git(['commit', '-qam', content]);
}

beforeAll(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'unfinished-git-')));
  ENV.GIT_CONFIG_GLOBAL = path.join(base, 'empty.gitconfig');
  fs.writeFileSync(ENV.GIT_CONFIG_GLOBAL, '');
});
afterAll(() => removeTestTempDirSync(base));

beforeEach(async () => {
  const root = fs.mkdtempSync(path.join(base, 'case-'));
  project = path.join(root, 'project');
  wt = path.join(root, 'wt');
  await copyGitFixture(project, { message: 'init', files: { 'README.md': 'readme\n' } });
  git(['worktree', 'add', '-q', '-b', 'mine', wt, 'main'], project);
  // Two branches that change the same line, so putting them together stops half way.
  git(['branch', 'theirs']);
  commit('mine');
  git(['checkout', '-q', 'theirs']);
  commit('theirs');
  git(['checkout', '-q', 'mine']);
});

describe('an unfinished Git operation', () => {
  it.each([
    ['rebase', () => stops('rebase', '--merge', 'theirs')],
    ['rebase', () => stops('rebase', '--apply', 'theirs')],
    ['merge', () => stops('merge', 'theirs')],
    ['cherry-pick', () => stops('cherry-pick', 'theirs')],
    ['revert', () => { commit('later'); stops('revert', '--no-edit', 'HEAD~1'); }],
    ['bisect', () => git(['bisect', 'start'])],
    ['git am', () => {
      fs.writeFileSync(path.join(base, 'theirs.patch'), `${git(['format-patch', '-1', '--stdout', 'theirs'])}\n`);
      stops('am', path.join(base, 'theirs.patch'));
    }],
  ] as const)('is found as %s, in its own worktree only', (name, start) => {
    expect(unfinishedGitOperation(wt)).toBeUndefined();

    start();

    expect(unfinishedGitOperation(wt)).toBe(name);
    expect(unfinishedInRecord(path.join(project, '.git'))).toBeUndefined();
  });

  it('is gone once it was finished or aborted', () => {
    stops('merge', 'theirs');
    git(['merge', '--abort']);
    stops('rebase', 'theirs');
    git(['checkout', '--theirs', 'README.md']);
    git(['add', 'README.md']);
    git(['rebase', '--continue']);

    expect(unfinishedGitOperation(wt)).toBeUndefined();
  });

  it('is not reported for a folder whose .git file names no record', () => {
    // Git hides this file on Windows, which refuses to overwrite a hidden file.
    fs.rmSync(path.join(wt, '.git'));
    fs.writeFileSync(path.join(wt, '.git'), 'not a git file\n');
    expect(unfinishedGitOperation(wt)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is not taken for none when the record can\'t be read', () => {
    const record = git(['rev-parse', '--absolute-git-dir']);
    fs.chmodSync(record, 0o000);
    try {
      expect(() => unfinishedGitOperation(wt)).toThrow();
    } finally {
      fs.chmodSync(record, 0o755);
    }
  });
});
