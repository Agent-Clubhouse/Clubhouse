import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const localRemote = (dir = DIR) => git.resolvePushRemote(dir, undefined, true);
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
    const first = localRemote();
    const second = localRemote();
    expect(execFile).toHaveBeenCalledTimes(1);
    callbacks[0].cb(null, 'origin\r\n', '');
    expect(await Promise.all([first, second])).toEqual(['origin', 'origin']);
  });

  it('dedupes pending reads under retention pressure and bounds settled results', async () => {
    const first = localRemote();
    const others = Array.from({ length: 256 }, (_, i) => localRemote(`${DIR}/${i}`));
    const duplicate = localRemote();
    expect(execFile).toHaveBeenCalledTimes(257);
    for (const { cb } of callbacks) cb(null, 'origin\n', '');
    await Promise.all([first, duplicate, ...others]);
    // The oldest settled result may be evicted; an active read must never be.
    const next = localRemote();
    expect(execFile).toHaveBeenCalledTimes(258);
    callbacks[257].cb(null, 'origin\n', '');
    expect(await next).toBe('origin');
  });

  it('hits the cache, isolates exact directories and args, and expires after two seconds', async () => {
    vi.useFakeTimers();
    immediate();
    expect(await localRemote()).toBe('origin');
    expect(await localRemote()).toBe('origin');
    expect(execFile).toHaveBeenCalledTimes(1);
    await git.getHeadSha(DIR);
    await localRemote(`${DIR}/other`);
    await localRemote('C:\\repo\\other');
    expect(execFile).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(2001);
    await localRemote();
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
    await localRemote();
    expect((await mutate()).ok).toBe(true);
    const count = vi.mocked(execFile).mock.calls.length;
    await localRemote();
    expect(execFile).toHaveBeenCalledTimes(count + 1);
    await mutate();
    expect(vi.mocked(execFile).mock.calls.length).toBeGreaterThan(count + 1);
  });

  it('invalidates on the existing filesystem watch signal', async () => {
    immediate();
    await localRemote();
    signal.changed();
    await localRemote();
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it.each(['git.commit', 'git.branch_switched', 'git.remote_updated'] as const)('invalidates all directories on %s', async type => {
    immediate();
    await localRemote();
    await localRemote('/linked/worktree');
    publishAppEvent({ type, repoPath: DIR, branch: 'main', remote: 'origin' });
    await localRemote();
    await localRemote('/linked/worktree');
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it.each([
    Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' }),
    Object.assign(new Error('failed'), { code: 128 }),
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
  ])('does not cache a failed read: %s', async error => {
    const first = localRemote();
    callbacks[0].cb(error, '', 'failure');
    expect(await first).toBeNull();
    const second = localRemote();
    expect(execFile).toHaveBeenCalledTimes(2);
    callbacks[1].cb(null, 'origin\n', '');
    expect(await second).toBe('origin');
  });

  it('invalidates after deleting an untracked file', async () => {
    immediate();
    await localRemote();
    expect((await git.discardFile(DIR, 'new.txt', true)).ok).toBe(true);
    expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(DIR, 'new.txt'));
    await localRemote();
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('does not share identical args with different execution timeouts', async () => {
    immediate();
    await localRemote();
    await git.getGitInfo(DIR, undefined, true);
    const branchReads = vi.mocked(execFile).mock.calls.filter(call => JSON.stringify(call[1]) === JSON.stringify(['remote']));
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
    const again = git.readBlobRaw(DIR, 'a'.repeat(40));
    callbacks[3].cb(null, ' first\r\nsecond\r\n', '');
    expect(await again).toBe(' first\r\nsecond\r\n');
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it('keeps a nested default read uncached while an opted-in local read is pending', async () => {
    let nested = false;
    const nestedReads: Array<string | null> = [];
    vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _opts: unknown, cb: Callback) => {
      if (args[0] === 'remote' && args.length === 1 && !nested) {
        nested = true;
        void Promise.all([git.resolvePushRemote(DIR), git.resolvePushRemote(DIR)]).then(results => {
          nestedReads.push(...results);
          cb(null, 'origin\n', '');
        });
      } else {
        cb(null, args[1] === 'get-url' ? 'https://github.com/o/r.git\n' : 'origin\n', '');
      }
      return {};
    }) as never);
    expect(await git.getGithubRepo(DIR, true)).toBe('o/r');
    expect(nestedReads).toEqual(['origin', 'origin']);
    expect(vi.mocked(execFile).mock.calls.filter(call => (call[1] as string[]).length === 1)).toHaveLength(3);
    await localRemote();
    expect(execFile).toHaveBeenCalledTimes(4); // the local remote result was retained
  });

  it('leaves default service reads uncached', async () => {
    immediate();
    await git.resolvePushRemote(DIR);
    await git.resolvePushRemote(DIR);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('fences reads started before or during a mutation, including failed mutations', async () => {
    const old = localRemote();
    const mutation = git.checkout(DIR, 'next');
    const during = localRemote();
    expect(execFile).toHaveBeenCalledTimes(3);
    callbacks[1].cb(new Error('checkout failed'), '', 'failure');
    await mutation;
    callbacks[0].cb(null, 'old\n', '');
    callbacks[2].cb(null, 'old\n', '');
    await Promise.all([old, during]);
    const fresh = localRemote();
    expect(execFile).toHaveBeenCalledTimes(4);
    callbacks[3].cb(null, 'origin\n', '');
    expect(await fresh).toBe('origin');
  });
});
