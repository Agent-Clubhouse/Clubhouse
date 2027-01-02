import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';

let userDataDir = '';
const mockGetPath = vi.fn(() => userDataDir);

vi.mock('electron', () => ({
  app: { getPath: (...args: unknown[]) => mockGetPath(...args as []) },
}));

// Keep all filesystem behavior real by default while allowing targeted spying
// and fault injection on sync/async primitives.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    readFileSync: vi.fn(actual.readFileSync),
    readdirSync: vi.fn(actual.readdirSync),
    rmSync: vi.fn(actual.rmSync),
    lstatSync: vi.fn(actual.lstatSync),
    statSync: vi.fn(actual.statSync),
    fstatSync: vi.fn(actual.fstatSync),
    openSync: vi.fn(actual.openSync),
    readSync: vi.fn(actual.readSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    fchmodSync: vi.fn(actual.fchmodSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    closeSync: vi.fn(actual.closeSync),
    promises: {
      ...actual.promises,
      open: vi.fn(actual.promises.open),
      stat: vi.fn(actual.promises.stat),
      readFile: vi.fn(actual.promises.readFile),
      chmod: vi.fn(actual.promises.chmod),
      rename: vi.fn(actual.promises.rename),
      rm: vi.fn(actual.promises.rm),
    },
  };
});

import { _setRenameSleepForTesting } from '../util/atomic-file';
import { flushRegisteredPersistBarriers, listRegisteredPersistBarriers } from './persist-barrier';
import { withRemoteManagementAuthority } from './remote-management-authority';
import {
  backupUnreadableFile,
  backupUnreadableSettings,
  countLeftoverTempFiles,
  createSettingsStore,
  latestRecoveryCopy,
  peekMetadataFileForDisplay,
  peekMetadataFileForDisplaySync,
  peekStoredSettings,
  peekStoredSettingsSync,
  resetAllSettingsStoresForTests,
  setSettingsStoreAuditor,
  type SettingsCommitPrecondition,
  type SettingsStoreAuditEvent,
} from './settings-store';

interface TestSettings {
  name: string;
  count: number;
  nested: { flag: boolean };
  optional?: string;
}

const DEFAULTS: TestSettings = {
  name: 'default',
  count: 0,
  nested: { flag: false },
};

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value });

function resetFsMocks(): void {
  vi.mocked(fs.existsSync).mockReset();
  vi.mocked(fs.readFileSync).mockReset();
  vi.mocked(fs.readdirSync).mockReset();
  vi.mocked(fs.rmSync).mockReset();
  vi.mocked(fs.lstatSync).mockReset();
  vi.mocked(fs.statSync).mockReset();
  vi.mocked(fs.fstatSync).mockReset();
  vi.mocked(fs.openSync).mockReset();
  vi.mocked(fs.readSync).mockReset();
  vi.mocked(fs.writeFileSync).mockReset();
  vi.mocked(fs.fchmodSync).mockReset();
  vi.mocked(fs.fsyncSync).mockReset();
  vi.mocked(fs.closeSync).mockReset();
  vi.mocked(fs.promises.open).mockReset();
  vi.mocked(fs.promises.stat).mockReset();
  vi.mocked(fs.promises.readFile).mockReset();
  vi.mocked(fs.promises.chmod).mockReset();
  vi.mocked(fs.promises.rename).mockReset();
  vi.mocked(fs.promises.rm).mockReset();
}

let tempDirs: string[] = [];

function makeTempDir(prefix = 'settings-store-'): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  tempDirs = [];
  userDataDir = makeTempDir();
  mockGetPath.mockReset();
  mockGetPath.mockImplementation(() => userDataDir);
  resetFsMocks();
  setSettingsStoreAuditor(null);
  resetAllSettingsStoresForTests();
});

afterEach(() => {
  setSettingsStoreAuditor(null);
  resetAllSettingsStoresForTests();
  vi.restoreAllMocks();
  resetFsMocks();
  Object.defineProperty(process, 'platform', platform);
  for (const dir of tempDirs) {
    removeTestTempDirSync(dir);
  }
  tempDirs = [];
});

describe('peekStoredSettings and peekMetadataFileForDisplay', () => {
  it('distinguishes missing, unreadable, invalid JSON, non-object JSON, and valid JSON objects (unbounded)', async () => {
    expect(await peekStoredSettings('absent.json')).toBe('missing');
    expect(peekStoredSettingsSync('absent.json')).toBe('missing');

    // Directory path triggers EISDIR (non-ENOENT -> unreadable).
    const dirName = 'not-a-file.json';
    fs.mkdirSync(path.join(userDataDir, dirName));
    expect(await peekStoredSettings(dirName)).toBe('unreadable');
    expect(peekStoredSettingsSync(dirName)).toBe('unreadable');

    // Invalid JSON and non-object JSON primitives/arrays fail closed to unreadable.
    for (const bad of ['{broken', 'null', '[1,2]', '"text"', '42', 'true']) {
      fs.writeFileSync(path.join(userDataDir, 'bad.json'), bad, 'utf-8');
      expect(await peekStoredSettings('bad.json')).toBe('unreadable');
      expect(peekStoredSettingsSync('bad.json')).toBe('unreadable');
    }

    fs.writeFileSync(path.join(userDataDir, 'good.json'), JSON.stringify({ theme: 'dark', count: 3 }), 'utf-8');
    expect(await peekStoredSettings('good.json')).toEqual({ theme: 'dark', count: 3 });
    expect(peekStoredSettingsSync('good.json')).toEqual({ theme: 'dark', count: 3 });
  });

  describe.each(['async', 'sync'] as const)('bounded peek (%s)', (mode) => {
    const peek = (file: string, maxBytes: number) =>
      mode === 'async'
        ? peekStoredSettings(file, { maxBytes })
        : Promise.resolve(peekStoredSettingsSync(file, { maxBytes }));

    it('rejects invalid maxBytes limits without opening the file and honors exact size boundaries', async () => {
      const payload = JSON.stringify({ ok: true });
      const exactBytes = Buffer.byteLength(payload, 'utf-8');
      fs.writeFileSync(path.join(userDataDir, 'bounded.json'), payload, 'utf-8');

      for (const badLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1024 * 1024 + 1]) {
        expect(await peek('bounded.json', badLimit)).toBe('unreadable');
      }
      expect(fs.promises.open).not.toHaveBeenCalled();
      expect(fs.openSync).not.toHaveBeenCalled();

      // Exact byte size succeeds, one byte smaller fails closed, and max 1 MiB limit succeeds.
      expect(await peek('bounded.json', exactBytes)).toEqual({ ok: true });
      expect(await peek('bounded.json', exactBytes - 1)).toBe('unreadable');
      expect(await peek('bounded.json', 1024 * 1024)).toEqual({ ok: true });

      if (process.platform !== 'win32') {
        const expectedFlags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
        if (mode === 'async') {
          expect(vi.mocked(fs.promises.open).mock.calls[0][1]).toBe(expectedFlags);
        } else {
          expect(vi.mocked(fs.openSync).mock.calls[0][1]).toBe(expectedFlags);
        }
      }
    });

    it('returns missing for ENOENT, unreadable for directories and invalid UTF-8, and always closes handles', async () => {
      expect(await peek('does-not-exist.json', 1024)).toBe('missing');

      // Directory fails !isFile() and still closes the opened fd.
      fs.mkdirSync(path.join(userDataDir, 'subdir.json'));
      let closed = 0;
      if (mode === 'async') {
        const realOpen = vi.mocked(fs.promises.open).getMockImplementation()!;
        vi.mocked(fs.promises.open).mockImplementationOnce(async (...args) => {
          const handle = await realOpen(...args);
          const origClose = handle.close.bind(handle);
          vi.spyOn(handle, 'close').mockImplementation(async () => { closed++; return origClose(); });
          return handle;
        });
      } else {
        const realClose = vi.mocked(fs.closeSync).getMockImplementation()!;
        vi.mocked(fs.closeSync).mockImplementationOnce((fd) => { closed++; return realClose(fd); });
      }
      expect(await peek('subdir.json', 1024)).toBe('unreadable');
      // On Windows, opening a directory throws EISDIR before handle exists; on POSIX, handle opens and must be closed.
      if (process.platform !== 'win32') expect(closed).toBe(1);

      // Invalid UTF-8 bytes must fail fatal decoding instead of decoding replacement characters into valid JSON.
      const invalidUtf8 = Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
      fs.writeFileSync(path.join(userDataDir, 'bad-utf8.json'), invalidUtf8);
      expect(await peek('bad-utf8.json', 1024)).toBe('unreadable');
    });

    it('rejects short reads and mid-read stat drift across dev, ino, size, mtimeNs, and ctimeNs', async () => {
      const filePath = path.join(userDataDir, 'race.json');
      fs.writeFileSync(filePath, JSON.stringify({ stable: true }), 'utf-8');

      // Short read returns unreadable and closes handle.
      if (mode === 'async') {
        const realOpen = vi.mocked(fs.promises.open).getMockImplementation()!;
        vi.mocked(fs.promises.open).mockImplementationOnce(async (...args) => {
          const handle = await realOpen(...args);
          vi.spyOn(handle, 'read').mockResolvedValueOnce({ bytesRead: 0, buffer: Buffer.alloc(0) } as never);
          return handle;
        });
      } else {
        vi.mocked(fs.readSync).mockReturnValueOnce(0);
      }
      expect(await peek('race.json', 1024)).toBe('unreadable');

      // Each BigIntStats field mismatch on either handle fstat or path stat must fail closed.
      const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
      for (const target of ['fstat', 'pathStat'] as const) {
        for (const field of fields) {
          if (mode === 'async') {
            if (target === 'fstat') {
              const realOpen = vi.mocked(fs.promises.open).getMockImplementation()!;
              vi.mocked(fs.promises.open).mockImplementationOnce(async (...args) => {
                const handle = await realOpen(...args);
                const origStat = handle.stat.bind(handle);
                let calls = 0;
                vi.spyOn(handle, 'stat').mockImplementation(async (opts?: unknown) => {
                  const st = await origStat(opts as never) as fs.BigIntStats;
                  calls++;
                  if (calls === 2) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { [field]: st[field] + 1n });
                  return st;
                });
                return handle;
              });
            } else {
              const realStat = vi.mocked(fs.promises.stat).getMockImplementation()!;
              vi.mocked(fs.promises.stat).mockImplementationOnce(async (...args) => {
                const st = await realStat(...args) as fs.BigIntStats;
                return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { [field]: st[field] + 1n });
              });
            }
          } else if (target === 'fstat') {
            const realFstat = vi.mocked(fs.fstatSync).getMockImplementation()!;
            let calls = 0;
            vi.mocked(fs.fstatSync).mockImplementation((fd: number, opts?: unknown) => {
              const st = realFstat(fd, opts as never) as fs.BigIntStats;
              calls++;
              if (calls === 2) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { [field]: st[field] + 1n });
              return st;
            });
          } else {
            const realStat = vi.mocked(fs.statSync).getMockImplementation()!;
            vi.mocked(fs.statSync).mockImplementationOnce((p: fs.PathLike, opts?: unknown) => {
              const st = realStat(p, opts as never) as fs.BigIntStats;
              return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { [field]: st[field] + 1n });
            });
          }

          expect(await peek('race.json', 1024)).toBe('unreadable');
          resetFsMocks();
        }
      }
    });
  });

  it('reads admitted metadata paths outside userData with a 4 MiB ceiling (async and sync)', async () => {
    const externalDir = makeTempDir('metadata-admitted-');
    const externalFile = path.join(externalDir, 'meta.json');
    fs.writeFileSync(externalFile, JSON.stringify({ meta: 1 }), 'utf-8');

    // 2 MiB is above MAX_SETTINGS_PEEK_BYTES (1 MiB) but within the 4 MiB display metadata ceiling.
    expect(await peekMetadataFileForDisplay(externalFile, 2 * 1024 * 1024)).toEqual({ meta: 1 });
    expect(peekMetadataFileForDisplaySync(externalFile, 2 * 1024 * 1024)).toEqual({ meta: 1 });
    expect(await peekMetadataFileForDisplay(externalFile, 4 * 1024 * 1024 + 1)).toBe('unreadable');
    expect(peekMetadataFileForDisplaySync(externalFile, 4 * 1024 * 1024 + 1)).toBe('unreadable');
  });
});

describe('recovery copies and leftover temp file inspection', () => {
  it('creates deduplicated durable recovery copies, preserves permissions, and enforces the 100-copy cap', () => {
    const filePath = path.join(userDataDir, 'corrupt.json');
    expect(latestRecoveryCopy('corrupt.json')).toBeUndefined();

    fs.writeFileSync(filePath, 'corrupt-v1', 'utf-8');
    if (process.platform !== 'win32') fs.chmodSync(filePath, 0o640);

    const copy0 = `${filePath}.unreadable`;
    const newCopyEvents: string[] = [];
    const origOpen = vi.mocked(fs.openSync).getMockImplementation()!;
    const origFsync = vi.mocked(fs.fsyncSync).getMockImplementation()!;
    const origClose = vi.mocked(fs.closeSync).getMockImplementation()!;
    let copy0Fd: number | undefined;
    vi.mocked(fs.openSync).mockImplementation((p, flags, mode) => {
      const fd = origOpen(p, flags as never, mode as never);
      if (String(p) === copy0) { copy0Fd = fd; newCopyEvents.push('open'); }
      return fd;
    });
    vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
      if (fd === copy0Fd) newCopyEvents.push('fsync');
      return origFsync(fd);
    });
    vi.mocked(fs.closeSync).mockImplementation((fd) => {
      if (fd === copy0Fd) { newCopyEvents.push('close'); copy0Fd = undefined; }
      return origClose(fd);
    });

    backupUnreadableSettings('corrupt.json');
    expect(fs.readFileSync(copy0, 'utf-8')).toBe('corrupt-v1');
    expect(latestRecoveryCopy('corrupt.json')).toBe(copy0);
    expect(vi.mocked(fs.openSync)).toHaveBeenCalledWith(copy0, 'wx', expect.any(Number));
    expect(newCopyEvents).toEqual(['open', 'fsync', 'close']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(copy0).mode & 0o777).toBe(0o640);
      expect(vi.mocked(fs.fchmodSync)).toHaveBeenCalledWith(expect.any(Number), 0o640);
      // Directory fsync opens userDataDir with 'r'.
      expect(vi.mocked(fs.openSync)).toHaveBeenCalledWith(userDataDir, 'r');
    }

    // Identical bytes do not allocate .unreadable.1; they re-fsync and close the existing copy handle.
    resetFsMocks();
    const dedupEvents: string[] = [];
    const origOpen2 = vi.mocked(fs.openSync).getMockImplementation()!;
    const origFsync2 = vi.mocked(fs.fsyncSync).getMockImplementation()!;
    const origClose2 = vi.mocked(fs.closeSync).getMockImplementation()!;
    let dedupFd: number | undefined;
    vi.mocked(fs.openSync).mockImplementation((p, flags, mode) => {
      const fd = origOpen2(p, flags as never, mode as never);
      if (String(p) === copy0) { dedupFd = fd; dedupEvents.push('open'); }
      return fd;
    });
    vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
      if (fd === dedupFd) dedupEvents.push('fsync');
      return origFsync2(fd);
    });
    vi.mocked(fs.closeSync).mockImplementation((fd) => {
      if (fd === dedupFd) { dedupEvents.push('close'); dedupFd = undefined; }
      return origClose2(fd);
    });
    backupUnreadableSettings('corrupt.json');
    expect(fs.existsSync(`${filePath}.unreadable.1`)).toBe(false);
    expect(vi.mocked(fs.openSync)).toHaveBeenCalledWith(copy0, process.platform === 'win32' ? 'r+' : 'r');
    expect(dedupEvents).toEqual(['open', 'fsync', 'close']);

    // On Windows, re-fsyncing an existing copy opens with 'r+', and creating a new copy skips fchmodSync.
    setPlatform('win32');
    resetFsMocks();
    backupUnreadableSettings('corrupt.json');
    expect(vi.mocked(fs.openSync)).toHaveBeenCalledWith(copy0, 'r+');
    const winNewPath = path.join(userDataDir, 'corrupt-win.json');
    fs.writeFileSync(winNewPath, 'win-corrupt', 'utf-8');
    backupUnreadableFile(winNewPath, 0o600);
    expect(vi.mocked(fs.fchmodSync)).not.toHaveBeenCalled();
    Object.defineProperty(process, 'platform', platform);

    // Different bytes create .unreadable.1 with explicit privateMode honored on POSIX.
    fs.writeFileSync(filePath, 'corrupt-v2', 'utf-8');
    backupUnreadableFile(filePath, 0o664);
    const copy1 = `${filePath}.unreadable.1`;
    expect(fs.readFileSync(copy1, 'utf-8')).toBe('corrupt-v2');
    expect(fs.readFileSync(copy0, 'utf-8')).toBe('corrupt-v1');
    expect(latestRecoveryCopy('corrupt.json')).toBe(copy1);
    if (process.platform !== 'win32') {
      // 0o664 overcomes standard 0o022 umask only when fchmodSync runs.
      expect(fs.statSync(copy1).mode & 0o777).toBe(0o664);
    }

    // Fill through n=98 (99 total copies), verify the 100th copy (n=99) succeeds, and 101st throws.
    for (let n = 2; n < 99; n++) {
      fs.writeFileSync(`${filePath}.unreadable.${n}`, `seed-${n}`, 'utf-8');
    }
    fs.writeFileSync(filePath, 'corrupt-100th', 'utf-8');
    backupUnreadableSettings('corrupt.json');
    expect(fs.readFileSync(`${filePath}.unreadable.99`, 'utf-8')).toBe('corrupt-100th');
    expect(latestRecoveryCopy('corrupt.json')).toBe(`${filePath}.unreadable.99`);

    fs.writeFileSync(filePath, 'corrupt-101st', 'utf-8');
    expect(() => backupUnreadableSettings('corrupt.json')).toThrow('Too many recovery copies');
    expect(fs.existsSync(`${filePath}.unreadable.100`)).toBe(false);

    // Even if an external .unreadable.100 exists on disk, latestRecoveryCopy stops at index 99.
    fs.writeFileSync(`${filePath}.unreadable.100`, 'external', 'utf-8');
    expect(latestRecoveryCopy('corrupt.json')).toBe(`${filePath}.unreadable.99`);
  });

  it('counts only stale dot-prefixed temp files from other processes and sweeps stale temp files on load', () => {
    const now = 1_750_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    const target = path.join(userDataDir, 'app.json');
    const otherPid = process.pid + 10_000;
    const touchWithAge = (name: string, ageMs: number) => {
      const full = path.join(userDataDir, name);
      fs.writeFileSync(full, 'tmp', 'utf-8');
      const mtime = new Date(now - ageMs);
      fs.utimesSync(full, mtime, mtime);
      return full;
    };

    // Exact 24h boundary & older from another PID -> counted & swept.
    const exactBoundary = touchWithAge(`.app.json.tmp-${otherPid}-1`, dayMs);
    const staleBakTmp = touchWithAge(`.app.json.bak.tmp-${otherPid}-2`, dayMs + 5_000);
    // Legacy non-dot prefix -> NOT counted by countLeftoverTempFiles, YES swept by sweepTempFiles.
    const legacyTmp = touchWithAge(`app.json.tmp-${otherPid}-3`, dayMs + 5_000);
    // Younger than 24h -> neither counted nor swept.
    const freshTmp = touchWithAge(`.app.json.tmp-${otherPid}-4`, dayMs - 60_000);
    // Current process PID -> neither counted nor swept.
    const ownPidTmp = touchWithAge(`.app.json.tmp-${process.pid}-5`, dayMs * 2);
    // Unrelated / malformed / directory entries -> neither counted nor swept.
    const otherStoreTmp = touchWithAge(`.other.json.tmp-${otherPid}-6`, dayMs * 2);
    const zeroPidTmp = touchWithAge('.app.json.tmp-0-1', dayMs * 2);
    const dirTmp = path.join(userDataDir, `.app.json.tmp-${otherPid}-7`);
    fs.mkdirSync(dirTmp);
    fs.utimesSync(dirTmp, new Date(now - dayMs * 2), new Date(now - dayMs * 2));

    expect(countLeftoverTempFiles(target)).toBe(2);
    expect(countLeftoverTempFiles(path.join(userDataDir, 'missing-dir', 'app.json'))).toBe(0);

    // Loading the store sweeps stale generated temp files (dot and legacy) for app.json only.
    const store = createSettingsStore<TestSettings>('app.json', DEFAULTS);
    store.get();

    expect(fs.existsSync(exactBoundary)).toBe(false);
    expect(fs.existsSync(legacyTmp)).toBe(false);
    expect(vi.mocked(fs.rmSync)).toHaveBeenCalledWith(exactBoundary, { force: true });
    expect(vi.mocked(fs.rmSync)).toHaveBeenCalledWith(legacyTmp, { force: true });
    expect(fs.existsSync(staleBakTmp)).toBe(true);
    expect(fs.existsSync(freshTmp)).toBe(true);
    expect(fs.existsSync(ownPidTmp)).toBe(true);
    expect(fs.existsSync(otherStoreTmp)).toBe(true);
    expect(fs.existsSync(zeroPidTmp)).toBe(true);
    expect(fs.existsSync(dirTmp)).toBe(true);
  });
});

describe('createSettingsStore', () => {
  describe('get, cache lifecycle, cloning, migrate, and onLoad', () => {
    it('tracks hasLoaded across initial load and resetAllSettingsStoresForTests, and caches frozen reads', () => {
      const store = createSettingsStore<TestSettings>('test.json', DEFAULTS);
      expect(store.hasLoaded?.()).toBe(false);

      const first = store.get();
      expect(store.hasLoaded?.()).toBe(true);
      expect(first).toEqual(DEFAULTS);
      expect(Object.isFrozen(first)).toBe(true);

      const second = store.get();
      expect(second).toBe(first);
      expect(fs.readFileSync).toHaveBeenCalledTimes(1);

      resetAllSettingsStoresForTests();
      expect(store.hasLoaded?.()).toBe(false);
    });

    it('merges partial JSON with cloned defaults, applies migrate, and isolates caller/defaults mutations', () => {
      const mutableDefaults: TestSettings = { name: 'default', count: 0, nested: { flag: false } };
      fs.writeFileSync(path.join(userDataDir, 'partial.json'), JSON.stringify({ name: 'partial', count: 99 }), 'utf-8');

      let migratedRef: TestSettings | undefined;
      const store = createSettingsStore<TestSettings>('partial.json', mutableDefaults, (raw) => {
        // Mutating nested fields from defaults inside migrate must not mutate the caller's defaults object.
        (raw.nested as { flag: boolean }).flag = true;
        migratedRef = {
          name: String(raw.name),
          count: Number(raw.count) + 1,
          nested: raw.nested as { flag: boolean },
        };
        return migratedRef;
      });

      const loaded = store.get();
      expect(loaded).toEqual({ name: 'partial', count: 100, nested: { flag: true } });
      expect(mutableDefaults.nested.flag).toBe(false);

      // Mutating original defaults or migrate's returned object must not affect the cached settings.
      mutableDefaults.nested.flag = true;
      migratedRef!.nested.flag = false;
      expect(store.get().nested.flag).toBe(true);

      // Missing-file fallback also clones defaults so mutating defaults cannot mutate cached state.
      const missingDefaults: TestSettings = { name: 'default', count: 0, nested: { flag: false } };
      const missingStore = createSettingsStore<TestSettings>('missing-clone.json', missingDefaults);
      expect(missingStore.get().nested.flag).toBe(false);
      missingDefaults.nested.flag = true;
      expect(missingStore.get().nested.flag).toBe(false);
    });

    it('uses structuredClone when available and falls back to JSON cloning when unavailable', () => {
      const defaultsWithUndefined: TestSettings = { name: 'a', count: 1, nested: { flag: false }, optional: undefined };
      const store1 = createSettingsStore<TestSettings>('clone-sc.json', defaultsWithUndefined);
      expect('optional' in store1.get()).toBe(true);

      const origClone = globalThis.structuredClone;
      Object.defineProperty(globalThis, 'structuredClone', { value: undefined, configurable: true, writable: true });
      try {
        const store2 = createSettingsStore<TestSettings>('clone-json.json', { name: 'b', count: 2, nested: { flag: true } });
        const loaded = store2.get();
        expect(loaded).toEqual({ name: 'b', count: 2, nested: { flag: true } });
        expect(loaded.nested).not.toBe(DEFAULTS.nested);
      } finally {
        Object.defineProperty(globalThis, 'structuredClone', { value: origClone, configurable: true, writable: true });
      }
    });

    it('invokes onLoad for valid, missing, and corrupt loads while preserving loaded settings if onLoad throws', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const missingObserver = vi.fn();
      const missingStore = createSettingsStore<TestSettings>('missing.json', DEFAULTS, undefined, { onLoad: missingObserver });
      expect(missingStore.get()).toEqual(DEFAULTS);
      expect(missingObserver).toHaveBeenCalledWith({ error: expect.objectContaining({ code: 'ENOENT' }) });
      expect(warnSpy).not.toHaveBeenCalled();

      const saved: TestSettings = { name: 'saved', count: 1, nested: { flag: true } };
      const raw = JSON.stringify(saved);
      fs.writeFileSync(path.join(userDataDir, 'valid.json'), raw, 'utf-8');
      const throwingObserver = vi.fn(() => { throw new Error('observer failed'); });
      const validStore = createSettingsStore<TestSettings>('valid.json', DEFAULTS, undefined, { onLoad: throwingObserver });
      expect(validStore.get()).toEqual(saved);
      expect(validStore.get()).toEqual(saved);
      expect(throwingObserver).toHaveBeenCalledExactlyOnceWith({ raw });
    });

    it('backs up corrupt or empty files to .unreadable on load, warns safely, and retries deferred backup before save', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const corruptPath = path.join(userDataDir, 'corrupt-load.json');
      fs.writeFileSync(corruptPath, 'secret-token-not-valid-json{{{', 'utf-8');

      const store = createSettingsStore<TestSettings>('corrupt-load.json', DEFAULTS);
      expect(store.get()).toEqual(DEFAULTS);
      expect(fs.readFileSync(`${corruptPath}.unreadable`, 'utf-8')).toBe('secret-token-not-valid-json{{{');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('[settings-store] Failed to parse corrupt-load.json'),
        'invalid JSON',
      );
      // Since backup already succeeded during load, needsRecoveryCopy is cleared so saving after unlink succeeds without re-backing up.
      fs.unlinkSync(corruptPath);
      await expect(store.save({ ...DEFAULTS, name: 'after-backup' })).resolves.toBeUndefined();

      // Even save-before-get must load first and preserve an unreadable existing file (also after resetAllSettingsStoresForTests).
      const saveFirstPath = path.join(userDataDir, 'save-before-get.json');
      fs.writeFileSync(saveFirstPath, '{corrupt-before-save', 'utf-8');
      const saveFirstStore = createSettingsStore<TestSettings>('save-before-get.json', DEFAULTS);
      await saveFirstStore.save({ ...DEFAULTS, name: 'saved-first' });
      expect(fs.readFileSync(`${saveFirstPath}.unreadable`, 'utf-8')).toBe('{corrupt-before-save');
      expect(JSON.parse(fs.readFileSync(saveFirstPath, 'utf-8')).name).toBe('saved-first');

      // Reset clears cacheLoaded so a subsequent save-before-get again loads and preserves corrupt disk contents.
      resetAllSettingsStoresForTests();
      fs.writeFileSync(saveFirstPath, '{corrupt-after-reset', 'utf-8');
      await saveFirstStore.save({ ...DEFAULTS, name: 'saved-after-reset' });
      expect(fs.readFileSync(`${saveFirstPath}.unreadable.1`, 'utf-8')).toBe('{corrupt-after-reset');

      // Empty file also resets to defaults and backs up.
      const emptyPath = path.join(userDataDir, 'empty.json');
      fs.writeFileSync(emptyPath, '', 'utf-8');
      const emptyStore = createSettingsStore<TestSettings>('empty.json', DEFAULTS);
      expect(emptyStore.get()).toEqual(DEFAULTS);
      expect(fs.existsSync(`${emptyPath}.unreadable`)).toBe(true);

      // If initial backup fails during load, needsRecoveryCopy stays armed and retries on save.
      const deferredPath = path.join(userDataDir, 'deferred.json');
      fs.writeFileSync(deferredPath, '{corrupt', 'utf-8');
      vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error('disk busy'); });
      const deferredStore = createSettingsStore<TestSettings>('deferred.json', DEFAULTS);
      expect(deferredStore.get()).toEqual(DEFAULTS);
      expect(fs.existsSync(`${deferredPath}.unreadable`)).toBe(false);

      // Next save must create the recovery copy before replacing deferred.json, then disarm needsRecoveryCopy.
      await deferredStore.save({ ...DEFAULTS, name: 'recovered-save' });
      expect(fs.readFileSync(`${deferredPath}.unreadable`, 'utf-8')).toBe('{corrupt');
      expect(JSON.parse(fs.readFileSync(deferredPath, 'utf-8')).name).toBe('recovered-save');

      // A subsequent save must not create a second recovery copy of the now-valid file.
      await deferredStore.save({ ...DEFAULTS, name: 'second-save' });
      expect(fs.existsSync(`${deferredPath}.unreadable.1`)).toBe(false);

      // Reset clears needsRecoveryCopy.
      const resetPath = path.join(userDataDir, 'reset-recovery.json');
      fs.writeFileSync(resetPath, '{broken', 'utf-8');
      vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error('disk busy'); });
      const resetStore = createSettingsStore<TestSettings>('reset-recovery.json', DEFAULTS);
      resetStore.get();
      resetAllSettingsStoresForTests();
      fs.unlinkSync(resetPath);
      await expect(resetStore.save({ ...DEFAULTS, name: 'clean' })).resolves.toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('preserveUnreadableBeforeWrite backs up an existing file before the next save and ignores missing files', async () => {
      const store = createSettingsStore<TestSettings>('flagged.json', DEFAULTS);
      // Calling when file does not exist must not break the next save.
      store.preserveUnreadableBeforeWrite?.();
      await store.save({ ...DEFAULTS, name: 'initial' });
      expect(fs.existsSync(path.join(userDataDir, 'flagged.json.unreadable'))).toBe(false);

      // Calling when file exists forces a recovery backup before overwriting.
      store.preserveUnreadableBeforeWrite?.();
      await store.save({ ...DEFAULTS, name: 'overwritten' });
      expect(JSON.parse(fs.readFileSync(path.join(userDataDir, 'flagged.json.unreadable'), 'utf-8')).name).toBe('initial');
      expect(JSON.parse(fs.readFileSync(path.join(userDataDir, 'flagged.json'), 'utf-8')).name).toBe('overwritten');
    });
  });

  describe('peekLoaded and displaySnapshot provenance', () => {
    it('returns undefined when displaySnapshot is not enabled', async () => {
      const missingStore = createSettingsStore<TestSettings>('no-snap-missing.json', DEFAULTS);
      missingStore.get();
      expect(missingStore.peekLoaded?.()).toBeUndefined();

      fs.writeFileSync(path.join(userDataDir, 'no-snap.json'), JSON.stringify({ name: 'disk' }), 'utf-8');
      const store = createSettingsStore<TestSettings>('no-snap.json', DEFAULTS);
      expect(store.peekLoaded?.()).toBeUndefined();
      store.get();
      expect(store.peekLoaded?.()).toBeUndefined();
      await store.save({ ...DEFAULTS, name: 'x' });
      expect(store.peekLoaded?.()).toBeUndefined();
    });

    it('tracks loaded, missing, unreadable, accepted-save, and rollback snapshots as frozen detached clones', async () => {
      const missingStore = createSettingsStore<TestSettings>('snap-missing.json', DEFAULTS, undefined, { displaySnapshot: true });
      expect(missingStore.peekLoaded?.()).toBeUndefined();
      missingStore.get();
      const missingSnap = missingStore.peekLoaded?.();
      expect(missingSnap).toMatchObject({ value: DEFAULTS, primary: 'missing', origin: 'loaded' });
      expect(Object.isFrozen(missingSnap)).toBe(true);
      expect(Object.isFrozen(missingSnap!.value)).toBe(true);

      const filePath = path.join(userDataDir, 'snap.json');
      fs.writeFileSync(filePath, JSON.stringify({ name: 'disk', nested: { flag: true } }), 'utf-8');
      const store = createSettingsStore<TestSettings>('snap.json', DEFAULTS, undefined, {
        displaySnapshot: true,
        rollBackFailedSaves: true,
      });
      store.get();
      const loadedSnap = store.peekLoaded?.();
      expect(loadedSnap).toMatchObject({
        value: { name: 'disk', count: 0, nested: { flag: true } },
        primary: { name: 'disk', nested: { flag: true } },
        origin: 'loaded',
      });
      if (!loadedSnap) throw new Error('expected loaded snapshot');
      expect(Object.isFrozen(loadedSnap.primary)).toBe(true);
      // Nested detachment: mutating nested objects returned by peekLoaded must not affect cache or future peeks.
      (loadedSnap.value.nested as { flag: boolean }).flag = false;
      ((loadedSnap.primary as Record<string, unknown>).nested as { flag: boolean }).flag = false;
      expect(store.get().nested.flag).toBe(true);
      const rePeeked = store.peekLoaded?.();
      expect(((rePeeked?.primary as Record<string, unknown>).nested as { flag: boolean }).flag).toBe(true);

      await store.save({ name: 'saved', count: 5, nested: { flag: false } });
      const savedSnap = store.peekLoaded?.();
      expect(savedSnap).toMatchObject({
        value: { name: 'saved', count: 5, nested: { flag: false } },
        primary: { name: 'saved', count: 5, nested: { flag: false } },
        origin: 'accepted-save',
      });

      // Failed save rolls back both value and displaySnapshot.
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('disk full'));
      await expect(store.save({ name: 'failed', count: 6, nested: { flag: true } })).rejects.toThrow('disk full');
      expect(store.peekLoaded?.()).toMatchObject({
        value: { name: 'saved', count: 5, nested: { flag: false } },
        origin: 'accepted-save',
      });

      vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('first failure')).mockRejectedValueOnce(new Error('second failure'));
      const first = store.save({ name: 'first failed', count: 7, nested: { flag: true } });
      const second = store.save({ name: 'second failed', count: 8, nested: { flag: true } });
      await Promise.all([
        expect(first).rejects.toThrow('first failure'),
        expect(second).rejects.toThrow('second failure'),
      ]);
      expect(store.get()).toEqual(savedSnap?.value);
      expect(store.peekLoaded?.()).toEqual(savedSnap);

      // Non-object values saved into a displaySnapshot store record primary as 'unreadable'.
      const arrayStore = createSettingsStore<unknown>('snap-arr.json', [], undefined, { displaySnapshot: true });
      await arrayStore.save([1, 2, 3]);
      expect(arrayStore.peekLoaded?.()?.primary).toBe('unreadable');
      await arrayStore.save(null);
      expect(arrayStore.peekLoaded?.()?.primary).toBe('unreadable');
    });
  });

  describe('save, atomic replacement, modes, userData resolution, and write errors', () => {
    it('writes pretty-printed JSON atomically, isolates input mutations, and caches immediately', async () => {
      const store = createSettingsStore<TestSettings>('atomic.json', DEFAULTS);
      const input: TestSettings = { name: 'pretty', count: 1, nested: { flag: false } };

      const savePromise = store.save(input);
      // Mutating the caller's object immediately after save() must not corrupt cache or disk output.
      input.nested.flag = true;
      expect(store.get().nested.flag).toBe(false);

      await savePromise;
      const filePath = path.join(userDataDir, 'atomic.json');
      expect(fs.readFileSync(filePath, 'utf-8')).toBe(JSON.stringify({ name: 'pretty', count: 1, nested: { flag: false } }, null, 2));
      expect(fs.readdirSync(userDataDir)).toEqual(['atomic.json']);
    });

    it('queues concurrent writes in call order and keeps different stores independent', async () => {
      const storeA = createSettingsStore<TestSettings>('store-a.json', DEFAULTS);
      const storeB = createSettingsStore<TestSettings>('store-b.json', { ...DEFAULTS, name: 'b-default' });

      const writtenNames: string[] = [];
      const realRename = vi.mocked(fs.promises.rename).getMockImplementation()!;
      vi.mocked(fs.promises.rename).mockImplementation(async (from, to) => {
        if (String(to).endsWith('store-a.json')) {
          writtenNames.push(JSON.parse(fs.readFileSync(String(from), 'utf-8')).name);
        }
        return realRename(from, to);
      });

      await Promise.all([
        storeA.save({ name: 'first', count: 1, nested: { flag: false } }),
        storeA.save({ name: 'second', count: 2, nested: { flag: true } }),
        storeB.save({ name: 'b-value', count: 9, nested: { flag: true } }),
      ]);

      expect(writtenNames).toEqual(['first', 'second']);
      expect(JSON.parse(fs.readFileSync(path.join(userDataDir, 'store-a.json'), 'utf-8')).name).toBe('second');
      expect(JSON.parse(fs.readFileSync(path.join(userDataDir, 'store-b.json'), 'utf-8')).name).toBe('b-value');
    });

    it('resolves userData lazily on each get and save rather than freezing the construction-time path', async () => {
      const initialDir = makeTempDir('userdata-init-');
      const overriddenDir = makeTempDir('userdata-override-');
      mockGetPath.mockReturnValue(initialDir);
      const store = createSettingsStore<TestSettings>('lazy.json', DEFAULTS);

      mockGetPath.mockReturnValue(overriddenDir);
      fs.writeFileSync(path.join(overriddenDir, 'lazy.json'), JSON.stringify({ name: 'from-override', count: 7, nested: { flag: true } }), 'utf-8');
      expect(store.get()).toEqual({ name: 'from-override', count: 7, nested: { flag: true } });

      await store.save({ name: 'written', count: 1, nested: { flag: false } });
      expect(fs.existsSync(path.join(initialDir, 'lazy.json'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(overriddenDir, 'lazy.json'), 'utf-8')).name).toBe('written');
    });

    it.runIf(process.platform !== 'win32')('applies private 0o600 mode without chmod and preserves existing mode otherwise', async () => {
      const secretStore = createSettingsStore<TestSettings>('secret.json', DEFAULTS, undefined, { mode: 0o600 });
      await secretStore.save({ ...DEFAULTS, name: 'x' });
      expect(fs.statSync(path.join(userDataDir, 'secret.json')).mode & 0o777).toBe(0o600);
      expect(fs.promises.chmod).not.toHaveBeenCalled();

      const plainPath = path.join(userDataDir, 'plain.json');
      fs.writeFileSync(plainPath, JSON.stringify(DEFAULTS), 'utf-8');
      fs.chmodSync(plainPath, 0o640);
      const plainStore = createSettingsStore<TestSettings>('plain.json', DEFAULTS);
      await plainStore.save({ ...DEFAULTS, count: 2 });
      expect(fs.statSync(plainPath).mode & 0o777).toBe(0o640);
    });

    it('retries Windows rename EPERM once and does not retry on non-Windows', async () => {
      const restoreSleep = _setRenameSleepForTesting(async () => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        setPlatform('win32');
        const store = createSettingsStore<TestSettings>('retry.json', DEFAULTS);
        vi.mocked(fs.promises.rename).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }));
        await store.save({ ...DEFAULTS, count: 1 });
        expect(fs.promises.rename).toHaveBeenCalledTimes(2);

        setPlatform('linux');
        vi.mocked(fs.promises.rename).mockClear();
        vi.mocked(fs.promises.rename).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EPERM' }));
        await expect(store.save({ ...DEFAULTS, count: 2 })).rejects.toThrow('denied');
        expect(fs.promises.rename).toHaveBeenCalledTimes(1);
      } finally {
        restoreSleep();
        errorSpy.mockRestore();
      }
    });

    it('surfaces write failures, warns and continues queued saves, and respects rollBackFailedSaves', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const named = (name: string): TestSettings => ({ ...DEFAULTS, name });

      // Default store keeps failed save in memory, logs error, and lets subsequent queued write succeed.
      const defaultStore = createSettingsStore<TestSettings>('err-default.json', DEFAULTS);
      vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('ENOSPC: disk full'));
      const save1 = defaultStore.save(named('attempted'));
      const save2 = defaultStore.save(named('recovered'));
      await expect(save1).rejects.toThrow('ENOSPC');
      await expect(save2).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('err-default.json'), expect.stringContaining('ENOSPC'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('err-default.json'), expect.stringContaining('ENOSPC'));
      expect(defaultStore.get().name).toBe('recovered');

      // Single failed save without rollback retains attempted value in memory.
      vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('write error'));
      await expect(defaultStore.save(named('kept-in-mem'))).rejects.toThrow('write error');
      expect(defaultStore.get().name).toBe('kept-in-mem');

      // rollBackFailedSaves restores previous value unless a newer save replaced it.
      const rollbackStore = createSettingsStore<TestSettings>('err-rollback.json', DEFAULTS, undefined, { rollBackFailedSaves: true });
      await rollbackStore.save(named('saved'));
      vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('write error'));
      await expect(rollbackStore.save(named('attempted'))).rejects.toThrow('write error');
      expect(rollbackStore.get().name).toBe('saved');

      vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('write error'));
      const failed = rollbackStore.save(named('stale-attempt'));
      const newer = rollbackStore.save(named('newer'));
      await expect(failed).rejects.toThrow('write error');
      await newer;
      expect(rollbackStore.get().name).toBe('newer');
    });
  });

  describe('update, skipUnchangedUpdates, preconditions, and logicalCommit', () => {
    it('serializes concurrent and sequential updates and returns detached clones', async () => {
      fs.writeFileSync(path.join(userDataDir, 'upd.json'), JSON.stringify({ name: 'initial', count: 1, nested: { flag: false } }), 'utf-8');
      const store = createSettingsStore<TestSettings>('upd.json', DEFAULTS);

      await Promise.all([
        store.update((cur) => ({ ...cur, name: 'from-1' })),
        store.update((cur) => ({ ...cur, count: cur.count + 10 })),
      ]);
      let returnedByFn: TestSettings | undefined;
      const next = await store.update((cur) => {
        returnedByFn = { ...cur, count: cur.count + 1, nested: { flag: cur.nested.flag } };
        return returnedByFn;
      });
      expect(next).toEqual({ name: 'from-1', count: 12, nested: { flag: false } });
      expect(next).not.toBe(returnedByFn);

      // Mutating returned update object or callback object must not mutate store cache or each other.
      next.nested.flag = true;
      expect(store.get().nested.flag).toBe(false);
      expect(returnedByFn!.nested.flag).toBe(false);
    });

    it('honors skipUnchangedUpdates while still enforcing preconditions and explicit saves', async () => {
      const defaultStore = createSettingsStore<TestSettings>('no-skip.json', DEFAULTS);
      await defaultStore.update((current) => current);
      expect(fs.promises.rename).toHaveBeenCalledTimes(1);

      vi.mocked(fs.promises.rename).mockClear();
      vi.mocked(fs.promises.open).mockClear();
      const skipStore = createSettingsStore<TestSettings>('skip.json', DEFAULTS, undefined, { skipUnchangedUpdates: true });
      const current = skipStore.get();
      const returned = await skipStore.update((value) => value);
      expect(returned).toEqual(current);
      expect(returned).not.toBe(current);
      expect(fs.promises.open).not.toHaveBeenCalled();

      await skipStore.update((value) => ({ ...value }));
      await skipStore.save(skipStore.get());
      expect(fs.promises.rename).toHaveBeenCalledTimes(2);

      // Precondition still runs before skipped updates.
      const prepare = vi.fn(async () => {});
      const check = vi.fn(() => { throw new Error('revoked'); });
      const updater = vi.fn((val: TestSettings) => val);
      await expect(skipStore.update(updater, { prepare, check })).rejects.toThrow('revoked');
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(updater).not.toHaveBeenCalled();
    });

    it('enforces save/update preconditions and logicalCommit failure normalization and rollback', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = createSettingsStore<TestSettings>('cond.json', DEFAULTS);
      await store.save({ ...DEFAULTS, name: 'base' });

      // Synchronous precondition.check() refuses save before touching cache or disk.
      vi.mocked(fs.promises.open).mockClear();
      expect(() => store.save({ ...DEFAULTS, name: 'denied' }, {
        prepare: async () => {},
        check: () => { throw new Error('pre-save denied'); },
      })).toThrow('pre-save denied');
      expect(store.get().name).toBe('base');
      expect(fs.promises.open).not.toHaveBeenCalled();

      // Queue-phase prepare() and check() run BEFORE deferred recovery backup or atomic replace.
      store.preserveUnreadableBeforeWrite?.();
      let prepared = false;
      let allowQueueCheck = false;
      let checkCalls = 0;
      const queuedPrecondition: SettingsCommitPrecondition = {
        prepare: async () => { prepared = true; },
        check: () => {
          checkCalls++;
          if (checkCalls >= 2 && (!prepared || !allowQueueCheck)) throw new Error('queue-check refused');
        },
      };
      await expect(store.save({ ...DEFAULTS, name: 'queue-denied' }, queuedPrecondition)).rejects.toThrow('queue-check refused');
      expect(prepared).toBe(true);
      expect(fs.existsSync(path.join(userDataDir, 'cond.json.unreadable'))).toBe(false);
      expect(store.get().name).toBe('base'); // precondition implies rollback on failure!

      // logicalCommit wraps persistence errors and is preserved across remoteManagementPrecondition on both save and update.
      allowQueueCheck = true;
      const logicalCommitCalls: number[] = [];
      let deferredCommit: (() => void) | undefined;
      await withRemoteManagementAuthority(() => {}, async () => {
        vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('raw io failure'));
        const failingConditional = store.save({ ...DEFAULTS, name: 'cond-fail' }, {
          prepare: async () => {},
          check: () => {},
          logicalCommit: (commit) => { logicalCommitCalls.push(1); commit(); },
        });
        await expect(failingConditional).rejects.toThrow('Conditional settings persistence failed.');
        expect(logicalCommitCalls).toEqual([1]);
        expect(store.get().name).toBe('base');

        // update() preserves logicalCommit even inside remote management authority.
        const updated = await store.update((cur) => ({ ...cur, name: 'cond-ok' }), {
          prepare: async () => {},
          check: () => {},
          logicalCommit: (commit) => { deferredCommit = commit; commit(); },
        });
        expect(deferredCommit).toBeDefined();
        expect(updated.name).toBe('cond-ok');
        expect(store.get().name).toBe('cond-ok');
      });
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    });
  });

  describe('audit reporting', () => {
    it('reports before/after snapshots with optional keys/ignore on successful saves and swallows auditor errors', async () => {
      const events: SettingsStoreAuditEvent[] = [];
      const auditor = vi.fn(async (event: SettingsStoreAuditEvent) => { events.push(event); });
      setSettingsStoreAuditor(auditor);

      // Store without audit option never calls auditor.
      const unaudited = createSettingsStore<TestSettings>('unaudited.json', DEFAULTS);
      await unaudited.save({ ...DEFAULTS, name: 'silent' });
      await new Promise((r) => setImmediate(r));
      expect(auditor).not.toHaveBeenCalled();

      // Store with audit option emits detached before/after, keys, and ignore.
      const audited = createSettingsStore<TestSettings>('audited.json', DEFAULTS, undefined, {
        audit: { key: 'test-settings', keys: ['name'], ignore: ['nested'] },
      });
      const input: TestSettings = { name: 'v1', count: 1, nested: { flag: true } };
      await audited.save(input);
      input.nested.flag = false; // Must not mutate audited `after` snapshot.
      await vi.waitFor(() => { expect(events).toHaveLength(1); });
      expect(events[0]).toEqual({
        key: 'test-settings',
        before: DEFAULTS,
        after: { name: 'v1', count: 1, nested: { flag: true } },
        keys: ['name'],
        ignore: ['nested'],
      });
      // Mutating captured `before` must not mutate the store or be frozen like store.get().
      expect(Object.isFrozen(events[0].before)).toBe(false);
      (events[0].before.nested as { flag: boolean }).flag = true;
      expect(DEFAULTS.nested.flag).toBe(false);

      // Store without keys/ignore omits those properties from audit event.
      const minimalAudit = createSettingsStore<TestSettings>('min-audit.json', DEFAULTS, undefined, {
        audit: { key: 'minimal' },
      });
      await minimalAudit.save({ ...DEFAULTS, name: 'm1' });
      await vi.waitFor(() => { expect(events).toHaveLength(2); });
      expect('keys' in events[1]).toBe(false);
      expect('ignore' in events[1]).toBe(false);

      // Clearing auditor while a save is in flight cleanly skips reportAudit without logging warnings.
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const inFlight = audited.save({ ...DEFAULTS, name: 'v2-cleared' });
      setSettingsStoreAuditor(null);
      await inFlight;
      await new Promise((r) => setImmediate(r));
      expect(warnSpy).not.toHaveBeenCalled();

      // Failed save does not report audit.
      setSettingsStoreAuditor(auditor);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error('fail'));
      await expect(audited.save({ ...DEFAULTS, name: 'v2-fail' })).rejects.toThrow('fail');
      await new Promise((r) => setImmediate(r));
      expect(events).toHaveLength(2);
      errorSpy.mockRestore();

      // Auditor error is logged and does not reject save().
      setSettingsStoreAuditor(async () => { throw new Error('audit backend down'); });
      await expect(audited.save({ ...DEFAULTS, name: 'v3' })).resolves.toBeUndefined();
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Audit of audited.json failed'), 'audit backend down');
      });
      warnSpy.mockRestore();

      // Clearing auditor disables reporting and skips auditSnapshot load in updateStoredText.
      setSettingsStoreAuditor(null);
      const unloadedPath = path.join(userDataDir, 'unloaded-audit.json');
      fs.writeFileSync(unloadedPath, JSON.stringify({ name: 'u', count: 1 }), 'utf-8');
      const unloadedAudited = createSettingsStore<TestSettings>('unloaded-audit.json', DEFAULTS, undefined, {
        audit: { key: 'unloaded' },
      });
      vi.mocked(fs.readFileSync).mockClear();
      await unloadedAudited.updateStoredText!((raw) => raw);
      expect(fs.readFileSync).not.toHaveBeenCalled();

      // Unaudited store with an active auditor also skips auditSnapshot load in updateStoredText.
      setSettingsStoreAuditor(auditor);
      const unloadedUnaudited = createSettingsStore<TestSettings>('unloaded-audit.json', DEFAULTS);
      vi.mocked(fs.readFileSync).mockClear();
      await unloadedUnaudited.updateStoredText!((raw) => raw);
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });
  });

  describe('updateStoredText', () => {
    it('preserves exact stored text formatting, skips disk write/audit when unchanged, and updates cache & displaySnapshot', async () => {
      const events: SettingsStoreAuditEvent[] = [];
      setSettingsStoreAuditor((e) => { events.push(e); });

      const filePath = path.join(userDataDir, 'raw-text.json');
      const originalText = '{\n    "name": "custom-indent",\n    "count": 1\n}\n';
      fs.writeFileSync(filePath, originalText, 'utf-8');

      const store = createSettingsStore<TestSettings>('raw-text.json', DEFAULTS, undefined, {
        displaySnapshot: true,
        audit: { key: 'raw-text' },
      });

      // No-op text update runs precondition.prepare(), skips write and audit, sets origin='loaded', marks cacheLoaded=true, returns detached clone.
      const noopPrepare = vi.fn(async () => {});
      const noopCheck = vi.fn(() => {});
      const unchanged = await store.updateStoredText!((raw) => raw, { prepare: noopPrepare, check: noopCheck });
      expect(noopPrepare).toHaveBeenCalledTimes(1);
      expect(noopCheck).toHaveBeenCalledTimes(1);
      expect(store.hasLoaded?.()).toBe(true);
      expect(unchanged).toEqual({ name: 'custom-indent', count: 1, nested: { flag: false } });
      unchanged.nested.flag = true;
      vi.mocked(fs.readFileSync).mockClear();
      expect(store.get().nested.flag).toBe(false);
      expect(fs.readFileSync).not.toHaveBeenCalled();
      expect(fs.promises.open).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
      expect(store.peekLoaded?.()?.origin).toBe('loaded');

      // Modifying text writes exact custom formatting (not 2-space JSON.stringify), updates origin='accepted-save', and audits.
      const customUpdated = '{\n    "name": "patched",\n    "count": 2\n}\n';
      const prepare = vi.fn(async () => {});
      const check = vi.fn(() => {});
      const patched = await store.updateStoredText!((raw) => raw.replace('custom-indent', 'patched').replace('1', '2'), { prepare, check });
      expect(patched).toEqual({ name: 'patched', count: 2, nested: { flag: false } });
      expect(fs.readFileSync(filePath, 'utf-8')).toBe(customUpdated);
      expect(prepare).toHaveBeenCalled();
      expect(check).toHaveBeenCalled();
      expect(store.peekLoaded?.()?.origin).toBe('accepted-save');
      expect(events).toHaveLength(1);
      expect(events[0].before).toMatchObject({ name: 'custom-indent', count: 1 });
      expect(events[0].after).toMatchObject({ name: 'patched', count: 2 });

      // Precondition failure rejects before reading or writing.
      vi.mocked(fs.promises.open).mockClear();
      const fn = vi.fn((t: string) => t);
      await expect(store.updateStoredText!(fn, {
        prepare: async () => {},
        check: () => { throw new Error('denied'); },
      })).rejects.toThrow('denied');
      expect(fn).not.toHaveBeenCalled();
      expect(fs.promises.open).not.toHaveBeenCalled();

      // Store without displaySnapshot keeps peekLoaded undefined after updateStoredText.
      const plainPath = path.join(userDataDir, 'raw-plain.json');
      fs.writeFileSync(plainPath, JSON.stringify({ name: 'p', count: 1 }), 'utf-8');
      const plainStore = createSettingsStore<TestSettings>('raw-plain.json', DEFAULTS);
      await plainStore.updateStoredText!((raw) => raw.replace('"p"', '"q"'));
      expect(plainStore.peekLoaded?.()).toBeUndefined();
      expect(plainStore.get().name).toBe('q');
    });
  });

  describe('shutdown persist barrier registration (#4461)', () => {
    it('registers every store created by createSettingsStore and unregisters cleanly on test reset', async () => {
      const storeA = createSettingsStore<TestSettings>('barrier-a.json', DEFAULTS);
      const storeB = createSettingsStore<TestSettings>('barrier-b.json', DEFAULTS);

      expect(listRegisteredPersistBarriers()).toContain('barrier-a.json');
      expect(listRegisteredPersistBarriers()).toContain('barrier-b.json');

      resetAllSettingsStoresForTests();
      expect(listRegisteredPersistBarriers()).not.toContain('barrier-a.json');
      expect(listRegisteredPersistBarriers()).not.toContain('barrier-b.json');

      // Re-using a module-level singleton store after reset re-registers its barrier on write,
      // and the next reset cleans it up again.
      await storeA.save({ ...DEFAULTS, count: 1 });
      expect(listRegisteredPersistBarriers()).toContain('barrier-a.json');
      expect(listRegisteredPersistBarriers()).not.toContain('barrier-b.json');
      expect(storeB.hasLoaded?.()).toBe(false);

      resetAllSettingsStoresForTests();
      expect(listRegisteredPersistBarriers()).not.toContain('barrier-a.json');
    });

    it('awaits in-flight saves including chained saves started while settling', async () => {
      const store = createSettingsStore<TestSettings>('barrier-chain.json', DEFAULTS);
      let releaseFirst!: () => void;
      let firstEntered!: () => void;
      const firstRenameStarted = new Promise<void>((r) => { firstEntered = r; });
      const firstRenameGate = new Promise<void>((r) => { releaseFirst = r; });

      let releaseSecond!: () => void;
      let secondEntered!: () => void;
      const secondRenameStarted = new Promise<void>((r) => { secondEntered = r; });
      const secondRenameGate = new Promise<void>((r) => { releaseSecond = r; });

      const realRename = vi.mocked(fs.promises.rename).getMockImplementation()!;
      let call = 0;
      vi.mocked(fs.promises.rename).mockImplementation(async (from, to) => {
        if (String(to).endsWith('barrier-chain.json')) {
          call++;
          if (call === 1) {
            firstEntered();
            await firstRenameGate;
          } else if (call === 2) {
            secondEntered();
            await secondRenameGate;
          }
        }
        return realRename(from, to);
      });

      const firstSave = store.save({ ...DEFAULTS, name: 'first', count: 1 });
      await firstRenameStarted;

      let flushed = false;
      const flushing = flushRegisteredPersistBarriers(5_000).then((res) => {
        flushed = true;
        return res;
      });
      await Promise.resolve();
      expect(flushed).toBe(false);

      // Chain a second save while flushRegisteredPersistBarriers is awaiting the first.
      const secondSave = store.save({ ...DEFAULTS, name: 'second', count: 2 });
      releaseFirst();
      await secondRenameStarted;
      expect(flushed).toBe(false);

      releaseSecond();
      await expect(flushing).resolves.toEqual({ timedOut: [] });
      await Promise.all([firstSave, secondSave]);
      expect(JSON.parse(fs.readFileSync(path.join(userDataDir, 'barrier-chain.json'), 'utf-8')).name).toBe('second');
    });
  });
});
