import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { getGitInfo, getDiffNumstat, getBranchChanges, invalidateGitQueryCache } from './git-service';

let repo: string;
function git(...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });
}
beforeEach(() => {
  invalidateGitQueryCache();
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'git-fresh-'));
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-qm', 'baseline');
  git('checkout', '-qb', 'work');
});
afterEach(() => { removeTestTempDirSync(repo); });

describe('local working-tree read freshness', () => {
  it.each([
    ['info', async () => (await getGitInfo(repo, undefined, true)).status.map(file => file.path)],
    ['numstat', async () => (await getDiffNumstat(repo, undefined, undefined, true)).map(file => file.path)],
    ['branchChanges', async () => (await getBranchChanges(repo, undefined, false, undefined, true)).files.map(file => file.path)],
  ] as const)('%s: read settles, working tree changes, next read is fresh', async (_name, read) => {
    expect(await read()).toEqual([]);
    await fs.promises.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');
    expect(await read()).toContain('a.txt');
  });
});
