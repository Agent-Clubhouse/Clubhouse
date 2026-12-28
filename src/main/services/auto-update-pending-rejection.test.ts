import * as path from 'path';
import { EventEmitter } from 'events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { UpdateSettings } from '../../shared/types';

// An in-memory userData directory, so one "launch" can read what the last one left behind (#5240).
const { files, unlinkErrors, writeErrors, httpsGetSpy } = vi.hoisted(() => ({
  files: new Map<string, string>(),
  unlinkErrors: new Map<string, string>(),
  writeErrors: new Map<string, string>(),
  httpsGetSpy: vi.fn(),
}));

vi.mock('./log-service', () => ({ appLog: vi.fn(), flush: vi.fn(), flushSync: vi.fn() }));
vi.mock('./settings-store', () => ({
  createSettingsStore: () => {
    let settings: UpdateSettings = { autoUpdate: false, previewChannel: false, lastCheck: null, lastCheckError: null, dismissedVersion: null, lastSeenVersion: '0.25.0' };
    return {
      get: () => ({ ...settings }),
      save: vi.fn(),
      update: async (fn: (current: UpdateSettings) => UpdateSettings) => (settings = fn({ ...settings })),
    };
  },
}));
vi.mock('https', () => ({ get: httpsGetSpy }));
vi.mock('http', () => ({ get: vi.fn() }));
vi.mock('./fs-utils', () => ({ pathExists: vi.fn(async () => true) }));
vi.mock('fs/promises', async () => {
  const { basename } = await import('path');
  const fail = (code: string) => Object.assign(new Error(code), { code });
  return {
    readFile: vi.fn(async (p: string) => {
      const data = files.get(basename(p));
      if (data === undefined) throw fail('ENOENT');
      return data;
    }),
    writeFile: vi.fn(async (p: string, data: string) => {
      const code = writeErrors.get(basename(p));
      if (code) throw fail(code);
      files.set(basename(p), data);
    }),
    unlink: vi.fn(async (p: string) => {
      const code = unlinkErrors.get(basename(p));
      if (code) throw fail(code);
      if (!files.delete(basename(p))) throw fail('ENOENT');
    }),
    mkdir: vi.fn(async () => undefined),
    access: vi.fn(async () => { throw fail('ENOENT'); }),
    rm: vi.fn(async () => undefined),
    readdir: vi.fn(async () => []),
  };
});

const PENDING = 'pending-update-info.json';
const TOMBSTONE = 'pending-update-rejected.json';
const VERSION = '99.0.0';
const downloadPath = path.join('updates', `Clubhouse-${VERSION}.zip`);
const artifactUrl = `https://example.com/Clubhouse-${VERSION}.zip`;
// The shape older builds wrote: no minimum OS, no marker of any kind.
const oldPending = { version: VERSION, downloadPath, releaseNotes: null, releaseMessage: null, artifactUrl };

/** A new process: fresh module state over the same files. */
async function launch() {
  vi.resetModules();
  return import('./auto-update-service');
}

async function restart() {
  const service = await launch();
  await service.startPeriodicChecks();
  return service.getStatus();
}

function serveManifest(version: string, minSystemVersion?: string): void {
  const body = JSON.stringify({
    version,
    releaseDate: '2026-01-01',
    artifacts: { [`${process.platform}-${process.arch}`]: { url: artifactUrl, sha256: 'abc123', ...(minSystemVersion && { minSystemVersion }) } },
  });
  httpsGetSpy.mockImplementation((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, resume: vi.fn() });
    cb(res);
    process.nextTick(() => { res.emit('data', Buffer.from(body)); res.emit('end'); });
    return new EventEmitter();
  });
}

/** One launch that restores the pending update, then checks against the served manifest. */
async function restoreThenCheck() {
  const service = await launch();
  await service.startPeriodicChecks();
  expect(service.getStatus().state).toBe('ready');
  return service.checkForUpdates(true);
}

describe('a pending update that was pulled or needs a newer OS (#5240)', () => {
  const originalSystemVersion = process.getSystemVersion;

  beforeEach(() => {
    files.clear();
    unlinkErrors.clear();
    writeErrors.clear();
    files.set(PENDING, JSON.stringify(oldPending));
    process.getSystemVersion = () => '12.7.4';
  });
  afterEach(() => { process.getSystemVersion = originalSystemVersion; });

  describe.each([
    ['pulled', () => serveManifest('0.0.0')],
    ['os_too_old', () => serveManifest(VERSION, '13.0')],
  ])('%s', (reason, serve) => {
    beforeEach(serve);

    it.each(['EPERM', 'EBUSY'])('is not restored next launch when unlink fails with %s', async (code) => {
      unlinkErrors.set(PENDING, code);
      expect((await restoreThenCheck()).state).toBe('idle');
      expect(files.has(PENDING)).toBe(true);

      expect((await restart()).state).toBe('idle');
      // Still refused while the file stays stuck.
      expect((await restart()).state).toBe('idle');
      expect(JSON.parse(files.get(TOMBSTONE)!)).toEqual({ version: VERSION, reason });

      unlinkErrors.clear();
      expect((await restart()).state).toBe('idle');
      expect([...files.keys()]).toEqual([]);
    });

    it.each(['ENOENT', 'ENOTDIR'])('leaves no tombstone when unlink reports %s', async (code) => {
      unlinkErrors.set(PENDING, code);
      expect((await restoreThenCheck()).state).toBe('idle');
      expect(files.has(TOMBSTONE)).toBe(false);
    });

    it('leaves no tombstone when the pending file is removed', async () => {
      expect((await restoreThenCheck()).state).toBe('idle');
      expect([...files.keys()]).toEqual([]);
    });

    it('still finishes the check when the tombstone cannot be written either', async () => {
      unlinkErrors.set(PENDING, 'EPERM');
      writeErrors.set(TOMBSTONE, 'EPERM');
      expect((await restoreThenCheck()).state).toBe('idle');
    });
  });

  it('restores an old-format pending file that nothing marks bad', async () => {
    expect(await restart()).toMatchObject({ state: 'ready', availableVersion: VERSION, downloadPath, artifactUrl });
  });

  it.each([
    ['another version', JSON.stringify({ version: '98.0.0', reason: 'pulled' })],
    ['unreadable', '{'],
  ])('restores when the tombstone is %s', async (_label, tombstone) => {
    files.set(TOMBSTONE, tombstone);
    expect((await restart()).state).toBe('ready');
  });

  it('forgets the tombstone once the update is written again', async () => {
    files.set(TOMBSTONE, JSON.stringify({ version: VERSION, reason: 'pulled' }));
    const service = await launch();
    await service.writePendingUpdateInfo(oldPending);
    expect(files.has(TOMBSTONE)).toBe(false);
    expect((await restart()).state).toBe('ready');
  });

  it('keeps the tombstone when writing the update again fails', async () => {
    files.set(TOMBSTONE, JSON.stringify({ version: VERSION, reason: 'pulled' }));
    writeErrors.set(PENDING, 'EPERM');
    const service = await launch();
    await service.writePendingUpdateInfo(oldPending);
    expect((await restart()).state).toBe('idle');
  });

  it('reports whether the pending file is gone', async () => {
    const service = await launch();
    unlinkErrors.set(PENDING, 'EPERM');
    await expect(service.clearPendingUpdateInfo()).resolves.toBe(false);
    unlinkErrors.clear();
    await expect(service.clearPendingUpdateInfo()).resolves.toBe(true);
    await expect(service.clearPendingUpdateInfo()).resolves.toBe(true);
  });
});
