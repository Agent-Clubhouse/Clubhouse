/** The dev-mode module source loader against a real temporary home. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => fake.home },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../services/plugin-storage', () => ({}));
vi.mock('../services/plugin-discovery', () => ({}));
vi.mock('../services/gitignore-manager', () => ({}));
vi.mock('../services/safe-mode', () => ({}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/plugin-manifest-registry', () => ({ initializeTrustedManifests: vi.fn(async () => {}) }));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerPluginHandlers } from './plugin-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';

/** A directory link that needs no extra rights on Windows. */
const linkDir = (target: string, link: string) => fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');

function writeModule(file: string, source: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}

describe('plugin module source loader', () => {
  let tmp: string;
  let plugins: string;
  let load: (filePath: string) => Promise<string>;

  beforeEach(() => {
    // Canonical, so only the cases below put a link between a path and its real one.
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-module-source-')));
    fake.home = path.join(tmp, 'home');
    plugins = path.join(fake.home, '.clubhouse', 'plugins');
    fs.mkdirSync(plugins, { recursive: true });
    vi.mocked(ipcMain.handle).mockReset();
    installTestHostEntryUrl();
    registerPluginHandlers();
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC.PLUGIN.LOAD_MODULE_SOURCE)![1];
    load = (filePath) => Promise.resolve(handler(createMockHostEvent(), filePath)) as Promise<string>;
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('reads a nested module in the plugins directory', async () => {
    const file = writeModule(path.join(plugins, 'sample', 'dist', 'lib', 'main.js'), 'nested');
    await expect(load(file)).resolves.toBe('nested');
  });

  it('accepts either separator the platform does', async () => {
    const file = writeModule(path.join(plugins, 'sample', 'main.js'), 'slashes');
    await expect(load(file.split(path.sep).join('/'))).resolves.toBe('slashes');
  });

  it('reads a module when the plugins directory is itself a link', async () => {
    const elsewhere = path.join(tmp, 'plugin-store');
    writeModule(path.join(elsewhere, 'sample', 'main.js'), 'linked root');
    fs.rmdirSync(plugins);
    linkDir(elsewhere, plugins);
    await expect(load(path.join(plugins, 'sample', 'main.js'))).resolves.toBe('linked root');
  });

  it('refuses a sibling directory that shares the name as a prefix', async () => {
    const file = writeModule(path.join(`${plugins}-other`, 'main.js'), 'sibling');
    await expect(load(file)).rejects.toThrow(/outside the plugins directory/);
  });

  it('refuses a path that climbs out of the plugins directory', async () => {
    writeModule(path.join(fake.home, '.clubhouse', 'other.js'), 'above');
    fs.mkdirSync(path.join(plugins, 'sample'));
    // Joined by hand: path.join would fold the ".." segments away first.
    const climbing = [plugins, 'sample', '..', '..', 'other.js'].join(path.sep);
    await expect(load(climbing)).rejects.toThrow(/outside the plugins directory/);
  });

  it('refuses a link that leads out of the plugins directory', async () => {
    const outside = path.join(tmp, 'outside');
    writeModule(path.join(outside, 'main.js'), 'outside');
    linkDir(outside, path.join(plugins, 'sample'));
    await expect(load(path.join(plugins, 'sample', 'main.js'))).rejects.toThrow(/outside the plugins directory/);
  });

  it('fails for a module that does not exist', async () => {
    await expect(load(path.join(plugins, 'sample', 'missing.js'))).rejects.toThrow(/ENOENT/);
  });
});
