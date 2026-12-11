import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import * as fs from 'fs';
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
type Callback = (error: Error | null, stdout: string, stderr: string) => void;
let callbacks: Array<{ args: string[]; cb: Callback }>;
function immediate() {
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: Callback) => {
    cb(null, args.includes('--is-inside-work-tree') ? 'true\r\n' : args[0] === 'rev-parse' ? 'main\r\n' : args[0] === 'remote' ? 'origin\r\n' : '', '');
    return {};
  }) as never);
}
beforeEach(() => {
  // Optional while running the regression against the unmodified service.
  (git as Partial<typeof git> & { invalidateGitQueryCache?: () => void }).invalidateGitQueryCache?.();
  callbacks = [];
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: Callback) => {
    callbacks.push({ args, cb });
    return {};
  }) as never);
});
afterEach(() => { vi.useRealTimers(); });

describe('git query cache', () => {
  it('dedupes concurrent identical reads', async () => {
    const first = git.isInsideGitRepo(DIR);
    const second = git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(1);
    callbacks[0].cb(null, 'true\r\n', '');
    expect(await Promise.all([first, second])).toEqual([true, true]);
  });

  it('hits the cache, isolates exact directories and args, and expires after two seconds', async () => {
    vi.useFakeTimers();
    immediate();
    expect(await git.isInsideGitRepo(DIR)).toBe(true);
    expect(await git.isInsideGitRepo(DIR)).toBe(true);
    expect(execFile).toHaveBeenCalledTimes(1);
    await git.getHeadSha(DIR);
    await git.isInsideGitRepo(`${DIR}/other`);
    await git.isInsideGitRepo('C:\\repo\\other');
    expect(execFile).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(2001);
    await git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['checkout', () => git.checkout(DIR, 'next')],
    ['stage', () => git.stage(DIR, 'a.txt')],
    ['unstage', () => git.unstage(DIR, 'a.txt')],
    ['stageAll', () => git.stageAll(DIR)],
    ['unstageAll', () => git.unstageAll(DIR)],
    ['commit', () => git.commit(DIR, 'test')],
    ['push', () => git.push(DIR)],
    ['pushUpstream', () => git.pushUpstream(DIR)],
    ['pull', () => git.pull(DIR)],
    ['discard', () => git.discardFile(DIR, 'a.txt', false)],
    ['stash', () => git.stash(DIR)],
    ['stashPop', () => git.stashPop(DIR)],
  ] as const)('invalidates after %s and never caches the mutation', async (_name, mutate) => {
    immediate();
    await git.isInsideGitRepo(DIR);
    expect((await mutate()).ok).toBe(true);
    const count = vi.mocked(execFile).mock.calls.length;
    await git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(count + 1);
    await mutate();
    expect(vi.mocked(execFile).mock.calls.length).toBeGreaterThan(count + 1);
  });

  it('invalidates on the existing filesystem watch signal', async () => {
    immediate();
    await git.isInsideGitRepo(DIR);
    signal.changed();
    await git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it.each(['git.commit', 'git.branch_switched', 'git.remote_updated'] as const)('invalidates all directories on %s', async type => {
    immediate();
    await git.isInsideGitRepo(DIR);
    await git.isInsideGitRepo('/linked/worktree');
    publishAppEvent({ type, repoPath: DIR, branch: 'main', remote: 'origin' });
    await git.isInsideGitRepo(DIR);
    await git.isInsideGitRepo('/linked/worktree');
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it.each([
    Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' }),
    Object.assign(new Error('failed'), { code: 128 }),
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
  ])('does not cache a failed read: %s', async error => {
    const first = git.isInsideGitRepo(DIR);
    callbacks[0].cb(error, '', 'failure');
    expect(await first).toBe(false);
    const second = git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(2);
    callbacks[1].cb(null, 'true\n', '');
    expect(await second).toBe(true);
  });

  it('invalidates after deleting an untracked file', async () => {
    immediate();
    await git.isInsideGitRepo(DIR);
    expect((await git.discardFile(DIR, 'new.txt', true)).ok).toBe(true);
    expect(fs.promises.unlink).toHaveBeenCalledWith(`${DIR}/new.txt`);
    await git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('does not share identical args with different execution timeouts', async () => {
    immediate();
    await git.getCurrentBranch(DIR);
    await git.getGitInfo(DIR);
    const branchReads = vi.mocked(execFile).mock.calls.filter(call => JSON.stringify(call[1]) === JSON.stringify(['rev-parse', '--abbrev-ref', 'HEAD']));
    expect(branchReads).toHaveLength(2);
    expect(branchReads.map(call => (call[2] as { timeout: number }).timeout)).toEqual([10000, 30000]);
  });

  it('separates exact args and preserves raw CRLF blob output', async () => {
    const first = git.getCurrentBranch(DIR);
    const second = git.readWorkTreeBranch(DIR);
    expect(execFile).toHaveBeenCalledTimes(2);
    callbacks[0].cb(null, 'main\r\n', '');
    callbacks[1].cb(null, 'true\r\nmain\r\n', '');
    await Promise.all([first, second]);
    const blob = git.readBlobRaw(DIR, 'a'.repeat(40));
    callbacks[2].cb(null, ' first\r\nsecond\r\n', '');
    expect(await blob).toBe(' first\r\nsecond\r\n');
    expect(await git.readBlobRaw(DIR, 'a'.repeat(40))).toBe(' first\r\nsecond\r\n');
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('fences reads started before or during a mutation, including failed mutations', async () => {
    const old = git.isInsideGitRepo(DIR);
    const mutation = git.checkout(DIR, 'next');
    const during = git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(3);
    callbacks[1].cb(new Error('checkout failed'), '', 'failure');
    await mutation;
    callbacks[0].cb(null, 'false\n', '');
    callbacks[2].cb(null, 'false\n', '');
    await Promise.all([old, during]);
    const fresh = git.isInsideGitRepo(DIR);
    expect(execFile).toHaveBeenCalledTimes(4);
    callbacks[3].cb(null, 'true\n', '');
    expect(await fresh).toBe(true);
  });
});
