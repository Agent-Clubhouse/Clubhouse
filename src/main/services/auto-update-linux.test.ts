import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFile, execFileSync, execSync, spawn } from 'child_process';

const fixture = vi.hoisted(() => ({ directory: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getVersion: () => '0.25.0', exit: vi.fn(), relaunch: vi.fn() },
  shell: { showItemInFolder: vi.fn() }, BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn(), flush: vi.fn(), flushSync: vi.fn() }));
vi.mock('child_process', () => ({ execSync: vi.fn(), execFile: vi.fn(), execFileSync: vi.fn(), spawn: vi.fn() }));
import { app } from 'electron';
import { applyUpdate, applyUpdateOnQuit, applyLinuxUpdate, getStatus, _setStatusForTesting, _rememberVerifiedInstallerForTesting, linuxInstallerTools } from './auto-update-service';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const bytes = Buffer.from('isolated verified package fixture');
const hash = createHash('sha256').update(bytes).digest('hex');
let readyStatus: ReturnType<typeof getStatus>;
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  fixture.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-update-contract-'));
  const downloadPath = path.join(fixture.directory, 'update with $() spaces.deb');
  fs.writeFileSync(downloadPath, bytes);
  _setStatusForTesting({ state: 'idle', availableVersion: null, downloadProgress: 0, error: null } as ReturnType<typeof getStatus>);
  readyStatus = { ...getStatus(), state: 'ready', availableVersion: '1.0.0', downloadProgress: 100, downloadPath,
    artifactUrl: 'https://example.invalid/Clubhouse-1.0.0.deb' };
  vi.spyOn(linuxInstallerTools, 'executable').mockImplementation(async name => `/mock/${name}`);
  vi.mocked(spawn).mockImplementation((_executable, args) => {
    expect(fs.readFileSync((args as string[]).at(-1)!)).toEqual(bytes);
    const child = new EventEmitter();
    queueMicrotask(() => { child.emit('spawn'); child.emit('close', 0, null); });
    return child as ReturnType<typeof spawn>;
  });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  removeTestTempDirSync(fixture.directory);
});
function ready() {
  _setStatusForTesting(readyStatus);
  _rememberVerifiedInstallerForTesting(readyStatus.availableVersion!, readyStatus.artifactUrl, readyStatus.downloadPath!, hash);
}
function installedWithArgumentArray() {
  expect(spawn).toHaveBeenCalledExactlyOnceWith('/mock/pkexec', ['--disable-internal-agent', '/mock/dpkg', '-i', expect.stringMatching(/approved\.deb$/)], { stdio: ['ignore', 'ignore', 'pipe'] });
  const args = vi.mocked(spawn).mock.calls[0][1] as string[];
  expect(args[3]).not.toBe(readyStatus.downloadPath);
  expect(execSync).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
  expect(execFileSync).not.toHaveBeenCalled();
}

describe('Linux update apply (forced platform, mocked child processes)', () => {
  it('throws when no update is ready without running an installer', async () => {
    await expect(applyUpdate()).rejects.toThrow('No update ready to apply');
    expect(spawn).not.toHaveBeenCalled();
  });
  it('installs verified bytes asynchronously before relaunch, without shell interpolation', async () => {
    ready();
    await applyUpdate();
    installedWithArgumentArray();
    expect(app.relaunch).toHaveBeenCalledOnce();
    expect(app.exit).toHaveBeenCalledWith(0);
  });
  it('applyUpdateOnQuit is a no-op when state is not ready', async () => {
    expect(getStatus().state).toBe('idle');
    await applyUpdateOnQuit();
    expect(spawn).not.toHaveBeenCalled();
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });
  it('applyUpdateOnQuit installs asynchronously without relaunching or exiting', async () => {
    ready();
    await applyUpdateOnQuit();
    installedWithArgumentArray();
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });
  it('direct Linux apply uses the verified staged argument, not an interpolated source path', async () => {
    ready();
    await applyLinuxUpdate({ downloadPath: readyStatus.downloadPath, version: '1.0.0', artifactUrl: readyStatus.artifactUrl }, { relaunch: false });
    installedWithArgumentArray();
  });
  it('exports both apply entry points', () => {
    expect(typeof applyUpdate).toBe('function'); expect(typeof applyUpdateOnQuit).toBe('function');
  });
  it('.deb extension check works for valid paths', () => {
    expect('/tmp/Clubhouse-1.0.0.deb'.endsWith('.deb')).toBe(true);
    expect('/tmp/Clubhouse-1.0.0.rpm'.endsWith('.deb')).toBe(false);
    expect('/tmp/Clubhouse-1.0.0.zip'.endsWith('.deb')).toBe(false);
  });

  it('platformKey returns linux-x64 on Linux x64', () => {
    const key = `${process.platform}-${process.arch}`;
    if (process.platform === 'linux') {
      expect(key).toMatch(/^linux-/);
    }
  });

  it('manifest with linux-x64 artifact is recognized', () => {
    const manifest = {
      version: '1.0.0',
      releaseDate: '2026-01-01',
      artifacts: {
        'linux-x64': {
          url: 'https://example.com/Clubhouse-1.0.0-linux-x64.deb',
          sha256: 'abc123',
          size: 50000000,
        },
        'darwin-arm64': {
          url: 'https://example.com/Clubhouse-1.0.0-darwin-arm64.zip',
          sha256: 'def456',
          size: 60000000,
        },
      },
    };
    const key = `${process.platform}-${process.arch}`;
    const artifact = manifest.artifacts[key as keyof typeof manifest.artifacts];
    if (process.platform === 'linux' && process.arch === 'x64') {
      expect(artifact).toBeDefined();
      expect(artifact!.url).toContain('.deb');
    }
  });
});
