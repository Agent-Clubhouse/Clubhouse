import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import {
  RENAME_RETRY_DELAYS_MS,
  _setRenameSleepForTesting,
  _setRenameSyncSleepForTesting,
  removeStrandedTempFile,
  renameSyncWithRetry,
  renameWithRetry,
  replaceFile,
  replaceFileSync,
  strandedTempFiles,
  syncRecoveryDirectory,
  type CommitPrecondition,
  type ReplaceFileOptions,
} from './atomic-file';

// Wrap sync fs primitives with real implementations so directory durability and
// sync replacement paths run against real files while allowing fault injection.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    closeSync: vi.fn(actual.closeSync),
    chmodSync: vi.fn(actual.chmodSync),
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync),
    statSync: vi.fn(actual.statSync),
  };
});

let directory: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value });

beforeEach(() => {
  directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-file-')));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.openSync).mockReset();
  vi.mocked(fs.fsyncSync).mockReset();
  vi.mocked(fs.closeSync).mockReset();
  vi.mocked(fs.chmodSync).mockReset();
  vi.mocked(fs.renameSync).mockReset();
  vi.mocked(fs.rmSync).mockReset();
  vi.mocked(fs.statSync).mockReset();
  Object.defineProperty(process, 'platform', platform);
  vi.useRealTimers();
  removeTestTempDirSync(directory);
});

/** Record completed durability operations, rather than only calls to them. */
function observeHandles(events: string[]): void {
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); events.push('synced'); });
    vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); events.push('closed'); });
    return handle;
  });
}

describe('durable replacement (#4401)', () => {
  it.each(['agents.json', 'agents.json.bak', 'projects.json'])('fsyncs %s before a failed unguarded rename and leaves no staging file', async (name) => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, 'original', { mode: 0o640 });
    const events: string[] = [];
    observeHandles(events);
    const failure = Object.assign(new Error('rename refused'), { code: 'EIO' });
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      expect(path.basename(String(from))).toMatch(new RegExp(`^\\.${name.replace(/\./g, '\\.')}\\.tmp-\\d+-\\d+$`));
      expect(to).toBe(file);
      expect(events).toEqual(['synced', 'closed']);
      throw failure;
    });
    await expect(replaceFile(file, 'replacement', undefined)).rejects.toBe(failure);
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(directory)).toEqual([name]);
  });

  it.each([false, true])('captures the staged witness once after close and rechecks it on Windows retry (tampered: %s)', async (tampered) => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const file = path.join(directory, 'projects.json');
    fs.writeFileSync(file, 'original');
    const events: string[] = [];
    observeHandles(events);
    let candidate = '';
    const staged = vi.fn((temp: string) => {
      expect(events).toEqual(['synced', 'closed']);
      candidate = temp;
      expect(fs.readFileSync(candidate, 'utf8')).toBe('replacement');
      events.push('staged');
    });
    const check = vi.fn(() => { if (candidate && fs.readFileSync(candidate, 'utf8') !== 'replacement') throw new Error('storage changed'); });
    const precondition: CommitPrecondition = { prepare: async () => {}, staged, check };
    const rename = fs.promises.rename;
    let attempts = 0;
    let reached!: () => void;
    const firstAttempt = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      attempts++;
      if (attempts === 1) {
        if (tampered) fs.writeFileSync(from, 'tampered');
        reached();
        throw Object.assign(new Error('held'), { code: 'EBUSY' });
      }
      await rename(from, to);
    });
    const saving = replaceFile(file, 'replacement', 0o600, precondition);
    const outcome = tampered ? expect(saving).rejects.toThrow('storage changed') : expect(saving).resolves.toBeUndefined();
    // Let the real filesystem reach the retry timer before advancing it.
    await firstAttempt;
    await vi.runAllTimersAsync();
    await outcome;
    expect(staged).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(3);
    expect(attempts).toBe(tampered ? 1 : 2);
    expect(fs.readFileSync(file, 'utf8')).toBe(tampered ? 'original' : 'replacement');
    expect(fs.readdirSync(directory)).toEqual(['projects.json']);
  });

  it('cleans up when the staged inspection refuses the candidate', async () => {
    const file = path.join(directory, 'projects.json');
    fs.writeFileSync(file, 'original');
    const rename = vi.spyOn(fs.promises, 'rename');
    await expect(replaceFile(file, 'replacement', 0o600, {
      prepare: async () => {}, check: () => {}, staged: () => { throw new Error('candidate refused'); },
    })).rejects.toThrow('candidate refused');
    expect(rename).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(directory)).toEqual(['projects.json']);
  });

  it('orders prepare, check, beforeWrite, atomicCommitted, onRenamed, and syncDirectory', async () => {
    const file = path.join(directory, 'ordered.json');
    const events: string[] = [];
    let preparedCount = 0;
    const precondition: CommitPrecondition = {
      prepare: async () => { preparedCount++; events.push(`prepare:${preparedCount}`); },
      check: () => {
        if (preparedCount === 0) throw new Error('check before prepare');
        events.push(`check:${preparedCount}`);
      },
      beforeWrite: () => { events.push('beforeWrite'); },
      atomicCommitted: (body) => {
        events.push(`atomicCommitted:${body}`);
        // A failing observer must not invalidate an already-committed rename.
        throw new Error('observer boom');
      },
    };
    const openSyncSpy = vi.mocked(fs.openSync);
    await replaceFile(file, 'payload', 0o600, precondition, {
      onRenamed: () => { events.push('onRenamed'); },
      syncDirectory: false,
    });
    expect(events).toEqual([
      'prepare:1', 'check:1', 'beforeWrite', 'prepare:2', 'check:2',
      'atomicCommitted:payload', 'onRenamed',
    ]);
    expect(fs.readFileSync(file, 'utf8')).toBe('payload');
    // syncDirectory omitted/false does not open the directory for fsync.
    expect(openSyncSpy).not.toHaveBeenCalled();
  });

  it('aborts cleanly before creating or writing a temp file when precondition or beforeWrite fails', async () => {
    const file = path.join(directory, 'guarded.json');
    fs.writeFileSync(file, 'original');
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    await expect(replaceFile(file, 'next', 0o600, {
      prepare: async () => {},
      check: () => { throw new Error('denied before open'); },
    })).rejects.toThrow('denied before open');
    // Never opened a temp file, so no cleanup removal is attempted.
    expect(rmSpy).not.toHaveBeenCalled();

    await expect(replaceFile(file, 'next', 0o600, {
      prepare: async () => {},
      check: () => {},
      beforeWrite: () => { throw new Error('fenced before write'); },
    })).rejects.toThrow('fenced before write');
    expect(rmSpy).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(directory)).toEqual(['guarded.json']);
  });

  it('opens temp files exclusively (wx) and generates unique names for concurrent writes', async () => {
    const file = path.join(directory, 'exclusive.json');
    const realOpen = fs.promises.open;
    let firstTemp = '';
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (target, flags, mode) => {
      firstTemp = String(target);
      // Pre-create a file at the chosen temp path; exclusive 'wx' must fail instead of clobbering it.
      fs.writeFileSync(firstTemp, 'preexisting');
      return realOpen(target, flags, mode);
    });
    await expect(replaceFile(file, 'new-body', 0o600)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(firstTemp, 'utf8')).toBe('preexisting');
    fs.unlinkSync(firstTemp);

    // Concurrent writes to the same target must receive distinct temp names and not collide.
    const seenTemps: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstReached!: () => void;
    const reached = new Promise<void>((resolve) => { firstReached = resolve; });
    vi.spyOn(fs.promises, 'open').mockImplementation(async (target, flags, mode) => {
      seenTemps.push(String(target));
      const handle = await realOpen(target, flags, mode);
      if (seenTemps.length === 1) {
        const origWrite = handle.writeFile.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...args) => {
          firstReached();
          await firstBlocked;
          return origWrite(...args);
        });
      }
      return handle;
    });
    const first = replaceFile(file, 'first', 0o600);
    await reached;
    const second = replaceFile(file, 'second', 0o600);
    await second;
    releaseFirst();
    await first;
    expect(seenTemps).toHaveLength(2);
    expect(seenTemps[0]).not.toBe(seenTemps[1]);
    expect(fs.readdirSync(directory)).toEqual(['exclusive.json']);
  });

  it.runIf(process.platform !== 'win32')('preserves existing permissions, applies explicit modes, and skips chmod for 0o600', async () => {
    const file = path.join(directory, 'perms.json');
    const chmodSpy = vi.spyOn(fs.promises, 'chmod');
    const openSpy = vi.spyOn(fs.promises, 'open');

    // New file with mode=undefined uses 0o666 (umask-adjusted, not forced private 0o600) and skips chmod.
    await replaceFile(file, 'initial', undefined);
    expect(openSpy.mock.calls[0][2]).toBe(0o666);
    expect(chmodSpy).not.toHaveBeenCalled();

    // Existing file with 0o640 retains exact 0o640 across mode=undefined replacement (group bit verifies 0o777 mask).
    fs.chmodSync(file, 0o640);
    await replaceFile(file, 'preserved', undefined);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(chmodSpy).toHaveBeenCalledWith(expect.any(String), 0o640);

    // Explicit mode=0o600 overrides existing 0o640 and never chmods the temp file.
    chmodSpy.mockClear();
    await replaceFile(file, 'private', 0o600);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(chmodSpy).not.toHaveBeenCalled();

    // Explicit non-private mode (0o664) overrides umask via chmod and overrides existing 0o600.
    chmodSpy.mockClear();
    await replaceFile(file, 'shared', 0o664);
    expect(fs.statSync(file).mode & 0o777).toBe(0o664);
    expect(chmodSpy).toHaveBeenCalledWith(expect.any(String), 0o664);
  });

  it('skips existingMode stat and chmod when running on win32', async () => {
    setPlatform('win32');
    const file = path.join(directory, 'win.json');
    fs.writeFileSync(file, 'old');
    const statSpy = vi.spyOn(fs.promises, 'stat');
    const chmodSpy = vi.spyOn(fs.promises, 'chmod');
    await replaceFile(file, 'new', undefined);
    await replaceFile(file, 'new-mode', 0o644);
    expect(statSpy).not.toHaveBeenCalled();
    expect(chmodSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('new-mode');
  });
});

describe('syncRecoveryDirectory and syncDirectory option', () => {
  it('is a no-op on win32 without opening the directory', () => {
    setPlatform('win32');
    const openSpy = vi.mocked(fs.openSync);
    syncRecoveryDirectory(directory);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')('opens, fsyncs, and closes the directory on POSIX and via replaceFile syncDirectory', async () => {
    const openSpy = vi.mocked(fs.openSync);
    const fsyncSpy = vi.mocked(fs.fsyncSync);
    const closeSpy = vi.mocked(fs.closeSync);
    const file = path.join(directory, 'durable.json');

    await replaceFile(file, 'body', 0o600, undefined, { syncDirectory: true });
    expect(openSpy).toHaveBeenCalledWith(directory, 'r');
    const dirFd = openSpy.mock.results[0].value as number;
    expect(fsyncSpy).toHaveBeenCalledWith(dirFd);
    expect(closeSpy).toHaveBeenCalledWith(dirFd);
  });

  it.each(['EINVAL', 'ENOTSUP', 'ENOSYS', 'EBADF'])('ignores unsupported directory fsync error %s and still closes handle', (code) => {
    setPlatform('linux');
    vi.mocked(fs.openSync).mockReturnValueOnce(42);
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(`fsync ${code}`), { code });
    });
    vi.mocked(fs.closeSync).mockImplementationOnce(() => {});

    expect(() => syncRecoveryDirectory(directory)).not.toThrow();
    expect(fs.openSync).toHaveBeenCalledWith(directory, 'r');
    expect(fs.closeSync).toHaveBeenCalledWith(42);
  });

  it('rethrows unexpected directory fsync errors and does not close an unopened handle', () => {
    setPlatform('linux');
    vi.mocked(fs.openSync).mockReturnValueOnce(99);
    const ioErr = Object.assign(new Error('disk io'), { code: 'EIO' });
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => { throw ioErr; });
    vi.mocked(fs.closeSync).mockImplementationOnce(() => {});

    expect(() => syncRecoveryDirectory(directory)).toThrow(ioErr);
    expect(fs.closeSync).toHaveBeenCalledWith(99);

    vi.mocked(fs.closeSync).mockClear();
    const openErr = Object.assign(new Error('missing dir'), { code: 'ENOENT' });
    vi.mocked(fs.openSync).mockImplementationOnce(() => { throw openErr; });
    expect(() => syncRecoveryDirectory(directory)).toThrow(openErr);
    expect(fs.closeSync).not.toHaveBeenCalled();

    // Error without a .code property is not mistaken for an exempt filesystem error.
    vi.mocked(fs.openSync).mockReturnValueOnce(77);
    const plainErr = new Error('plain failure');
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => { throw plainErr; });
    vi.mocked(fs.closeSync).mockImplementationOnce(() => {});
    expect(() => syncRecoveryDirectory(directory)).toThrow(plainErr);
    expect(fs.closeSync).toHaveBeenCalledWith(77);
  });
});

describe('synchronous replacement and retry bounds', () => {
  it('writes, fsyncs, closes, renames, runs onRenamed, and syncs directory synchronously', () => {
    const file = path.join(directory, 'sync-target.json');
    const onRenamed = vi.fn();
    const fsyncSpy = vi.mocked(fs.fsyncSync);

    replaceFileSync(file, 'sync-body', 0o600, { onRenamed, syncDirectory: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('sync-body');
    expect(onRenamed).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(directory)).toEqual(['sync-target.json']);
    if (process.platform !== 'win32') {
      expect(fs.openSync).toHaveBeenCalledWith(directory, 'r');
      expect(fsyncSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } else {
      expect(fsyncSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    }
  });

  it.runIf(process.platform !== 'win32')('preserves existing POSIX permissions in replaceFileSync', () => {
    const file = path.join(directory, 'sync-perms.json');
    fs.writeFileSync(file, 'old');
    fs.chmodSync(file, 0o640);
    replaceFileSync(file, 'updated', undefined);
    expect(fs.readFileSync(file, 'utf8')).toBe('updated');
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });

  it('cleans up temp file when replaceFileSync rename fails', () => {
    const file = path.join(directory, 'sync-fail.json');
    fs.writeFileSync(file, 'original');
    const failure = Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw failure; });

    expect(() => replaceFileSync(file, 'replacement', 0o600)).toThrow(failure);
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(directory)).toEqual(['sync-fail.json']);
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('retries Windows async rename on %s across full backoff schedule and exhausts cleanly', async (code) => {
    setPlatform('win32');
    const delays: number[] = [];
    const restore = _setRenameSleepForTesting(async (ms) => { delays.push(ms); });
    try {
      const from = path.join(directory, '.tmp-from');
      const to = path.join(directory, 'target.json');
      fs.writeFileSync(from, 'data');
      const err = Object.assign(new Error(`busy ${code}`), { code });
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(err);

      await expect(renameWithRetry(from, to)).rejects.toBe(err);
      expect(renameSpy).toHaveBeenCalledTimes(RENAME_RETRY_DELAYS_MS.length + 1);
      expect(delays).toEqual([...RENAME_RETRY_DELAYS_MS]);
    } finally {
      restore();
    }
  });

  it('retries Windows sync rename with full backoff schedule and succeeds or rethrows on exhaustion', () => {
    setPlatform('win32');
    const delays: number[] = [];
    const restore = _setRenameSyncSleepForTesting((ms) => { delays.push(ms); });
    try {
      const from = path.join(directory, '.tmp-sync-from');
      const to = path.join(directory, 'sync-dest.json');
      fs.writeFileSync(from, 'sync-data');

      // Transient EPERM succeeds on second attempt after first delay.
      let calls = 0;
      const transientRename = vi.fn((src: fs.PathLike, dst: fs.PathLike) => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('held'), { code: 'EPERM' });
        fs.renameSync(src, dst);
      });
      renameSyncWithRetry(from, to, transientRename as typeof fs.renameSync);
      expect(calls).toBe(2);
      expect(delays).toEqual([RENAME_RETRY_DELAYS_MS[0]]);
      expect(fs.readFileSync(to, 'utf8')).toBe('sync-data');

      // Persistent EACCES exhausts all 6 delays (7 attempts) and rethrows.
      delays.length = 0;
      const persistentErr = Object.assign(new Error('denied'), { code: 'EACCES' });
      const alwaysFail = vi.fn(() => { throw persistentErr; });
      expect(() => renameSyncWithRetry(from, to, alwaysFail as unknown as typeof fs.renameSync)).toThrow(persistentErr);
      expect(alwaysFail).toHaveBeenCalledTimes(RENAME_RETRY_DELAYS_MS.length + 1);
      expect(delays).toEqual([...RENAME_RETRY_DELAYS_MS]);
      expect(delays).toEqual([50, 100, 200, 400, 800, 1500]);

      // Non-retryable code fails immediately with zero sleeps.
      delays.length = 0;
      const exdev = Object.assign(new Error('exdev'), { code: 'EXDEV' });
      const failExdev = vi.fn(() => { throw exdev; });
      expect(() => renameSyncWithRetry(from, to, failExdev as unknown as typeof fs.renameSync)).toThrow(exdev);
      expect(failExdev).toHaveBeenCalledTimes(1);
      expect(delays).toEqual([]);
    } finally {
      restore();
    }
  });
});

describe('caller-owned rename recovery', () => {
  it.each(['recovered', 'retain', undefined, 'reject'] as const)('handles %s without writing another candidate or losing the original error', async disposition => {
    const file = path.join(directory, 'state.json');
    fs.writeFileSync(file, 'original');
    const events: string[] = [];
    observeHandles(events);
    const failure = Object.assign(new Error('rename refused'), { code: 'ENOSPC' });
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(failure);
    const onRenamed = vi.fn(), atomicCommitted = vi.fn();
    const recovery = vi.fn<NonNullable<ReplaceFileOptions['onRenameError']>>(async (error, temp) => {
      expect(error).toBe(failure); expect(events).toEqual(['synced', 'closed']);
      expect(fs.readFileSync(temp, 'utf8')).toBe('replacement');
      if (disposition === 'reject') throw new Error('recovery callback failed');
      if (disposition === 'recovered') await fs.promises.copyFile(temp, file);
      return disposition;
    });
    const saving = replaceFile(file, 'replacement', 0o600, {
      prepare: async () => {}, check: () => {}, atomicCommitted,
    }, { onRenameError: recovery, onRenamed });
    if (disposition === 'recovered') await expect(saving).resolves.toBeUndefined();
    else await expect(saving).rejects.toBe(failure);
    const [temp] = rename.mock.calls[0];
    expect(recovery).toHaveBeenCalledExactlyOnceWith(failure, temp);
    expect(fs.promises.open).toHaveBeenCalledTimes(1);
    expect(onRenamed).not.toHaveBeenCalled(); expect(atomicCommitted).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(disposition === 'recovered' ? 'replacement' : 'original');
    if (disposition === 'retain' || disposition === 'reject') expect(fs.readFileSync(temp, 'utf8')).toBe('replacement');
    else expect(fs.existsSync(temp)).toBe(false);
  });

  it('succeeds when recovery already moved the temp file before returning recovered', async () => {
    const file = path.join(directory, 'moved.json');
    fs.writeFileSync(file, 'original');
    const failure = Object.assign(new Error('rename refused'), { code: 'EIO' });
    const realRename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure);
    await expect(replaceFile(file, 'replacement', 0o600, undefined, {
      onRenameError: async (_err, temp) => {
        await realRename(temp, file);
        return 'recovered';
      },
    })).resolves.toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
    expect(fs.readdirSync(directory)).toEqual(['moved.json']);
  });

  it('does not offer a candidate to recovery when staging or a post-rename observer fails', async () => {
    const file = path.join(directory, 'state.json');
    const recovery = vi.fn<NonNullable<ReplaceFileOptions['onRenameError']>>();
    await expect(replaceFile(file, 'replacement', 0o600, {
      prepare: async () => {}, check: () => {}, staged: () => { throw new Error('staged refused'); },
    }, { onRenameError: recovery })).rejects.toThrow('staged refused');
    expect(recovery).not.toHaveBeenCalled(); expect(fs.readdirSync(directory)).toEqual([]);
    await expect(replaceFile(file, 'replacement', 0o600, undefined, {
      onRenameError: recovery, onRenamed: () => { throw new Error('observer failed'); },
    })).rejects.toThrow('observer failed');
    expect(recovery).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
  });

  it('never offers recovery after authority retires during a native retry', async () => {
    setPlatform('win32');
    const restore = _setRenameSleepForTesting(async () => {});
    try {
      const file = path.join(directory, 'state.json');
      let current = true;
      const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
        current = false; throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
      });
      const recovery = vi.fn<NonNullable<ReplaceFileOptions['onRenameError']>>();
      await expect(replaceFile(file, 'replacement', 0o600, {
        prepare: async () => {}, check: () => { if (!current) throw new Error('retired'); },
      }, { onRenameError: recovery })).rejects.toThrow('retired');
      expect(rename).toHaveBeenCalledTimes(1); expect(recovery).not.toHaveBeenCalled();
      expect(fs.readdirSync(directory)).toEqual([]);
    } finally { restore(); }
  });

  it.each([false, true])('retries EEXIST only when the async caller opts in (opt in: %s)', async optIn => {
    setPlatform('win32');
    const delays: number[] = [];
    const restore = _setRenameSleepForTesting(async ms => { delays.push(ms); });
    try {
      const file = path.join(directory, 'state.json');
      const nativeRename = fs.promises.rename;
      const failure = Object.assign(new Error('exists'), { code: 'EEXIST' });
      const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure).mockImplementation(nativeRename);
      const saving = replaceFile(file, 'replacement', 0o600, undefined, optIn ? { retryCodes: new Set(['EEXIST']) } : undefined);
      if (optIn) {
        await expect(saving).resolves.toBeUndefined();
        expect(rename).toHaveBeenCalledTimes(2); expect(delays).toEqual([RENAME_RETRY_DELAYS_MS[0]]);
      } else {
        await expect(saving).rejects.toBe(failure);
        expect(rename).toHaveBeenCalledTimes(1); expect(delays).toEqual([]);
        expect(fs.readdirSync(directory)).toEqual([]);
      }
    } finally { restore(); }
  });
});

describe('stranded temp files', () => {
  it.each([
    ['first attempt', 0],
    ['retry', 1],
  ] as const)('checks the current parent before cleanup on the %s', async (_label, priorAttempts) => {
    const file = path.join(directory, '.state.json.tmp-4242-1');
    fs.writeFileSync(file, 'staged');
    const otherParent = fs.lstatSync(fs.mkdtempSync(path.join(directory, 'other-')));
    const lstat = fs.promises.lstat;
    let inspections = 0;
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (name: fs.PathLike) => {
      if (name === directory && inspections > priorAttempts) return otherParent;
      const stat = await lstat(name);
      if (name === file) inspections++;
      return stat;
    }) as typeof lstat);
    const unlink = vi.spyOn(fs.promises, 'unlink').mockResolvedValue(undefined);
    if (priorAttempts) {
      unlink.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    }
    const restoreSleep = _setRenameSleepForTesting(async () => {});
    try {
      await expect(removeStrandedTempFile(file)).rejects.toThrow('Temporary file parent changed during cleanup.');
      expect(unlink).toHaveBeenCalledTimes(priorAttempts);
    } finally {
      restoreSleep();
    }
  });

  it.each([true, false])('classifies a file while exclusive create is pending (collision: %s)', async (collision) => {
    const file = path.join(directory, 'state.json');
    const open = fs.promises.open;
    const lstat = fs.promises.lstat;
    let staging = '';
    let staged!: () => void;
    let inspected!: () => void;
    let unblock!: () => void;
    const ready = new Promise<void>((resolve) => { staged = resolve; });
    const lookedAt = new Promise<void>((resolve) => { inspected = resolve; });
    const pending = new Promise<void>((resolve) => { unblock = resolve; });
    vi.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
      staging = String(name);
      if (collision) fs.writeFileSync(staging, 'stranded');
      const handle = collision ? undefined : await open(name, flags, mode);
      staged();
      await pending;
      return handle ?? open(name, flags, mode);
    });
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (name: fs.PathLike) => {
      const stat = await lstat(name);
      if (name === staging) inspected();
      return stat;
    }) as typeof lstat);

    const save = replaceFile(file, 'replacement', 0o600).catch((error: unknown) => error);
    await ready;
    const scan = strandedTempFiles(file, vi.fn());
    await lookedAt;
    unblock();
    expect(await scan).toEqual(collision ? [staging] : []);
    if (collision) expect(await save).toMatchObject({ code: 'EEXIST' });
    else expect(await save).toBeUndefined();
  });

  it('holds a save\'s file as in use until it is over, however it ends', async () => {
    const file = path.join(directory, 'state.json');
    const rename = fs.promises.rename;
    const seen: Array<[string[], string[]]> = [];
    let fail = false;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      seen.push([fs.readdirSync(directory).filter((name) => name.startsWith('.')), await strandedTempFiles(file, vi.fn())]);
      if (fail) throw Object.assign(new Error('refused'), { code: 'EIO' });
      await rename(from, to);
    });
    await replaceFile(file, 'one', undefined);
    fail = true;
    // Its cleanup fails too, so the file stays, and nothing is using it any more.
    vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('busy'));
    await expect(replaceFile(file, 'two', undefined)).rejects.toThrow('refused');
    expect(seen.map(([onDisk, stranded]) => [onDisk.length, stranded])).toEqual([[1, []], [1, []]]);
    expect(await strandedTempFiles(file, vi.fn())).toEqual([path.join(directory, seen[1][0][0])]);
  });

  it('finds none in a folder that isn\'t there, and reports one it can\'t read', async () => {
    const unreadable = vi.fn();
    expect(await strandedTempFiles(path.join(directory, 'missing', 'state.json'), unreadable)).toEqual([]);
    expect(unreadable).not.toHaveBeenCalled();
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(denied);
    expect(await strandedTempFiles(path.join(directory, 'state.json'), unreadable)).toEqual([]);
    expect(unreadable.mock.calls).toEqual([[directory, denied]]);
  });

  it('reports a file it can\'t look at, and still finds the others', async () => {
    const [stuck, other] = ['4242-1', '4242-2'].map((suffix) => path.join(directory, `.state.json.tmp-${suffix}`));
    for (const file of [stuck, other]) fs.writeFileSync(file, 'half');
    const denied = Object.assign(new Error('denied'), { code: 'EPERM' });
    const lstat = fs.promises.lstat;
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (file: fs.PathLike) => {
      if (file === stuck) throw denied;
      return lstat(file);
    }) as typeof fs.promises.lstat);
    const unreadable = vi.fn();
    expect(await strandedTempFiles(path.join(directory, 'state.json'), unreadable)).toEqual([other]);
    expect(unreadable.mock.calls).toEqual([[stuck, denied]]);
  });
});
