import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as git from './git-service';
import { publishAppEvent } from './app-event-bus';

const signal = vi.hoisted(() => ({ changed: () => {} }));
vi.mock('./file-watch-service', () => ({ onWatchedFileChange: (listener: () => void) => { signal.changed = listener; } }));
vi.mock('child_process', () => ({ execFile: vi.fn() }));
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, promises: { ...actual.promises, unlink: vi.fn(async () => {}) } };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const DIR = '/cache/repo';
const localRemote = (dir = DIR) => git.resolvePushRemote(dir, undefined, 'pr_info', true);
type Callback = (error: Error | null, stdout: string, stderr: string) => void;
let callbacks: Array<{ args: string[]; cb: Callback }>;
function immediate() {
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: Callback) => {
    cb(null, args.includes('--is-inside-work-tree') ? 'true\r\n'
      : args[0] === 'rev-parse' ? args[1] === '--show-toplevel' ? DIR : 'main\r\n'
      : args[0] === 'merge-base' ? 'a'.repeat(40)
      : args[0] === 'remote' ? 'origin\r\n' : '', '');
    return {};
  }) as never);
}
beforeEach(() => {
  git.invalidateGitQueryCache();
  callbacks = [];
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: Callback) => {
    callbacks.push({ args, cb });
    return {};
  }) as never);
});

describe('fresh git read coalescing', () => {
  it('queues one fresh follow-up for a burst instead of sharing the running snapshot', async () => {
    const first = localRemote();
    const later = Array.from({ length: 20 }, () => localRemote());
    expect(execFile).toHaveBeenCalledTimes(1);
    callbacks[0].cb(null, 'old\r\n', '');
    expect(await first).toBe('old');
    expect(execFile).toHaveBeenCalledTimes(2);
    callbacks[1].cb(null, 'fresh\r\n', '');
    expect(await Promise.all(later)).toEqual(Array(20).fill('fresh'));
  });

  it('does not retain settled output after the working-tree output changes', async () => {
    const first = localRemote();
    callbacks[0].cb(null, 'old\n', '');
    expect(await first).toBe('old');
    const second = localRemote();
    expect(execFile).toHaveBeenCalledTimes(2);
    callbacks[1].cb(null, 'fresh\n', '');
    expect(await second).toBe('fresh');
  });

  it('a read after a write queues a fresh run while the pre-write read is pending', async () => {
    let output = 'old';
    let releaseFirst: (() => void) | undefined;
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: unknown, cb: Callback) => {
      const snapshot = output;
      if (!releaseFirst) releaseFirst = () => cb(null, `${snapshot}\n`, '');
      else cb(null, `${snapshot}\n`, '');
      return {};
    }) as never);
    const beforeWrite = localRemote();
    output = 'fresh';
    const afterWrite = localRemote();
    releaseFirst!();
    expect(await beforeWrite).toBe('old');
    expect(await afterWrite).toBe('fresh');
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('queues another fresh run for callers arriving after the follow-up starts', async () => {
    const a = localRemote();
    const b = localRemote();
    callbacks[0].cb(null, 'old\n', '');
    await a;
    const c = localRemote();
    const d = localRemote();
    expect(execFile).toHaveBeenCalledTimes(2);
    callbacks[1].cb(null, 'middle\n', '');
    expect(await b).toBe('middle');
    expect(execFile).toHaveBeenCalledTimes(3);
    callbacks[2].cb(null, 'fresh\n', '');
    expect(await Promise.all([c, d])).toEqual(['fresh', 'fresh']);
  });

  it('keeps running entries across more than 256 distinct pending keys', async () => {
    const first = localRemote();
    const others = Array.from({ length: 256 }, (_, i) => localRemote(`${DIR}/${i}`));
    const later = [localRemote(), localRemote()];
    expect(execFile).toHaveBeenCalledTimes(257);
    for (const { cb } of callbacks) cb(null, 'origin\n', '');
    await Promise.all([first, ...others]);
    expect(execFile).toHaveBeenCalledTimes(258);
    callbacks[257].cb(null, 'fresh\n', '');
    expect(await Promise.all(later)).toEqual(['fresh', 'fresh']);
  });

  it('isolates exact directories and Windows cwd strings', async () => {
    const reads = [localRemote(), localRemote(`${DIR}/other`), localRemote('C:\\repo\\other')];
    expect(execFile).toHaveBeenCalledTimes(3);
    for (const { cb } of callbacks) cb(null, 'origin\n', '');
    expect(await Promise.all(reads)).toEqual(['origin', 'origin', 'origin']);
  });

  it.each([
    ['checkout', () => git.checkout(DIR, 'next')], ['stage', () => git.stage(DIR, 'a.txt')],
    ['unstage', () => git.unstage(DIR, 'a.txt')], ['stageAll', () => git.stageAll(DIR)],
    ['unstageAll', () => git.unstageAll(DIR)], ['commit', () => git.commit(DIR, 'test')],
    ['push', () => git.push(DIR)], ['pushUpstream', () => git.pushUpstream(DIR)],
    ['pull', () => git.pull(DIR)], ['discard', () => git.discardFile(DIR, 'a.txt', false)],
    ['deleteUntracked', () => git.discardFile(DIR, 'new.txt', true)],
    ['stash', () => git.stash(DIR)], ['stashPop', () => git.stashPop(DIR)],
  ] as const)('fences running and queued reads after %s', async (_name, mutate) => {
    const old = localRemote();
    const queued = localRemote();
    immediate();
    expect((await mutate()).ok).toBe(true);
    const count = vi.mocked(execFile).mock.calls.length;
    expect(await localRemote()).toBe('origin');
    expect(execFile).toHaveBeenCalledTimes(count + 1);
    callbacks[0].cb(null, 'old\n', '');
    expect(await old).toBe('old');
    expect(await queued).toBe('origin');
    if (_name === 'deleteUntracked') expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(DIR, 'new.txt'));
  });

  it('fences reads after a checkout that git refuses', async () => {
    const old = localRemote();
    const queued = localRemote();
    vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: Callback) => {
      if (args[0] === 'checkout') cb(Object.assign(new Error('failed'), { code: 128 }), '', 'fatal: invalid reference: next\n');
      else cb(null, args[0] === 'remote' ? 'origin\r\n' : '', '');
      return {};
    }) as never);
    const result = await git.checkout(DIR, 'next');
    expect(result).toEqual(expect.objectContaining({ ok: false, message: "There's no branch named next." }));
    const count = vi.mocked(execFile).mock.calls.length;
    expect(await localRemote()).toBe('origin');
    expect(execFile).toHaveBeenCalledTimes(count + 1);
    callbacks[0].cb(null, 'old\n', '');
    expect(await old).toBe('old');
    expect(await queued).toBe('origin');
  });

  async function signalFence(change: () => void) {
    const old = localRemote();
    const queued = localRemote();
    change();
    const fresh = localRemote();
    expect(execFile).toHaveBeenCalledTimes(2);
    immediate();
    callbacks[0].cb(null, 'old\n', '');
    callbacks[1].cb(null, 'origin\n', '');
    expect(await old).toBe('old');
    expect(await Promise.all([queued, fresh])).toEqual(['origin', 'origin']);
  }
  it('fences running and queued reads on an existing filesystem signal', async () => {
    await signalFence(signal.changed);
  });
  it.each(['git.commit', 'git.branch_switched', 'git.remote_updated'] as const)('fences reads on %s', async type => {
    await signalFence(() => publishAppEvent({ type, repoPath: DIR, branch: 'main', remote: 'origin' }));
  });

  it.each([
    Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' }),
    Object.assign(new Error('failed'), { code: 128 }),
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
  ])('starts the queued read after an earlier error: %s', async error => {
    const first = localRemote();
    const later = localRemote();
    callbacks[0].cb(error, '', 'failure');
    expect(await first).toBeNull();
    expect(execFile).toHaveBeenCalledTimes(2);
    callbacks[1].cb(null, 'origin\n', '');
    expect(await later).toBe('origin');
  });

  it('keeps different execution timeouts independent', async () => {
    const remote = localRemote();
    immediate();
    await git.getGitInfo(DIR, undefined, true);
    const reads = vi.mocked(execFile).mock.calls.filter(call => JSON.stringify(call[1]) === JSON.stringify(['remote']));
    expect(reads).toHaveLength(2);
    expect(reads.map(call => (call[2] as { timeout: number }).timeout)).toEqual([10000, 30000]);
    callbacks[0].cb(null, 'origin\n', '');
    await remote;
  });

  it('preserves raw CRLF blob output and leaves other APIs uncached', async () => {
    immediate();
    await git.resolvePushRemote(DIR);
    await git.resolvePushRemote(DIR);
    expect(execFile).toHaveBeenCalledTimes(2);
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: unknown, cb: Callback) => {
      cb(null, ' first\r\nsecond\r\n', ''); return {};
    }) as never);
    expect(await git.readBlobRaw(DIR, 'a'.repeat(40))).toBe(' first\r\nsecond\r\n');
  });

  it('does not share a running local branch graph before raw queries can queue', async () => {
    const a = git.getBranchChanges(DIR, undefined, false, undefined, true);
    const b = git.getBranchChanges(DIR, undefined, false, undefined, true);
    expect(a).not.toBe(b);
    immediate();
    callbacks[0].cb(null, DIR, '');
    expect((await Promise.all([a, b])).every(value => value.available)).toBe(true);
  });

  it('treats showCommit diff-tree as a read without fencing an unrelated queue', async () => {
    const a = localRemote();
    const b = localRemote();
    immediate();
    await git.showCommit(DIR, 'a'.repeat(40));
    const count = vi.mocked(execFile).mock.calls.length;
    const c = localRemote();
    expect(execFile).toHaveBeenCalledTimes(count);
    callbacks[0].cb(null, 'old\n', '');
    expect(await a).toBe('old');
    expect(await Promise.all([b, c])).toEqual(['origin', 'origin']);
  });

  /** Holds each `diff` or `show` call until the test answers it; answers everything else at once. */
  function holdDiffReads(): Array<{ args: string[]; cb: Callback }> {
    const held: Array<{ args: string[]; cb: Callback }> = [];
    vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: Callback) => {
      if (args[0] === 'diff' || args[0] === 'show') held.push({ args, cb });
      else cb(null, args[0] === 'rev-parse' ? DIR : '', '');
      return {};
    }) as never);
    return held;
  }

  it('runs a staged (:0:) read and a HEAD read separately, never one for the other', async () => {
    const held = holdDiffReads();
    const diffs = [git.getFileDiff(DIR, 'a.txt', true), git.getFileDiff(DIR, 'a.txt', true)];
    await vi.waitFor(() => expect(held).toHaveLength(2));
    // File diffs are not coalesced: each call runs its own HEAD read, then its own stage-0 read.
    expect(held.map(h => h.args)).toEqual([['show', 'HEAD:a.txt'], ['show', 'HEAD:a.txt']]);
    held[0].cb(null, 'head one', '');
    held[1].cb(null, 'head two', '');
    await vi.waitFor(() => expect(held).toHaveLength(4));
    expect(held.slice(2).map(h => h.args)).toEqual([['show', ':0:a.txt'], ['show', ':0:a.txt']]);
    held[2].cb(null, 'staged one', '');
    held[3].cb(null, 'staged two', '');
    // The two calls are identical, and each resolves its repository with real realpath calls first,
    // so which call's read lands in `held` first varies (#5696). Check each side got its own kind.
    const results = await Promise.all(diffs);
    expect(results.map(r => r.original).sort()).toEqual(['head one', 'head two']);
    expect(results.map(r => r.modified).sort()).toEqual(['staged one', 'staged two']);
  });

  it('keeps coalesced reads apart when only the ref or the scoped path differs', async () => {
    const held = holdDiffReads();
    const reads = [
      git.getDiffNumstat(DIR, 'HEAD', undefined, true),
      git.getDiffNumstat(DIR, 'main', undefined, true),
      git.getDiffNumstat(DIR, 'HEAD', 'src', true),
      git.getDiffNumstat(DIR, 'HEAD', undefined, true),
    ];
    await vi.waitFor(() => expect(held).toHaveLength(3));
    // The fourth call matches the first exactly, so it waits on a follow-up of that key instead of running.
    expect(held.map(h => h.args)).toEqual([
      ['diff', '--numstat', '-z', '--no-renames', 'HEAD', '--'],
      ['diff', '--numstat', '-z', '--no-renames', 'main', '--'],
      ['diff', '--numstat', '-z', '--no-renames', 'HEAD', '--', 'src'],
    ]);
    held[0].cb(null, '1\t0\thead.txt\0', '');
    held[1].cb(null, '2\t0\tmain.txt\0', '');
    held[2].cb(null, '3\t0\tsrc/scoped.txt\0', '');
    await vi.waitFor(() => expect(held).toHaveLength(4));
    expect(held[3].args).toEqual(held[0].args);
    held[3].cb(null, '4\t0\tfresh.txt\0', '');
    const paths = (await Promise.all(reads)).map(entries => entries.map(e => e.path));
    expect(paths).toEqual([['head.txt'], ['main.txt'], ['src/scoped.txt'], ['fresh.txt']]);
  });
});
