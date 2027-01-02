import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { IncomingMessage } from 'http';
import * as https from 'https';
import { execFile, execFileSync, spawn } from 'child_process';
import { app } from 'electron';
import { isNewerVersion, parseVersion, verifySHA256, appendTelemetryParams, isTransientError, withRetry, shellEscape, buildMacUpdateScript, buildMacQuitUpdateScript, getSquirrelReleasesUrl, getSquirrelUpdateExePath, applyUpdate, applyUpdateOnQuit, applyLinuxUpdate, applyMacUpdate, applyPlatformUpdate, applyWindowsUpdate, platformUpdateHandlers, writePendingUpdateInfo, readPendingUpdateInfo, readApplyAttempt, platformKey, linuxInstallerTools, preflightUpdate, _setStatusForTesting, getStatus, onStatusChanged, checkForUpdates, _rememberVerifiedInstallerForTesting, getUpdateInstallNotice, getReadyUpdateProblem, getReadyUpdateIdentity } from './auto-update-service';
import * as telemetry from '../telemetry/facade';
import { resetAllSettingsStoresForTests } from './settings-store';
import { readPreviewChannelForEligibility, DEFAULT_UPDATE_SETTINGS, getSettings, saveSettings } from './update-settings';
import { saveUpdatePreferences } from './update-settings-control';
import * as fsUtils from './fs-utils';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';

vi.mock('child_process', () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(() => new EventEmitter()),
}));
vi.mock('https', () => ({ get: vi.fn() }));

function successfulInstallerChild(): ReturnType<typeof spawn> {
  const child = new EventEmitter();
  queueMicrotask(() => { child.emit('spawn'); child.emit('close', 0, null); });
  return child as ReturnType<typeof spawn>;
}

/** Answers unzip and Update.exe --update: `run` may throw to fail the tool. */
function mockUpdateTool(run: (file: string, args: string[]) => void = () => {}): void {
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], _options: unknown, done: (error: Error | null, stdout: string, stderr: string) => void) => {
    let failure: Error | null = null;
    try { run(file, args); } catch (error) { failure = error instanceof Error ? error : new Error(String(error)); }
    queueMicrotask(() => done(failure, '', ''));
    return new EventEmitter();
  }) as unknown as typeof execFile);
}

/** unzip -o -q <zip> -d <dir> */
function unzipApp(_file: string, args: string[]): void {
  fs.mkdirSync(path.join(args[args.length - 1], 'Clubhouse.app'), { recursive: true });
}

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

const testUserDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-auto-update-'));

describe('auto-update-service', () => {
  beforeEach(() => {
    fs.mkdirSync(testUserDataPath, { recursive: true });
    _setStatusForTesting(getStatus());
    vi.spyOn(linuxInstallerTools, 'executable').mockImplementation(async (name) => `/usr/bin/${name}`);
    vi.mocked(spawn).mockImplementation(successfulInstallerChild);
    mockUpdateTool();
    const getPath = app.getPath;
    vi.spyOn(app, 'getPath').mockImplementation((name) =>
      name === 'userData' || name === 'temp' ? testUserDataPath : getPath(name),
    );
  });

  afterEach(() => {
    fs.rmSync(testUserDataPath, { recursive: true, force: true });
  });

  it.each([false, true])('stamps a concurrent check using committed Preview preferences (opt-in succeeds: %s)', async (saveSucceeds) => {
    resetAllSettingsStoresForTests();
    _setStatusForTesting({ ...getStatus(), state: 'idle' });
    const file = path.join(testUserDataPath, 'update-settings.json');
    await saveSettings(DEFAULT_UPDATE_SETTINGS);

    let finishManifest!: () => Promise<void>;
    vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
      finishManifest = () => {
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        const delivered = new Promise<void>((resolve) => response.once('end', resolve));
        callback?.(response as unknown as IncomingMessage);
        response.end(JSON.stringify({ version: app.getVersion(), artifacts: {} }));
        return delivered;
      };
      return new EventEmitter() as ReturnType<typeof https.get>;
    });

    const checking = checkForUpdates(true);
    await vi.waitFor(() => expect(finishManifest).toBeTypeOf('function'));

    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const rename = fs.promises.rename.bind(fs.promises);
    const replacement = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (source, target) => {
      await writeGate;
      if (!saveSucceeds) throw new Error('could not replace update settings');
      await rename(source, target);
    });
    const saving = saveUpdatePreferences({ previewChannel: true });
    const result = saveSucceeds
      ? expect(saving).resolves.toBeUndefined()
      : expect(saving).rejects.toThrow('could not replace update settings');

    try {
      await vi.waitFor(() => expect(replacement).toHaveBeenCalledWith(expect.anything(), file));
      expect.soft(getSettings().previewChannel).toBe(false);
      expect.soft(readPreviewChannelForEligibility()).toBe(false);
      await finishManifest();
      await flushMicrotasks();
    } finally {
      releaseWrite();
    }
    await result;
    await checking;

    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(persisted).toMatchObject({ previewChannel: saveSucceeds, lastCheck: expect.any(String), lastCheckError: null });
    expect(readPreviewChannelForEligibility()).toBe(saveSucceeds);
    resetAllSettingsStoresForTests();
  });

  describe('Linux installer recovery fixtures', () => {
    const context = () => {
      const downloadPath = path.join(testUserDataPath, 'approved.deb');
      fs.writeFileSync(downloadPath, 'fixture only');
      return { downloadPath, version: '2.0.0', artifactUrl: null, sha256: crypto.createHash('sha256').update('fixture only').digest('hex') };
    };
    it('uses a verified private copy while the child awaits authorization', async () => {
      const child = new EventEmitter();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const update = context();
      const pending = applyLinuxUpdate(update, { relaunch: false });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      const staged = vi.mocked(spawn).mock.calls[0][1]!.at(-1)!;
      expect(staged).not.toBe(update.downloadPath);
      fs.writeFileSync(update.downloadPath, 'a different artifact');
      expect(fs.readFileSync(staged, 'utf8')).toBe('fixture only');
      child.emit('close', 0, null);
      await pending;
      expect(fs.existsSync(staged)).toBe(false);
    });
    it('rejects altered bytes before starting an authorized installer', async () => {
      const update = context();
      fs.writeFileSync(update.downloadPath, 'replacement');
      await expect(applyLinuxUpdate(update, { relaunch: false })).rejects.toMatchObject({ category: 'missing' });
      expect(spawn).not.toHaveBeenCalled();
    });
    it('waits for a manifest fetch already in flight and rechecks approval before spawn', async () => {
      const update = context();
      const ready = { ...getStatus(), state: 'ready' as const, availableVersion: update.version, artifactUrl: update.artifactUrl, downloadPath: update.downloadPath };
      _setStatusForTesting(ready);
      let finishManifest!: () => void;
      vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
        finishManifest = () => {
          const response = Object.assign(new PassThrough(), { statusCode: 200 });
          callback?.(response as IncomingMessage);
          response.end(JSON.stringify({ version: app.getVersion(), artifacts: {} }));
        };
        return new EventEmitter() as ReturnType<typeof https.get>;
      });
      const check = checkForUpdates(false);
      await vi.waitFor(() => expect(finishManifest).toBeTypeOf('function'));
      const beforeInstall = vi.fn(() => { if (getStatus().availableVersion !== update.version) throw new Error('approved artifact changed'); });
      const installing = applyLinuxUpdate(update, { relaunch: false, beforeInstall });
      const rejected = expect(installing).rejects.toThrow('approved artifact changed');
      await flushMicrotasks();
      expect(spawn).not.toHaveBeenCalled();
      finishManifest();
      await check;
      await rejected;
      expect(beforeInstall).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
    });
    it('keeps the reviewed identity through a failed in-flight refresh before installation', async () => {
      const update = context();
      _setStatusForTesting({ ...getStatus(), state: 'ready', availableVersion: update.version, artifactUrl: update.artifactUrl, downloadPath: update.downloadPath });
      _rememberVerifiedInstallerForTesting(update.version, update.artifactUrl, update.downloadPath, update.sha256);
      const identity = getReadyUpdateIdentity();
      let failManifest!: () => void;
      vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
        failManifest = () => {
          const response = Object.assign(new PassThrough(), { statusCode: 500 });
          callback?.(response as IncomingMessage);
          response.end();
        };
        return new EventEmitter() as ReturnType<typeof https.get>;
      });
      const check = checkForUpdates(false);
      await vi.waitFor(() => expect(failManifest).toBeTypeOf('function'));
      const child = new EventEmitter();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const beforeInstall = () => { if (identity !== getReadyUpdateIdentity()) throw new Error('identity changed'); };
      const installing = applyLinuxUpdate(update, { relaunch: false, beforeInstall });
      expect(spawn).not.toHaveBeenCalled();
      failManifest();
      await check;
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      expect(getStatus().state).toBe('ready');
      expect(getReadyUpdateIdentity()).toBe(identity);
      child.emit('close', 0, null);
      await installing;
    });
    it('limits installed notices to matching ready identity and restarts without the removed original', async () => {
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const update = context();
      _setStatusForTesting({ ...getStatus(), state: 'ready', availableVersion: update.version, artifactUrl: update.artifactUrl, downloadPath: update.downloadPath });
      await applyLinuxUpdate(update, { relaunch: false });
      fs.unlinkSync(update.downloadPath);
      expect(getReadyUpdateProblem()).toBeNull();
      await expect(preflightUpdate()).resolves.toBeUndefined();
      expect(getUpdateInstallNotice()).toContain('package was installed');
      await expect(applyLinuxUpdate(update, { relaunch: true, beforeExit: async () => { throw new Error('still busy'); } })).rejects.toThrow('still busy');
      expect(spawn).toHaveBeenCalledOnce();
      // The public status can change independently; fixture setter normally also resets phase state.
      vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        queueMicrotask(() => { callback?.(response as IncomingMessage); response.end(JSON.stringify({ version: app.getVersion(), artifacts: {} })); });
        return new EventEmitter() as ReturnType<typeof https.get>;
      });
      await checkForUpdates(false);
      expect(getUpdateInstallNotice()).not.toContain('package was installed');
      platformSpy.mockRestore();
    });
    it('preflights prerequisites without running an installer or an OS prompt', async () => {
      const update = context();
      vi.mocked(linuxInstallerTools.executable).mockRejectedValueOnce(new Error('missing tool'));
      await expect(preflightUpdate({ state: 'ready', availableVersion: update.version, downloadPath: update.downloadPath } as never, 'linux')).rejects.toThrow('missing tool');
      expect(spawn).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
    });
    it.each([126, 127])('keeps the event loop and agents responsive while pending; refusal %s never enters shutdown', async (code) => {
      const child = new EventEmitter();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const beforeExit = vi.fn(async () => {});
      const pending = applyLinuxUpdate(context(), { relaunch: true, beforeExit });
      const rejected = expect(pending).rejects.toMatchObject({ category: 'elevation' });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      await flushMicrotasks();
      await checkForUpdates(true);
      expect(https.get).not.toHaveBeenCalled();
      expect(beforeExit).not.toHaveBeenCalled();
      child.emit('close', code, null);
      await rejected;
      expect(beforeExit).not.toHaveBeenCalled();
    });
    it('does not reinstall when shutdown failed after a successful package install', async () => {
      const update = context();
      const beforeExit = vi.fn(async () => { throw new Error('activity changed'); });
      await expect(applyLinuxUpdate(update, { relaunch: true, beforeExit })).rejects.toThrow('activity changed');
      await expect(applyLinuxUpdate(update, { relaunch: true, beforeExit })).rejects.toThrow('activity changed');
      expect(spawn).toHaveBeenCalledOnce();
      expect(beforeExit).toHaveBeenCalledTimes(2);
    });
    it('distinguishes failure to spawn from an indeterminate running installer', async () => {
      const child = new EventEmitter();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const update = context();
      const pending = applyLinuxUpdate(update, { relaunch: false });
      const rejected = expect(pending).rejects.toMatchObject({ category: 'install' });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      child.emit('error', new Error('ENOENT'));
      child.emit('close', -2, null);
      await rejected;
      await expect(applyLinuxUpdate(update, { relaunch: false })).resolves.toBe(true);
      expect(spawn).toHaveBeenCalledTimes(2);
    });
    it('reports a signal as indeterminate and refuses to automatically rerun package scripts', async () => {
      const child = new EventEmitter();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const update = context();
      const pending = applyLinuxUpdate(update, { relaunch: false });
      const rejected = expect(pending).rejects.toMatchObject({ category: 'install_unknown' });
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      child.emit('close', null, 'SIGTERM');
      await rejected;
      await expect(applyLinuxUpdate(update, { relaunch: false })).rejects.toMatchObject({ category: 'install_unknown' });
      expect(spawn).toHaveBeenCalledOnce();
    });
  });

  describe('platform update dispatch', () => {
    it('routes apply and apply-on-quit through the same platform implementation', async () => {
      const readyStatus = {
        state: 'ready' as const,
        availableVersion: '1.0.0',
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 100,
        downloadPath: '/tmp/Clubhouse.deb',
        error: null,
        artifactUrl: null,
        applyAttempted: false,
      };
      const handler = process.platform === 'darwin'
        ? vi.spyOn(platformUpdateHandlers, 'applyMacUpdate').mockResolvedValue(true)
        : process.platform === 'win32'
          ? vi.spyOn(platformUpdateHandlers, 'applyWindowsUpdate').mockResolvedValue(true)
          : vi.spyOn(platformUpdateHandlers, 'applyLinuxUpdate').mockResolvedValue(true);

      await applyUpdate(readyStatus);
      await applyUpdateOnQuit(readyStatus);

      expect(handler).toHaveBeenNthCalledWith(1, expect.objectContaining({
        downloadPath: readyStatus.downloadPath,
        version: readyStatus.availableVersion,
      }), { relaunch: true, beforeExit: expect.any(Function), onCommit: expect.any(Function) });
      expect(handler).toHaveBeenNthCalledWith(2, expect.objectContaining({
        downloadPath: readyStatus.downloadPath,
        version: readyStatus.availableVersion,
      }), { relaunch: false });
      handler.mockRestore();
    });

    it('uses asynchronous argument arrays for Linux package installation', async () => {
      const downloadPath = path.join(testUserDataPath, 'Clubhouse update.deb');
      fs.writeFileSync(downloadPath, '');
      try {
        await applyLinuxUpdate(
          { downloadPath, version: '1.0.0', artifactUrl: null, sha256: crypto.createHash('sha256').update('').digest('hex') },
          { relaunch: false },
        );
        expect(spawn).toHaveBeenCalledWith(
          '/usr/bin/pkexec',
          ['--disable-internal-agent', '/usr/bin/dpkg', '-i', expect.stringMatching(/clubhouse-install-.*approved\.deb$/)],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
      } finally {
        fs.unlinkSync(downloadPath);
      }
    });

    it('installs RPM packages with the RPM updater instead of the dpkg path', async () => {
      const downloadPath = path.join(testUserDataPath, 'Clubhouse update.rpm');
      fs.writeFileSync(downloadPath, '');
      try {
        await applyLinuxUpdate(
          { downloadPath, version: '1.0.0', artifactUrl: null, sha256: crypto.createHash('sha256').update('').digest('hex') },
          { relaunch: false },
        );
        expect(spawn).toHaveBeenCalledWith(
          '/usr/bin/pkexec',
          ['--disable-internal-agent', '/usr/bin/rpm', '-Uvh', expect.stringMatching(/clubhouse-install-.*approved\.rpm$/)],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
      } finally {
        fs.unlinkSync(downloadPath);
      }
    });

    it('uses the RPM-specific manifest key when the installed package manager is RPM', () => {
      vi.mocked(execFileSync).mockImplementation(((command: string, args: string[] | string) => {
        if ((command === 'rpm' || command === 'dpkg-query') && Array.isArray(args) && args[0] === '-q') {
          return 'clubhouse-1.0.0';
        }
        if (command === 'dpkg-query' && Array.isArray(args) && args[2] === 'Clubhouse') {
          throw new Error('not installed');
        }
        throw new Error('not installed');
      }) as typeof execFileSync);

      const expected = process.platform === 'linux' ? `${process.platform}-${process.arch}-rpm` : `${process.platform}-${process.arch}`;
      expect(platformKey()).toBe(expected);
      vi.mocked(execFileSync).mockReset();
    });

    it('preserves the Darwin fallback when no update is applicable', async () => {
      const handler = vi.spyOn(platformUpdateHandlers, 'applyMacUpdate').mockResolvedValue(false);

      await expect(applyPlatformUpdate(
        { downloadPath: null, version: '1.0.0', artifactUrl: null },
        { relaunch: true },
        'darwin',
      )).resolves.toBe(false);

      expect(handler).toHaveBeenCalledWith(
        { downloadPath: null, version: '1.0.0', artifactUrl: null },
        { relaunch: true },
      );
      handler.mockRestore();
    });

    it('keeps the pending marker when the updater fails to spawn', async () => {
      const readyStatus = {
        state: 'ready' as const,
        availableVersion: '1.0.0',
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 100,
        downloadPath: '/tmp/Clubhouse.deb',
        error: null,
        artifactUrl: null,
        applyAttempted: false,
      };
      const handler = process.platform === 'darwin'
        ? vi.spyOn(platformUpdateHandlers, 'applyMacUpdate').mockRejectedValue(new Error('spawn failed'))
        : process.platform === 'win32'
          ? vi.spyOn(platformUpdateHandlers, 'applyWindowsUpdate').mockRejectedValue(new Error('spawn failed'))
          : vi.spyOn(platformUpdateHandlers, 'applyLinuxUpdate').mockRejectedValue(new Error('spawn failed'));

      await writePendingUpdateInfo({
        version: readyStatus.availableVersion,
        downloadPath: readyStatus.downloadPath,
        releaseNotes: null,
        releaseMessage: null,
      });
      await applyUpdateOnQuit(readyStatus);

      expect(await readPendingUpdateInfo()).toEqual(expect.objectContaining({
        version: readyStatus.availableVersion,
      }));
      expect(await readApplyAttempt()).toBeNull();
      handler.mockRestore();
    });

    it('keeps the pending marker when the Windows updater process emits a spawn error', async () => {
      if (process.platform !== 'win32') return;

      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      const child = new EventEmitter();
      (child as EventEmitter & { unref: () => void }).unref = vi.fn();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const readyStatus = {
        state: 'ready' as const,
        availableVersion: '1.0.0',
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 100,
        downloadPath: null,
        error: null,
        artifactUrl: null,
        applyAttempted: false,
      };

      await writePendingUpdateInfo({
        version: readyStatus.availableVersion,
        downloadPath: 'C:\\Clubhouse update.nupkg',
        releaseNotes: null,
        releaseMessage: null,
      });
      const apply = applyUpdateOnQuit(readyStatus);
      await Promise.resolve();
      await Promise.resolve();
      child.emit('error', new Error('spawn failed'));
      await apply;

      expect(await readPendingUpdateInfo()).toEqual(expect.objectContaining({
        version: readyStatus.availableVersion,
      }));
      expect(await readApplyAttempt()).toBeNull();
      pathExists.mockRestore();
    });

    it('clears the marker and records one attempt after the updater starts', async () => {
      const readyStatus = {
        state: 'ready' as const,
        availableVersion: '1.0.0',
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 100,
        downloadPath: '/tmp/Clubhouse.deb',
        error: null,
        artifactUrl: null,
        applyAttempted: false,
      };
      const handler = process.platform === 'darwin'
        ? vi.spyOn(platformUpdateHandlers, 'applyMacUpdate').mockResolvedValue(true)
        : process.platform === 'win32'
          ? vi.spyOn(platformUpdateHandlers, 'applyWindowsUpdate').mockResolvedValue(true)
          : vi.spyOn(platformUpdateHandlers, 'applyLinuxUpdate').mockResolvedValue(true);

      await writePendingUpdateInfo({
        version: readyStatus.availableVersion,
        downloadPath: readyStatus.downloadPath,
        releaseNotes: null,
        releaseMessage: null,
      });
      await applyUpdateOnQuit(readyStatus);

      expect(await readPendingUpdateInfo()).toBeNull();
      expect(await readApplyAttempt()).toEqual(expect.objectContaining({
        version: readyStatus.availableVersion,
        artifactUrl: readyStatus.artifactUrl,
      }));
      expect(handler).toHaveBeenCalledOnce();
      handler.mockRestore();
    });

    it('rejects when the Windows updater fails to spawn', async () => {
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      const child = new EventEmitter();
      (child as EventEmitter & { unref: () => void }).unref = vi.fn();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const update = applyWindowsUpdate(
        { downloadPath: null, version: '1.0.0', artifactUrl: null },
        { relaunch: false },
      );

      await Promise.resolve();
      child.emit('error', new Error('spawn failed'));

      await expect(update).rejects.toThrow('spawn failed');
      pathExists.mockRestore();
    });

    it('rejects when the macOS updater script fails to spawn', async () => {
      const tempDir = fs.mkdtempSync(path.join(testUserDataPath, 'spawn-'));
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      const getPath = vi.spyOn(app, 'getPath').mockImplementation((name: string) =>
        name === 'exe' ? '/Applications/Clubhouse.app/Contents/MacOS/Clubhouse' : tempDir,
      );
      const child = new EventEmitter();
      (child as EventEmitter & { unref: () => void }).unref = vi.fn();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);

      try {
        const update = applyMacUpdate(
          { downloadPath: '/tmp/Clubhouse.zip', version: '1.0.0', artifactUrl: null },
          { relaunch: false },
        );
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledWith(
          'bash',
          [path.join(tempDir, 'clubhouse-update.sh')],
          { detached: true, stdio: 'ignore' },
        ));
        child.emit('error', new Error('spawn failed'));

        await expect(update).rejects.toThrow('spawn failed');
      } finally {
        pathExists.mockRestore();
        getPath.mockRestore();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('resolves after the Windows updater spawns successfully', async () => {
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      const child = new EventEmitter();
      (child as EventEmitter & { unref: () => void }).unref = vi.fn();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const update = applyWindowsUpdate(
        { downloadPath: null, version: '1.0.0', artifactUrl: null },
        { relaunch: false },
      );

      await Promise.resolve();
      child.emit('spawn');

      await expect(update).resolves.toBe(true);
      pathExists.mockRestore();
    });

  });

  // #1920: the relaunch handlers call app.exit() themselves, so the apply
  // attempt marker has to be written before that, not after they return.
  describe('apply attempt marker on relaunch', () => {
    const attemptPath = path.join(testUserDataPath, 'update-apply-attempt.json');
    const pendingPath = path.join(testUserDataPath, 'pending-update-info.json');
    const mockApp = app as unknown as { exit?: unknown; relaunch?: unknown };
    let exitSnapshots: Array<{ attemptWritten: boolean; pendingCleared: boolean }>;

    const readyStatus = {
      state: 'ready' as const,
      availableVersion: '2.0.0',
      releaseNotes: null,
      releaseMessage: null,
      downloadProgress: 100,
      downloadPath: '/tmp/Clubhouse.zip',
      error: null,
      artifactUrl: 'https://example.com/Clubhouse-2.0.0.zip',
      applyAttempted: false,
    };

    function spawnedChild() {
      const child = new EventEmitter();
      (child as EventEmitter & { unref: () => void }).unref = vi.fn();
      queueMicrotask(() => child.emit('spawn'));
      return child as ReturnType<typeof spawn>;
    }

    beforeEach(() => {
      exitSnapshots = [];
      mockApp.exit = vi.fn(() => {
        exitSnapshots.push({
          attemptWritten: fs.existsSync(attemptPath),
          pendingCleared: !fs.existsSync(pendingPath),
        });
      });
      mockApp.relaunch = vi.fn();
    });

    afterEach(() => {
      delete mockApp.exit;
      delete mockApp.relaunch;
      vi.mocked(spawn).mockReset();
      vi.mocked(spawn).mockImplementation(successfulInstallerChild);
      vi.mocked(execFileSync).mockReset();
    });

    it.each([
      ['darwin', 'applyMacUpdate'],
      ['win32', 'applyWindowsUpdate'],
      ['linux', 'applyLinuxUpdate'],
    ] as const)('applyUpdate on %s writes the attempt and clears pending info before the handler exits', async (platform, name) => {
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      // Simulate a handler that exits the process: it runs beforeExit, calls
      // app.exit, and never returns to applyUpdate.
      const handler = vi.spyOn(platformUpdateHandlers, name).mockImplementation(async (_ctx, options) => {
        await options.beforeExit?.();
        (app as unknown as { exit: (code: number) => void }).exit(0);
        return new Promise<boolean>(() => {});
      });
      await writePendingUpdateInfo({
        version: readyStatus.availableVersion,
        downloadPath: readyStatus.downloadPath,
        releaseNotes: null,
        releaseMessage: null,
      });

      try {
        void applyUpdate(readyStatus);
        await vi.waitFor(() => expect(mockApp.exit).toHaveBeenCalledWith(0));

        expect(exitSnapshots).toEqual([{ attemptWritten: true, pendingCleared: true }]);
        expect(await readApplyAttempt()).toEqual(expect.objectContaining({
          version: readyStatus.availableVersion,
          artifactUrl: readyStatus.artifactUrl,
        }));
      } finally {
        handler.mockRestore();
        platformSpy.mockRestore();
      }
    });

    it('records the attempt once when a handler runs beforeExit and then returns', async () => {
      const name = process.platform === 'darwin'
        ? 'applyMacUpdate'
        : process.platform === 'win32' ? 'applyWindowsUpdate' : 'applyLinuxUpdate';
      let writtenByBeforeExit = false;
      const handler = vi.spyOn(platformUpdateHandlers, name).mockImplementation(async (_ctx, options) => {
        await options.beforeExit?.();
        writtenByBeforeExit = fs.existsSync(attemptPath);
        // Remove it so a second (duplicate) write after return would show up.
        fs.unlinkSync(attemptPath);
        return true;
      });

      try {
        await applyUpdate(readyStatus);
        expect(writtenByBeforeExit).toBe(true);
        expect(fs.existsSync(attemptPath)).toBe(false);
      } finally {
        handler.mockRestore();
      }
    });

    it('never relaunches without applying an installer for a remotely approved update', async () => {
      const name = process.platform === 'darwin'
        ? 'applyMacUpdate' : process.platform === 'win32' ? 'applyWindowsUpdate' : 'applyLinuxUpdate';
      const handler = vi.spyOn(platformUpdateHandlers, name).mockResolvedValue(false);
      await expect(applyUpdate(readyStatus, { requireApplied: true })).rejects.toThrow('installer is missing or out of date');
      expect(mockApp.relaunch).not.toHaveBeenCalled();
      expect(mockApp.exit).not.toHaveBeenCalled();
      handler.mockRestore();
    });

    it('wraps remote installer failures in a fixed category while retaining the local cause', async () => {
      const name = process.platform === 'darwin'
        ? 'applyMacUpdate' : process.platform === 'win32' ? 'applyWindowsUpdate' : 'applyLinuxUpdate';
      const cause = new Error('/Users/private-update-user/update.zip https://updates.example.invalid/private-updater-token');
      const handler = vi.spyOn(platformUpdateHandlers, name).mockRejectedValue(cause);
      try {
        await expect(applyUpdate(readyStatus, { requireApplied: true })).rejects.toMatchObject({
          message: 'The installer could not be applied. Update Clubhouse from the desktop.',
          category: 'install', cause,
        });
        expect(mockApp.relaunch).not.toHaveBeenCalled();
        expect(mockApp.exit).not.toHaveBeenCalled();
      } finally {
        handler.mockRestore();
      }
    });

    it('preserves the installed phase and retry artifact if post-install shutdown fails', async () => {
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const downloadPath = path.join(testUserDataPath, 'restart-pending.deb');
      fs.writeFileSync(downloadPath, 'fixture');
      const ready = { ...readyStatus, downloadPath };
      _setStatusForTesting(ready);
      _rememberVerifiedInstallerForTesting(ready.availableVersion!, ready.artifactUrl, downloadPath, crypto.createHash('sha256').update('fixture').digest('hex'));
      const beforeRestart = vi.fn(async () => { throw new Error('a new agent is working'); });
      try {
        await expect(applyUpdate(ready, { requireApplied: true, beforeRestart })).rejects.toMatchObject({ category: 'restart_installed' });
        expect(getStatus()).toMatchObject({ state: 'ready', downloadPath, availableVersion: ready.availableVersion, errorCategory: 'restart_installed' });
        expect(fs.existsSync(attemptPath)).toBe(false);
        expect(mockApp.relaunch).not.toHaveBeenCalled();
        await expect(applyUpdate(getStatus(), { requireApplied: true, beforeRestart })).rejects.toMatchObject({ category: 'restart_installed' });
        expect(spawn).toHaveBeenCalledOnce();
      } finally { platformSpy.mockRestore(); }
    });

    it.each([false, true])('reports Linux installer failure without changing desktop fallback behavior (requireApplied: %s)', async (requireApplied) => {
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const handler = vi.spyOn(platformUpdateHandlers, 'applyLinuxUpdate').mockRejectedValue(new Error('Elevation cancelled'));
      try {
        const applying = applyUpdate(readyStatus, { requireApplied });
        if (requireApplied) await expect(applying).rejects.toThrow('installer could not be applied');
        else await expect(applying).resolves.toBeUndefined();
        expect(mockApp.relaunch).not.toHaveBeenCalled();
        expect(mockApp.exit).not.toHaveBeenCalled();
      } finally {
        handler.mockRestore();
        platformSpy.mockRestore();
      }
    });

    it.each(['mac', 'windows', 'deb', 'rpm', 'fallback'].flatMap((route) => [
      { route, profile: undefined },
      { route, profile: '/tmp/test-profile' },
    ]))(
      '$route respects the relaunch environment (profile: $profile) and awaits the bounded exit flush', async ({ route, profile }) => {
        vi.stubEnv('CLUBHOUSE_DISABLE_AUTO_UPDATE', '1');
        vi.stubEnv('CLUBHOUSE_USER_DATA', profile);
        mockApp.relaunch = vi.fn(() => process.env.CLUBHOUSE_DISABLE_AUTO_UPDATE);
        let release!: () => void;
        const flush = vi.spyOn(telemetry, 'flushBeforeExit').mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
        const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
        const getPath = vi.spyOn(app, 'getPath').mockImplementation((name: string) =>
          name === 'exe' ? '/Applications/Clubhouse.app/Contents/MacOS/Clubhouse' : testUserDataPath,
        );
        mockUpdateTool((file, args) => { if (file === 'unzip') unzipApp(file, args); });
        vi.mocked(spawn).mockImplementation(spawnedChild);
        const handler = route === 'fallback'
          ? vi.spyOn(platformUpdateHandlers, process.platform === 'darwin' ? 'applyMacUpdate' : process.platform === 'win32' ? 'applyWindowsUpdate' : 'applyLinuxUpdate').mockResolvedValue(false)
          : undefined;
        const context = { downloadPath: path.join(testUserDataPath, `update.${route}`), version: '2.0.0', artifactUrl: null, sha256: crypto.createHash('sha256').update('fixture').digest('hex') };
        if (route === 'deb' || route === 'rpm') {
          fs.writeFileSync(context.downloadPath, 'fixture');
          vi.mocked(spawn).mockImplementation(successfulInstallerChild);
        }
        try {
          const pending = route === 'mac' ? applyMacUpdate(context, { relaunch: true })
            : route === 'windows' ? applyWindowsUpdate(context, { relaunch: true })
            : route === 'fallback' ? applyUpdate(readyStatus)
            : applyLinuxUpdate(context, { relaunch: true });
          await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
          expect(mockApp.exit).not.toHaveBeenCalled();
          release();
          await pending;
          expect(mockApp.exit).toHaveBeenCalledWith(0);
          const expected = profile ? '1' : undefined;
          if (route === 'mac' || route === 'windows') {
            const env = vi.mocked(spawn).mock.calls[0][2]!.env!;
            expect(env.CLUBHOUSE_DISABLE_AUTO_UPDATE).toBe(expected);
            expect(env.CLUBHOUSE_USER_DATA).toBe(profile);
          } else {
            expect(mockApp.relaunch).toHaveReturnedWith(expected);
          }
          expect(process.env.CLUBHOUSE_DISABLE_AUTO_UPDATE).toBe('1');
        } finally {
          vi.unstubAllEnvs();
          flush.mockRestore();
          pathExists.mockRestore();
          getPath.mockRestore();
          handler?.mockRestore();
        }
      },
    );

    it('applyMacUpdate runs beforeExit before flushing and exiting on relaunch', async () => {
      const tempDir = fs.mkdtempSync(path.join(testUserDataPath, 'before-exit-'));
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      const getPath = vi.spyOn(app, 'getPath').mockImplementation((name: string) =>
        name === 'exe' ? '/Applications/Clubhouse.app/Contents/MacOS/Clubhouse' : tempDir,
      );
      mockUpdateTool(unzipApp);
      vi.mocked(spawn).mockImplementation(spawnedChild);
      const order: string[] = [];
      mockApp.exit = vi.fn(() => order.push('exit'));

      try {
        await applyMacUpdate(
          { downloadPath: '/tmp/Clubhouse.zip', version: '2.0.0', artifactUrl: null },
          { relaunch: true, beforeExit: async () => { order.push('beforeExit'); } },
        );
        expect(order).toEqual(['beforeExit', 'exit']);
      } finally {
        pathExists.mockRestore();
        getPath.mockRestore();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('applyMacUpdate does not run beforeExit when the updater fails to spawn', async () => {
      const tempDir = fs.mkdtempSync(path.join(testUserDataPath, 'before-exit-fail-'));
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      const getPath = vi.spyOn(app, 'getPath').mockImplementation((name: string) =>
        name === 'exe' ? '/Applications/Clubhouse.app/Contents/MacOS/Clubhouse' : tempDir,
      );
      mockUpdateTool(unzipApp);
      vi.mocked(spawn).mockImplementation(() => {
        const child = new EventEmitter();
        (child as EventEmitter & { unref: () => void }).unref = vi.fn();
        queueMicrotask(() => child.emit('error', new Error('spawn failed')));
        return child as ReturnType<typeof spawn>;
      });
      const beforeExit = vi.fn(async () => {});

      try {
        await expect(applyMacUpdate(
          { downloadPath: '/tmp/Clubhouse.zip', version: '2.0.0', artifactUrl: null },
          { relaunch: true, beforeExit },
        )).rejects.toThrow('spawn failed');
        expect(beforeExit).not.toHaveBeenCalled();
        expect(mockApp.exit).not.toHaveBeenCalled();
      } finally {
        pathExists.mockRestore();
        getPath.mockRestore();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('applyWindowsUpdate runs beforeExit after the relaunch process spawns and before exiting', async () => {
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      vi.mocked(spawn).mockImplementation(spawnedChild);
      const order: string[] = [];
      mockApp.exit = vi.fn(() => order.push('exit'));

      try {
        await applyWindowsUpdate(
          { downloadPath: null, version: '2.0.0', artifactUrl: null },
          { relaunch: true, beforeExit: async () => { order.push('beforeExit'); } },
        );
        expect(spawn).toHaveBeenCalledWith(expect.any(String), ['--processStart', expect.any(String)], expect.any(Object));
        expect(order).toEqual(['beforeExit', 'exit']);
      } finally {
        pathExists.mockRestore();
      }
    });

    it('applyWindowsUpdate does not run beforeExit when Update.exe --update fails', async () => {
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      mockUpdateTool(() => { throw new Error('update failed'); });
      const beforeExit = vi.fn(async () => {});

      try {
        await expect(applyWindowsUpdate(
          { downloadPath: null, version: '2.0.0', artifactUrl: null },
          { relaunch: true, beforeExit },
        )).rejects.toThrow('update failed');
        expect(beforeExit).not.toHaveBeenCalled();
        expect(mockApp.exit).not.toHaveBeenCalled();
      } finally {
        pathExists.mockRestore();
      }
    });

    it.each([
      ['2.0.0', '2.0.0', true],
      ['2.0.0-beta.12', '2.0.0-beta12', true],
      ['2.0.0', '2.1.0', false],
    ])('rechecks the live Windows feed before installing approved %s (feed: %s)', async (approved, published, matches) => {
      const pathExists = vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      vi.mocked(spawn).mockImplementation(spawnedChild);
      const feed = `${'a'.repeat(40)} com.mason-allen.clubhouse-${published}-full.nupkg 1234\n`;
      vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        queueMicrotask(() => { callback?.(response as IncomingMessage); response.end(feed); });
        return new EventEmitter() as ReturnType<typeof https.get>;
      });
      try {
        const installing = applyWindowsUpdate(
          { downloadPath: null, version: approved, artifactUrl: null },
          { relaunch: true, requireApprovedVersion: true },
        );
        if (matches) {
          await expect(installing).resolves.toBe(true);
          expect(execFile).toHaveBeenCalledWith(expect.any(String), ['--update', expect.any(String)], expect.any(Object), expect.any(Function));
        } else {
          await expect(installing).rejects.toThrow('A newer update became available; request again');
          expect(execFile).not.toHaveBeenCalled();
          expect(spawn).not.toHaveBeenCalled();
          expect(mockApp.exit).not.toHaveBeenCalled();
        }
        expect(https.get).toHaveBeenCalledWith(expect.stringMatching(/\/RELEASES$/), expect.any(Object), expect.any(Function));
      } finally {
        pathExists.mockRestore();
      }
    });

    it.each(['deb', 'rpm'])('applyLinuxUpdate (.%s) runs beforeExit before relaunching', async (ext) => {
      const downloadPath = path.join(testUserDataPath, `Clubhouse before-exit.${ext}`);
      fs.writeFileSync(downloadPath, '');
      const order: string[] = [];
      mockApp.relaunch = vi.fn(() => order.push('relaunch'));
      mockApp.exit = vi.fn(() => order.push('exit'));

      try {
        await applyLinuxUpdate(
          { downloadPath, version: '2.0.0', artifactUrl: null, sha256: crypto.createHash('sha256').update('').digest('hex') },
          { relaunch: true, beforeExit: async () => { order.push('beforeExit'); } },
        );
        expect(order).toEqual(['beforeExit', 'relaunch', 'exit']);
      } finally {
        fs.unlinkSync(downloadPath);
      }
    });

    it('does not run beforeExit on apply-on-quit paths', async () => {
      const downloadPath = path.join(testUserDataPath, 'Clubhouse before-exit-quit.deb');
      fs.writeFileSync(downloadPath, '');
      const beforeExit = vi.fn(async () => {});

      try {
        await applyLinuxUpdate(
          { downloadPath, version: '2.0.0', artifactUrl: null, sha256: crypto.createHash('sha256').update('').digest('hex') },
          { relaunch: false, beforeExit },
        );
        expect(beforeExit).not.toHaveBeenCalled();
        expect(mockApp.exit).not.toHaveBeenCalled();
      } finally {
        fs.unlinkSync(downloadPath);
      }
    });
  });

  // #6127: agents stop only once everything that can fail without touching them has succeeded.
  describe('preparation before agents stop', () => {
    const mockApp = app as unknown as { exit?: unknown; relaunch?: unknown };
    let order: string[];
    const context = { downloadPath: '/tmp/Clubhouse.zip', version: '2.0.0', artifactUrl: null };
    const beforeRestart = vi.fn();
    const ready = () => ({
      ...getStatus(), state: 'ready' as const, availableVersion: '2.0.0', downloadProgress: 100, error: null,
      downloadPath: '/tmp/Clubhouse.zip', artifactUrl: 'https://example.com/Clubhouse-2.0.0.zip',
    });

    beforeEach(() => {
      order = [];
      beforeRestart.mockReset();
      beforeRestart.mockImplementation(async () => { order.push('beforeRestart'); });
      mockApp.exit = vi.fn(() => { order.push('exit'); });
      mockApp.relaunch = vi.fn();
      vi.spyOn(fsUtils, 'pathExists').mockResolvedValue(true);
      vi.spyOn(telemetry, 'flushBeforeExit').mockResolvedValue(undefined);
      vi.mocked(app.getPath).mockImplementation((name: string) =>
        name === 'exe' ? '/Applications/Clubhouse.app/Contents/MacOS/Clubhouse' : testUserDataPath);
      vi.mocked(spawn).mockImplementation((file, args) => {
        order.push(file === 'bash' ? 'spawn updater' : `spawn ${(args as string[])[0]}`);
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
        queueMicrotask(() => child.emit('spawn'));
        return child as unknown as ReturnType<typeof spawn>;
      });
      mockUpdateTool((file, args) => {
        order.push(file === 'unzip' ? 'unzip' : args[0]);
        if (file === 'unzip') unzipApp(file, args);
      });
    });

    afterEach(() => {
      delete mockApp.exit;
      delete mockApp.relaunch;
      vi.restoreAllMocks();
    });

    it.each([
      ['unzip fails', () => { throw new Error('bad archive'); }, 'bad archive'],
      ['the archive holds no app', () => {}, 'No .app found in update archive'],
    ])('macOS leaves agents alone when %s', async (_label, unzip, message) => {
      mockUpdateTool(unzip);
      await expect(applyMacUpdate(context, { relaunch: true, beforeRestart })).rejects.toThrow(message);
      expect(beforeRestart).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(mockApp.exit).not.toHaveBeenCalled();
    });

    it('Windows leaves agents alone when Update.exe --update fails', async () => {
      mockUpdateTool(() => { throw new Error('update failed'); });
      await expect(applyWindowsUpdate(context, { relaunch: true, beforeRestart })).rejects.toThrow('update failed');
      expect(beforeRestart).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(mockApp.exit).not.toHaveBeenCalled();
    });

    it('Windows leaves agents alone when the RELEASES feed cannot be read', async () => {
      vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
        const response = Object.assign(new PassThrough(), { statusCode: 500 });
        queueMicrotask(() => { callback?.(response as unknown as IncomingMessage); response.end(); });
        return new EventEmitter() as ReturnType<typeof https.get>;
      });
      await expect(applyWindowsUpdate(context, { relaunch: true, requireApprovedVersion: true, beforeRestart }))
        .rejects.toMatchObject({ category: 'feed' });
      expect(execFile).not.toHaveBeenCalled();
      expect(beforeRestart).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    it('macOS stops agents after unpacking and before the updater starts', async () => {
      await applyMacUpdate(context, {
        relaunch: true, beforeRestart,
        beforeInstall: () => { order.push('beforeInstall'); },
        onCommit: () => { order.push('onCommit'); },
        beforeExit: async () => { order.push('beforeExit'); },
      });
      expect(order).toEqual(['unzip', 'beforeInstall', 'beforeRestart', 'onCommit', 'spawn updater', 'beforeExit', 'exit']);
      expect(execFileSync).not.toHaveBeenCalledWith('unzip', expect.anything(), expect.anything());
    });

    it('Windows stops agents after Update.exe --update and before the new app starts', async () => {
      await applyWindowsUpdate(context, {
        relaunch: true, beforeRestart,
        beforeInstall: () => { order.push('beforeInstall'); },
        onCommit: () => { order.push('onCommit'); },
        beforeExit: async () => { order.push('beforeExit'); },
      });
      expect(order).toEqual(['beforeInstall', '--update', 'beforeRestart', 'onCommit', 'spawn --processStart', 'beforeExit', 'exit']);
    });

    it.each(['darwin', 'win32'] as const)('on %s the update stays ready until agents have stopped, then goes idle', async (platform) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      _setStatusForTesting(ready());
      beforeRestart.mockImplementation(async () => { order.push(getStatus().state); });
      mockApp.exit = vi.fn(() => { order.push(getStatus().state); });
      await applyUpdate(undefined, { beforeRestart });
      expect(order).toEqual(platform === 'darwin'
        ? ['unzip', 'ready', 'spawn updater', 'idle'] : ['--update', 'ready', 'spawn --processStart', 'idle']);
      expect(getStatus()).toMatchObject({ state: 'idle', availableVersion: null, downloadPath: null });
    });

    it.each(['darwin', 'win32'] as const)('on %s a refusal while stopping agents keeps its reason and the ready update', async (platform) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const status = ready();
      _setStatusForTesting(status);
      const refusal = new Error('Another agent started working');
      beforeRestart.mockRejectedValue(refusal);
      await expect(applyUpdate(undefined, { beforeRestart })).rejects.toBe(refusal);
      expect(getStatus()).toMatchObject({ state: 'ready', availableVersion: '2.0.0', downloadPath: status.downloadPath, error: null });
      expect(spawn).not.toHaveBeenCalled();
      expect(mockApp.exit).not.toHaveBeenCalled();
    });

    it('a preparation failure reports the error state without the consumed download', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      _setStatusForTesting(ready());
      mockUpdateTool(() => { throw new Error('bad archive'); });
      await expect(applyUpdate(undefined, { beforeRestart })).rejects.toThrow('bad archive');
      expect(beforeRestart).not.toHaveBeenCalled();
      expect(getStatus()).toMatchObject({
        state: 'error', error: 'Update failed: bad archive', errorCategory: 'install', availableVersion: '2.0.0', downloadPath: null,
      });
    });

    it('skips update checks and install-on-quit while the restart is being prepared', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      _setStatusForTesting(ready());
      let failUnzip!: () => void;
      vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, done: (error: Error) => void) => {
        failUnzip = () => done(new Error('bad archive'));
        return new EventEmitter();
      }) as unknown as typeof execFile);
      const applying = expect(applyUpdate(undefined, { beforeRestart })).rejects.toThrow('bad archive');
      await vi.waitFor(() => expect(failUnzip).toBeTypeOf('function'));
      vi.mocked(https.get).mockClear();
      await checkForUpdates(true);
      await applyUpdateOnQuit();
      expect(https.get).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(getStatus().state).toBe('ready');
      failUnzip();
      await applying;
    });

    it('the relaunch-only fallback stops agents before relaunching', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      vi.spyOn(platformUpdateHandlers, 'applyMacUpdate').mockResolvedValue(false);
      mockApp.relaunch = vi.fn(() => { order.push('relaunch'); });
      await applyUpdate(ready(), { beforeRestart });
      expect(order).toEqual(['beforeRestart', 'relaunch', 'exit']);
    });
  });

  describe('isNewerVersion', () => {
    it('returns true when major version is higher', () => {
      expect(isNewerVersion('1.0.0', '0.25.0')).toBe(true);
    });

    it('returns true when minor version is higher', () => {
      expect(isNewerVersion('0.26.0', '0.25.0')).toBe(true);
    });

    it('returns true when patch version is higher', () => {
      expect(isNewerVersion('0.25.1', '0.25.0')).toBe(true);
    });

    it('returns false when versions are equal', () => {
      expect(isNewerVersion('0.25.0', '0.25.0')).toBe(false);
    });

    it('returns false when version is lower', () => {
      expect(isNewerVersion('0.24.0', '0.25.0')).toBe(false);
    });

    it('returns false when major is lower despite higher minor', () => {
      expect(isNewerVersion('0.99.0', '1.0.0')).toBe(false);
    });

    it('handles two-part versions', () => {
      expect(isNewerVersion('1.0', '0.9')).toBe(true);
    });

    it('handles single-part versions', () => {
      expect(isNewerVersion('2', '1')).toBe(true);
    });

    it('returns true for 1.0.0 vs 0.0.1', () => {
      expect(isNewerVersion('1.0.0', '0.0.1')).toBe(true);
    });

    it('returns false for 0.0.1 vs 1.0.0', () => {
      expect(isNewerVersion('0.0.1', '1.0.0')).toBe(false);
    });

    // Preview (rc) version comparisons — legacy format
    it('rc version is newer than older stable', () => {
      expect(isNewerVersion('0.32.0rc', '0.31.0')).toBe(true);
    });

    it('stable version is newer than same-base rc', () => {
      expect(isNewerVersion('0.32.0', '0.32.0rc')).toBe(true);
    });

    it('rc version is not newer than same-base stable', () => {
      expect(isNewerVersion('0.32.0rc', '0.32.0')).toBe(false);
    });

    it('two equal rc versions are not newer', () => {
      expect(isNewerVersion('0.32.0rc', '0.32.0rc')).toBe(false);
    });

    it('higher-base rc is newer than lower stable', () => {
      expect(isNewerVersion('1.0.0rc', '0.99.0')).toBe(true);
    });

    it('lower-base rc is not newer than higher stable', () => {
      expect(isNewerVersion('0.31.0rc', '0.32.0')).toBe(false);
    });

    // Beta prerelease version comparisons
    it('beta version is newer than older stable', () => {
      expect(isNewerVersion('0.34.0-beta.1', '0.33.0')).toBe(true);
    });

    it('stable version is newer than same-base beta', () => {
      expect(isNewerVersion('0.34.0', '0.34.0-beta.2')).toBe(true);
    });

    it('beta version is not newer than same-base stable', () => {
      expect(isNewerVersion('0.34.0-beta.2', '0.34.0')).toBe(false);
    });

    it('higher beta number is newer than lower', () => {
      expect(isNewerVersion('0.34.0-beta.2', '0.34.0-beta.1')).toBe(true);
    });

    it('lower beta number is not newer than higher', () => {
      expect(isNewerVersion('0.34.0-beta.1', '0.34.0-beta.2')).toBe(false);
    });

    it('equal beta versions are not newer', () => {
      expect(isNewerVersion('0.34.0-beta.1', '0.34.0-beta.1')).toBe(false);
    });

    it('beta is newer than legacy rc with same base', () => {
      expect(isNewerVersion('0.34.0-beta.1', '0.34.0rc')).toBe(true);
    });

    it('lower-base beta is not newer than higher stable', () => {
      expect(isNewerVersion('0.33.0-beta.1', '0.34.0')).toBe(false);
    });
  });

  describe('parseVersion', () => {
    it('parses stable version', () => {
      const result = parseVersion('1.2.3');
      expect(result).toEqual({ parts: [1, 2, 3], prerelease: false, prereleaseNum: 0 });
    });

    it('parses rc version', () => {
      const result = parseVersion('1.2.3rc');
      expect(result).toEqual({ parts: [1, 2, 3], prerelease: true, prereleaseNum: 0 });
    });

    it('parses two-part version', () => {
      const result = parseVersion('1.0');
      expect(result).toEqual({ parts: [1, 0], prerelease: false, prereleaseNum: 0 });
    });

    it('parses two-part rc version', () => {
      const result = parseVersion('1.0rc');
      expect(result).toEqual({ parts: [1, 0], prerelease: true, prereleaseNum: 0 });
    });

    it('parses beta version', () => {
      const result = parseVersion('0.34.0-beta.1');
      expect(result).toEqual({ parts: [0, 34, 0], prerelease: true, prereleaseNum: 1 });
    });

    it('parses higher beta number', () => {
      const result = parseVersion('0.34.0-beta.15');
      expect(result).toEqual({ parts: [0, 34, 0], prerelease: true, prereleaseNum: 15 });
    });
  });

  describe('artifact URL extension parsing', () => {
    // The downloadUpdate function uses: path.extname(new URL(url).pathname) || '.zip'
    // This determines the local file extension, which is critical for Windows (.exe)

    it('extracts .exe for Windows installer URLs', () => {
      const url = 'https://stclubhousereleases.blob.core.windows.net/releases/artifacts/Clubhouse-1.0.0-win32-x64-Setup.exe';
      const ext = path.extname(new URL(url).pathname) || '.zip';
      expect(ext).toBe('.exe');
    });

    it('extracts .zip for macOS update URLs', () => {
      const url = 'https://stclubhousereleases.blob.core.windows.net/releases/artifacts/Clubhouse-1.0.0-darwin-arm64.zip';
      const ext = path.extname(new URL(url).pathname) || '.zip';
      expect(ext).toBe('.zip');
    });

    it('extracts .dmg for macOS installer URLs', () => {
      const url = 'https://stclubhousereleases.blob.core.windows.net/releases/artifacts/Clubhouse-1.0.0-darwin-arm64.dmg';
      const ext = path.extname(new URL(url).pathname) || '.zip';
      expect(ext).toBe('.dmg');
    });

    it('extracts .deb for Linux package URLs', () => {
      const url = 'https://stclubhousereleases.blob.core.windows.net/releases/artifacts/Clubhouse-1.0.0-linux-x64.deb';
      const ext = path.extname(new URL(url).pathname) || '.zip';
      expect(ext).toBe('.deb');
    });

    it('extracts .rpm for Linux package URLs', () => {
      const url = 'https://stclubhousereleases.blob.core.windows.net/releases/artifacts/Clubhouse-1.0.0-linux-x64.rpm';
      const ext = path.extname(new URL(url).pathname) || '.zip';
      expect(ext).toBe('.rpm');
    });

    it('defaults to .zip when URL has no extension', () => {
      const url = 'https://example.com/artifacts/Clubhouse';
      const ext = path.extname(new URL(url).pathname) || '.zip';
      expect(ext).toBe('.zip');
    });
  });

  describe('appendTelemetryParams', () => {
    it('appends v, os, and arch query params to a plain URL', () => {
      const result = appendTelemetryParams('https://example.com/latest.json');
      expect(result).toMatch(/^https:\/\/example\.com\/latest\.json\?v=.+&os=.+&arch=.+$/);
    });

    it('uses & separator when URL already has query params', () => {
      const result = appendTelemetryParams('https://example.com/latest.json?foo=bar');
      expect(result).toMatch(/\?foo=bar&v=.+&os=.+&arch=.+$/);
      // Should not have double ?
      expect(result.split('?').length).toBe(2);
    });

    it('includes the current platform and arch', () => {
      const result = appendTelemetryParams('https://example.com/file');
      expect(result).toContain(`os=${process.platform}`);
      expect(result).toContain(`arch=${process.arch}`);
    });

    it('does not alter the URL pathname (extension parsing still works)', () => {
      const url = 'https://example.com/artifacts/Clubhouse-1.0.0-Setup.exe';
      const result = appendTelemetryParams(url);
      // pathname-based extension parsing should still yield .exe
      const ext = path.extname(new URL(result).pathname);
      expect(ext).toBe('.exe');
    });
  });

  describe('isTransientError', () => {
    it('returns true for ETIMEDOUT', () => {
      expect(isTransientError(new Error('read ETIMEDOUT'))).toBe(true);
    });

    it('returns true for ECONNRESET', () => {
      expect(isTransientError(new Error('socket hang up ECONNRESET'))).toBe(true);
    });

    it('returns true for ECONNREFUSED', () => {
      expect(isTransientError(new Error('connect ECONNREFUSED 127.0.0.1:443'))).toBe(true);
    });

    it('returns true for ENOTFOUND', () => {
      expect(isTransientError(new Error('getaddrinfo ENOTFOUND example.com'))).toBe(true);
    });

    it('returns true for "Request timed out"', () => {
      expect(isTransientError(new Error('Request timed out'))).toBe(true);
    });

    it('returns true for "Download timed out"', () => {
      expect(isTransientError(new Error('Download timed out'))).toBe(true);
    });

    it('returns false for HTTP 404', () => {
      expect(isTransientError(new Error('HTTP 404 fetching ...'))).toBe(false);
    });

    it('returns false for checksum failure', () => {
      expect(isTransientError(new Error('SHA-256 checksum verification failed'))).toBe(false);
    });

    it('handles non-Error values', () => {
      expect(isTransientError('ETIMEDOUT')).toBe(true);
      expect(isTransientError('some other error')).toBe(false);
    });
  });

  describe('withRetry', () => {
    it('returns result on first success', async () => {
      const fn = vi.fn().mockResolvedValue('ok');
      const result = await withRetry(fn, { retries: 3, baseDelayMs: 1 });
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('retries on transient error and succeeds', async () => {
      const fn = vi.fn()
        .mockRejectedValueOnce(new Error('read ETIMEDOUT'))
        .mockResolvedValueOnce('ok');
      const result = await withRetry(fn, { retries: 3, baseDelayMs: 1 });
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it('throws immediately on non-transient error', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('HTTP 404'));
      await expect(withRetry(fn, { retries: 3, baseDelayMs: 1 })).rejects.toThrow('HTTP 404');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('throws after all retries exhausted', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('read ETIMEDOUT'));
      await expect(
        withRetry(fn, { retries: 2, baseDelayMs: 1 }),
      ).rejects.toThrow('read ETIMEDOUT');
      expect(fn).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    });

    it('uses exponential backoff delays', async () => {
      vi.useFakeTimers();
      try {
        const fn = vi.fn()
          .mockRejectedValueOnce(new Error('ECONNRESET'))
          .mockRejectedValueOnce(new Error('ECONNRESET'))
          .mockResolvedValueOnce('ok');

        const promise = withRetry(fn, { retries: 3, baseDelayMs: 1000 });

        // First retry delay: 1000 * 2^0 = 1000ms
        expect(fn).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(fn).toHaveBeenCalledTimes(1); // not yet
        await vi.advanceTimersByTimeAsync(1);
        expect(fn).toHaveBeenCalledTimes(2);

        // Second retry delay: 1000 * 2^1 = 2000ms
        await vi.advanceTimersByTimeAsync(1999);
        expect(fn).toHaveBeenCalledTimes(2); // not yet
        await vi.advanceTimersByTimeAsync(1);
        expect(fn).toHaveBeenCalledTimes(3);

        const result = await promise;
        expect(result).toBe('ok');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('verifySHA256', () => {
    let tmpFile: string;

    beforeEach(() => {
      tmpFile = path.join(testUserDataPath, 'test-sha256.txt');
    });

    afterEach(() => {
      try { fs.unlinkSync(tmpFile); } catch {}
    });

    it('returns true for matching hash', async () => {
      const content = 'hello world';
      fs.writeFileSync(tmpFile, content);
      const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
      const result = await verifySHA256(tmpFile, expectedHash);
      expect(result).toBe(true);
    });

    it('returns false for mismatched hash', async () => {
      fs.writeFileSync(tmpFile, 'hello world');
      const result = await verifySHA256(tmpFile, 'deadbeef'.repeat(8));
      expect(result).toBe(false);
    });

    it('rejects for non-existent file', async () => {
      await expect(verifySHA256(path.join(testUserDataPath, 'nonexistent.txt'), 'abc')).rejects.toThrow();
    });

    it('handles empty file', async () => {
      fs.writeFileSync(tmpFile, '');
      const expectedHash = crypto.createHash('sha256').update('').digest('hex');
      const result = await verifySHA256(tmpFile, expectedHash);
      expect(result).toBe(true);
    });

    it('handles binary content', async () => {
      const buf = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0xfd]);
      fs.writeFileSync(tmpFile, buf);
      const expectedHash = crypto.createHash('sha256').update(buf).digest('hex');
      const result = await verifySHA256(tmpFile, expectedHash);
      expect(result).toBe(true);
    });
  });

  describe('shellEscape', () => {
    it('wraps simple strings in single quotes', () => {
      expect(shellEscape('/Applications/MyApp.app')).toBe("'/Applications/MyApp.app'");
    });

    it('escapes single quotes within the string', () => {
      expect(shellEscape("it's")).toBe("'it'\\''s'");
    });

    it('neutralizes backticks', () => {
      const escaped = shellEscape('path/`whoami`/file');
      expect(escaped).toBe("'path/`whoami`/file'");
      // Inside single quotes, backticks are literal — no command substitution
    });

    it('neutralizes $() subshell syntax', () => {
      const escaped = shellEscape('path/$(rm -rf /)/file');
      expect(escaped).toBe("'path/$(rm -rf /)/file'");
    });

    it('neutralizes double quotes', () => {
      const escaped = shellEscape('path "with" quotes');
      expect(escaped).toBe("'path \"with\" quotes'");
    });
  });

  describe('buildMacUpdateScript', () => {
    it('uses single-quoted escaped paths', () => {
      const script = buildMacUpdateScript(
        '/Applications/My App.app',
        '/tmp/New App.app',
        '/tmp/extract',
        '/tmp/download.zip',
        '/tmp/script.sh',
      );
      expect(script).toContain("APP='/Applications/My App.app'");
      expect(script).toContain("NEW_APP='/tmp/New App.app'");
      // Raw paths appear only in their single-quoted assignments; commands use "$VAR"
      expect(script.split('My App.app').length - 1).toBe(1);
      expect(script.split('New App.app').length - 1).toBe(1);
    });

    it('prevents injection via malicious path with backticks', () => {
      const script = buildMacUpdateScript(
        '/Applications/`curl evil.com`.app',
        '/tmp/new.app',
        '/tmp/extract',
        '/tmp/download.zip',
        '/tmp/script.sh',
      );
      // Backticks are inside single quotes, so they're literal
      expect(script).toContain("'/Applications/`curl evil.com`.app'");
    });
  });

  describe('buildMacQuitUpdateScript', () => {
    it('uses single-quoted escaped paths', () => {
      const script = buildMacQuitUpdateScript(
        '/Applications/My App.app',
        '/tmp/download.zip',
        '/tmp/extract',
        '/tmp/script.sh',
      );
      expect(script).toContain("'/Applications/My App.app'");
      expect(script).not.toContain('"/Applications/My App.app"');
    });

    it('prevents injection via $() in path', () => {
      const script = buildMacQuitUpdateScript(
        '/Applications/$(rm -rf /).app',
        '/tmp/download.zip',
        '/tmp/extract',
        '/tmp/script.sh',
      );
      expect(script).toContain("'/Applications/$(rm -rf /).app'");
    });
  });

  // ── execFile arg-array construction (TC-HIGH) ──────────────────────────
  // applyUpdate() calls execFile with array arguments (never a shell string)
  // to prevent shell injection. The tests below verify the arg-array construction
  // indirectly via the exported helper functions that build the argument values.

  describe('getSquirrelReleasesUrl — arg-array value safety', () => {
    it('returns a URL-safe string for the stable channel', () => {
      const url = getSquirrelReleasesUrl(false);
      // Must be a valid URL — no shell metacharacters that could be dangerous
      // if mistakenly passed to a shell-form exec call.
      expect(url).toMatch(/^https?:\/\//);
      expect(url).not.toContain(';');
      expect(url).not.toContain('&&');
      expect(url).not.toContain('|');
      expect(url).not.toContain('`');
    });

    it('returns a URL-safe string for the preview channel', () => {
      const url = getSquirrelReleasesUrl(true);
      expect(url).toMatch(/^https?:\/\//);
      expect(url).toContain('preview');
    });

    it('stable channel does not contain "preview"', () => {
      const stable = getSquirrelReleasesUrl(false);
      expect(stable).toContain('stable');
      expect(stable).not.toContain('preview');
    });
  });

  describe('getSquirrelUpdateExePath — arg-array value safety', () => {
    it('resolves to an absolute path containing Update.exe', () => {
      const exePath = getSquirrelUpdateExePath();
      // Must be an absolute OS path — safe to pass as a literal execFile arg.
      expect(path.isAbsolute(exePath)).toBe(true);
      expect(exePath).toContain('Update.exe');
    });

    it('does not contain shell metacharacters', () => {
      const exePath = getSquirrelUpdateExePath();
      expect(exePath).not.toContain(';');
      expect(exePath).not.toContain('&&');
      expect(exePath).not.toContain('|');
      expect(exePath).not.toContain('`');
      expect(exePath).not.toContain('$');
    });
  });

  describe('buildMacUpdateScript — exec arg safety (no unquoted shell metacharacters)', () => {
    it('all path arguments are individually shell-escaped via shellEscape()', () => {
      // Each arg must be wrapped in single quotes. This verifies that the script
      // construction uses shellEscape() for every path rather than raw interpolation,
      // which matches how execFile-launched bash would interpret the args.
      const script = buildMacUpdateScript(
        '/Applications/Clubhouse.app',
        '/tmp/new.app',
        '/tmp/extract',
        '/tmp/download.zip',
        '/tmp/script.sh',
      );
      // Each path appears as a single-quoted literal in the script
      expect(script).toContain("'/Applications/Clubhouse.app'");
      expect(script).toContain("'/tmp/new.app'");
      expect(script).toContain("'/tmp/extract'");
      expect(script).toContain("'/tmp/download.zip'");
      expect(script).toContain("'/tmp/script.sh'");
    });

    it('does not use eval or unquoted command substitution', () => {
      const script = buildMacUpdateScript(
        '/Applications/App.app',
        '/tmp/new.app',
        '/tmp/extract',
        '/tmp/download.zip',
        '/tmp/script.sh',
      );
      // Script only uses rm/mv/open with shell-escaped args — no eval, no $() subshell
      expect(script).not.toContain('eval');
      expect(script).not.toMatch(/\$\([^)]/);
    });

    it('quit-update script uses unzip with shell-escaped positional args, not eval', () => {
      const script = buildMacQuitUpdateScript(
        '/Applications/App.app',
        '/tmp/download.zip',
        '/tmp/extract',
        '/tmp/script.sh',
      );
      // unzip is called with positional args (all paths are shell-escaped)
      expect(script).toContain('unzip');
      expect(script).not.toContain('eval');
      // The only $() allowed is the safe NEW_APP=$(find ...) variable assignment
      // with a shell-escaped path; it should NOT include raw user-controlled data.
      const subshells = script.match(/\$\([^)]+\)/g) ?? [];
      for (const s of subshells) {
        // Each subshell should reference the shellEscape-d tmpExtract path
        // and use 'find' with controlled args — no user-supplied raw string
        expect(s).toContain('find');
      }
    });

    it('a path with spaces is quoted correctly and does not split into multiple args', () => {
      const script = buildMacUpdateScript(
        '/Applications/My Clubhouse.app',
        '/tmp/My New.app',
        '/tmp/extract dir',
        '/tmp/my download.zip',
        '/tmp/my script.sh',
      );
      // Space-containing paths must be single-quoted — spaces inside quotes are literal
      expect(script).toContain("'/Applications/My Clubhouse.app'");
      expect(script).toContain("'/tmp/My New.app'");
    });
  });

  it('isolates throwing onStatusChanged listeners so remaining listeners still receive status updates', async () => {
    resetAllSettingsStoresForTests();
    _setStatusForTesting({ ...getStatus(), state: 'idle' });
    await saveSettings(DEFAULT_UPDATE_SETTINGS);

    vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
      const response = Object.assign(new PassThrough(), { statusCode: 200 });
      queueMicrotask(() => {
        callback?.(response as unknown as IncomingMessage);
        response.end(JSON.stringify({ version: app.getVersion(), artifacts: {} }));
      });
      return new EventEmitter() as ReturnType<typeof https.get>;
    });

    const surviving = vi.fn();
    const offBroken = onStatusChanged(() => { throw new Error('broken status listener'); });
    const offSurviving = onStatusChanged(surviving);
    try {
      const result = await checkForUpdates(true);
      expect(result.state).toBe('idle');
      expect(surviving).toHaveBeenCalled();
    } finally {
      offBroken();
      offSurviving();
    }
  });
});
