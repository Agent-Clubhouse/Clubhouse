import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import { app } from 'electron';

vi.mock('fs/promises', () => ({
  open: vi.fn(async () => ({ close: vi.fn(async () => undefined) })),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  unlink: vi.fn(),
  access: vi.fn(),
  readdir: vi.fn(),
  rm: vi.fn(),
  rename: vi.fn(),
  realpath: vi.fn(),
}));
// Exercise the real reservation and retry helpers against the same filesystem fake.
vi.mock('fs', async (original) => ({
  ...await original<typeof import('fs')>(),
  promises: await import('fs/promises'),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: async (_store: string, work: () => Promise<void>) => work() } }));

import * as fsp from 'fs/promises';
import { appLog } from './log-service';
import { persist } from '../telemetry/persist';
import { _setRenameSleepForTesting, RENAME_RETRY_DELAYS_MS } from '../util/atomic-file';
import {
  readKey,
  writeKey,
  deleteKey,
  listKeys,
  mkdirPlugin,
} from './plugin-storage';

const GLOBAL_BASE = path.join(app.getPath('home'), '.clubhouse', 'plugin-data');

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}
const enoent = () => fsError('ENOENT');
/** A real Error whose code is not a filesystem code; neither it nor the message may reach a log. */
function oddError(code: unknown): NodeJS.ErrnoException {
  return Object.assign(new Error(`failed at ${path.join(path.sep, 'home', 'someone', 'secret.json')}`), { code: code as string | undefined });
}

describe('plugin-storage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Failure fakes for these two must not leak into the next case.
    vi.mocked(fsp.rename).mockReset();
    vi.mocked(fsp.unlink).mockReset();
    // Default: realpath returns identity (no symlinks). Tests override for symlink scenarios.
    vi.mocked(fsp.realpath).mockImplementation(async (p: any) => String(p));
  });

  // ── Key-Value Storage ───────────────────────────────────────────────

  describe('readKey', () => {
    it('reserves a collision-safe quarantine path before moving corrupt bytes', async () => {
      vi.mocked(fsp.readFile).mockResolvedValueOnce('{broken').mockRejectedValueOnce(enoent());
      vi.mocked(fsp.open).mockRejectedValueOnce(fsError('EEXIST'));
      await expect(readKey({ pluginId: 'p', scope: 'global', key: 'collision' })).resolves.toBeUndefined();
      const reservations = vi.mocked(fsp.open).mock.calls;
      expect(reservations).toHaveLength(2);
      const base = String(reservations[0][0]);
      expect(reservations[0]).toEqual([base, 'wx', 0o600]);
      expect(reservations[1]).toEqual([`${base}-1`, 'wx', 0o600]);
      expect(fsp.rename).toHaveBeenCalledWith(
        path.join(GLOBAL_BASE, 'p', 'kv', 'collision.json'), `${base}-1`);
    });

    it('reads and parses JSON from kv directory', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ hello: 'world' }));
      const result = await readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' });
      expect(result).toEqual({ hello: 'world' });
      expect(fsp.readFile).toHaveBeenCalledWith(
        path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json'),
        'utf-8',
      );
    });

    it('returns undefined when file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(enoent());
      const result = await readKey({ pluginId: 'my-plugin', scope: 'global', key: 'missing' });
      expect(result).toBeUndefined();
      expect(fsp.rename).not.toHaveBeenCalled();
    });

    it('quarantines corrupt JSON instead of silently treating it as missing', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'broken.json');
      const backupFile = `${file}.bak`;
      vi.mocked(fsp.readFile).mockResolvedValue('{not valid json');
      const result = await readKey({ pluginId: 'my-plugin', scope: 'global', key: 'broken' });
      expect(result).toBeUndefined();
      // Both primary and backup are corrupt in this scenario, so both get quarantined.
      expect(fsp.rename).toHaveBeenCalledWith(file, expect.stringMatching(/\.corrupt-/));
      expect(fsp.rename).toHaveBeenCalledWith(backupFile, expect.stringMatching(/\.corrupt-/));
    });

    it('falls back to the backup when the primary is corrupt', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      const backupFile = `${file}.bak`;
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === file) return '{not valid json';
        if (String(p) === backupFile) return JSON.stringify({ recovered: true });
        throw enoent();
      });
      const result = await readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' });
      expect(result).toEqual({ recovered: true });
      expect(fsp.rename).toHaveBeenCalledWith(file, expect.stringMatching(/\.corrupt-/));
      expect(fsp.rename).not.toHaveBeenCalledWith(backupFile, expect.anything());
    });

    it('falls back to the backup when the primary is missing', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      const backupFile = `${file}.bak`;
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === backupFile) return JSON.stringify({ from: 'backup' });
        throw enoent();
      });
      const result = await readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' });
      expect(result).toEqual({ from: 'backup' });
      expect(fsp.rename).not.toHaveBeenCalled();
    });

    // Regression: a transiently unreadable storage dir (EACCES/EIO/EBUSY…)
    // used to read back as "missing", so the canvas hydrated empty and its
    // autosave overwrote the primary and every backup.
    it('throws instead of reporting missing when the key is unreadable', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(fsError('EACCES'));
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' }),
      ).rejects.toMatchObject({ code: 'EACCES' });
      expect(fsp.rename).not.toHaveBeenCalled();
    });

    it('throws when the primary is unreadable and the backup is missing', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === file) throw fsError('EIO');
        throw enoent();
      });
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' }),
      ).rejects.toMatchObject({ code: 'EIO' });
    });

    it('throws when the primary is missing and the backup is unreadable', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === file) throw enoent();
        throw fsError('EBUSY');
      });
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' }),
      ).rejects.toMatchObject({ code: 'EBUSY' });
    });

    it('falls back to the backup when the primary is unreadable', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === file) throw fsError('EIO');
        return JSON.stringify({ from: 'backup' });
      });
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' }),
      ).resolves.toEqual({ from: 'backup' });
    });

    it('treats ENOTDIR as missing', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(fsError('ENOTDIR'));
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' }),
      ).resolves.toBeUndefined();
    });

    describe('quarantine of a corrupt file', () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'corrupt-primary.json');
      const corruptPrimaryOnly = () => vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === file) return '{not valid json';
        throw enoent();
      });
      const quarantineWarning = (code: string) => [
        'core:plugin-storage', 'warn', 'Could not quarantine a corrupt plugin storage file',
        { meta: { op: 'quarantine_rename', code } },
      ];

      it('reports quarantined once, after the rename succeeds', async () => {
        const backed = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'quarantine-once.json');
        vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
          if (String(p) === backed) return '{not valid json';
          if (String(p) === `${backed}.bak`) return JSON.stringify({ kept: true });
          throw enoent();
        });
        await expect(readKey({ pluginId: 'my-plugin', scope: 'global', key: 'quarantine-once' })).resolves.toEqual({ kept: true });
        expect(fsp.rename).toHaveBeenCalledTimes(1);
        expect(vi.mocked(persist.recovery).mock.calls).toEqual([
          ['plugin_kv', 'quarantined'],
          ['plugin_kv', 'restored_from_backup'],
        ]);
        expect(appLog).not.toHaveBeenCalled();
      });

      it.each(['ENOENT', 'ENOTDIR'])('stays silent and reads absent when the rename finds no file (%s)', async (code) => {
        corruptPrimaryOnly();
        vi.mocked(fsp.rename).mockRejectedValue(fsError(code));
        await expect(readKey({ pluginId: 'my-plugin', scope: 'global', key: 'corrupt-primary' })).resolves.toBeUndefined();
        expect(persist.recovery).not.toHaveBeenCalled();
        expect(appLog).not.toHaveBeenCalled();
      });

      it('warns once and reports no recovery when the rename fails otherwise; the read is still absent', async () => {
        const restoreSleep = _setRenameSleepForTesting(() => Promise.resolve());
        try {
          corruptPrimaryOnly();
          vi.mocked(fsp.rename).mockRejectedValue(fsError('EACCES'));
          await expect(readKey({ pluginId: 'my-plugin', scope: 'global', key: 'corrupt-primary' })).resolves.toBeUndefined();
          expect(fsp.rename).toHaveBeenCalledTimes(process.platform === 'win32' ? RENAME_RETRY_DELAYS_MS.length + 1 : 1);
          expect(fsp.open).toHaveBeenCalledTimes(1);
          const reserved = String(vi.mocked(fsp.open).mock.calls[0][0]);
          expect(reserved).toMatch(/\.corrupt-/);
          expect(fsp.unlink).toHaveBeenCalledTimes(1);
          expect(fsp.unlink).toHaveBeenCalledWith(reserved);
          expect(persist.recovery).not.toHaveBeenCalled();
          expect(vi.mocked(appLog).mock.calls).toEqual([quarantineWarning('EACCES')]);
        } finally {
          restoreSleep();
        }
      });

      it.each([
        ['a code that is not a filesystem code', 'EVIL /home/someone'],
        ['a numeric code', 13],
        ['no code', undefined],
      ])('logs %s as unknown, without the message', async (_label, code) => {
        corruptPrimaryOnly();
        vi.mocked(fsp.rename).mockRejectedValue(oddError(code));
        await expect(readKey({ pluginId: 'my-plugin', scope: 'global', key: 'corrupt-primary' })).resolves.toBeUndefined();
        expect(persist.recovery).not.toHaveBeenCalled();
        expect(vi.mocked(appLog).mock.calls).toEqual([quarantineWarning('unknown')]);
      });
    });

    it('uses project-scoped path when scope is project', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('"value"');
      const projectPath = path.join(path.sep, 'projects', 'foo');
      await readKey({ pluginId: 'my-plugin', scope: 'project', key: 'data', projectPath });
      expect(fsp.readFile).toHaveBeenCalledWith(
        path.join(projectPath, '.clubhouse', 'plugin-data', 'my-plugin', 'kv', 'data.json'),
        'utf-8',
      );
    });

    it('rejects path traversal attempts', async () => {
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: '../../etc/passwd' }),
      ).rejects.toThrow('Path traversal');
    });

    it('rethrows symlink traversal via PluginStoragePathTraversalError without misclassifying plain realpath errors', async () => {
      const targetFile = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      const outsidePath = path.join(path.sep, 'etc', 'passwd');

      vi.mocked(fsp.realpath).mockImplementation(async (p) => (
        String(p) === targetFile ? outsidePath : String(p)
      ));
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' }),
      ).rejects.toThrow('Path traversal detected: config.json');

      vi.mocked(fsp.realpath).mockImplementation(async (p) => {
        if (String(p) === targetFile) {
          throw new Error('Path traversal in filesystem driver');
        }
        return String(p);
      });
      vi.mocked(fsp.readFile).mockRejectedValue(enoent());
      await expect(
        readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' }),
      ).resolves.toBeUndefined();
    });
  });

  describe('writeKey', () => {
    it('writes JSON to the backup file first, then the primary', async () => {
      await writeKey({ pluginId: 'my-plugin', scope: 'global', key: 'config', value: { a: 1 } });
      expect(fsp.mkdir).toHaveBeenCalledWith(
        path.join(GLOBAL_BASE, 'my-plugin', 'kv'),
        { recursive: true },
      );
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      const writeCalls = vi.mocked(fsp.writeFile).mock.calls.map(([p]) => String(p));
      expect(writeCalls).toEqual([`${file}.bak`, file]);
      expect(fsp.writeFile).toHaveBeenCalledWith(`${file}.bak`, JSON.stringify({ a: 1 }), 'utf-8');
      expect(fsp.writeFile).toHaveBeenCalledWith(file, JSON.stringify({ a: 1 }), 'utf-8');
      // No temp file / rename churn — this is the whole point of the double-write.
      expect(fsp.rename).not.toHaveBeenCalled();
    });

    it('keeps the previous good value readable if a write crashes before the primary is overwritten', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      const priorValue = { keep: 'me' };

      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === file) return JSON.stringify(priorValue);
        throw enoent();
      });
      vi.mocked(fsp.writeFile).mockImplementation(async (p: any) => {
        if (String(p).endsWith('.bak')) {
          throw new Error('EIO');
        }
      });

      await expect(
        writeKey({ pluginId: 'my-plugin', scope: 'global', key: 'config', value: { replace: 'me' } }),
      ).rejects.toThrow('EIO');
      // The backup write failed before the primary was ever touched, so the
      // prior value is still there, untouched.
      await expect(readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' })).resolves.toEqual(priorValue);
    });

    it('recovers the new value from the backup if a write crashes writing the primary', async () => {
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'config.json');
      const backupFile = `${file}.bak`;
      const newValue = { replace: 'me' };

      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        if (String(p) === backupFile) return JSON.stringify(newValue);
        throw enoent();
      });
      vi.mocked(fsp.writeFile).mockImplementation(async (p: any) => {
        if (String(p) === file) {
          throw new Error('EIO');
        }
      });

      await expect(
        writeKey({ pluginId: 'my-plugin', scope: 'global', key: 'config', value: newValue }),
      ).rejects.toThrow('EIO');
      // The backup already has the complete new value even though the primary
      // write itself failed.
      await expect(readKey({ pluginId: 'my-plugin', scope: 'global', key: 'config' })).resolves.toEqual(newValue);
    });

    it('rejects path traversal in key', async () => {
      await expect(
        writeKey({ pluginId: 'p', scope: 'global', key: '../../../evil', value: 'x' }),
      ).rejects.toThrow('Path traversal');
    });
  });

  describe('deleteKey', () => {
    it('unlinks the backup before the key file', async () => {
      await deleteKey({ pluginId: 'my-plugin', scope: 'global', key: 'old' });
      const file = path.join(GLOBAL_BASE, 'my-plugin', 'kv', 'old.json');
      expect(vi.mocked(fsp.unlink).mock.calls.map(([p]) => String(p))).toEqual([`${file}.bak`, file]);
    });

    it.each(['ENOENT', 'ENOTDIR'])('does not throw or log when the files do not exist (%s)', async (code) => {
      vi.mocked(fsp.unlink).mockRejectedValue(fsError(code));
      await expect(deleteKey({ pluginId: 'p', scope: 'global', key: 'missing' })).resolves.toBeUndefined();
      expect(fsp.unlink).toHaveBeenCalledTimes(2);
      expect(appLog).not.toHaveBeenCalled();
    });

    describe('when an unlink fails for another reason', () => {
      const file = path.join(GLOBAL_BASE, 'p', 'kv', 'stuck.json');
      const deleteWarning = (op: string, code: string) => [
        'core:plugin-storage', 'warn', 'Could not delete a plugin storage file', { meta: { op, code } },
      ];

      it('rejects with the primary error after warning once, once the backup is already gone', async () => {
        const error = fsError('EPERM');
        vi.mocked(fsp.unlink).mockImplementation(async (p) => { if (String(p) === file) throw error; });
        await expect(deleteKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).rejects.toBe(error);
        expect(vi.mocked(fsp.unlink).mock.calls.map(([p]) => String(p))).toEqual([`${file}.bak`, file]);
        expect(vi.mocked(appLog).mock.calls).toEqual([deleteWarning('delete_primary', 'EPERM')]);
      });

      it('rejects and leaves the primary untouched when the backup cannot be removed', async () => {
        const error = fsError('EPERM');
        vi.mocked(fsp.unlink).mockImplementation(async (p) => { if (String(p) === `${file}.bak`) throw error; });
        await expect(deleteKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).rejects.toBe(error);
        expect(vi.mocked(fsp.unlink).mock.calls.map(([p]) => String(p))).toEqual([`${file}.bak`]);
        expect(vi.mocked(appLog).mock.calls).toEqual([deleteWarning('delete_backup', 'EPERM')]);
      });

      it('keeps the key readable from the intact primary after a failed backup unlink', async () => {
        vi.mocked(fsp.unlink).mockImplementation(async (p) => { if (String(p) === `${file}.bak`) throw fsError('EPERM'); });
        vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ kept: true }));
        await expect(deleteKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).rejects.toMatchObject({ code: 'EPERM' });
        await expect(readKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).resolves.toEqual({ kept: true });
      });

      it('keeps the key readable from the primary after a failed primary unlink', async () => {
        vi.mocked(fsp.unlink).mockImplementation(async (p) => { if (String(p) === file) throw fsError('EPERM'); });
        vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
          if (String(p) === file) return JSON.stringify({ kept: true }) as any;
          throw enoent();
        });
        await expect(deleteKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).rejects.toMatchObject({ code: 'EPERM' });
        await expect(readKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).resolves.toEqual({ kept: true });
      });

      it('stops at the backup failure when both unlinks would fail, warning once', async () => {
        vi.mocked(fsp.unlink).mockImplementation(async (p) => {
          throw String(p) === file ? fsError('EPERM') : fsError('EIO');
        });
        await expect(deleteKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).rejects.toMatchObject({ code: 'EIO' });
        expect(vi.mocked(appLog).mock.calls).toEqual([deleteWarning('delete_backup', 'EIO')]);
      });

      it.each([
        ['a code that is not a filesystem code', 'EVIL /home/someone'],
        ['a numeric code', 13],
        ['no code', undefined],
      ])('logs %s as unknown, without the message', async (_label, code) => {
        const error = oddError(code);
        vi.mocked(fsp.unlink).mockImplementation(async (p) => { if (String(p) === file) throw error; });
        await expect(deleteKey({ pluginId: 'p', scope: 'global', key: 'stuck' })).rejects.toBe(error);
        expect(vi.mocked(appLog).mock.calls).toEqual([deleteWarning('delete_primary', 'unknown')]);
      });
    });

    it('rejects path traversal in key', async () => {
      await expect(
        deleteKey({ pluginId: 'p', scope: 'global', key: '../../bad' }),
      ).rejects.toThrow('Path traversal');
    });
  });

  describe('listKeys', () => {
    it('returns key names without .json extension', async () => {
      vi.mocked(fsp.readdir).mockResolvedValue(['config.json', 'state.json', 'readme.txt'] as any);
      const keys = await listKeys({ pluginId: 'my-plugin', scope: 'global' });
      expect(keys).toEqual(['config', 'state']);
    });

    it('returns empty array when directory does not exist', async () => {
      vi.mocked(fsp.readdir).mockRejectedValue(new Error('ENOENT'));
      const keys = await listKeys({ pluginId: 'my-plugin', scope: 'global' });
      expect(keys).toEqual([]);
    });
  });

  describe('mkdirPlugin', () => {
    it('creates directory recursively', async () => {
      await mkdirPlugin('p', 'global', 'sub/dir');
      expect(fsp.mkdir).toHaveBeenCalledWith(
        expect.stringContaining(path.join('sub', 'dir')),
        { recursive: true },
      );
    });

    it('rejects path traversal', async () => {
      await expect(mkdirPlugin('p', 'global', '../../escape')).rejects.toThrow('Path traversal');
    });
  });

  // ── Path segment boundary enforcement ─────────────────────────────────

  describe('assertSafePath segment boundary', () => {

    it('rejects key that escapes via prefix collision', async () => {
      // key "../my-plugin-evil/data" resolves outside the kv dir via prefix trick
      await expect(
        readKey({ pluginId: 'p', scope: 'global', key: '../p-evil/data' }),
      ).rejects.toThrow('Path traversal');
    });
  });

  // ── Symlink escape detection (SEC-10) ──────────────────────────────────

  describe('assertSafePath symlink detection', () => {

    it('rejects pluginId with path traversal characters', async () => {
      await expect(
        readKey({ pluginId: '../../etc', scope: 'global', key: 'passwd' }),
      ).rejects.toThrow('Invalid plugin ID');
      await expect(
        readKey({ pluginId: 'foo/bar', scope: 'global', key: 'k' }),
      ).rejects.toThrow('Invalid plugin ID');
    });
  });

  // ── project-local scope ──────────────────────────────────────────────

  describe('project-local scope', () => {
    const projectPath = path.join(path.sep, 'projects', 'foo');

    it('readKey uses plugin-data-local path', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('"value"');
      await readKey({ pluginId: 'my-plugin', scope: 'project-local', key: 'data', projectPath });
      expect(fsp.readFile).toHaveBeenCalledWith(
        path.join(projectPath, '.clubhouse', 'plugin-data-local', 'my-plugin', 'kv', 'data.json'),
        'utf-8',
      );
    });

    it('writeKey uses plugin-data-local path', async () => {
      // The gitignore ensurer will try to readFile for .gitignore - mock that too
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
      await writeKey({ pluginId: 'my-plugin', scope: 'project-local', key: 'config', value: 42, projectPath });
      const file = path.join(projectPath, '.clubhouse', 'plugin-data-local', 'my-plugin', 'kv', 'config.json');
      expect(fsp.writeFile).toHaveBeenCalledWith(`${file}.bak`, '42', 'utf-8');
      expect(fsp.writeFile).toHaveBeenCalledWith(file, '42', 'utf-8');
    });

    it('deleteKey uses plugin-data-local path', async () => {
      await deleteKey({ pluginId: 'my-plugin', scope: 'project-local', key: 'old', projectPath });
      expect(fsp.unlink).toHaveBeenCalledWith(
        path.join(projectPath, '.clubhouse', 'plugin-data-local', 'my-plugin', 'kv', 'old.json'),
      );
    });

    it('listKeys uses plugin-data-local path', async () => {
      vi.mocked(fsp.readdir).mockResolvedValue(['a.json'] as any);
      await listKeys({ pluginId: 'my-plugin', scope: 'project-local', projectPath });
      expect(fsp.readdir).toHaveBeenCalledWith(
        path.join(projectPath, '.clubhouse', 'plugin-data-local', 'my-plugin', 'kv'),
      );
    });

    it('rejects path traversal for project-local', async () => {
      await expect(
        readKey({ pluginId: 'p', scope: 'project-local', key: '../../etc/passwd', projectPath }),
      ).rejects.toThrow('Path traversal');
    });
  });

  // ── ensurePluginDataLocalGitignored ──────────────────────────────────

  describe('ensurePluginDataLocalGitignored', () => {
    it('only project-local writeKey triggers gitignore logic (not project or global)', async () => {
      await writeKey({ pluginId: 'p', scope: 'global', key: 'k', value: 'v' });
      // Global write should not touch .gitignore
      expect(fsp.readFile).not.toHaveBeenCalledWith(
        expect.stringContaining('.gitignore'),
        expect.any(String),
      );
    });
  });

  // ── ensurePluginDataLocalGitignored (isolated) ──────────────────────

  // Reuse the module-level filesystem mock while resetting plugin-storage's
  // module-local cache for each case. Keep mock registration stable across imports.
  describe('ensurePluginDataLocalGitignored (fresh module)', () => {
    it('appends pattern when .gitignore exists without it', async () => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshStorage = await import('./plugin-storage');

      vi.mocked(freshFsp.readFile).mockImplementation((async (p: string) => {
        if (typeof p === 'string' && p.endsWith('.gitignore')) return 'node_modules/\n';
        return '""';
      }) as any);

      await freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 'v', projectPath: path.join(path.sep, 'projects', 'bar') });

      const gitignoreWrites = vi.mocked(freshFsp.writeFile).mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].endsWith('.gitignore'),
      );
      expect(gitignoreWrites).toHaveLength(1);
      expect(gitignoreWrites[0][1]).toContain('.clubhouse/plugin-data-local/');
    });

    it('skips write if pattern already present', async () => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshStorage = await import('./plugin-storage');

      vi.mocked(freshFsp.readFile).mockImplementation((async (p: string) => {
        if (typeof p === 'string' && p.endsWith('.gitignore')) return '.clubhouse/plugin-data-local/\n';
        return '""';
      }) as any);

      await freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 'v', projectPath: path.join(path.sep, 'projects', 'bar') });

      const gitignoreWrites = vi.mocked(freshFsp.writeFile).mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].endsWith('.gitignore'),
      );
      expect(gitignoreWrites).toHaveLength(0);
    });

    it('creates .gitignore file if missing', async () => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshStorage = await import('./plugin-storage');

      vi.mocked(freshFsp.readFile).mockRejectedValue(fsError('ENOENT'));

      await freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 'v', projectPath: path.join(path.sep, 'projects', 'baz') });

      const gitignoreWrites = vi.mocked(freshFsp.writeFile).mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].endsWith('.gitignore'),
      );
      expect(gitignoreWrites).toHaveLength(1);
      expect(gitignoreWrites[0][1]).toBe('.clubhouse/plugin-data-local/\n');
    });

    it.each(['EACCES', 'EIO', 'EISDIR', 'EBUSY'])('never replaces an existing .gitignore it could not read (%s), and still saves the key (#5239)', async (code) => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshStorage = await import('./plugin-storage');

      vi.mocked(freshFsp.readFile).mockImplementation((async (p: string) => {
        if (typeof p === 'string' && p.endsWith('.gitignore')) throw fsError(code);
        throw fsError('ENOENT');
      }) as any);

      await expect(
        freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 'v', projectPath: path.join(path.sep, 'projects', `unreadable-${code}`) }),
      ).resolves.not.toThrow();

      const writes = vi.mocked(freshFsp.writeFile).mock.calls;
      expect(writes.filter((c) => typeof c[0] === 'string' && c[0].endsWith('.gitignore'))).toHaveLength(0);
      expect(writes.some((c) => typeof c[0] === 'string' && !c[0].endsWith('.gitignore'))).toBe(true);
    });

    it('adds newline separator when existing content lacks trailing newline', async () => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshStorage = await import('./plugin-storage');

      vi.mocked(freshFsp.readFile).mockImplementation((async (p: string) => {
        if (typeof p === 'string' && p.endsWith('.gitignore')) return 'node_modules/';  // no trailing newline
        return '""';
      }) as any);

      await freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 'v', projectPath: path.join(path.sep, 'projects', 'x') });

      const gitignoreWrites = vi.mocked(freshFsp.writeFile).mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].endsWith('.gitignore'),
      );
      expect(gitignoreWrites[0][1]).toBe('node_modules/\n.clubhouse/plugin-data-local/\n');
    });

    it('swallows gitignore errors gracefully', async () => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshStorage = await import('./plugin-storage');

      // readFile for .gitignore will fail — should be swallowed
      vi.mocked(freshFsp.readFile).mockRejectedValue(new Error('permission denied'));
      // writeFile for .gitignore will also fail — should be swallowed
      // But writeFile for the actual KV file should succeed
      vi.mocked(freshFsp.writeFile).mockImplementation(async (p: any) => {
        // The .gitignore write fails, the KV write succeeds
        if (typeof p === 'string' && p.endsWith('.gitignore')) {
          throw new Error('permission denied');
        }
      });

      // Should not throw — gitignore errors are swallowed
      await expect(
        freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 'v', projectPath: path.join(path.sep, 'projects', 'y') }),
      ).resolves.not.toThrow();
    });

    const gitignoreWarning = (code: string) => [
      'core:plugin-storage', 'warn', 'Could not add local plugin data to .gitignore',
      { meta: { op: 'gitignore_write', code } },
    ];

    it('warns once when the .gitignore write fails, still saves the key, and tries again on the next write', async () => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshLog = await import('./log-service');
      const freshStorage = await import('./plugin-storage');
      const projectPath = path.join(path.sep, 'projects', 'retry');
      const gitignore = path.join(projectPath, '.gitignore');
      const kvFile = path.join(projectPath, '.clubhouse', 'plugin-data-local', 'p', 'kv', 'k.json');

      vi.mocked(freshFsp.readFile).mockRejectedValue(fsError('ENOENT'));
      let gitignoreAttempts = 0;
      vi.mocked(freshFsp.writeFile).mockImplementation(async (p) => {
        if (String(p) === gitignore && ++gitignoreAttempts === 1) throw fsError('EROFS');
      });
      const writes = () => vi.mocked(freshFsp.writeFile).mock.calls.map(([p]) => String(p));

      await expect(freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 1, projectPath })).resolves.toBeUndefined();
      expect(writes()).toEqual([gitignore, `${kvFile}.bak`, kvFile]);
      expect(vi.mocked(freshLog.appLog).mock.calls).toEqual([gitignoreWarning('EROFS')]);

      // Not remembered as done: the second write tries .gitignore again, and succeeds.
      await expect(freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 2, projectPath })).resolves.toBeUndefined();
      expect(writes()).toEqual([gitignore, `${kvFile}.bak`, kvFile, gitignore, `${kvFile}.bak`, kvFile]);
      expect(vi.mocked(freshLog.appLog).mock.calls).toEqual([gitignoreWarning('EROFS')]);

      // Now remembered: a third write leaves .gitignore alone.
      await freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 3, projectPath });
      expect(writes().filter((p) => p === gitignore)).toHaveLength(2);
      expect(vi.mocked(freshLog.appLog).mock.calls).toHaveLength(1);
    });

    it.each([
      ['a code that is not a filesystem code', 'EVIL /home/someone', 'unknown'],
      ['a numeric code', 13, 'unknown'],
      ['no code', undefined, 'unknown'],
      ['a missing folder', 'ENOENT', 'ENOENT'],
    ])('logs a .gitignore failure with %s by its code only', async (_label, code, logged) => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshLog = await import('./log-service');
      const freshStorage = await import('./plugin-storage');
      const projectPath = path.join(path.sep, 'projects', 'odd');

      vi.mocked(freshFsp.readFile).mockRejectedValue(fsError('ENOENT'));
      vi.mocked(freshFsp.writeFile).mockImplementation(async (p) => {
        if (String(p).endsWith('.gitignore')) throw oddError(code);
      });

      await expect(freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 1, projectPath })).resolves.toBeUndefined();
      expect(vi.mocked(freshLog.appLog).mock.calls).toEqual([gitignoreWarning(logged as string)]);
    });

    it.each(['EACCES', 'EIO', 'EISDIR', 'EBUSY'])('warns once on an unreadable .gitignore (%s), skips writing it, saves the key, and retries on the next write', async (code) => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshLog = await import('./log-service');
      const freshStorage = await import('./plugin-storage');
      const projectPath = path.join(path.sep, 'projects', `read-retry-${code}`);
      const gitignore = path.join(projectPath, '.gitignore');
      const kvFile = path.join(projectPath, '.clubhouse', 'plugin-data-local', 'p', 'kv', 'k.json');

      let gitignoreReads = 0;
      vi.mocked(freshFsp.readFile).mockImplementation(async (p, options) => {
        if (String(p) === gitignore) {
          if (++gitignoreReads === 1) throw fsError(code);
          const content = 'node_modules/\n';
          const encoding = typeof options === 'string'
            ? options
            : options && typeof options === 'object' && 'encoding' in options
              ? options.encoding
              : null;
          return encoding ? content : Buffer.from(content);
        }
        throw fsError('ENOENT');
      });
      const writes = () => vi.mocked(freshFsp.writeFile).mock.calls.map(([p, content]) => [String(p), String(content)]);

      // First write: read fails -> .gitignore is not overwritten, key still saves, bounded P1 warning logged.
      await expect(freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 1, projectPath })).resolves.toBeUndefined();
      expect(writes().map(([p]) => p)).toEqual([`${kvFile}.bak`, kvFile]);
      expect(vi.mocked(freshLog.appLog).mock.calls).toEqual([gitignoreWarning(code)]);

      // Second write: forgotten on failure -> retries read, preserves existing .gitignore content, appends pattern.
      await expect(freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 2, projectPath })).resolves.toBeUndefined();
      const gitignoreWrites = writes().filter(([p]) => p === gitignore);
      expect(gitignoreWrites).toEqual([[gitignore, 'node_modules/\n.clubhouse/plugin-data-local/\n']]);
      expect(vi.mocked(freshLog.appLog).mock.calls).toEqual([gitignoreWarning(code)]);

      // Third write: now remembered -> .gitignore is neither read nor written again.
      await freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 3, projectPath });
      expect(gitignoreReads).toBe(2);
      expect(writes().filter(([p]) => p === gitignore)).toHaveLength(1);
    });

    it('logs an unreadable .gitignore with a non-filesystem error code as unknown without writing .gitignore', async () => {
      vi.resetModules();
      const freshFsp = await import('fs/promises');
      const freshLog = await import('./log-service');
      const freshStorage = await import('./plugin-storage');
      const projectPath = path.join(path.sep, 'projects', 'read-odd');
      const gitignore = path.join(projectPath, '.gitignore');
      const kvFile = path.join(projectPath, '.clubhouse', 'plugin-data-local', 'p', 'kv', 'k.json');

      vi.mocked(freshFsp.readFile).mockImplementation(async (p) => {
        if (String(p) === gitignore) throw oddError('EVIL /home/someone');
        throw fsError('ENOENT');
      });

      await expect(freshStorage.writeKey({ pluginId: 'p', scope: 'project-local', key: 'k', value: 1, projectPath })).resolves.toBeUndefined();
      expect(vi.mocked(freshFsp.writeFile).mock.calls.filter(([p]) => String(p) === gitignore)).toHaveLength(0);
      expect(vi.mocked(freshFsp.writeFile).mock.calls.some(([p]) => String(p) === kvFile)).toBe(true);
      expect(vi.mocked(freshLog.appLog).mock.calls).toEqual([gitignoreWarning('unknown')]);
      expect(JSON.stringify(vi.mocked(freshLog.appLog).mock.calls)).not.toContain('EVIL');
      expect(JSON.stringify(vi.mocked(freshLog.appLog).mock.calls)).not.toContain('secret');
    });
  });
});
