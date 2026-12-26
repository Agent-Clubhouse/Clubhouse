import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { ATTR, type TelAttr } from '../../shared/telemetry/attributes';
import { SESSION_CONFIG_EXCLUDE_SPECS, SessionConfigRefusalError } from './clubhouse-session-config';
import { NUMSTAT_MAX_BUFFER } from './git-exec';
import type { SessionConfigSide } from './git-session-config';

interface CapturedFlow {
  name: string;
  spanAttrs: TelAttr[];
  classification: unknown;
}

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  gitExec: vi.fn(),
  runResultDetailed: vi.fn(),
  tryGitExec: vi.fn(),
  invalidateGitQueryCache: vi.fn(),
  readSessionConfigSide: vi.fn(),
  readSessionConfigTreeSide: vi.fn(),
  isTelemetryActive: vi.fn(() => false),
  telCount: vi.fn(),
  flows: [] as CapturedFlow[],
  telFlow: vi.fn(
    async (
      name: string,
      _opts: unknown,
      fn: (span: { set: (...a: TelAttr[]) => void }) => Promise<unknown>,
      extras?: { classify?: (val: unknown) => unknown },
    ) => {
      const spanAttrs: TelAttr[] = [];
      const val = await fn({ set: (...a: TelAttr[]) => spanAttrs.push(...a) });
      mocks.flows.push({ name, spanAttrs, classification: extras?.classify?.(val) });
      return val;
    },
  ),
}));

vi.mock('child_process', () => ({
  execFile: mocks.execFile,
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../telemetry/facade', () => ({
  isTelemetryActive: mocks.isTelemetryActive,
  tel: {
    count: mocks.telCount,
    flow: mocks.telFlow,
  },
}));

vi.mock('./git-exec', async () => {
  const actual = await vi.importActual<typeof import('./git-exec')>('./git-exec');
  return {
    ...actual,
    gitExec: mocks.gitExec,
    runResultDetailed: mocks.runResultDetailed,
    tryGitExec: mocks.tryGitExec,
    invalidateGitQueryCache: mocks.invalidateGitQueryCache,
    opRun: (op: string, args: string[], cwd: string) =>
      actual.gitOp(op as Parameters<typeof actual.gitOp>[0], () =>
        mocks.runResultDetailed(args, cwd, undefined, op),
      ),
  };
});

vi.mock('./git-session-config', async () => {
  const actual = await vi.importActual<typeof import('./git-session-config')>('./git-session-config');
  return {
    ...actual,
    readSessionConfigSide: mocks.readSessionConfigSide,
    readSessionConfigTreeSide: mocks.readSessionConfigTreeSide,
  };
});

import {
  checkout,
  commit,
  discardFile,
  stage,
  stageAll,
  stash,
  stashPop,
  unknownBranch,
  unstage,
  unstageAll,
} from './git-changes';

const MINE = { command: 'npx', args: ['-y', '@example/user-mcp'] };
const GENERATED = {
  command: 'node',
  args: ['/Applications/Clubhouse.app/Contents/Resources/bridge/clubhouse-mcp-bridge.js'],
  env: { CLUBHOUSE_HOOK_NONCE: 'test-nonce' },
};
const ONLY_MINE = JSON.stringify({ mcpServers: { mine: MINE } }, null, 2);
const ONLY_MINE_V2 = JSON.stringify({ mcpServers: { mine: MINE, second: MINE } }, null, 2);
const ONLY_GENERATED = JSON.stringify({ mcpServers: { clubhouse: GENERATED } }, null, 2);
const MIXED_SAME_AS_HEAD = JSON.stringify({ mcpServers: { mine: MINE, clubhouse: GENERATED } }, null, 2);
const MIXED_NEW_USER = JSON.stringify({ mcpServers: { mine: MINE, second: MINE, clubhouse: GENERATED } }, null, 2);
const EMPTIED = JSON.stringify({ mcpServers: {} }, null, 2);

let tempDir: string;

function mockHashObject(oid = 'a'.repeat(40), opts?: { error?: Error; stderr?: string }) {
  const calls: Array<{ cmd: string; args: string[]; execOpts: Record<string, unknown>; stdinText: string }> = [];
  mocks.execFile.mockImplementation(
    (
      cmd: string,
      args: string[],
      execOpts: Record<string, unknown>,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const stdin = Object.assign(new EventEmitter(), {
        end: vi.fn((content: string) => {
          calls.push({ cmd, args, execOpts, stdinText: content });
          queueMicrotask(() => {
            if (opts?.error) cb(opts.error, '', opts.stderr ?? '');
            else cb(null, `  ${oid}\n`, '');
          });
          return content;
        }),
      });
      return { stdin };
    },
  );
  return calls;
}

function lastFlow(): CapturedFlow {
  return mocks.flows[mocks.flows.length - 1];
}

beforeEach(() => {
  tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-changes-')));
  mocks.flows.length = 0;
  mocks.isTelemetryActive.mockReturnValue(false);
  mocks.tryGitExec.mockResolvedValue(null);
  mocks.gitExec.mockResolvedValue('');
  mocks.runResultDetailed.mockResolvedValue({ value: { ok: true, message: '' } });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  removeTestTempDirSync(tempDir);
});

describe('basic git change commands and argument validation', () => {
  it('returns refused attempt from unknownBranch', () => {
    expect(unknownBranch()).toEqual({
      value: { ok: false, message: 'Could not determine the current branch. Refresh git status and try again.' },
      failure: { errorType: 'validation', timedOut: false },
    });
  });

  it('checkout validates branch names, passes trailing --, records span, and rewrites only line-anchored invalid-reference failures', async () => {
    await expect(checkout(tempDir, '-bad')).rejects.toThrow('Invalid branch name');
    expect(lastFlow().name).toBe('clubhouse.git.checkout');

    mocks.runResultDetailed.mockResolvedValueOnce({ value: { ok: true, message: 'fatal: invalid reference: ignored-on-ok' } });
    expect(await checkout(tempDir, 'feature/x')).toEqual({ ok: true, message: 'fatal: invalid reference: ignored-on-ok' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['checkout', 'feature/x', '--'], tempDir, undefined, 'checkout');

    // Multiline error with fatal: invalid reference: on second line IS rewritten (/m flag)
    mocks.runResultDetailed.mockResolvedValueOnce({
      value: { ok: false, message: 'warning: note\nfatal: invalid reference: nope' },
      failure: { errorType: 'nonzero_exit', timedOut: false },
    });
    expect(await checkout(tempDir, 'nope')).toEqual({ ok: false, message: "There's no branch named nope." });

    // Mid-line match is NOT rewritten (^ anchor)
    mocks.runResultDetailed.mockResolvedValueOnce({
      value: { ok: false, message: 'prefix fatal: invalid reference: nope' },
      failure: { errorType: 'nonzero_exit', timedOut: false },
    });
    expect(await checkout(tempDir, 'nope')).toEqual({ ok: false, message: 'prefix fatal: invalid reference: nope' });
  });

  it('validates file paths on stage, unstage, and discardFile without touching files outside the repo', async () => {
    const repoDir = path.join(tempDir, 'repo');
    fs.mkdirSync(repoDir);
    const sentinel = path.join(tempDir, 'escape.txt');
    fs.writeFileSync(sentinel, 'do-not-delete', 'utf-8');
    const unlinkSpy = vi.spyOn(fs.promises, 'unlink');

    await expect(stage(repoDir, '../escape.txt')).rejects.toThrow('Invalid file path');
    expect(lastFlow().name).toBe('clubhouse.git.stage');

    await expect(unstage(repoDir, '../escape.txt')).rejects.toThrow('Invalid file path');
    expect(lastFlow().name).toBe('clubhouse.git.unstage');

    await expect(discardFile(repoDir, '../escape.txt', true)).rejects.toThrow('Invalid file path');
    expect(lastFlow().name).toBe('clubhouse.git.discard');
    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(sentinel, 'utf-8')).toBe('do-not-delete');
  });

  it('stage, unstage, commit, unstageAll, stash, stashPop delegate with expected args, spans, and literalPathspecs', async () => {
    expect(await stage(tempDir, 'file.txt')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['add', '--', 'file.txt'], tempDir, undefined, 'stage', false, undefined, true);
    expect(lastFlow().name).toBe('clubhouse.git.stage');

    expect(await unstage(tempDir, 'file.txt')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['reset', 'HEAD', '--', 'file.txt'], tempDir, undefined, 'unstage', false, undefined, true);

    expect(await commit(tempDir, 'feat: test')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['commit', '-m', 'feat: test'], tempDir, undefined, 'commit');

    expect(await unstageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['reset', 'HEAD'], tempDir, undefined, 'unstage_all');

    expect(await stash(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['stash'], tempDir, undefined, 'stash');

    expect(await stashPop(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['stash', 'pop'], tempDir, undefined, 'stash_pop');
  });

  it('discardFile unlinks untracked files, invalidates cache before/after both success and error, and restores tracked files', async () => {
    const file = path.join(tempDir, 'untracked.txt');
    fs.writeFileSync(file, 'hello', 'utf-8');

    expect(await discardFile(tempDir, 'untracked.txt', true)).toEqual({
      ok: true,
      message: 'Deleted untracked file',
    });
    expect(fs.existsSync(file)).toBe(false);
    expect(mocks.invalidateGitQueryCache).toHaveBeenCalledTimes(2);
    expect(lastFlow().name).toBe('clubhouse.git.discard');

    mocks.invalidateGitQueryCache.mockClear();
    const missingRes = await discardFile(tempDir, 'does-not-exist.txt', true);
    expect(missingRes.ok).toBe(false);
    expect(missingRes.message.length).toBeGreaterThan(0);
    expect(mocks.invalidateGitQueryCache).toHaveBeenCalledTimes(2);
    expect(lastFlow().classification).toEqual({ error: 'nonzero_exit' });

    // Error without message falls back to 'Failed to delete file' and still invalidates cache before AND after failed unlink
    const order: string[] = [];
    mocks.invalidateGitQueryCache.mockImplementation(() => {
      order.push('invalidate');
    });
    vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async () => {
      order.push('unlink');
      throw {};
    });
    const noMsgRes = await discardFile(tempDir, 'err.txt', true);
    expect(noMsgRes).toEqual({ ok: false, message: 'Failed to delete file' });
    expect(order).toEqual(['invalidate', 'unlink', 'invalidate']);
    expect(lastFlow().classification).toEqual({ error: 'nonzero_exit' });

    expect(await discardFile(tempDir, 'tracked.txt', false)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['restore', '--', 'tracked.txt'], tempDir, undefined, 'discard', false, undefined, true);
  });

  it('routes staging a directory through stageOwnChanges with literal pathspec and all session-config exclusions', async () => {
    const subDir = path.join(tempDir, 'packages');
    fs.mkdirSync(subDir);

    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M packages/a.ts\0' } })
      .mockResolvedValueOnce({ value: { ok: true, message: '' } });

    expect(await stage(tempDir, 'packages')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed.mock.calls[1][0]).toEqual(['status', '--porcelain=v1', '-z', '-uall', '--', ':(literal)packages']);
    expect(SESSION_CONFIG_EXCLUDE_SPECS.length).toBeGreaterThan(0);
    expect(mocks.runResultDetailed.mock.calls[2][0]).toEqual([
      'add', '-A', '--', ':(literal)packages', ...SESSION_CONFIG_EXCLUDE_SPECS,
    ]);
    expect(mocks.tryGitExec).not.toHaveBeenCalled();
  });
});

describe('stageOwnChanges top-level routing, rev-parse, status, and writeBlobFor', () => {
  it('short-circuits when rev-parse or status fails, and falls back to dirPath when rev-parse returns relative path', async () => {
    mocks.runResultDetailed.mockResolvedValueOnce({ value: { ok: false, message: 'not a repo' }, failure: { errorType: 'not_a_repo', timedOut: false } });
    expect(await stageAll(tempDir)).toEqual({ ok: false, message: 'not a repo' });
    expect(lastFlow().name).toBe('clubhouse.git.stage_all');
    expect(mocks.runResultDetailed).toHaveBeenCalledWith(['rev-parse', '--show-toplevel'], tempDir, undefined, 'stage_all');

    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: 'relative-path' } })
      .mockResolvedValueOnce({ value: { ok: false, message: 'status failed' }, failure: { errorType: 'nonzero_exit', timedOut: false } });
    expect(await stageAll(tempDir)).toEqual({ ok: false, message: 'status failed' });
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(
      ['status', '--porcelain=v1', '-z', '-uall', '--', '.'],
      tempDir,
      undefined,
      'stage_all',
      true,
      NUMSTAT_MAX_BUFFER,
    );
  });

  it('uses topRoot for stageAll from a subfolder, and dirPath when staging a single named config with 0 status rows', async () => {
    const subDir = path.join(tempDir, 'sub');
    fs.mkdirSync(subDir);

    // stageAll from subfolder runs status & add -A at topRoot
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: '' } })
      .mockResolvedValueOnce({ value: { ok: true, message: '' } });
    expect(await stageAll(subDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed.mock.calls[1][1]).toBe(tempDir);
    expect(mocks.runResultDetailed.mock.calls[2][1]).toBe(tempDir);

    // Single named session config with 0 matching status rows delegates straight to git add -- filePath at dirPath
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: '' } })
      .mockResolvedValueOnce({ value: { ok: true, message: '' } });
    expect(await stage(subDir, '.mcp.json')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed.mock.calls[4][1]).toBe(subDir);
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(['add', '--', '.mcp.json'], subDir, undefined, 'stage', false, undefined, true);
  });

  it('preserves executable 100755 mode, restores skip-worktree & assume-unchanged index marks, and records writeBlobFor telemetry', async () => {
    const hashCalls = mockHashObject('b'.repeat(40));
    mocks.isTelemetryActive.mockReturnValue(true);
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      const current = now;
      now += 1_500;
      return current;
    });

    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });

    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: MIXED_NEW_USER } satisfies SessionConfigSide);
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100755', oid: '1'.repeat(40) });
    // 's ' sets BOTH skip-worktree (S/s) and assume-unchanged (lowercase)
    mocks.gitExec.mockResolvedValueOnce('s .mcp.json\0');

    const res = await stage(tempDir, '.mcp.json');
    expect(res).toEqual({ ok: true, message: '' });
    expect(hashCalls).toHaveLength(1);
    expect(hashCalls[0].cmd).toBe('git');
    expect(hashCalls[0].args).toEqual(['hash-object', '-w', '--stdin', '--path', '.mcp.json']);
    expect(hashCalls[0].execOpts).toEqual({ cwd: tempDir, encoding: 'utf-8', timeout: 30000 });
    expect(JSON.parse(hashCalls[0].stdinText)).toEqual(JSON.parse(ONLY_MINE_V2));

    expect(mocks.telCount).toHaveBeenCalledWith(
      'clubhouse.git.subprocess.duration',
      1.5,
      [ATTR.gitOp('stage')],
    );
    expect(mocks.gitExec).toHaveBeenCalledWith(['ls-files', '-v', '-z', '--', '.mcp.json'], tempDir, undefined, 'stage', undefined, true);
    expect(mocks.runResultDetailed.mock.calls.slice(2).map((c) => c[0])).toEqual([
      ['update-index', '--add', '--cacheinfo', `100755,${'b'.repeat(40)},.mcp.json`],
      ['update-index', '--skip-worktree', '--', '.mcp.json'],
      ['update-index', '--assume-unchanged', '--', '.mcp.json'],
    ]);
  });

  it('classifies writeBlobFor errors with classifyGitFailure and SessionConfigRefusalError as validation', async () => {
    const timeoutErr = Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' });
    mockHashObject('b'.repeat(40), { error: timeoutErr, stderr: 'hash-object timed out' });
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: MIXED_NEW_USER });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) });

    const errRes = await stage(tempDir, '.mcp.json');
    expect(errRes).toEqual({ ok: false, message: 'hash-object timed out Nothing was staged.' });
    expect(mocks.runResultDetailed.mock.calls.map((c) => c[0][0])).toEqual(['rev-parse', 'status']);
    expect(lastFlow().classification).toEqual({ error: 'timeout' });
    expect(lastFlow().spanAttrs).toContainEqual(ATTR.gitTimedOut(true));
    expect(mocks.telCount).not.toHaveBeenCalled();

    // SessionConfigRefusalError classifies as validation (not timedOut) and runs ZERO index-mutating commands
    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0' } });
    mocks.readSessionConfigSide.mockRejectedValueOnce(new SessionConfigRefusalError('invalid_json', '.mcp.json'));

    const refRes = await stageAll(tempDir);
    expect(refRes.ok).toBe(false);
    expect(refRes.message).toContain('Nothing was staged.');
    expect(mocks.runResultDetailed.mock.calls.map((c) => c[0][0])).toEqual(['rev-parse', 'status']);
    expect(lastFlow().classification).toEqual({ error: 'validation' });
    expect(lastFlow().spanAttrs).toContainEqual(ATTR.gitTimedOut(false));
  });

  it('handles named session config with 0 steps: succeeds when all rows are already staged (y === " "), refuses otherwise', async () => {
    // Already staged (M  .mcp.json), worktree clean -> returns ok: true without running add -A
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'M  .mcp.json\0' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE });

    expect(await stage(tempDir, '.mcp.json')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenCalledTimes(2);

    // Worktree only has generated entries -> validation refusal
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: '?? .mcp.json\0' } });
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED })
      .mockResolvedValueOnce({ link: null, raw: null });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce(null);

    const refRes = await stage(tempDir, '.mcp.json');
    expect(refRes.ok).toBe(false);
    expect(refRes.message).toContain('Nothing left to stage in ".mcp.json"');
    expect(lastFlow().classification).toEqual({ error: 'validation' });
    expect(lastFlow().spanAttrs).toContainEqual(ATTR.gitTimedOut(false));
  });
});

describe('planSessionConfigStaging branch matrix', () => {
  it('handles renamed session configs: refuses omit/replace destinations, removes origPath on y=R, and continues to later rows', async () => {
    // 1. Renamed to non-config path with generated-only ('omit') content -> refuses session_config_renamed
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'R  notes.json\0.mcp.json\0' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED });

    const omitRename = await stageAll(tempDir);
    expect(omitRename.ok).toBe(false);
    expect(omitRename.message).toContain('Remove generated Clubhouse entries from the renamed config file');
    expect(mocks.readSessionConfigSide).toHaveBeenCalledWith(tempDir, 'notes.json', 'index', '.mcp.json');
    expect(mocks.runResultDetailed.mock.calls.map((c) => c[0][0])).toEqual(['rev-parse', 'status']);

    // 2. Renamed with mixed ('replace') content in worktree -> refuses session_config_renamed without staging anything
    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'RM notes.json\0.mcp.json\0' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: MIXED_NEW_USER });

    const replaceRename = await stageAll(tempDir);
    expect(replaceRename.ok).toBe(false);
    expect(replaceRename.message).toContain('notes.json');
    expect(mocks.readSessionConfigSide).toHaveBeenCalledWith(tempDir, 'notes.json', 'worktree', '.mcp.json');
    expect(mocks.runResultDetailed.mock.calls.map((c) => c[0][0])).toEqual(['rev-parse', 'status']);

    // 3. Worktree rename (y === 'R') with clean user content + subsequent config row -> removes origPath AND processes second row
    mocks.runResultDetailed.mockReset();
    mocks.readSessionConfigSide.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' R notes.json\0.mcp.json\0 M .github/mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }) // moved notes.json (unchanged)
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }); // .github/mcp.json (unchanged)

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    const cmds = mocks.runResultDetailed.mock.calls.slice(2).map((c) => c[0]);
    expect(cmds[0]).toEqual(['add', '-A', '--', '.', ...SESSION_CONFIG_EXCLUDE_SPECS]);
    expect(cmds[1]).toEqual(['update-index', '--force-remove', '--', '.mcp.json']);
    expect(cmds[2]).toEqual(['add', '--', '.github/mcp.json']);

    // 4. Renamed then deleted from worktree (RD): does not read worktree moved file, continues to next row
    mocks.runResultDetailed.mockReset();
    mocks.readSessionConfigSide.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'RD notes.json\0.mcp.json\0 M .github/mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE });

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.readSessionConfigSide).toHaveBeenCalledTimes(1); // only .github/mcp.json read for case 4

    // 5. Renamed from one session config path to ANOTHER session config path (still processes destination, does not remove origPath when y !== 'R')
    mocks.runResultDetailed.mockReset();
    mocks.readSessionConfigSide.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'R  .github/mcp.json\0.mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE });
    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed.mock.calls.slice(2).map((c) => c[0])).toHaveLength(1); // only add -A, no force-remove

    // 6. Worktree rename from a non-config file INTO a session config path: does NOT force-remove the non-config origPath
    mocks.runResultDetailed.mockReset();
    mocks.readSessionConfigSide.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' R .mcp.json\0notes.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE });
    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed.mock.calls.slice(3).map((c) => c[0])).toEqual([['add', '--', '.mcp.json']]);
  });

  it('handles sparse checkout: outside check, untracked links/user/omit/absent, named refusals, stageAll passedOver merging, and break on command failure', async () => {
    mocks.tryGitExec.mockResolvedValue('true');

    // 1. Sparse checkout with multiple rows:
    // - untracked generated-only outside sparse -> NOT refused
    // - untracked absent outside sparse -> NOT refused
    // - untracked link outside sparse -> refused
    // - untracked user content outside sparse -> refused
    // - y='R' where origPath IS outside sparse -> origPath NOT removed
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({
        value: {
          ok: true,
          message:
            '?? .mcp.json\0?? .codex/hooks.json\0?? .github/mcp.json\0?? .agents/mcp_config.json\0 R notes.json\0.claude/settings.local.json\0',
        },
      })
      .mockResolvedValueOnce({ value: { ok: false, message: 'sparse skipped foo.txt' }, failure: { errorType: 'nonzero_exit', exitCode: 1, timedOut: false } }) // add -A passedOver
      .mockResolvedValueOnce({ value: { ok: true, message: '' } }); // add -- refused

    // All outside checks exit with code 1 -> outside = true
    mocks.gitExec.mockRejectedValue(Object.assign(new Error('sparse'), { code: 1 }));
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED }) // .mcp.json (omit -> not refused)
      .mockResolvedValueOnce({ link: null, raw: null }) // .codex/hooks.json (absent -> not refused)
      .mockResolvedValueOnce({ link: 'target.json', raw: null }) // .github/mcp.json (link -> refused)
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }) // .agents/mcp_config.json (unchanged -> refused)
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }); // notes.json (index)

    const res = await stageAll(tempDir);
    expect(res).toEqual({ ok: false, message: 'sparse skipped foo.txt' });
    expect(mocks.gitExec).toHaveBeenCalledWith(['add', '--dry-run', '--', '.mcp.json'], tempDir, undefined, 'stage_all', undefined, true);
    expect(mocks.tryGitExec).toHaveBeenCalledWith(['config', '--type=bool', '--get', 'core.sparseCheckout'], tempDir, 'stage_all');
    expect(mocks.readSessionConfigSide).toHaveBeenCalledWith(tempDir, '.mcp.json', 'worktree');
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(
      ['add', '--', '.github/mcp.json', '.agents/mcp_config.json'],
      tempDir,
      undefined,
      'stage_all',
      false,
      undefined,
      true,
    );

    // 1b. Sparse checkout with exactly 1 refused file still runs git add -- refused,
    //     a file inside sparse checkout (dry-run succeeds) IS staged, and an index-only row (y === ' ') skips dry-run
    mocks.runResultDetailed.mockReset();
    mocks.gitExec.mockReset();
    mocks.readSessionConfigSide.mockReset();
    mocks.gitExec
      .mockRejectedValueOnce(Object.assign(new Error('sparse'), { code: 1 })) // .github/mcp.json outside
      .mockResolvedValueOnce(''); // .mcp.json inside sparse checkout
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: '?? .github/mcp.json\0 M .mcp.json\0M  .codex/hooks.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }) // .github/mcp.json (refused)
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }) // .mcp.json (inside sparse -> add)
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }); // .codex/hooks.json (y === ' ' -> index only, no dry-run)

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.gitExec).toHaveBeenCalledTimes(2);
    expect(mocks.runResultDetailed.mock.calls.slice(3).map((c) => c[0])).toEqual([
      ['add', '--', '.mcp.json'],
      ['add', '--', '.github/mcp.json'],
    ]);

    // 2. Named tracked file outside sparse checkout delegates straight to git add -- refused
    mocks.runResultDetailed.mockReset();
    mocks.gitExec.mockReset();
    mocks.gitExec.mockRejectedValueOnce(Object.assign(new Error('sparse'), { code: 1 }));
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0' } })
      .mockResolvedValueOnce({ value: { ok: false, message: 'outside sparse checkout' }, failure: { errorType: 'nonzero_exit', exitCode: 1, timedOut: false } });
    expect(await stage(tempDir, '.mcp.json')).toEqual({ ok: false, message: 'outside sparse checkout' });
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(['add', '--', '.mcp.json'], tempDir, undefined, 'stage', false, undefined, true);

    // 3. Sparse stageAll where add -A is passedOver (exit 1) AND first follow-up command fails -> stops loop (break) and combines messages
    mocks.runResultDetailed.mockReset();
    mocks.gitExec.mockReset();
    mocks.readSessionConfigSide.mockReset();
    // exit code 2 is NOT outside sparse checkout (must read from worktree and queue add -- .mcp.json); exit code 1 IS
    mocks.gitExec.mockRejectedValueOnce(Object.assign(new Error('other'), { code: 2 }));
    mocks.gitExec.mockResolvedValueOnce('');
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0 M .github/mcp.json\0' } })
      .mockResolvedValueOnce({ value: { ok: false, message: 'passed over note' }, failure: { errorType: 'nonzero_exit', exitCode: 1, timedOut: false } })
      .mockResolvedValueOnce({ value: { ok: false, message: 'cmd1 failed' }, failure: { errorType: 'nonzero_exit', exitCode: 128, timedOut: false } });
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE })
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE });

    const combined = await stageAll(tempDir);
    expect(combined).toEqual({ ok: false, message: 'passed over note\ncmd1 failed' });
    // Dry-run exit code 2 must NOT be treated as outside sparse checkout: .mcp.json is read from 'worktree' and staged first
    expect(mocks.readSessionConfigSide).toHaveBeenNthCalledWith(1, tempDir, '.mcp.json', 'worktree', '.mcp.json');
    expect(mocks.readSessionConfigSide).toHaveBeenNthCalledWith(2, tempDir, '.github/mcp.json', 'worktree', '.github/mcp.json');
    expect(mocks.runResultDetailed.mock.calls[2][0]).toEqual(['add', '-A', '--', '.', ...SESSION_CONFIG_EXCLUDE_SPECS]);
    expect(mocks.runResultDetailed.mock.calls[3][0]).toEqual(['add', '--', '.mcp.json']);
    // Second command (.github/mcp.json) must NOT have run after cmd1 failed
    expect(mocks.runResultDetailed).toHaveBeenCalledTimes(4);

    // 4. Sparse stageAll where add -A fails with exitCode 2 (not 1) -> does NOT treat as passedOver, runs 0 commands
    mocks.runResultDetailed.mockReset();
    mocks.gitExec.mockReset();
    mocks.gitExec.mockResolvedValue('');
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0' } })
      .mockResolvedValueOnce({ value: { ok: false, message: 'fatal error' }, failure: { errorType: 'nonzero_exit', exitCode: 2, timedOut: false } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE });

    expect(await stageAll(tempDir)).toEqual({ ok: false, message: 'fatal error' });
    expect(mocks.runResultDetailed).toHaveBeenCalledTimes(3);
  });

  it('handles D  skip, worktree deletion, symlinks, absent files (conflict vs non-conflict), and index refusal filtering', async () => {
    // 1. 'D  .mcp.json' skipped (continues to next row); ' D .github/mcp.json' removed; ' M .codex/hooks.json' symlink -> add
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({
        value: {
          ok: true,
          message: 'D  .mcp.json\0 D .github/mcp.json\0 M .codex/hooks.json\0',
        },
      })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: 'real.json', raw: null });

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    const cmds = mocks.runResultDetailed.mock.calls.slice(2).map((c) => c[0]);
    expect(cmds[1]).toEqual(['update-index', '--force-remove', '--', '.github/mcp.json']);
    expect(cmds[2]).toEqual(['add', '--', '.codex/hooks.json']);

    // 2. Absent file in worktree: conflict ('DU') -> remove; non-conflict (' M') -> skip; two unchanged rows -> BOTH staged
    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({
        value: {
          ok: true,
          message: ' M .mcp.json\0DU .github/mcp.json\0 M .codex/hooks.json\0 M .agents/mcp_config.json\0',
        },
      })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: null }) // absent, non-conflict -> skip
      .mockResolvedValueOnce({ link: null, raw: null }) // absent, DU conflict -> remove
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }) // unchanged -> add (and continues!)
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE }); // second unchanged -> add

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed.mock.calls.slice(3).map((c) => c[0])).toEqual([
      ['update-index', '--force-remove', '--', '.github/mcp.json'],
      ['add', '--', '.codex/hooks.json'],
      ['add', '--', '.agents/mcp_config.json'],
    ]);

    // 3. fromIndex refusal handling: non-git-read SessionConfigRefusalError returns null and continues;
    //    session_config_git_read_failed rethrows!
    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'M  .mcp.json\0 M .github/mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide
      .mockRejectedValueOnce(new SessionConfigRefusalError('invalid_json', '.mcp.json'))
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE });

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(['add', '--', '.github/mcp.json'], tempDir, undefined, 'stage_all', false, undefined, true);

    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'M  .mcp.json\0' } });
    mocks.readSessionConfigSide.mockRejectedValueOnce(new SessionConfigRefusalError('session_config_git_read_failed', '.mcp.json'));
    const gitReadFail = await stageAll(tempDir);
    expect(gitReadFail.ok).toBe(false);
    expect(gitReadFail.message).toContain('Nothing was staged.');
  });

  it('handles conflicts, intent-to-add, asked removals, emptied-vs-kept index reconciliation, and HEAD restore vs remove', async () => {
    // 1. Conflict ('UU') with emptied file: named -> add; unnamed (stageAll) -> refuses session_config_conflicted
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'UU .mcp.json\0' } })
      .mockResolvedValueOnce({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: EMPTIED });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) });
    expect(await stage(tempDir, '.mcp.json')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(['add', '--', '.mcp.json'], tempDir, undefined, 'stage', false, undefined, true);

    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'UU .mcp.json\0' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: EMPTIED });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) });
    const conflictUnnamed = await stageAll(tempDir);
    expect(conflictUnnamed.ok).toBe(false);
    expect(conflictUnnamed.message).toContain('Resolve its merge conflict');

    // Conflict ('UU') with generated-only ('omit') even when named -> refuses session_config_conflicted
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'UU .mcp.json\0' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) });
    const conflictOmit = await stage(tempDir, '.mcp.json');
    expect(conflictOmit.ok).toBe(false);
    expect(conflictOmit.message).toContain('Resolve its merge conflict');

    // 2. Named generated-only over tracked HEAD -> asked = true -> removes file instead of restoring HEAD
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0' } })
      .mockResolvedValueOnce({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) });
    expect(await stage(tempDir, '.mcp.json')).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(['update-index', '--force-remove', '--', '.mcp.json'], tempDir, undefined, 'stage', false, undefined, true);
    expect(mocks.readSessionConfigTreeSide).toHaveBeenLastCalledWith(tempDir, 'HEAD', '.mcp.json');

    // 3. Intent-to-add (' A') with head === null and emptied worktree -> nameOnly = true -> stages add without consulting index
    mocks.runResultDetailed.mockReset();
    mocks.readSessionConfigSide.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' A .mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: EMPTIED });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce(null);
    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.readSessionConfigSide).toHaveBeenCalledTimes(1);
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(['add', '--', '.mcp.json'], tempDir, undefined, 'stage_all', false, undefined, true);

    // 4. Staged generated entries (M  .mcp.json) matching HEAD once stripped -> restores HEAD blob via update-index without writeBlobFor!
    mocks.runResultDetailed.mockReset();
    mocks.execFile.mockReset();
    mocks.gitExec.mockResolvedValueOnce('');
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'M  .mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: MIXED_SAME_AS_HEAD });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100755', oid: '9'.repeat(40) });
    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(
      ['update-index', '--add', '--cacheinfo', `100755,${'9'.repeat(40)},.mcp.json`],
      tempDir,
      undefined,
      'stage_all',
      false,
      undefined,
      true,
    );

    // 5. Staged generated-only new file (A  .mcp.json, head === null) -> removes from index!
    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'A  .mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide.mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce(null);
    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(
      ['update-index', '--force-remove', '--', '.mcp.json'],
      tempDir,
      undefined,
      'stage_all',
      false,
      undefined,
      true,
    );
  });

  it('reconciles emptied/omit worktree files against index kept state (kept=null, kept=unchanged, kept=emptied, kept=absent, kept=omit, kept=replace)', async () => {
    // A. Emptied worktree with stageAll:
    //   - kept === null (index refused non-git error) -> skip & continue
    //   - kept === unchanged user content -> keep=true -> skip & continue (preserves user's staged content!)
    //   - kept === emptied -> keep=false -> stages add!
    //   - kept === absent -> keep=false -> stages add!
    //   - kept === omit (staged.changed = false because head=null) -> keep=false -> stages add!
    //   - kept === omit (staged.changed = true because head=ONLY_MINE, x='M') -> keep=true -> restores HEAD!
    mocks.gitExec.mockResolvedValue('');
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({
        value: {
          ok: true,
          message:
            'MM .mcp.json\0MM .github/mcp.json\0MM .codex/hooks.json\0?? .agents/mcp_config.json\0AM .claude/settings.local.json\0MM .agents/hooks.json\0',
        },
      })
      .mockResolvedValue({ value: { ok: true, message: '' } });

    mocks.readSessionConfigSide
      // 1. .mcp.json: worktree emptied, index throws invalid_json -> kept=null -> continue
      .mockResolvedValueOnce({ link: null, raw: EMPTIED })
      .mockRejectedValueOnce(new SessionConfigRefusalError('invalid_json', '.mcp.json'))
      // 2. .github/mcp.json: worktree emptied, index has ONLY_MINE (unchanged, not emptied) -> keep=true -> continue
      .mockResolvedValueOnce({ link: null, raw: EMPTIED })
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE })
      // 3. .codex/hooks.json: worktree emptied, index also emptied -> keep=false -> add
      .mockResolvedValueOnce({ link: null, raw: '{}' })
      .mockResolvedValueOnce({ link: null, raw: '{}' })
      // 4. .agents/mcp_config.json: untracked worktree emptied, index absent -> keep=false -> add
      .mockResolvedValueOnce({ link: null, raw: EMPTIED })
      .mockResolvedValueOnce({ link: null, raw: null })
      // 5. .claude/settings.local.json: AM, head=null, worktree emptied, index omit (staged.changed=false) -> keep=false -> add
      .mockResolvedValueOnce({ link: null, raw: '{}' })
      .mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED })
      // 6. .agents/hooks.json: MM, head=ONLY_MINE, worktree emptied, index omit (staged.changed=true) -> keep=true -> head!
      .mockResolvedValueOnce({ link: null, raw: '{}' })
      .mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED });

    mocks.readSessionConfigTreeSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) }) // 1
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '2'.repeat(40) }) // 2
      .mockResolvedValueOnce({ link: null, raw: '{"hooks":{"PreToolUse":[]}}', mode: '100644', oid: '3'.repeat(40) }) // 3
      .mockResolvedValueOnce(null) // 4
      .mockResolvedValueOnce(null) // 5
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '6'.repeat(40) }); // 6

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed.mock.calls.slice(3).map((c) => c[0])).toEqual([
      ['add', '--', '.codex/hooks.json'],
      ['add', '--', '.agents/mcp_config.json'],
      ['add', '--', '.claude/settings.local.json'],
      ['update-index', '--add', '--cacheinfo', `100644,${'6'.repeat(40)},.agents/hooks.json`],
    ]);

    // B. Worktree is generated-only ('omit') while index has mixed user changes ('replace') -> stages filtered index content!
    mockHashObject('c'.repeat(40));
    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'MM .mcp.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED })
      .mockResolvedValueOnce({ link: null, raw: MIXED_NEW_USER });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) });

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    expect(mocks.runResultDetailed).toHaveBeenLastCalledWith(
      ['update-index', '--add', '--cacheinfo', `100644,${'c'.repeat(40)},.mcp.json`],
      tempDir,
      undefined,
      'stage_all',
      false,
      undefined,
      true,
    );

    // C. Named emptied file with head being a symlink (head.link !== null) -> asked = false (does not blindly stage add over symlink)
    mocks.runResultDetailed.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: ' M .mcp.json\0' } });
    mocks.readSessionConfigSide
      .mockResolvedValueOnce({ link: null, raw: EMPTIED })
      .mockResolvedValueOnce({ link: 'target.json', raw: null });
    mocks.readSessionConfigTreeSide.mockResolvedValueOnce({ link: 'target.json', raw: null, mode: '120000', oid: '7'.repeat(40) });
    const symlinkRes = await stage(tempDir, '.mcp.json');
    expect(symlinkRes.ok).toBe(false);
    expect(symlinkRes.message).toContain('Nothing left to stage');

    // D. Non-emptied omit worktree preserves staged emptied index (MM) and staged deletion (DM),
    //    and unstaged mixed worktree matching HEAD ( M) emits no update-index step
    mocks.runResultDetailed.mockReset();
    mocks.readSessionConfigSide.mockReset();
    mocks.readSessionConfigTreeSide.mockReset();
    mocks.runResultDetailed
      .mockResolvedValueOnce({ value: { ok: true, message: tempDir } })
      .mockResolvedValueOnce({ value: { ok: true, message: 'MM .mcp.json\0DM .github/mcp.json\0 M .codex/hooks.json\0' } })
      .mockResolvedValue({ value: { ok: true, message: '' } });
    mocks.readSessionConfigSide
      // MM .mcp.json: worktree omit, index emptied -> keep stays true, continues (does not restore HEAD)
      .mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED })
      .mockResolvedValueOnce({ link: null, raw: EMPTIED })
      // DM .github/mcp.json: worktree omit, index absent -> keep stays true, continues (preserves deletion)
      .mockResolvedValueOnce({ link: null, raw: ONLY_GENERATED })
      .mockResolvedValueOnce({ link: null, raw: null })
      // ' M .codex/hooks.json': worktree mixed same as HEAD, x === ' ' -> no head restore step
      .mockResolvedValueOnce({ link: null, raw: MIXED_SAME_AS_HEAD });
    mocks.readSessionConfigTreeSide
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '1'.repeat(40) })
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '2'.repeat(40) })
      .mockResolvedValueOnce({ link: null, raw: ONLY_MINE, mode: '100644', oid: '3'.repeat(40) });

    expect(await stageAll(tempDir)).toEqual({ ok: true, message: '' });
    // Only rev-parse, status, and add -A (with all session-config exclusions) should have been called (0 follow-up commands!)
    expect(mocks.runResultDetailed).toHaveBeenCalledTimes(3);
    expect(mocks.runResultDetailed.mock.calls[2][0]).toEqual(['add', '-A', '--', '.', ...SESSION_CONFIG_EXCLUDE_SPECS]);
  });
});
