import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitExec, tryGitExec } from './git-exec';
import {
  findGitCommonDir, getCheckedOutBranch, getCurrentBranch, getDefaultBranch, getHeadSha, getOriginUrl,
  listWorktrees, probeGitRepo, probeRepoTopLevel, readBlobRaw, readIndexEntries, readTreeEntry,
  readWorkTreeBranch, resolveCommitSha, resolveRepoTopRoot, resolveTreeCommit, stripUrlCredentials,
} from './git-repo';

vi.mock('./git-exec', () => ({
  gitExec: vi.fn(), tryGitExec: vi.fn(),
  gitOp: async (_op: string, run: () => Promise<{ value: unknown }>) => (await run()).value,
}));

const cwd = path.resolve('project', 'nested');
const sha = 'abcde123'.repeat(5);
const exec = vi.mocked(gitExec);
const probe = vi.mocked(tryGitExec);

afterEach(() => { vi.restoreAllMocks(); });

describe('repository identity', () => {
  it('resolves the shared directory relative to each worktree and canonicalizes aliases', async () => {
    const common = path.resolve(cwd, '..', '.git');
    const canonical = path.resolve('canonical', '.git');
    const realpath = vi.spyOn(fs.promises, 'realpath').mockResolvedValue(canonical);
    probe.mockResolvedValueOnce('../.git').mockResolvedValueOnce(common);
    expect(await findGitCommonDir(cwd)).toBe(canonical);
    expect(realpath).toHaveBeenCalledWith(common);
    expect(await findGitCommonDir(path.resolve('linked'))).toBe(canonical);
    expect(probe).toHaveBeenLastCalledWith(['rev-parse', '--git-common-dir'], path.resolve('linked'), 'other', false, false, undefined);
  });

  it('discovers the selected repository independently of inherited Git overrides when requested', async () => {
    vi.stubEnv('GIT_DIR', '/fixture/other/.git');
    vi.stubEnv('GIT_WORK_TREE', '/fixture/other');
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.bare');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
    vi.stubEnv('CLUBHOUSE_TEST_PROJECT_ENV', 'preserved');
    try {
      vi.spyOn(fs.promises, 'realpath').mockResolvedValue(path.resolve('canonical', '.git'));
      probe.mockResolvedValueOnce('../.git');
      expect(await findGitCommonDir(cwd, true)).toBe(path.resolve('canonical', '.git'));
      const call = probe.mock.lastCall!;
      expect(call.slice(0, 5)).toEqual([['rev-parse', '--git-common-dir'], cwd, 'other', false, false]);
      const env = call[5];
      expect(env).toMatchObject({ LC_ALL: 'C', CLUBHOUSE_TEST_PROJECT_ENV: 'preserved' });
      for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) {
        expect(env).not.toHaveProperty(key);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back to the resolved path only if git actually reported a directory', async () => {
    vi.spyOn(fs.promises, 'realpath').mockRejectedValue(new Error('unavailable'));
    probe.mockResolvedValueOnce('../.git').mockResolvedValueOnce(null);
    expect(await findGitCommonDir(cwd)).toBe(path.resolve(cwd, '..', '.git'));
    expect(await findGitCommonDir(cwd)).toBeNull();
  });

  it('accepts only absolute top levels', async () => {
    const root = path.dirname(cwd);
    exec.mockResolvedValueOnce(root + '\r\n').mockResolvedValueOnce('  \n');
    expect(await probeRepoTopLevel(cwd)).toEqual({ top: root });
    expect(await probeRepoTopLevel(cwd)).toEqual({ notRepo: true });
    probe.mockResolvedValueOnce('..').mockResolvedValueOnce(root);
    expect(await resolveRepoTopRoot(cwd, 'status')).toBe(cwd);
    expect(await resolveRepoTopRoot(cwd, 'status')).toBe(root);
  });

  it('distinguishes a missing repository from a failed status probe', async () => {
    exec.mockRejectedValue(new Error('fatal: not a git repository'));
    expect(await probeGitRepo(cwd)).toEqual({ inside: false });
    expect(await probeRepoTopLevel(cwd)).toEqual({ notRepo: true });
    expect(await readWorkTreeBranch(cwd)).toBeNull();

    const timeout = Object.assign(new Error('git unavailable'), { code: 'ETIMEDOUT' });
    exec.mockRejectedValue(timeout);
    const unavailable = { error: { errorType: 'timeout', timedOut: true } };
    expect(await probeGitRepo(cwd)).toEqual(unavailable);
    expect(await probeRepoTopLevel(cwd)).toEqual(unavailable);
    await expect(readWorkTreeBranch(cwd)).rejects.toBe(timeout);
  });

  it('trims status output and preserves the detached HEAD sentinel only for git info', async () => {
    exec.mockResolvedValueOnce('true\r\n').mockResolvedValueOnce('true\r\nHEAD\r\n').mockResolvedValueOnce('false\nmain');
    expect(await probeGitRepo(cwd, true)).toEqual({ inside: true });
    expect(exec).toHaveBeenCalledWith(['rev-parse', '--is-inside-work-tree'], cwd, undefined, 'other', undefined, false, true, undefined);
    expect(await readWorkTreeBranch(cwd)).toBe('HEAD');
    expect(await readWorkTreeBranch(cwd)).toBeNull();
    probe.mockResolvedValueOnce('HEAD');
    expect(await getCurrentBranch(cwd)).toBeNull();
  });

  it('separates bare, linked and detached porcelain records without carrying fields forward', async () => {
    exec.mockResolvedValue('worktree /main/\nbare\n\nworktree /link with spaces\nHEAD ' + sha +
      '\nbranch refs/heads/feature/wip\nlocked reason\n\nworktree /other\nHEAD ' + sha + '\ndetached\n\n');
    expect(await listWorktrees(cwd)).toEqual([
      { path: '/main/', label: 'main', isBare: true, branch: '' },
      { path: '/link with spaces', label: 'link with spaces', isBare: false, branch: 'feature/wip' },
      { path: '/other', label: 'other', isBare: false, branch: '' },
    ]);
  });

  it('prefers origin HEAD and falls back to local HEAD only when absent', async () => {
    probe.mockResolvedValueOnce('origin/topic/origin/a').mockResolvedValueOnce(null).mockResolvedValueOnce('local');
    expect(await getDefaultBranch(cwd)).toBe('topic/origin/a');
    expect(await getDefaultBranch(cwd)).toBe('local');
    expect(probe.mock.calls.map(([args]) => args.at(-1))).toEqual(['refs/remotes/origin/HEAD', 'refs/remotes/origin/HEAD', 'HEAD']);
  });

  it.each([
    ['refs/heads/topic/name', 'topic/name'], ['refs/tags/topic', null], ['refs/heads/.invalid', null], [null, null],
  ])('reads the full symbolic ref %s despite ambiguous tag names', async (ref, branch) => {
    probe.mockResolvedValue(ref);
    expect(await getCheckedOutBranch(cwd)).toBe(branch);
    expect(probe).toHaveBeenCalledWith(['symbolic-ref', '-q', 'HEAD'], cwd, 'status');
  });
});

describe('origin credentials', () => {
  it('strips through the last authority @ and removes tokens while keeping path @ signs', async () => {
    probe.mockResolvedValueOnce(' https://user:pa@ss@host:8443/a@b.git?key=private#secret\n').mockResolvedValueOnce(null);
    expect(await getOriginUrl(cwd)).toBe('https://host:8443/a@b.git');
    expect(await getOriginUrl(cwd)).toBeNull();
  });

  it.each([
    ['git+SSH://git:secret@host/repo#token', 'git+SSH://git@host/repo'],
    ['https://host?user=token@attacker', 'https://host'],
    ['https://token@host', 'https://host'],
    [' git@host:dir/project.git ', 'git@host:dir/project.git'],
    ['/local/a@b', '/local/a@b'],
  ])('preserves the safe parts of %s', (input, expected) => {
    expect(stripUrlCredentials(input)).toBe(expected);
  });
});

describe('object and path arguments', () => {
  it('rejects options, object paths, NUL and revision expressions in hash-only operations before git', async () => {
    for (const ref of ['', '--help', 'HEAD:path', 'bad\0ref']) expect(await resolveTreeCommit(cwd, ref)).toBeNull();
    for (const ref of ['abc', 'abcd^', '-abc', sha + 'f'.repeat(25)]) expect(await resolveCommitSha(cwd, ref)).toBeNull();
    await expect(readTreeEntry(cwd, sha.slice(1), 'file')).rejects.toThrow('Invalid commit sha');
    await expect(readBlobRaw(cwd, 'g' + sha)).rejects.toThrow('Invalid blob oid');
    expect(probe).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('peels revision expressions but rejects a hex-named branch pointing at a different commit', async () => {
    probe.mockResolvedValue(sha);
    expect(await resolveTreeCommit(cwd, 'topic^')).toBe(sha);
    expect(probe).toHaveBeenCalledWith(['rev-parse', '--verify', '--quiet', 'topic^^{commit}'], cwd, 'diff');
    expect(await resolveCommitSha(cwd, 'ABCD')).toBe(sha);
    expect(await resolveCommitSha(cwd, 'bcde')).toBeNull();
  });

  it('distinguishes abbreviated HEAD from full object IDs', async () => {
    probe.mockResolvedValueOnce('abc123').mockResolvedValueOnce('123456g').mockResolvedValue('abcd123');
    expect(await getHeadSha(cwd)).toBeNull();
    expect(await getHeadSha(cwd)).toBeNull();
    expect(await getHeadSha(cwd)).toBe('abcd123');
    expect(await resolveTreeCommit(cwd, 'HEAD')).toBeNull();
    probe.mockResolvedValue('F'.repeat(64));
    expect(await resolveTreeCommit(cwd, 'HEAD')).toBe('F'.repeat(64));
  });

  it('uses literal pathspecs and requires an exact NUL-delimited path including tabs and newlines', async () => {
    const rel = ':(glob)*\tname\nline';
    exec.mockResolvedValueOnce('100644 blob ' + sha + '\tother\0' + '120000 blob ' + sha + '\t' + rel + '\0');
    expect(await readTreeEntry(cwd, sha, rel)).toEqual({ mode: '120000', oid: sha });
    expect(exec).toHaveBeenCalledWith(['ls-tree', '-z', sha, '--', rel], cwd, undefined, 'diff', undefined, true);

    exec.mockResolvedValueOnce('100644 ' + sha + ' 2\t' + rel + '\0');
    expect(await readIndexEntries(cwd, rel)).toEqual([{ mode: '100644', oid: sha, stage: '2' }]);
    expect(exec).toHaveBeenLastCalledWith(['ls-files', '--stage', '-z', '--', rel], cwd, undefined, 'diff', undefined, true);
    exec.mockResolvedValueOnce(' raw\n\n');
    expect(await readBlobRaw(cwd, sha)).toBe(' raw\n\n');
    expect(exec).toHaveBeenLastCalledWith(['cat-file', 'blob', sha], cwd, undefined, 'diff');
  });
});
