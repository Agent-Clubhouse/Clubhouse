import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import { removeTestTempDirSync } from '../../../test/temp-dir';

vi.mock('node:fs/promises', async (original) => { const real = await original<typeof import('node:fs/promises')>(); return { ...real, default: real }; });
vi.mock('./agent-runtime/chat-transcript', async (original) => {
  const real = await original<typeof import('./agent-runtime/chat-transcript')>();
  return { ...real };
});
import { agentOwnedFile, isSafeAgentId } from './agent-owned-file';
import * as chatTranscript from './agent-runtime/chat-transcript';
import * as journalFlush from './windows-journal-flush';

const file = agentOwnedFile('note.json', 'test note', 64);
let root: string, due = false;
const folder = (id = 'agent-1') => path.join(root, 'agent-logs', 'chat', encodeURIComponent(id).replace(/\./g, '%2E'));
const at = (id?: string) => path.join(folder(id), 'note.json');

beforeEach(() => {
  // The full name: Windows can give its temp folder as RUNNER~1, and the paths below are compared.
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-owned-file-')));
  vi.spyOn(app, 'getPath').mockReturnValue(root);
  // Unit tests supply a witness-only adapter. The Windows native suite tests actual flushing.
  if (process.platform === 'win32') {
    vi.spyOn(journalFlush, 'windowsJournalAccess').mockReturnValue(undefined);
    vi.spyOn(journalFlush, 'windowsJournalFlush').mockReturnValue((target, expected) => {
      const actual = fs.lstatSync(target, { bigint: true });
      expect([actual.dev, actual.ino]).toEqual([expected.dev, expected.ino]);
    });
  }
});
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(root); const missed = due; due = false; expect(missed, 'the planned change never happened').toBe(false); });

describe('a private file per agent', () => {
  it('writes, reads, replaces and removes, and leaves nothing else behind', async () => {
    expect(await file.read('agent-1')).toBeNull();
    expect(fs.existsSync(folder('agent-1'))).toBe(false);
    await file.write('agent-1', 'one'); await file.write('agent-1', 'two');
    expect(await file.read('agent-1')).toBe('two'); expect(await file.read('agent-2')).toBeNull();
    expect(fs.existsSync(folder('agent-2'))).toBe(false);
    expect(fs.readdirSync(folder())).toEqual(['note.json']);
    await file.remove('agent-1'); expect(fs.readdirSync(folder())).toEqual([]);
    await expect(file.remove('agent-1')).resolves.toBeUndefined();
  });

  it('safely encodes dotted agent IDs without path traversal', async () => {
    expect(isSafeAgentId('agent.v1')).toBe(true);
    await file.write('agent.v1', 'dotted');
    expect(await file.read('agent.v1')).toBe('dotted');
    expect(fs.existsSync(path.join(root, 'agent-logs', 'chat', 'agent%2Ev1', 'note.json'))).toBe(true);
    await file.remove('agent.v1');
    expect(await file.read('agent.v1')).toBeNull();
  });

  it.runIf(process.platform !== 'win32')('is readable by this user only (both on open creation and via chmod tightening)', async () => {
    const realOpen = fsp.open;
    let initialTmpMode: number | undefined;
    vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const target = String(args[0]);
      if (target.endsWith('.tmp')) {
        const realStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation((async (...statArgs: Parameters<typeof realStat>) => {
          const st = await realStat(...statArgs);
          if (initialTmpMode === undefined) {
            initialTmpMode = Number(st.mode) & 0o777;
            // Widen mode right before handle.chmod(0o600) runs to prove chmod tightens it back.
            fs.chmodSync(target, 0o644);
          }
          return st;
        }) as typeof handle.stat);
      }
      return handle;
    }) as typeof fsp.open);

    await file.write('agent-1', 'one');
    expect(initialTmpMode).toBe(0o600);
    expect(fs.statSync(at()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(folder()).mode & 0o777).toBe(0o700);
  });

  it('doesn\'t read a file over the limit, and removes it only when asked without a condition', async () => {
    await file.write('agent-1', 'x'.repeat(64)); expect(await file.read('agent-1')).toHaveLength(64);
    await file.write('agent-1', 'x'.repeat(65)); expect(await file.read('agent-1')).toBeNull();
    await file.remove('agent-1', () => true); expect(fs.existsSync(at())).toBe(true);
    await file.remove('agent-1'); expect(fs.existsSync(at())).toBe(false);
  });

  it('removes only what the caller recognizes', async () => {
    await file.write('agent-1', 'mine');
    await file.remove('agent-1', contents => contents === 'other'); expect(await file.read('agent-1')).toBe('mine');
    await file.remove('agent-1', () => { throw new Error('unreadable'); }); expect(await file.read('agent-1')).toBe('mine');
    await file.remove('agent-1', contents => contents === 'mine'); expect(await file.read('agent-1')).toBeNull();
  });

  it('distinguishes strict absence from a file that disappears before open', async () => {
    const strict = { strict: true };
    await expect(file.read('agent-1', strict)).resolves.toBeNull();
    await expect(file.remove('agent-1', undefined, strict)).resolves.toBeUndefined();
    await file.write('agent-1', 'one');
    const open = fsp.open;
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (target, ...args) => {
      await fsp.unlink(at());
      return open(target, ...args);
    });
    await expect(file.read('agent-1', strict)).rejects.toThrow();
    await expect(file.read('agent-1', strict)).resolves.toBeNull();
    await expect(file.remove('agent-1', undefined, strict)).resolves.toBeUndefined();
    await file.write('agent-1', 'two');
    await file.remove('agent-1', contents => contents === 'two', strict);
    await expect(file.read('agent-1', strict)).resolves.toBeNull();
  });

  it('refuses a replacement that arrived between the strict leaf check and open', async () => {
    await file.write('agent-1', 'one');
    const open = fsp.open;
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (target, ...args) => {
      await fsp.rename(at(), `${at()}.old`);
      await fsp.writeFile(at(), 'two');
      return open(target, ...args);
    });
    await expect(file.read('agent-1', { strict: true })).rejects.toThrow('changed during the check');
  });

  it.runIf(process.platform !== 'win32')('keeps ordinary writes best-effort when directory open fails', async () => {
    const open = fsp.open;
    const failure = vi.fn();
    vi.spyOn(fsp, 'open').mockImplementation(async (target, flags, mode) => {
      if (target === folder() && (Number(flags) & fs.constants.O_DIRECTORY) !== 0) {
        failure();
        throw new Error('Directory unavailable');
      }
      return open(target, flags, mode);
    });
    await expect(file.write('agent-1', 'one')).resolves.toBeUndefined();
    expect(failure).toHaveBeenCalledTimes(1);
    await expect(file.read('agent-1', { strict: true })).resolves.toBe('one');
  });

  it('refuses in-place changes between the strict leaf check and open', async () => {
    await file.write('agent-1', 'one');
    const open = fsp.open;
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (target, ...args) => {
      await fsp.writeFile(at(), 'two');
      await fsp.utimes(at(), 1, 1);
      return open(target, ...args);
    });
    await expect(file.read('agent-1', { strict: true })).rejects.toThrow('changed during the check');
    await expect(file.read('agent-1', { strict: true })).resolves.toBe('two');
  });

  it('refuses in-place changes after reading strict journal bytes', async () => {
    const journal = agentOwnedFile('note.json', 'test journal', 64, { privateJournal: true });
    await journal.write('agent-1', 'one');
    const open = fsp.open;
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (target, ...args) => {
      const handle = await open(target, ...args);
      const read = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementationOnce((async (buffer: Buffer, offset: number, length: number, position: number) => {
        const bytes = await read(buffer, offset, length, position);
        await fsp.writeFile(at(), 'two');
        await fsp.utimes(at(), 1, 1);
        return bytes;
      }) as typeof handle.read);
      return handle;
    });
    await expect(journal.read('agent-1', { strict: true })).rejects.toThrow('changed while reading');
    await expect(journal.read('agent-1', { strict: true })).resolves.toBe('two');
  });

  it.each(['root', 'ancestor'])('rejects a dangling configured %s for strict reads', async which => {
    const link = path.join(root, 'dangling');
    await fsp.symlink(path.join(root, 'missing'), link, 'junction');
    vi.mocked(app.getPath).mockReturnValue(which === 'root' ? link : path.join(link, 'profile'));
    await expect(file.read('agent-1', { strict: true })).rejects.toThrow();
    await expect(file.read('agent-1')).resolves.toBeNull();
  });

  it('accepts a valid canonical root alias and genuine absence beneath it', async () => {
    const canonical = path.join(root, 'canonical');
    const alias = path.join(root, 'alias');
    await fsp.mkdir(canonical);
    await fsp.symlink(canonical, alias, 'junction');
    vi.mocked(app.getPath).mockReturnValue(path.join(alias, 'missing', 'profile'));
    await expect(file.read('agent-1', { strict: true })).resolves.toBeNull();
    vi.mocked(app.getPath).mockReturnValue(alias);
    await file.write('agent-1', 'one');
    await expect(file.read('agent-1', { strict: true })).resolves.toBe('one');
  });

  it.each(['', '.', '..', 'a/b', 'a\\b', 'a\0b'])('refuses the agent id %j', async id => {
    expect(isSafeAgentId(id)).toBe(false); await expect(file.write(id, 'x')).rejects.toThrow('Unsafe agent ID');
    expect(await file.read(id)).toBeNull(); expect(fs.readdirSync(root)).toEqual([]);
  });

  it('refuses a transcript root outside userData, and allows transcriptRoot === userData', async () => {
    const outside = path.join(root, 'outside');
    const userData = path.join(root, 'user-data');
    fs.mkdirSync(outside); fs.mkdirSync(userData);
    vi.mocked(app.getPath).mockReturnValue(userData);

    vi.spyOn(chatTranscript, 'chatTranscriptRoot').mockReturnValue(outside);
    await expect(file.write('agent-1', 'x')).rejects.toThrow('Unsafe agent ID or transcript root');
    expect(await file.read('agent-1')).toBeNull();
    expect(fs.readdirSync(outside)).toEqual([]);

    vi.spyOn(chatTranscript, 'chatTranscriptRoot').mockReturnValue(userData);
    await file.write('agent-1', 'direct');
    expect(await file.read('agent-1')).toBe('direct');
    expect(fs.existsSync(path.join(userData, 'agent-1', 'note.json'))).toBe(true);
  });

  it('creates missing nested userData on write (mode 0o700 on POSIX) without creating it on read', async () => {
    const missingUserData = path.join(root, 'deep', 'user-data');
    vi.mocked(app.getPath).mockReturnValue(missingUserData);
    expect(await file.read('agent-1')).toBeNull();
    expect(fs.existsSync(path.join(root, 'deep'))).toBe(false);

    await file.write('agent-1', 'created');
    expect(await file.read('agent-1')).toBe('created');
    if (process.platform !== 'win32') {
      expect(fs.statSync(missingUserData).mode & 0o777).toBe(0o700);
    }
  });

  it('refuses a non-directory userData root or a regular file in the parent chain', async () => {
    const fileAsRoot = path.join(root, 'not-a-dir');
    fs.writeFileSync(fileAsRoot, 'nope');
    vi.mocked(app.getPath).mockReturnValue(fileAsRoot);
    await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe userData directory');
    expect(await file.read('agent-1')).toBeNull();

    const dataDir = path.join(root, 'data-with-file');
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, 'agent-logs'), 'file-not-dir');
    vi.mocked(app.getPath).mockReturnValue(dataDir);
    await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe parent directory');
    expect(await file.read('agent-1')).toBeNull();
  });

  it('recovers from concurrent EEXIST during mkdir but rethrows other mkdir errors', async () => {
    const realMkdir = fsp.mkdir;
    vi.spyOn(fsp, 'mkdir').mockImplementationOnce((async (dir: Parameters<typeof realMkdir>[0], opts?: Parameters<typeof realMkdir>[1]) => {
      await realMkdir(dir, opts);
      throw Object.assign(new Error('already exists'), { code: 'EEXIST' });
    }) as typeof fsp.mkdir);
    await file.write('agent-1', 'raced');
    expect(await file.read('agent-1')).toBe('raced');

    vi.spyOn(fsp, 'mkdir').mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(file.write('agent-2', 'blocked')).rejects.toThrow('permission denied');
  });

  it('refuses redirected agent directory when final realpath diverges', async () => {
    await file.write('agent-1', 'one');
    const realRealpath = fsp.realpath;
    vi.spyOn(fsp, 'realpath').mockImplementation((async (p: Parameters<typeof realRealpath>[0]) => {
      if (String(p) === folder()) return path.join(root, 'elsewhere');
      return realRealpath(p);
    }) as typeof fsp.realpath);
    await expect(file.write('agent-1', 'two')).rejects.toThrow('redirected agent directory');
    expect(await file.read('agent-1')).toBeNull();
  });

  it('keeps to its own data folder', async () => {
    const outside = path.join(root, 'data'); fs.mkdirSync(outside); fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(outside, 'agent-logs'), 'junction');
    vi.mocked(app.getPath).mockReturnValue(outside);
    await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe parent directory'); expect(fs.readdirSync(path.join(root, 'elsewhere'))).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('refuses a symlink at the target file path for read, remove, and write', async () => {
    const outside = path.join(root, 'secret.txt');
    fs.writeFileSync(outside, 'top-secret');
    fs.mkdirSync(folder(), { recursive: true });
    fs.symlinkSync(outside, at());
    expect(await file.read('agent-1')).toBeNull();
    await file.remove('agent-1');
    expect(fs.lstatSync(at()).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('top-secret');
    await expect(file.write('agent-1', 'overwrite')).rejects.toThrow('unsafe existing test note');
    expect(fs.readFileSync(outside, 'utf8')).toBe('top-secret');
  });

  it('leaves a second name for the same file alone', async () => {
    await file.write('agent-1', 'one'); const other = path.join(root, 'other'); fs.linkSync(at(), other);
    expect(await file.read('agent-1')).toBeNull(); await file.remove('agent-1'); await expect(file.write('agent-1', 'two')).rejects.toThrow('unsafe existing test note');
    expect(fs.readFileSync(other, 'utf8')).toBe('one'); expect(fs.existsSync(at())).toBe(true);
  });

  it('refuses a folder where the file should be', async () => {
    fs.mkdirSync(at(), { recursive: true }); expect(await file.read('agent-1')).toBeNull();
    await file.remove('agent-1'); await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe existing test note'); expect(fs.statSync(at()).isDirectory()).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('refuses a named pipe, and does not wait on it', async () => {
    fs.mkdirSync(folder(), { recursive: true }); execFileSync('mkfifo', [at()]);
    expect(await file.read('agent-1')).toBeNull(); await file.remove('agent-1');
    await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe existing test note'); expect(fs.statSync(at()).isFIFO()).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('refuses foreign-owned directories, target files, and cross-device inode mismatches', async () => {
    await file.write('agent-1', 'one');
    const foreignUid = BigInt(process.getuid!() + 1);
    const realLstat = fsp.lstat;

    // Foreign uid on userData root.
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: Parameters<typeof realLstat>[0], opts?: Parameters<typeof realLstat>[1]) => {
      const st = await realLstat(p, opts);
      if (String(p) === root) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: foreignUid });
      return st;
    }) as typeof fsp.lstat);
    await expect(file.write('agent-1', 'two')).rejects.toThrow('unsafe userData directory');
    expect(await file.read('agent-1')).toBeNull();
    vi.restoreAllMocks();
    vi.spyOn(app, 'getPath').mockReturnValue(root);

    // Foreign uid on parent segment.
    const logsDir = path.join(root, 'agent-logs');
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: Parameters<typeof realLstat>[0], opts?: Parameters<typeof realLstat>[1]) => {
      const st = await realLstat(p, opts);
      if (String(p) === logsDir) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: foreignUid });
      return st;
    }) as typeof fsp.lstat);
    await expect(file.write('agent-1', 'two')).rejects.toThrow('unsafe parent directory');
    expect(await file.read('agent-1')).toBeNull();
    vi.restoreAllMocks();
    vi.spyOn(app, 'getPath').mockReturnValue(root);

    // Foreign uid on existing target file.
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: Parameters<typeof realLstat>[0], opts?: Parameters<typeof realLstat>[1]) => {
      const st = await realLstat(p, opts);
      if (String(p) === at()) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: foreignUid });
      return st;
    }) as typeof fsp.lstat);
    await expect(file.write('agent-1', 'two')).rejects.toThrow('unsafe existing test note');
    expect(await file.read('agent-1')).toBeNull();
    vi.restoreAllMocks();
    vi.spyOn(app, 'getPath').mockReturnValue(root);

    // Different device ID with identical inode (cross-device mount swap).
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: Parameters<typeof realLstat>[0], opts?: Parameters<typeof realLstat>[1]) => {
      const st = await realLstat(p, opts);
      if (String(p) === at()) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: (st.dev as bigint) + 1n });
      return st;
    }) as typeof fsp.lstat);
    expect(await file.read('agent-1')).toBeNull();
    vi.restoreAllMocks();
    vi.spyOn(app, 'getPath').mockReturnValue(root);

    // fstat reports foreign uid / nlink > 1 / non-regular even if lstat looks clean.
    for (const mutateFstat of [
      () => ({ uid: foreignUid }),
      () => ({ nlink: 2n }),
      () => ({ isFile: () => false }),
    ]) {
      const realOpen = fsp.open;
      vi.spyOn(fsp, 'open').mockImplementationOnce((async (...args: Parameters<typeof realOpen>) => {
        const handle = await realOpen(...args);
        const realStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementationOnce((async (...statArgs: Parameters<typeof realStat>) => {
          const st = await realStat(...statArgs) as fs.BigIntStats;
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, mutateFstat());
        }) as typeof handle.stat);
        return handle;
      }) as typeof fsp.open);
      expect(await file.read('agent-1')).toBeNull();
    }

    // lstat reports non-regular or nlink > 1 while open fstat looks clean (TOCTOU race).
    for (const mutateLstat of [
      () => ({ isFile: () => false }),
      () => ({ nlink: 2n }),
    ]) {
      vi.spyOn(fsp, 'lstat').mockImplementation((async (p: Parameters<typeof realLstat>[0], opts?: Parameters<typeof realLstat>[1]) => {
        const st = await realLstat(p, opts);
        if (String(p) === at()) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, mutateLstat());
        return st;
      }) as typeof fsp.lstat);
      expect(await file.read('agent-1')).toBeNull();
      vi.restoreAllMocks();
      vi.spyOn(app, 'getPath').mockReturnValue(root);
    }

    // Ownership of the agent directory changes between initial chain check and assertDirChainUnchanged.
    let folderLooks = 0;
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: Parameters<typeof realLstat>[0], opts?: Parameters<typeof realLstat>[1]) => {
      const st = await realLstat(p, opts);
      if (String(p) === folder() && ++folderLooks === 2) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: foreignUid });
      }
      return st;
    }) as typeof fsp.lstat);
    await expect(file.write('agent-1', 'two')).rejects.toThrow('changed during an agent file operation');
    expect(fs.readFileSync(at(), 'utf8')).toBe('one');
  });

  it('aborts write before rename if the temp file on disk is swapped after writing', async () => {
    await file.write('agent-1', 'original');
    const realLstat = fsp.lstat;
    let swappedTmp = '';
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: Parameters<typeof realLstat>[0], opts?: Parameters<typeof realLstat>[1]) => {
      const target = String(p);
      if (target.endsWith('.tmp') && !swappedTmp) {
        swappedTmp = target;
        fs.renameSync(target, `${target}.moved`);
        fs.writeFileSync(target, 'attacker-payload');
      }
      return realLstat(p, opts);
    }) as typeof fsp.lstat);
    await expect(file.write('agent-1', 'updated')).rejects.toThrow('changed during the check');
    expect(fs.readFileSync(at(), 'utf8')).toBe('original');
    if (swappedTmp && fs.existsSync(swappedTmp)) fs.unlinkSync(swappedTmp);
    if (swappedTmp && fs.existsSync(`${swappedTmp}.moved`)) fs.unlinkSync(`${swappedTmp}.moved`);
  });

  it('refuses unexpected temp file descriptors and closes handles on mid-write failure', async () => {
    const foreignUid = process.platform !== 'win32' ? BigInt(process.getuid!() + 1) : 1n;
    const cases: Array<(st: fs.BigIntStats) => Record<string, unknown>> = [
      () => ({ isFile: () => false }),
      () => ({ nlink: 2n }),
      ...(process.platform !== 'win32' ? [() => ({ uid: foreignUid })] : []),
    ];
    for (const mutateTmp of cases) {
      const realOpen = fsp.open;
      let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
      vi.spyOn(fsp, 'open').mockImplementationOnce((async (...args: Parameters<typeof realOpen>) => {
        const handle = await realOpen(...args);
        closeSpy = vi.spyOn(handle, 'close');
        const realStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementationOnce((async (...statArgs: Parameters<typeof realStat>) => {
          const st = await realStat(...statArgs) as fs.BigIntStats;
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, mutateTmp(st));
        }) as typeof handle.stat);
        return handle;
      }) as typeof fsp.open);
      await expect(file.write('agent-1', 'bad-tmp')).rejects.toThrow('unexpected temp file descriptor');
      expect(closeSpy).toHaveBeenCalledOnce();
    }

    // Mid-write error closes open handle and removes the temp file.
    const realOpen = fsp.open;
    let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
    vi.spyOn(fsp, 'open').mockImplementationOnce((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      closeSpy = vi.spyOn(handle, 'close');
      vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(new Error('write-io-err'));
      return handle;
    }) as typeof fsp.open);
    await expect(file.write('agent-1', 'fail-write')).rejects.toThrow('write-io-err');
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(fs.readdirSync(folder())).toEqual([]);
  });

  /** Runs `change` just before the nth look at a path. */
  function before(target: () => string, nth: number, change: () => void) {
    const lstat = fsp.lstat; let seen = 0; due = true;
    vi.spyOn(fsp, 'lstat').mockImplementation((async (...args: Parameters<typeof lstat>) => { if (String(args[0]) === target() && ++seen === nth) { change(); due = false; } return lstat(...args); }) as typeof lstat);
  }
  // Windows doesn't rename a folder that holds an open file, so this can't happen there.
  const foldersMove = it.runIf(process.platform !== 'win32');
  const swap = () => { fs.renameSync(at(), `${at()}.old`); fs.writeFileSync(at(), 'swapped'); };

  it('doesn\'t trust a file that was swapped after it was opened', async () => {
    await file.write('agent-1', 'one'); before(at, 1, swap); expect(await file.read('agent-1')).toBeNull();
  });
  it('doesn\'t remove a file that was swapped after it was read', async () => {
    await file.write('agent-1', 'one'); before(at, 2, swap); await file.remove('agent-1', contents => contents === 'one'); expect(fs.readFileSync(at(), 'utf8')).toBe('swapped');
  });
  foldersMove('writes nothing into a folder that was swapped in', async () => {
    await file.write('agent-1', 'one');
    before(folder, 2, () => { fs.renameSync(folder(), `${folder()}-old`); fs.mkdirSync(folder()); });
    await expect(file.write('agent-1', 'two')).rejects.toThrow('changed during an agent file operation');
    expect(fs.readdirSync(folder())).toEqual([]); expect(fs.readFileSync(path.join(`${folder()}-old`, 'note.json'), 'utf8')).toBe('one');
  });
  foldersMove('neither trusts nor removes the same file once its folder was swapped', async () => {
    const move = () => { fs.renameSync(folder(), `${folder()}-old`); fs.mkdirSync(folder()); fs.renameSync(path.join(`${folder()}-old`, 'note.json'), at()); fs.rmdirSync(`${folder()}-old`); };
    await file.write('agent-1', 'one'); before(folder, 2, move); expect(await file.read('agent-1')).toBeNull(); vi.mocked(fsp.lstat).mockRestore();
    before(folder, 3, move); await file.remove('agent-1'); vi.mocked(fsp.lstat).mockRestore(); expect(await file.read('agent-1')).toBe('one');
  });
  it('clears away its temp file when it can\'t put it in place, but never unlinks a swapped or hard-linked temp path', async () => {
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full'));
    await expect(file.write('agent-1', 'one')).rejects.toThrow('disk full');
    expect(fs.readdirSync(folder())).toEqual([]);

    // If the temp file was swapped with a different inode before cleanup, do NOT unlink it.
    let swappedTmp = '';
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async (src) => {
      swappedTmp = String(src);
      fs.renameSync(swappedTmp, `${swappedTmp}.orig`);
      fs.writeFileSync(swappedTmp, 'innocent-replacement');
      throw new Error('rename-failed');
    });
    await expect(file.write('agent-1', 'two')).rejects.toThrow('rename-failed');
    expect(fs.existsSync(swappedTmp)).toBe(true);
    expect(fs.readFileSync(swappedTmp, 'utf8')).toBe('innocent-replacement');
    fs.unlinkSync(swappedTmp);
    fs.unlinkSync(`${swappedTmp}.orig`);

    // If the temp file gained an extra hard link before cleanup, do NOT unlink it.
    let linkedTmp = '';
    const extraLink = path.join(root, 'extra-tmp-link');
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async (src) => {
      linkedTmp = String(src);
      fs.linkSync(linkedTmp, extraLink);
      throw new Error('rename-failed-hardlink');
    });
    await expect(file.write('agent-1', 'three')).rejects.toThrow('rename-failed-hardlink');
    expect(fs.existsSync(linkedTmp)).toBe(true);
    fs.unlinkSync(linkedTmp);
    fs.unlinkSync(extraLink);
  });
});
