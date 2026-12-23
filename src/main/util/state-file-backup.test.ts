import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readStateFile, readStateFileSync, readStateFileWithBackup, readStateFileWithBackupSync,
  writeStateFileWithBackup, writeStateFileWithBackupSync, setAsideStateFile, setAsideStateFileSync, openStateFileSync,
  coalescedSaves, saveStateFile } from './state-file-backup';
import type { StateFileBackupPreparation, StateFileSetAsideOptions, StateFileWriteAsyncOptions } from './state-file-backup';
import { _setRenameSleepForTesting, _setRenameSyncSleepForTesting } from './atomic-file';

// Factory mocks keep the ESM namespace immutable; each vi.fn retains its real
// implementation on mockReset. Files, modes and handles otherwise remain real.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync), closeSync: vi.fn(actual.closeSync),
    fsyncSync: vi.fn(actual.fsyncSync), renameSync: vi.fn(actual.renameSync),
    promises: { ...actual.promises, open: vi.fn(actual.promises.open), rename: vi.fn(actual.promises.rename) } };
});

let directory: string;
let file: string;
let backupPath: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const parse = (raw: string): { version: number } => {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || !('version' in value) || typeof value.version !== 'number') throw new Error('Invalid version');
  return { version: value.version };
};
const good = '{"version":1}';
const next = '{"version":2}';
beforeEach(() => {
  // macOS /var aliases and Windows realpath casing must match rename arguments.
  directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'state-file-backup-')));
  file = path.join(directory, 'state.json'); backupPath = `${file}.bak`;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.openSync).mockReset(); vi.mocked(fs.closeSync).mockReset();
  vi.mocked(fs.fsyncSync).mockReset(); vi.mocked(fs.renameSync).mockReset();
  vi.mocked(fs.promises.open).mockReset(); vi.mocked(fs.promises.rename).mockReset();
  Object.defineProperty(process, 'platform', platform);
  fs.rmSync(directory, { recursive: true, force: true });
});

for (const synchronous of [true, false]) {
  describe(`${synchronous ? 'sync' : 'async'} state files`, () => {
    const read = () => {
      const options = { backupPath, primary: { parse } };
      return synchronous ? readStateFileWithBackupSync(file, options) : readStateFileWithBackup(file, options);
    };
    const write = async (backup: StateFileBackupPreparation = { kind: 'last-good', parse }, extra: StateFileWriteAsyncOptions['options'] = {}) => {
      const options = { backupPath, backup, options: extra };
      if (synchronous) writeStateFileWithBackupSync(file, next, options);
      else await writeStateFileWithBackup(file, next, options);
    };
    const aside = async (options: StateFileSetAsideOptions) => synchronous ? setAsideStateFileSync(file, options) : setAsideStateFile(file, options);

    it('uses valid primary without reading or repairing its corrupt backup', async () => {
      fs.writeFileSync(file, good); fs.writeFileSync(backupPath, 'broken');
      const result = await read();
      expect(result.primary).toEqual({ state: 'good', raw: good, value: { version: 1 } });
      expect(result.backup).toBeUndefined();
      expect(fs.readFileSync(backupPath, 'utf8')).toBe('broken');
    });

    it.each(['broken', '{"other":1}'])('reports invalid primary and valid fallback without changing either (%s)', async (primary) => {
      fs.writeFileSync(file, primary); fs.writeFileSync(backupPath, good);
      const result = await read();
      expect(result.primary.state).toBe('corrupt');
      expect(result.backup).toEqual({ state: 'good', raw: good, value: { version: 1 } });
      expect(fs.readFileSync(file, 'utf8')).toBe(primary);
    });

    it('distinguishes both corrupt, absent backup, both absent, and absent primary with good backup', async () => {
      fs.writeFileSync(file, 'broken'); fs.writeFileSync(backupPath, 'also broken');
      let result = await read();
      expect(result.primary.state).toBe('corrupt'); expect(result.backup?.state).toBe('corrupt');
      fs.unlinkSync(backupPath); result = await read();
      expect(result.primary.state).toBe('corrupt'); expect(result.backup?.state).toBe('missing');
      fs.unlinkSync(file); result = await read();
      expect(result.primary.state).toBe('missing'); expect(result.backup?.state).toBe('missing');
      fs.writeFileSync(backupPath, good); result = await read();
      expect(result.primary.state).toBe('missing'); expect(result.backup?.state).toBe('good');
    });

    it('keeps IO failure distinct and lets the store refuse fallback or use a stricter backup parser', async () => {
      const error = Object.assign(new Error('locked'), { code: 'EACCES' });
      fs.writeFileSync(backupPath, good);
      const options = { backupPath, primary: { parse, read: () => { throw error; } }, shouldFallback: () => false };
      const blocked = synchronous ? readStateFileWithBackupSync(file, options) : await readStateFileWithBackup(file, options);
      expect(blocked.primary).toEqual({ state: 'io-failed', error }); expect(blocked.backup).toBeUndefined();
      const fallback = synchronous ? readStateFileWithBackupSync(file, { ...options, shouldFallback: () => true })
        : await readStateFileWithBackup(file, { ...options, shouldFallback: () => true });
      // The custom primary reader is also the default backup reader.
      expect(fallback.backup?.state).toBe('io-failed');
      const strict = { backupPath, primary: { parse }, backup: { parse: () => { throw new Error('strict'); } } };
      const result = synchronous ? readStateFileWithBackupSync(file, strict) : await readStateFileWithBackup(file, strict);
      expect(result.primary.state).toBe('missing'); expect(result.backup?.state).toBe('corrupt');
    });

    it('supports store-owned missing-file classification', async () => {
      const error = Object.assign(new Error('parent absent'), { code: 'ENOTDIR' });
      const reader = { parse, read: () => { throw error; }, isMissing: () => true };
      const result = synchronous ? readStateFileSync(file, reader) : await readStateFile(file, reader);
      expect(result).toEqual({ state: 'missing', error });
    });

    it('rotates only validated bytes before primary publication and carries private mode', async () => {
      fs.writeFileSync(file, good, { mode: 0o600 }); fs.writeFileSync(backupPath, 'older');
      await write({ kind: 'last-good', parse }, { onRenamed: () => { expect(fs.readFileSync(backupPath, 'utf8')).toBe(good); } });
      expect(fs.readFileSync(file, 'utf8')).toBe(next); expect(fs.readFileSync(backupPath, 'utf8')).toBe(good);
      if (process.platform !== 'win32') {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600); expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600);
      }
    });

    it.each([false, true])('preserves backup when prior primary is missing or corrupt (present: %s)', async (present) => {
      if (present) fs.writeFileSync(file, 'broken');
      fs.writeFileSync(backupPath, good); await write();
      expect(fs.readFileSync(file, 'utf8')).toBe(next); expect(fs.readFileSync(backupPath, 'utf8')).toBe(good);
    });

    it('leaves last-good backup intact when the primary rename fails after backup succeeds', async () => {
      fs.writeFileSync(file, good); fs.writeFileSync(backupPath, 'older');
      const failure = Object.assign(new Error('primary failed'), { code: 'EIO' });
      if (synchronous) {
        const rename = vi.mocked(fs.renameSync).getMockImplementation()!;
        vi.mocked(fs.renameSync).mockImplementation((from, to) => { if (to === file) throw failure; rename(from, to); });
      } else {
        const rename = vi.mocked(fs.promises.rename).getMockImplementation()!;
        vi.mocked(fs.promises.rename).mockImplementation(async (from, to) => { if (to === file) throw failure; await rename(from, to); });
      }
      await expect(write()).rejects.toBe(failure);
      expect(fs.readFileSync(file, 'utf8')).toBe(good); expect(fs.readFileSync(backupPath, 'utf8')).toBe(good);
      expect(fs.readdirSync(directory).sort()).toEqual(['state.json', 'state.json.bak']);
    });

    it('stops before primary if backup publication fails', async () => {
      fs.writeFileSync(file, good); fs.writeFileSync(backupPath, 'older');
      const failure = Object.assign(new Error('backup failed'), { code: 'EIO' });
      if (synchronous) vi.mocked(fs.renameSync).mockImplementation(() => { throw failure; });
      else vi.mocked(fs.promises.rename).mockRejectedValue(failure);
      await expect(write()).rejects.toBe(failure);
      expect(fs.readFileSync(file, 'utf8')).toBe(good); expect(fs.readFileSync(backupPath, 'utf8')).toBe('older');
    });

    it('allows explicit backup snapshots and preserves them for explicit restore', async () => {
      fs.writeFileSync(file, 'broken');
      await write({ kind: 'body', body: good }); expect(fs.readFileSync(backupPath, 'utf8')).toBe(good);
      await write({ kind: 'preserve' }); expect(fs.readFileSync(backupPath, 'utf8')).toBe(good);
    });

    it('flushes and closes both staged files before publishing either path', async () => {
      fs.writeFileSync(file, good);
      const completed = new Map<string, { synced: boolean; closed: boolean }>();
      if (synchronous) {
        const open = vi.mocked(fs.openSync).getMockImplementation()!; const close = vi.mocked(fs.closeSync).getMockImplementation()!;
        const sync = vi.mocked(fs.fsyncSync).getMockImplementation()!; const rename = vi.mocked(fs.renameSync).getMockImplementation()!;
        const handles = new Map<number, { synced: boolean; closed: boolean }>();
        vi.mocked(fs.openSync).mockImplementation((target, flags, mode) => {
          const fd = open(target, flags, mode);
          if (flags === 'wx') { const state = { synced: false, closed: false }; handles.set(fd, state); completed.set(String(target), state); }
          return fd;
        });
        vi.mocked(fs.fsyncSync).mockImplementation((fd) => { sync(fd); const state = handles.get(fd); if (state) state.synced = true; });
        vi.mocked(fs.closeSync).mockImplementation((fd) => {
          close(fd); const state = handles.get(fd); if (state) state.closed = true; handles.delete(fd);
        });
        vi.mocked(fs.renameSync).mockImplementation((from, to) => {
          expect(completed.get(String(from))).toEqual({ synced: true, closed: true }); rename(from, to);
        });
      } else {
        const open = vi.mocked(fs.promises.open).getMockImplementation()!; const rename = vi.mocked(fs.promises.rename).getMockImplementation()!;
        vi.mocked(fs.promises.open).mockImplementation(async (target, flags, mode) => {
          const handle = await open(target, flags, mode); const state = { synced: false, closed: false }; completed.set(String(target), state);
          const sync = handle.sync.bind(handle); const close = handle.close.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); state.synced = true; });
          vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); state.closed = true; }); return handle;
        });
        vi.mocked(fs.promises.rename).mockImplementation(async (from, to) => {
          expect(completed.get(String(from))).toEqual({ synced: true, closed: true }); await rename(from, to);
        });
      }
      await write();
      expect(completed.size).toBe(2);
      expect(fs.readFileSync(file, 'utf8')).toBe(next); expect(fs.readFileSync(backupPath, 'utf8')).toBe(good);
    });

    it('creates a first set-aside at the exact requested path', async () => {
      fs.writeFileSync(file, good); const target = `${file}.unreadable`;
      expect(await aside({ setAsidePath: (attempt) => `${target}${attempt ? `.${attempt}` : ''}` })).toBe(target);
      expect(fs.readFileSync(target, 'utf8')).toBe(good); expect(fs.existsSync(file)).toBe(false);
    });

    it.each(['.unreadable', '.corrupt-123456', '.bak'])('uses the exact legacy %s name and preserves every occupied copy', async (suffix) => {
      fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00]));
      fs.writeFileSync(`${file}${suffix}`, 'previous'); fs.writeFileSync(`${file}${suffix}.1`, 'also previous');
      const target = await aside({ setAsidePath: (attempt) => `${file}${suffix}${attempt ? `.${attempt}` : ''}` });
      expect(target).toBe(`${file}${suffix}.2`);
      expect(fs.readFileSync(target)).toEqual(Buffer.from([0xff, 0xfe, 0x00]));
      expect(fs.readFileSync(`${file}${suffix}`, 'utf8')).toBe('previous');
      expect(fs.readFileSync(`${file}${suffix}.1`, 'utf8')).toBe('also previous'); expect(fs.existsSync(file)).toBe(false);
    });

    it('closes every reservation handle before moving and retries Windows sharing violations', async () => {
      fs.writeFileSync(file, good);
      const target = `${file}.bak`; const openHandles = new Set<number>(); const waits: number[] = [];
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      const restoreSleep = synchronous ? _setRenameSyncSleepForTesting((ms) => { waits.push(ms); })
        : _setRenameSleepForTesting(async (ms) => { waits.push(ms); });
      let attempts = 0;
      if (synchronous) {
        const open = vi.mocked(fs.openSync).getMockImplementation()!; const close = vi.mocked(fs.closeSync).getMockImplementation()!;
        const rename = vi.mocked(fs.renameSync).getMockImplementation()!;
        vi.mocked(fs.openSync).mockImplementation((...args) => { const fd = open(...args); openHandles.add(fd); return fd; });
        vi.mocked(fs.closeSync).mockImplementation((fd) => { close(fd); openHandles.delete(fd); });
        vi.mocked(fs.renameSync).mockImplementation((from, to) => {
          expect(openHandles.size).toBe(0);
          if (++attempts < 3) throw Object.assign(new Error('held'), { code: 'EPERM' }); rename(from, to);
        });
      } else {
        const open = vi.mocked(fs.promises.open).getMockImplementation()!; const rename = vi.mocked(fs.promises.rename).getMockImplementation()!;
        vi.mocked(fs.promises.open).mockImplementation(async (...args) => {
          const handle = await open(...args); const fd = handle.fd; openHandles.add(fd);
          const close = handle.close.bind(handle);
          vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); openHandles.delete(fd); }); return handle;
        });
        vi.mocked(fs.promises.rename).mockImplementation(async (from, to) => {
          expect(openHandles.size).toBe(0);
          if (++attempts < 3) throw Object.assign(new Error('held'), { code: 'EPERM' }); await rename(from, to);
        });
      }
      try { expect(await aside({ setAsidePath: () => target })).toBe(target); }
      finally { restoreSleep(); }
      expect(waits).toEqual([50, 100]); expect(fs.readFileSync(target, 'utf8')).toBe(good);
    });

    it('removes its reservation after a failed move and keeps the original', async () => {
      fs.writeFileSync(file, good); const target = `${file}.bak`;
      const error = Object.assign(new Error('move failed'), { code: 'EIO' });
      if (synchronous) vi.mocked(fs.renameSync).mockImplementation(() => { throw error; });
      else vi.mocked(fs.promises.rename).mockRejectedValue(error);
      await expect(aside({ setAsidePath: () => target })).rejects.toBe(error);
      expect(fs.readFileSync(file, 'utf8')).toBe(good); expect(fs.existsSync(target)).toBe(false);
    });

    it('refuses exhausted or self-referential names', async () => {
      fs.writeFileSync(file, good); fs.writeFileSync(backupPath, 'previous');
      await expect(aside({ setAsidePath: () => backupPath, maxAttempts: 2 })).rejects.toThrow('Too many recovery copies');
      await expect(aside({ setAsidePath: () => file })).rejects.toThrow('must differ');
      expect(fs.readFileSync(backupPath, 'utf8')).toBe('previous'); expect(fs.readFileSync(file, 'utf8')).toBe(good);
    });
  });
}

describe('opening a store that starts empty', () => {
  const problems = { unreadable: 'unreadable', damaged: 'damaged', notSetAside: 'not set aside' };
  const open = () => {
    const warn = vi.fn();
    return { opened: openStateFileSync(file, parse, problems, warn), warned: warn.mock.calls.map(([message]) => message) };
  };

  it('returns what is saved, and nothing for a missing file', () => {
    expect(open()).toEqual({ opened: {}, warned: [] });
    fs.writeFileSync(file, good);
    expect(open()).toEqual({ opened: { saved: { version: 1 } }, warned: [] });
  });

  it('sets a damaged file aside and starts empty', () => {
    fs.writeFileSync(file, 'not json');
    expect(open()).toEqual({ opened: {}, warned: ['damaged'] });
    const [copy] = fs.readdirSync(directory);
    expect(copy).toMatch(/^state\.json\.corrupt-\d+-0$/);
    expect(fs.readFileSync(path.join(directory, copy), 'utf8')).toBe('not json');
  });

  it('is null while the file cannot be read or set aside, and leaves it alone', () => {
    fs.mkdirSync(file);
    expect(open()).toEqual({ opened: null, warned: ['unreadable'] });
    fs.rmdirSync(file);
    fs.writeFileSync(file, 'not json');
    vi.mocked(fs.openSync).mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    expect(open()).toEqual({ opened: null, warned: ['damaged', 'not set aside'] });
    expect(fs.readFileSync(file, 'utf8')).toBe('not json');
  });
});

describe('async commit fences', () => {
  it('applies the primary fence to backup publication by default', async () => {
    fs.writeFileSync(file, good); fs.writeFileSync(backupPath, 'older');
    const failure = new Error('authority retired');
    await expect(writeStateFileWithBackup(file, next, { backupPath, backup: { kind: 'last-good', parse },
      precondition: { prepare: async () => {}, check: () => { throw failure; } },
    })).rejects.toBe(failure);
    expect(fs.readFileSync(file, 'utf8')).toBe(good); expect(fs.readFileSync(backupPath, 'utf8')).toBe('older');
  });

  it('preserves a committed backup when a separately guarded primary is refused', async () => {
    fs.writeFileSync(file, good); fs.writeFileSync(backupPath, 'older');
    const failure = new Error('primary retired'); const onBackupWritten = vi.fn();
    await expect(writeStateFileWithBackup(file, next, { backupPath, backup: { kind: 'last-good', parse },
      backupPrecondition: { prepare: async () => {}, check: () => {} },
      precondition: { prepare: async () => {}, check: () => { throw failure; } }, onBackupWritten,
    })).rejects.toBe(failure);
    expect(onBackupWritten).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file, 'utf8')).toBe(good); expect(fs.readFileSync(backupPath, 'utf8')).toBe(good);
  });
});

describe('stores that also stay in memory', () => {
  it('makes the folder, and reports a failed save instead of throwing', async () => {
    const failed = vi.fn();
    const nested = path.join(directory, 'new', 'state.json');
    await saveStateFile(nested, good, failed);
    expect(fs.readFileSync(nested, 'utf8')).toBe(good);
    expect(failed).not.toHaveBeenCalled();
    await saveStateFile(path.join(nested, 'inside-a-file.json'), good, failed);
    expect(failed).toHaveBeenCalledOnce();
  });

  it('puts changes made while a save waits into that save, one save at a time', async () => {
    let state = 0; let open = 0; const saved: number[] = [];
    const saves = coalescedSaves(async () => {
      expect(++open).toBe(1);
      saved.push(state);
      await Promise.resolve();
      open--;
      if (state === 2) { state = 3; saves.schedule(); }
    });
    state = 1; saves.schedule();
    state = 2; saves.schedule();
    await saves.settled();
    expect(saved).toEqual([2, 3]);
  });

  it('drops a save queued before a reset', async () => {
    const save = vi.fn(async () => {});
    const saves = coalescedSaves(save);
    saves.schedule(); saves.reset();
    await saves.settled();
    expect(save).not.toHaveBeenCalled();
    saves.schedule();
    await saves.settled();
    expect(save).toHaveBeenCalledOnce();
  });
});
