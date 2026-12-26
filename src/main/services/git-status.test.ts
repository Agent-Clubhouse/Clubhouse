import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTR } from '../../shared/telemetry/attributes';
import type { GitInfo } from '../../shared/types';
import { isTelemetryActive, replaySpan, tel } from '../telemetry/facade';
import type { GitFailure } from '../telemetry/workspace';
import { NUMSTAT_MAX_BUFFER, run, runResultDetailed } from './git-exec';
import { chooseRemote } from './git-remotes';
import { probeGitRepo, resolveRepoTopRoot } from './git-repo';
import { classifyStatusSessionConfigRow } from './git-session-config';
import { getGitInfo, parseLogLines } from './git-status';

vi.mock('../telemetry/facade', () => ({ isTelemetryActive: vi.fn(), replaySpan: vi.fn(), tel: { count: vi.fn() } }));
vi.mock('./git-exec', () => ({ run: vi.fn(), runResultDetailed: vi.fn(), NUMSTAT_MAX_BUFFER: 16777216 }));
vi.mock('./git-remotes', () => ({ chooseRemote: vi.fn() }));
vi.mock('./git-repo', () => ({ probeGitRepo: vi.fn(), resolveRepoTopRoot: vi.fn() }));
vi.mock('./git-session-config', async original => ({
  ...await original<typeof import('./git-session-config')>(),
  classifyStatusSessionConfigRow: vi.fn(),
}));

const root = path.resolve('checkout');
const cwd = path.join(root, 'client');
const empty: GitInfo = {
  branch: '', branches: [], status: [], log: [], hasGit: false, ahead: 0, behind: 0,
  remote: '', stashCount: 0, hasConflicts: false,
};
const ok = (message: string) => ({ value: { ok: true, message } });
const fail = (errorType: GitFailure['errorType']) => ({
  value: { ok: false, message: 'git diagnostic' }, failure: { errorType, timedOut: errorType === 'timeout' },
});

function checkout(status: string | ReturnType<typeof fail>, branch = ok('main'), output: Record<string, string> = {}) {
  const files = typeof status === 'string' ? ok(status) : status;
  vi.mocked(runResultDetailed).mockImplementation(async ([cmd]) => cmd === 'rev-parse' ? branch : files);
  vi.mocked(run).mockImplementation(async ([cmd]) => output[cmd] ?? '');
}

beforeEach(() => {
  vi.mocked(probeGitRepo).mockResolvedValue({ inside: true });
  vi.mocked(resolveRepoTopRoot).mockResolvedValue(root);
  vi.mocked(chooseRemote).mockResolvedValue(null);
  vi.mocked(isTelemetryActive).mockReturnValue(false);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('parseLogLines', () => {
  it('skips empty lines and preserves punctuation, whitespace and literal escapes', () => {
    expect(parseLogLines('\nabcdef|||abc||| fix | x || y \\n |||Zoë|||now\n\n123|||1||||||A|||yesterday\n')).toStrictEqual([
      { hash: 'abcdef', shortHash: 'abc', subject: ' fix | x || y \\n ', author: 'Zoë', date: 'now' },
      { hash: '123', shortHash: '1', subject: '', author: 'A', date: 'yesterday' },
    ]);
  });

  it('keeps the first five fields verbatim and leaves missing columns undefined', () => {
    expect(parseLogLines(' broken \nh|||s|||one|||two|||three|||four')).toStrictEqual([
      { hash: ' broken ', shortHash: undefined, subject: undefined, author: undefined, date: undefined },
      { hash: 'h', shortHash: 's', subject: 'one', author: 'two', date: 'three' },
    ]);
  });
});

describe('getGitInfo', () => {
  it('distinguishes a non-repository from a failed probe without reading any refs or files', async () => {
    vi.mocked(probeGitRepo).mockResolvedValueOnce({ inside: false }).mockResolvedValueOnce({ error: fail('timeout').failure });
    expect(await getGitInfo(cwd)).toStrictEqual(empty);
    expect(await getGitInfo(cwd)).toStrictEqual({ ...empty, hasGit: true, statusError: 'timeout' });
    expect(runResultDetailed).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('combines branch, stash, log and selected remote counts with NUL-delimited changes', async () => {
    checkout(' M spaced name\0M  staged\0?? new\nfile\0UU merge\0RM 新\0old name\0', ok('topic'), {
      branch: '  main\n* topic\n\n  release  ', remote: 'origin\nfork', 'rev-list': '12\t3',
      stash: 'stash@{0}: first\n\nstash@{1}: second', log: 'abcdef|||abc|||message|||Jo|||today',
    });
    vi.mocked(chooseRemote).mockResolvedValue('fork');

    expect(await getGitInfo(cwd)).toStrictEqual({
      branch: 'topic', branches: ['main', 'topic', 'release'], hasGit: true, hasConflicts: true,
      remote: 'fork', ahead: 3, behind: 12, stashCount: 2,
      log: [{ hash: 'abcdef', shortHash: 'abc', subject: 'message', author: 'Jo', date: 'today' }],
      status: [
        { path: 'spaced name', status: 'M', staged: false },
        { path: 'staged', status: 'M', staged: true },
        { path: 'new\nfile', status: '??', staged: false },
        { path: 'merge', status: 'UU', staged: true },
        { path: '新', origPath: 'old name', status: 'RM', staged: true },
      ],
    });
    expect(chooseRemote).toHaveBeenCalledWith(cwd, 'origin\nfork', 'topic', 'status', false);
    expect(runResultDetailed).toHaveBeenCalledWith(
      ['status', '--porcelain=v1', '-z', '-uall'], cwd, undefined, 'status', true, NUMSTAT_MAX_BUFFER, false, false,
    );
    expect(run).toHaveBeenCalledWith(['log', '--oneline', '--format=%H|||%h|||%s|||%an|||%ar', '-20'], cwd, 'status', false, false);
    expect(run).toHaveBeenCalledWith(['rev-list', '--left-right', '--count', 'fork/topic...HEAD'], cwd, 'status', false, false);
    expect(resolveRepoTopRoot).not.toHaveBeenCalled();
    expect(tel.count).not.toHaveBeenCalled();
  });

  it('requests coalescing for every read but passes a literal pathspec only to status and log', async () => {
    const prefix = 'pkg/a[1]';
    checkout('UU pkg/a[1]2/out\0R  pkg/a[1]/in\0other/old\0R  pkg/a[1]/new\0pkg/a[1]/old\0', ok('main'), { remote: 'origin' });
    vi.mocked(chooseRemote).mockResolvedValue('origin');
    const info = await getGitInfo(cwd, prefix, true);
    expect(info.status).toStrictEqual([
      { path: 'pkg/a[1]/in', status: 'R', staged: true },
      { path: 'pkg/a[1]/new', origPath: 'pkg/a[1]/old', status: 'R', staged: true },
    ]);
    expect(info.hasConflicts).toBe(false);
    expect(probeGitRepo).toHaveBeenCalledWith(cwd, true);
    expect(runResultDetailed).toHaveBeenCalledWith(
      ['rev-parse', '--abbrev-ref', 'HEAD'], cwd, undefined, 'status', false, undefined, false, true,
    );
    expect(runResultDetailed).toHaveBeenCalledWith(
      ['status', '--porcelain=v1', '-z', '-uall', '--', prefix], cwd, undefined, 'status', true, NUMSTAT_MAX_BUFFER, true, true,
    );
    for (const args of [
      ['branch', '--no-color'], ['remote'], ['stash', 'list'], ['rev-list', '--left-right', '--count', 'origin/main...HEAD'],
    ]) {
      expect(run).toHaveBeenCalledWith(args, cwd, 'status', false, true);
    }
    expect(run).toHaveBeenCalledWith(
      ['log', '--oneline', '--format=%H|||%h|||%s|||%an|||%ar', '-20', '--', prefix], cwd, 'status', true, true,
    );
    expect(chooseRemote).toHaveBeenCalledWith(cwd, 'origin', 'main', 'status', true);
  });

  it('rejects unsafe path prefixes before probing', async () => {
    for (const prefix of ['../escape', 'a/.Git/objects', 'x\\y', 'a\0b']) {
      await expect(getGitInfo(cwd, prefix)).rejects.toThrow('Invalid path prefix');
    }
    expect(probeGitRepo).not.toHaveBeenCalled();
  });

  it('classifies session config changes against one top root and omits generated files', async () => {
    checkout(' M .mcp.json\0R  moved\0.codex/config.toml\0');
    vi.mocked(classifyStatusSessionConfigRow).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await getGitInfo(cwd)).status).toStrictEqual([
      { path: 'moved', status: 'R', staged: true, origPath: '.codex/config.toml' },
    ]);
    expect(resolveRepoTopRoot).toHaveBeenCalledExactlyOnceWith(cwd, 'status');
    expect(vi.mocked(classifyStatusSessionConfigRow).mock.calls).toEqual([
      [root, ' ', 'M', 'M', '.mcp.json', undefined],
      [root, 'R', ' ', 'R', 'moved', '.codex/config.toml'],
    ]);
  });

  it('propagates a session config refusal', async () => {
    checkout('UU .mcp.json\0');
    vi.mocked(classifyStatusSessionConfigRow).mockRejectedValue(new Error('conflicted config'));
    await expect(getGitInfo(cwd)).rejects.toThrow('conflicted config');
  });

  it('retains detached HEAD and tolerates remote selection failure', async () => {
    checkout('', ok('HEAD'), { branch: '* (HEAD detached at abcd)\n  main', remote: 'bad' });
    vi.mocked(chooseRemote).mockRejectedValue(new Error('invalid remote'));
    expect(await getGitInfo(cwd)).toStrictEqual({
      ...empty, hasGit: true, branch: 'HEAD', branches: ['(HEAD detached at abcd)', 'main'],
    });
    expect(chooseRemote).toHaveBeenCalledWith(cwd, 'bad', 'HEAD', 'status', false);
    expect(vi.mocked(run).mock.calls.map(([args]) => args[0])).not.toContain('rev-list');
  });

  it('falls back independently for invalid or missing tracking counts', async () => {
    vi.mocked(chooseRemote).mockResolvedValue('origin');
    checkout('', ok('main'), { remote: 'origin', 'rev-list': 'invalid   6' });
    expect(await getGitInfo(cwd)).toMatchObject({ behind: 0, ahead: 6 });
    checkout('', ok('main'), { remote: 'origin', 'rev-list': '4' });
    expect(await getGitInfo(cwd)).toMatchObject({ behind: 4, ahead: 0 });
  });

  it('suppresses the file list and remote selection on an unborn HEAD', async () => {
    checkout('?? initial\0', fail('nonzero_exit'));
    expect(await getGitInfo(cwd)).toStrictEqual({ ...empty, hasGit: true, statusError: 'failed' });
    expect(chooseRemote).not.toHaveBeenCalled();
  });

  it('gives a status buffer failure precedence over a branch timeout', async () => {
    checkout(fail('max_buffer'), fail('timeout'));
    expect(await getGitInfo(cwd)).toStrictEqual({ ...empty, hasGit: true, statusError: 'too_large' });
  });

  it('reports a branch timeout even when status succeeds, and drops the partial changes', async () => {
    checkout('UU conflict\0', fail('timeout'), { branch: '  main' });
    expect(await getGitInfo(cwd)).toStrictEqual({ ...empty, hasGit: true, branches: ['main'], statusError: 'timeout' });
  });

  it('keeps branch and tracking information when only status fails', async () => {
    checkout(fail('timeout'), ok('main'), { remote: 'origin', 'rev-list': '2 5' });
    vi.mocked(chooseRemote).mockResolvedValue('origin');
    expect(await getGitInfo(cwd)).toStrictEqual({
      ...empty, branch: 'main', remote: 'origin', behind: 2, ahead: 5, hasGit: true, statusError: 'timeout',
    });
  });

  it('preserves scoped coalesced reads with telemetry and skips the slow span at exactly two seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 100 });
    vi.mocked(isTelemetryActive).mockReturnValue(true);
    checkout('AA pkg/conflict\0?? elsewhere\0');
    vi.mocked(chooseRemote).mockImplementation(async () => { vi.setSystemTime(2100); return null; });
    expect(await getGitInfo(cwd, 'pkg', true)).toMatchObject({
      hasConflicts: true, status: [{ path: 'pkg/conflict', status: 'AA', staged: true }],
    });
    expect(probeGitRepo).toHaveBeenCalledWith(cwd, true);
    expect(tel.count).toHaveBeenCalledWith('clubhouse.git.status.duration', 2, [ATTR.gitStatusFileCount('1-9')]);
    expect(replaySpan).not.toHaveBeenCalled();
  });

  it('reports poll duration in seconds and replays slow polls with bucketed counts', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 100 });
    vi.mocked(isTelemetryActive).mockReturnValue(true);
    checkout('?? new\0');
    vi.mocked(chooseRemote).mockImplementation(async () => { vi.setSystemTime(2101); return null; });
    expect((await getGitInfo(cwd)).status).toHaveLength(1);
    const attrs = [ATTR.gitStatusFileCount('1-9')];
    expect(vi.mocked(tel.count).mock.calls).toEqual([
      ['clubhouse.git.status.polls'], ['clubhouse.git.status.duration', 2.001, attrs],
    ]);
    expect(replaySpan).toHaveBeenCalledWith({ name: 'clubhouse.git.status.slow', startMs: 100, endMs: 2101, attrs, outcome: 'ok' });
  });
});
