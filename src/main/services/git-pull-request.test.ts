import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getShellEnvironment } from '../util/shell';
import { resolveMergeBase } from './git-branch-changes';
import { tryGitExec } from './git-exec';
import {
  getGithubRepo, getPullRequestInfo, ghExec, githubRepoOf, isPullRequestUrlFor, openPullRequest,
} from './git-pull-request';
import { resolvePushRemote } from './git-remotes';

type Done = (error: Error | null, output: string) => void;
const exec = vi.hoisted(() => vi.fn<(_file: string, _args: string[], _options: object, done: Done) => void>());
vi.mock('child_process', () => ({ execFile: exec }));
vi.mock('../util/shell', () => ({ getShellEnvironment: vi.fn() }));
vi.mock('./git-branch-changes', () => ({ resolveMergeBase: vi.fn() }));
vi.mock('./git-remotes', () => ({ resolvePushRemote: vi.fn() }));
vi.mock('./git-exec', async (original) => ({
  ...await original<typeof import('./git-exec')>(), tryGitExec: vi.fn(),
}));

const root = path.resolve('repo root');
const dir = path.join(root, 'src');
const remote = 'git@github.com:Org/Repo.git';
const page = 'https://github.com/Org/Repo/pull/17';
const git = vi.mocked(tryGitExec);
const pushRemote = vi.mocked(resolvePushRemote);
const env = { PATH: 'shell-path' };

function ghResult(output: string, error: Error | null = null) {
  exec.mockImplementation((_file, _args, _options, done) => done(error, output));
}

beforeEach(() => {
  vi.mocked(getShellEnvironment).mockReturnValue(env);
  pushRemote.mockResolvedValue('fork');
  ghResult('[]');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('githubRepoOf', () => {
  it.each([
    [' https://GitHub.COM/Org/Repo.git/ \n', 'Org/Repo'],
    ['https://user:token@github.com/my-org/a_b.c', 'my-org/a_b.c'],
    ['git@github.com:Org/Repo.git', 'Org/Repo'],
    ['ssh://git@github.com/Org/Repo/', 'Org/Repo'],
    ['https://github.com/o/repo.git.git', 'o/repo.git'],
  ])('extracts the case-preserving slug from %s', (url, slug) => {
    expect(githubRepoOf(url)).toBe(slug);
  });

  it.each([
    'Org/Repo', 'http://github.com/o/r', 'https://github.com:443/o/r', 'ssh://git@github.com:22/o/r',
    'me@github.com:o/r', 'ssh://me@github.com/o/r', 'https://github.com.evil.test/o/r',
    'https://github.com@evil.test/o/r', 'https://github.com/o/r/extra', 'https://github.com/o/',
    'prefix git@github.com:o/r', 'https://a@b@github.com/o/r', 'https://other.test/@github.com/o/r',
    'https://github.com/./r', 'https://github.com/../r', 'git@github.com:o/.', 'git@github.com:o/..',
    'https://github.com/o/r?x', 'https://github.com/o/r#x', 'https://github.com/bad owner/r',
    'https://github.com/o/r;cmd', 'https://github.com/o/r\n--help', 'https://github.com/o/%2f',
  ])('rejects %j', url => {
    expect(githubRepoOf(url)).toBeNull();
  });
});

describe('getGithubRepo', () => {
  it.each([false, true])('forwards coalescing to both reads (%s)', async coalesce => {
    git.mockResolvedValue(remote);
    expect(await (coalesce ? getGithubRepo(dir, true) : getGithubRepo(dir))).toBe('Org/Repo');
    expect(pushRemote).toHaveBeenCalledExactlyOnceWith(dir, undefined, 'pr_info', coalesce);
    expect(git).toHaveBeenCalledExactlyOnceWith(['remote', 'get-url', '--', 'fork'], dir, 'pr_info', false, coalesce);
  });

  it('stops on an absent remote or rejected lookup', async () => {
    pushRemote.mockRejectedValueOnce(new Error('bad remote')).mockResolvedValueOnce(null);
    expect(await getGithubRepo(dir)).toBeNull();
    expect(await getGithubRepo(dir)).toBeNull();
    expect(git).not.toHaveBeenCalled();
  });

  it.each([null, 'https://elsewhere.example/Org/Repo'])('returns null for URL result %j', async url => {
    git.mockResolvedValue(url);
    expect(await getGithubRepo(dir)).toBeNull();
  });
});

describe('isPullRequestUrlFor', () => {
  it.each([
    page, page + '/files?diff=split#L2', 'https://github.com/Org//Repo/pull/17',
    'https://GITHUB.COM:443/org/repo/compare/main...topic%2Fone?expand=1',
  ])('allows %s', url => {
    expect(isPullRequestUrlFor(url, 'org/repo')).toBe(true);
  });

  it.each([
    'not a URL', '//github.com/Org/Repo/pull/17', 'http://github.com/Org/Repo/pull/17',
    'https://github.com.evil.test/Org/Repo/pull/17', 'https://github.com@evil.test/Org/Repo/pull/17',
    'https://me@github.com/Org/Repo/pull/17', 'https://:pass@github.com/Org/Repo/pull/17',
    'https://github.com:444/Org/Repo/pull/17', 'https://notgithub.com/Org/Repo/pull/17',
    'https://github.com/', 'https://github.com/Org', 'https://github.com/Org/Repo/Pull/17',
    'https://github.com/Other/Repo/pull/17', 'https://github.com/Org/Other/pull/17',
    'https://github.com/Org/Repo/issues/17?next=/pull/17', 'https://github.com/Org/Repo/pull/?id=17',
    'https://github.com/Org/Repo/compare#branch', 'https://github.com/Org/Repo/pull/x17', page + '%2Ffiles',
  ])('refuses %j', url => {
    expect(isPullRequestUrlFor(url, 'Org/Repo')).toBe(false);
  });
});

describe('openPullRequest', () => {
  const open = vi.fn(async (_url: string) => {});
  const authorize = vi.fn(async () => {});

  it('checks the upstream then authorizes and opens only the normalized href', async () => {
    git.mockResolvedValueOnce('topic').mockResolvedValueOnce(remote);
    const raw = ' HTTPS://GITHUB.COM:443/Org/Repo/./pull/17 ';
    expect(await openPullRequest(dir, raw, open, authorize)).toEqual({ ok: true, message: '' });
    expect(git.mock.calls).toEqual([
      [['rev-parse', '--abbrev-ref', 'HEAD'], dir, 'open_pr'],
      [['remote', 'get-url', '--', 'fork'], dir, 'open_pr'],
    ]);
    expect(pushRemote).toHaveBeenCalledExactlyOnceWith(dir, 'topic');
    expect(authorize).toHaveBeenCalledBefore(open);
    expect(open).toHaveBeenCalledExactlyOnceWith(page);
  });

  it.each(['HEAD', null])('uses the fallback remote without a branch (%j)', async branch => {
    git.mockResolvedValueOnce(branch).mockResolvedValueOnce(remote);
    await openPullRequest(dir, page, open);
    expect(pushRemote).toHaveBeenCalledExactlyOnceWith(dir, undefined);
    expect(open).toHaveBeenCalledExactlyOnceWith(page);
  });

  it('opens the project origin when the current branch tracks a different GitHub fork', async () => {
    const originPage = 'https://github.com/acme/app/pull/17';
    const forkPage = 'https://github.com/me/app/pull/21';
    pushRemote.mockImplementation(async (_cwd, branch) => branch === 'topic' ? 'fork' : 'origin');
    git.mockImplementation(async ([command, , , name]) => command === 'rev-parse' ? 'topic'
      : name === 'fork' ? 'git@github.com:me/app.git' : 'https://github.com/acme/app.git');

    await expect(openPullRequest(dir, ' HTTPS://GITHUB.COM:443/acme/app/./pull/17 ', open, authorize)).resolves.toMatchObject({ ok: true });
    await expect(openPullRequest(dir, forkPage, open, authorize)).resolves.toMatchObject({ ok: true });
    await expect(openPullRequest(dir, 'https://github.com/other/app/pull/17', open, authorize)).resolves.toMatchObject({ ok: false });
    await expect(openPullRequest(dir, 'https://user@github.com/acme/app/pull/17', open, authorize)).resolves.toMatchObject({ ok: false });
    expect(pushRemote).toHaveBeenCalledWith(dir, undefined, 'pr_info', false);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(open.mock.calls).toEqual([[originPage], [forkPage]]);
  });

  it.each([
    [null, null, page],
    ['fork', null, page],
    ['fork', 'https://other.test/Org/Repo', page],
    ['fork', remote, 'https://github.com/Org/Other/pull/17'],
    ['fork', remote, 'https://evil.test/Org/Repo/pull/17'],
  ])('refuses before either effect for remote %j, URL %j and page %j', async (name, url, requested) => {
    git.mockResolvedValueOnce('topic').mockResolvedValueOnce(url);
    pushRemote.mockResolvedValue(name);
    expect(await openPullRequest(dir, requested, open, authorize)).toEqual({
      ok: false, message: expect.stringContaining('pull request on GitHub'),
    });
    expect(git).toHaveBeenCalledTimes(name ? 3 : 1);
    expect(authorize).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('propagates a late revocation without opening', async () => {
    git.mockResolvedValueOnce('topic').mockResolvedValueOnce(remote);
    authorize.mockRejectedValue(new Error('revoked'));
    await expect(openPullRequest(dir, page, open, authorize)).rejects.toThrow('revoked');
    expect(open).not.toHaveBeenCalled();
  });

  it('does not report success when the browser could not open the compare page', async () => {
    git.mockResolvedValueOnce('topic').mockResolvedValueOnce(remote);
    open.mockRejectedValue(new Error('browser unavailable'));
    const compare = 'https://github.com/Org/Repo/compare/main...topic?expand=1';
    await expect(openPullRequest(dir, compare, open)).rejects.toThrow('browser unavailable');
    expect(open).toHaveBeenCalledExactlyOnceWith(compare);
  });
});

describe('ghExec', () => {
  it('uses separate arguments, the shell environment and a bounded timeout, and trims output', async () => {
    ghResult(' \n result \t\r\n');
    expect(await ghExec(dir, ['pr', '--head=a; b'])).toBe('result');
    expect(exec).toHaveBeenCalledExactlyOnceWith('gh', ['pr', '--head=a; b'], {
      cwd: dir, encoding: 'utf-8', timeout: 10_000, env,
    }, expect.any(Function));
  });

  it('ignores partial stdout on failure', async () => {
    ghResult('invalid', new Error('timed out'));
    expect(await ghExec(dir, ['pr'])).toBeNull();
  });
});

describe('getPullRequestInfo', () => {
  const branch = 'feature/a#1';
  const compareUrl = 'https://github.com/Org/Repo/compare/release%2Fv1...feature%2Fa%231?expand=1';
  let probes: { url: string | null; ref: string | null; count: string | null };

  beforeEach(() => {
    probes = { url: remote, ref: 'commit', count: '3' };
    vi.mocked(resolveMergeBase).mockResolvedValue({ name: 'release/v1', sha: 'base' });
    git.mockImplementation(async ([command, flag]) => {
      if (command === 'remote') return probes.url;
      if (command === 'rev-list') return probes.count;
      if (flag === '--show-toplevel') return root;
      if (flag === '--abbrev-ref') return branch;
      if (flag === '--verify') return probes.ref;
      throw new Error('unexpected probe');
    });
  });

  it('uses the repository root and branch upstream, encodes refs, and reads the first open PR', async () => {
    ghResult(JSON.stringify([{ url: page, number: 17, state: 'OPEN' }, { url: page + '2' }]));
    expect(await getPullRequestInfo(dir)).toStrictEqual({
      available: true, branch, base: 'release/v1', remote: 'fork', hasRemote: true, github: true,
      pushed: true, unpushed: 3, compareUrl, pr: { url: page, number: 17, state: 'open' },
    });
    expect(pushRemote).toHaveBeenCalledExactlyOnceWith(root, branch);
    expect(resolveMergeBase).toHaveBeenCalledExactlyOnceWith(root);
    // The remote URL and ref probes can run in either order.
    expect(git.mock.calls).toEqual(expect.arrayContaining([
      [['rev-parse', '--show-toplevel'], dir, 'pr_info'],
      [['rev-parse', '--abbrev-ref', 'HEAD'], root, 'pr_info'],
      [['remote', 'get-url', '--', 'fork'], root, 'pr_info'],
      [['rev-parse', '--verify', '--quiet', 'refs/remotes/fork/feature/a#1'], root, 'pr_info'],
      [['rev-list', '--count', 'refs/remotes/fork/feature/a#1..HEAD'], root, 'pr_info'],
    ]));
    expect(exec).toHaveBeenCalledExactlyOnceWith('gh', [
      'pr', 'list', '--repo=Org/Repo', '--head=feature/a#1', '--state=open', '--limit=1', '--json=url,number,state',
    ], expect.objectContaining({ cwd: root }), expect.any(Function));
  });

  it('distinguishes a missing repository from a missing branch', async () => {
    git.mockResolvedValueOnce(null);
    expect(await getPullRequestInfo(dir)).toStrictEqual({ available: false });
    expect(git).toHaveBeenCalledTimes(1);
    expect(pushRemote).not.toHaveBeenCalled();
  });

  it.each([null, 'HEAD', '-flag', 'bad\0name'])('stops before remote probes on branch %j', async name => {
    git.mockResolvedValueOnce(root).mockResolvedValueOnce(name);
    expect(await getPullRequestInfo(dir)).toStrictEqual({ available: true });
    expect(pushRemote).not.toHaveBeenCalled();
    expect(resolveMergeBase).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('keeps the base without any remote and skips all remote reads', async () => {
    pushRemote.mockResolvedValue(null);
    expect(await getPullRequestInfo(dir)).toStrictEqual({
      available: true, branch, base: 'release/v1', remote: undefined, hasRemote: false,
      github: false, pushed: false, unpushed: undefined,
    });
    expect(git).toHaveBeenCalledTimes(2);
    expect(exec).not.toHaveBeenCalled();
  });

  it('counts a pushed branch on another host without contacting gh', async () => {
    probes.url = 'https://other.test/o/r';
    const info = await getPullRequestInfo(dir);
    expect(info).toMatchObject({ hasRemote: true, pushed: true, github: false, unpushed: 3 });
    expect(info).not.toHaveProperty('compareUrl');
    expect(exec).not.toHaveBeenCalled();
  });

  it('keeps the tracking ref if the URL and commit count reads fail', async () => {
    probes.url = null;
    probes.count = null;
    expect(await getPullRequestInfo(dir)).toStrictEqual({
      available: true, branch, base: 'release/v1', remote: 'fork', hasRemote: false,
      github: false, pushed: true, unpushed: 0,
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it('can find a PR without a base or remote ref and defaults absent fields', async () => {
    vi.mocked(resolveMergeBase).mockResolvedValue(null);
    probes.ref = null;
    ghResult(JSON.stringify([{ url: page }]));
    expect(await getPullRequestInfo(dir)).toStrictEqual({
      available: true, branch, base: undefined, remote: 'fork', hasRemote: true, github: true, pushed: false,
      unpushed: undefined, pr: { url: page, state: 'open', number: 0 },
    });
    expect(git).toHaveBeenCalledTimes(4);
  });

  it('lowercases the reported state even if the PR has since closed', async () => {
    ghResult(JSON.stringify([{ url: page, state: 'CLOSED', number: 17 }]));
    expect((await getPullRequestInfo(dir)).pr).toEqual({ url: page, state: 'closed', number: 17 });
  });

  it('discards even well-formed output on gh failure and still offers the compare page', async () => {
    ghResult(JSON.stringify([{ url: page }]), new Error('not signed in'));
    const info = await getPullRequestInfo(dir);
    expect(info.compareUrl).toBe(compareUrl);
    expect(info).not.toHaveProperty('pr');
  });

  it.each(['', 'broken', '{}', '[]', '[{}]', '[{"url":"https://github.com/Org/Other/pull/17"}]'])(
    'falls back to the compare URL for gh output %j', async raw => {
      ghResult(raw);
      const info = await getPullRequestInfo(dir);
      expect(info.compareUrl).toBe(compareUrl);
      expect(info).not.toHaveProperty('pr');
    },
  );
});
