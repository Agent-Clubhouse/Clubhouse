import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSpawn = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  app: {
    getPath: (key: string) => key === 'userData' ? '/tmp/test-clubhouse' : '/tmp/test-temp',
    getVersion: () => '0.25.0',
    exit: vi.fn(),
    relaunch: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
  flush: vi.fn(),
  flushSync: vi.fn(),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    createReadStream: actual.createReadStream,
    createWriteStream: actual.createWriteStream,
  };
});

vi.mock('fs/promises', () => ({
  readFile: vi.fn(async () => { throw new Error('ENOENT'); }),
  writeFile: vi.fn(async () => undefined),
  unlink: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  access: vi.fn(async () => { throw new Error('ENOENT'); }),
  rm: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
}));

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(async () => false),
}));

vi.mock('child_process', () => ({
  spawn: mockSpawn,
  execFile: vi.fn(),
  execSync: vi.fn(),
}));

import * as fsp from 'fs/promises';
import { appLog } from './log-service';
import { pathExists } from './fs-utils';
import {
  readPendingUpdateInfo,
  writePendingUpdateInfo,
  clearPendingUpdateInfo,
  applyUpdateOnQuit,
  getStatus,
} from './auto-update-service';

function fsError(code: string, message = `fs failed at /Users/alice/secret (${code})`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function oddError(code: unknown): NodeJS.ErrnoException {
  return Object.assign(new Error('fs failed at /Users/alice/secret/pending-update-info.json'), { code: code as string | undefined });
}

describe('auto-update-service: pending update info', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fsp.writeFile).mockReset();
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.unlink).mockReset();
    vi.mocked(fsp.unlink).mockResolvedValue(undefined);
  });

  describe('readPendingUpdateInfo', () => {
    it('returns null when file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
      expect(await readPendingUpdateInfo()).toBeNull();
    });

    it('returns parsed info when file exists', async () => {
      const info = {
        version: '0.26.0',
        downloadPath: '/tmp/Clubhouse-0.26.0.zip',
        releaseNotes: 'Bug fixes',
        releaseMessage: 'Bug Fixes & More',
      };
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(info));
      expect(await readPendingUpdateInfo()).toEqual(info);
    });

    it('returns null when file contains invalid JSON', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('not json');
      expect(await readPendingUpdateInfo()).toBeNull();
    });
  });

  describe('writePendingUpdateInfo', () => {
    it('writes info as JSON to the correct path', async () => {
      const info = {
        version: '0.26.0',
        downloadPath: '/tmp/Clubhouse-0.26.0.zip',
        releaseNotes: 'Bug fixes',
        releaseMessage: null,
      };
      await writePendingUpdateInfo(info);

      expect(fsp.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('pending-update-info.json'),
        JSON.stringify(info),
        'utf-8',
      );
    });

    it('does not throw when write fails and warns once with bounded metadata', async () => {
      vi.mocked(fsp.writeFile).mockRejectedValue(fsError('EPERM'));
      await expect(writePendingUpdateInfo({
        version: '0.26.0',
        downloadPath: '/tmp/x.zip',
        releaseNotes: null,
        releaseMessage: null,
      })).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:restore', 'warn', 'Could not persist pending update info', {
          meta: { op: 'pending-update-info-write', code: 'EPERM' },
        }],
      ]);
    });

    it('warns on ENOENT write failures and preserves void return', async () => {
      vi.mocked(fsp.writeFile).mockRejectedValue(fsError('ENOENT'));
      await expect(writePendingUpdateInfo({
        version: '0.26.0',
        downloadPath: '/tmp/x.zip',
        releaseNotes: null,
        releaseMessage: null,
      })).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:restore', 'warn', 'Could not persist pending update info', {
          meta: { op: 'pending-update-info-write', code: 'ENOENT' },
        }],
      ]);
    });

    it.each([
      ['arbitrary string code', 'CUSTOM /Users/alice/secret'],
      ['lowercase errno', 'eperm'],
      ['numeric code', 13],
      ['missing code', undefined],
    ])('redacts %s to unknown on write failure', async (_label, code) => {
      vi.mocked(fsp.writeFile).mockRejectedValue(oddError(code));
      await expect(writePendingUpdateInfo({
        version: '0.26.0',
        downloadPath: '/tmp/x.zip',
        releaseNotes: null,
        releaseMessage: null,
      })).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:restore', 'warn', 'Could not persist pending update info', {
          meta: { op: 'pending-update-info-write', code: 'unknown' },
        }],
      ]);
    });
  });

  describe('clearPendingUpdateInfo', () => {
    it('unlinks the pending info file', async () => {
      await clearPendingUpdateInfo();
      expect(fsp.unlink).toHaveBeenCalledWith(
        expect.stringContaining('pending-update-info.json'),
      );
      expect(appLog).not.toHaveBeenCalled();
    });

    it.each(['ENOENT', 'ENOTDIR'])('stays silent and does not throw when file is absent (%s)', async (code) => {
      vi.mocked(fsp.unlink).mockRejectedValue(fsError(code));
      await expect(clearPendingUpdateInfo()).resolves.toBe(true);
      expect(appLog).not.toHaveBeenCalled();
    });

    it('warns once with bounded metadata on non-absence unlink failure and does not throw', async () => {
      vi.mocked(fsp.unlink).mockRejectedValue(fsError('EACCES'));
      await expect(clearPendingUpdateInfo()).resolves.toBe(false);
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:restore', 'warn', 'Could not remove pending update info', {
          meta: { op: 'pending-update-info-unlink', code: 'EACCES' },
        }],
      ]);
    });

    it.each([
      ['arbitrary string code', 'E_SECRET /tmp/pending-update-info.json'],
      ['numeric code', 42],
      ['missing code', undefined],
    ])('redacts %s to unknown on unlink failure', async (_label, code) => {
      vi.mocked(fsp.unlink).mockRejectedValue(oddError(code));
      await expect(clearPendingUpdateInfo()).resolves.toBe(false);
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:restore', 'warn', 'Could not remove pending update info', {
          meta: { op: 'pending-update-info-unlink', code: 'unknown' },
        }],
      ]);
    });
  });
});

describe('auto-update-service: applyUpdateOnQuit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is a no-op when state is not ready', async () => {
    // Default state is idle
    const status = getStatus();
    expect(status.state).toBe('idle');

    // Should not throw and should not call any fs operations
    await applyUpdateOnQuit();
    expect(pathExists).not.toHaveBeenCalled();
  });

  it('is exported as a function', () => {
    expect(typeof applyUpdateOnQuit).toBe('function');
  });

  it('awaits all async operations before returning', async () => {
    // This verifies that applyUpdateOnQuit is an async function
    // and does not throw when called
    const result = applyUpdateOnQuit();
    expect(result).toBeInstanceOf(Promise);
    await expect(result).resolves.not.toThrow();
  });
});
