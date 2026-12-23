import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({
  readInfo: vi.fn(), readLog: vi.fn(), readDiff: vi.fn(), readDiffSinceCommit: vi.fn(), readShowCommit: vi.fn(), readCommitDiff: vi.fn(),
  readBranchChanges: vi.fn(), readBranchLog: vi.fn(), readBranchFilePatch: vi.fn(), readPullRequestInfo: vi.fn(), readNumstat: vi.fn(),
  readHeadSha: vi.fn(), readGithubRepo: vi.fn(),
}));
vi.mock('./annex-git-read', () => reads);
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), homedir: () => '/Users/kim' }));

import { answerGitRead, formatGitFailure, readGitByName, type GitReadName } from './annex-git-routes';

const FOUND = { status: 200, body: { found: true } };
const failed = vi.fn();
const ask = (address: string) => {
  const query = new URL(address, 'http://localhost').searchParams;
  return readGitByName(address.split('?')[0] as GitReadName, { cwd: '/w', projectPath: '/p', query }, failed);
};

beforeEach(() => {
  failed.mockReset();
  for (const read of Object.values(reads)) read.mockReset().mockResolvedValue(FOUND);
});

describe('git reads by name', () => {
  it.each<[string, keyof typeof reads, unknown[]]>([
    ['info', 'readInfo', ['/w', '/p']],
    ['log', 'readLog', ['/w', 50, 0, '/p']],
    ['log?limit=7&offset=3', 'readLog', ['/w', 7, 3, '/p']],
    ['diff?file=a', 'readDiff', ['/w', 'a', false, 'repo', '/p']],
    ['diff?file=a&staged=true&pathScope=cwd', 'readDiff', ['/w', 'a', true, 'cwd', '/p']],
    ['diff?file=a&staged=1&base=beef', 'readDiffSinceCommit', ['/w', 'a', false, 'beef', 'cwd', '/p']],
    ['diff?file=a&staged=true&base=&pathScope=repo', 'readDiffSinceCommit', ['/w', 'a', true, '', 'repo', '/p']],
    ['show-commit?hash=beef', 'readShowCommit', ['/w', 'beef', '/p']],
    ['commit-diff?hash=beef&file=a%2Fb', 'readCommitDiff', ['/w', 'beef', 'a/b', '/p']],
    ['branch-changes', 'readBranchChanges', ['/w', undefined, false, '/p']],
    ['branch-changes?base=main&counts=true', 'readBranchChanges', ['/w', 'main', true, '/p']],
    ['branch-log?base=', 'readBranchLog', ['/w', undefined, '/p']],
    ['branch-log?base=main', 'readBranchLog', ['/w', 'main', '/p']],
    ['branch-file-patch?file=a', 'readBranchFilePatch', ['/w', 'a', undefined, '/p']],
    ['branch-file-patch?file=a&base=main', 'readBranchFilePatch', ['/w', 'a', 'main', '/p']],
    ['pull-request-info', 'readPullRequestInfo', ['/w', '/p']],
    ['diff-numstat', 'readNumstat', ['/w', null, '/p']],
    ['diff-numstat?base=', 'readNumstat', ['/w', '', '/p']],
    ['head-sha', 'readHeadSha', ['/w', '/p']],
    ['github-repo', 'readGithubRepo', ['/w']],
  ])('%s', async (address, read, args) => {
    expect(await ask(address)).toBe(FOUND);
    expect(Object.entries(reads).filter(([, each]) => each.mock.calls.length).map(([name, each]) => [name, each.mock.calls])).toEqual([[read, [args]]]);
    expect(failed).not.toHaveBeenCalled();
  });

  it.each([
    ['diff', 'file_required'],
    ['diff?file=&pathScope=host', 'file_required'],
    ['diff?file=a&pathScope=host', 'invalid_path_scope'],
    ['diff?file=a&pathScope=', 'invalid_path_scope'],
    ['show-commit', 'hash_required'],
    ['commit-diff?file=a', 'hash_and_file_required'],
    ['commit-diff?hash=beef', 'hash_and_file_required'],
    ['branch-file-patch', 'file_required'],
  ])('%s is refused as %s without asking git', async (address, error) => {
    expect(await ask(address)).toEqual({ status: 400, body: { error } });
    expect(Object.values(reads).some((read) => read.mock.calls.length)).toBe(false);
    expect(failed).not.toHaveBeenCalled();
  });

  it.each<[string, keyof typeof reads, string]>([
    ['info', 'readInfo', 'git_info_failed'],
    ['log', 'readLog', 'git_log_failed'],
    ['diff?file=a', 'readDiff', 'git_diff_failed'],
    ['diff?file=a&base=beef', 'readDiffSinceCommit', 'git_diff_failed'],
    ['show-commit?hash=a', 'readShowCommit', 'git_show_commit_failed'],
    ['commit-diff?hash=a&file=a', 'readCommitDiff', 'git_commit_diff_failed'],
    ['branch-changes', 'readBranchChanges', 'git_read_failed'],
    ['branch-log', 'readBranchLog', 'git_read_failed'],
    ['branch-file-patch?file=a', 'readBranchFilePatch', 'git_read_failed'],
    ['pull-request-info', 'readPullRequestInfo', 'git_read_failed'],
    ['diff-numstat', 'readNumstat', 'git_read_failed'],
    ['head-sha', 'readHeadSha', 'git_read_failed'],
    ['github-repo', 'readGithubRepo', 'git_read_failed'],
  ])('%s says so when git fails without a reason', async (address, read, error) => {
    const reason = new Error('');
    reads[read].mockRejectedValue(reason);
    expect(await ask(address)).toEqual({ status: 500, body: { error } });
    expect(failed.mock.calls).toEqual([[reason, error]]);
  });

  it('a read that fails before it starts is answered as well', async () => {
    const reason = Object.assign(new Error('x'), { code: 'EACCES' });
    expect(await answerGitRead('git_read_failed', () => { throw reason; }, failed)).toEqual({ status: 403, body: { error: 'git_permission_denied' } });
    expect(failed.mock.calls).toEqual([[reason, 'git_read_failed']]);
  });
});

describe('what a controller is told when git fails', () => {
  const failure = (message: string, more: object = {}) => formatGitFailure(Object.assign(new Error(message), more), 'fallback');

  it.each<[string, string, object, number, string]>([
    ['too much output, by its code', '', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 413, 'git_output_too_large'],
    ['too much output, by its message', 'stdout maxBuffer length exceeded', {}, 413, 'git_output_too_large'],
    ['too much output from a stopped git', 'stdout maxBuffer length exceeded', { killed: true }, 413, 'git_output_too_large'],
    ['too slow, by its code', '', { code: 'ETIMEDOUT' }, 504, 'git_timeout'],
    ['too slow, stopped', '', { killed: true }, 504, 'git_timeout'],
    ['no access', '', { code: 'EACCES' }, 403, 'git_permission_denied'],
    ['not permitted', '', { code: 'EPERM' }, 403, 'git_permission_denied'],
    ['no repository', 'fatal: Not a git repository (or any parent)', {}, 409, 'not_git_repo'],
    ['a locked index', "fatal: '/Users/kim/p/.git/index.lock' exists", {}, 409, 'git_repo_locked'],
    ['another lock', "Unable to create '/Users/kim/p/.git/HEAD.lock'", {}, 409, 'git_repo_locked'],
    ['an unknown revision', "ambiguous argument 'x': unknown revision", {}, 404, 'commit_not_found'],
    ['a bad revision', "bad revision 'x'", {}, 404, 'commit_not_found'],
    ['a bad object', 'bad object x', {}, 404, 'commit_not_found'],
    ['no such name', 'Not a valid object name x', {}, 404, 'commit_not_found'],
    ['an ambiguous name', "ambiguous argument 'x'", {}, 400, 'invalid_ref'],
    ['no git', 'spawn git ENOENT', { code: 'ENOENT' }, 500, 'git_not_available'],
  ])('%s', (_name, message, more, status, error) => {
    expect(failure(message, more)).toEqual({ status, body: { error } });
  });

  it.each<[unknown]>([[undefined], [null], ['git said no'], [{ killed: 'yes' }], [new Error('')]])('%s has no words to pass on', (reason) => {
    expect(formatGitFailure(reason, 'fallback')).toEqual({ status: 500, body: { error: 'fallback' } });
  });

  it.each([
    ["could not open '/Users/kim/My Files/a.txt' now", "could not open '<path>' now"],
    ['could not open "C:\\Users\\kim\\a b.txt" now', 'could not open "<path>" now'],
    ['could not open `/Users/kim/a b` or `/srv/x`', 'could not open `<path>` or `<path>`'],
    ["at /Users/o'brien/repo in full", 'at <path>'],
    ["at '/Users/o'brien/x' again", "at '<path>' again"],
    ['see file:///Users/kim/a b', 'see <path>'],
    ['at D:/work/a b', 'at <path>'],
    ['at \\\\server\\share\\a', 'at <path>'],
    ['at /opt/x\n  and   more', 'at <path> and more'],
    ['see https://example.com', 'see https://example.com'],
  ])('%s', (message, error) => {
    expect(failure(message)).toEqual({ status: 500, body: { error } });
  });

  it('keeps a long message short', () => {
    expect(failure('x '.repeat(200))).toEqual({ status: 500, body: { error: `${'x '.repeat(128)}…` } });
    expect(failure('y'.repeat(256))).toEqual({ status: 500, body: { error: 'y'.repeat(256) } });
  });
});
