/**
 * updatePlugin through the real installer and a real filesystem, so the
 * archive's manifest is checked on the update path too. Only the network is
 * faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import AdmZip from 'adm-zip';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('electron', () => ({ app: { getPath: (_name: string) => state.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('./custom-marketplace-service', () => ({ listCustomMarketplaces: async () => [] }));
vi.mock('./auto-update-service', () => ({ isNewerVersion: (a: string, b: string) => a > b }));

import { _resetCache } from './marketplace-service';
import { _resetState, checkForPluginUpdates, getPluginUpdatesStatus, updatePlugin } from './plugin-update-service';

const ASSET_URL = 'https://example.com/my-plugin-2.0.0.zip';
const mockFetch = vi.fn();

const manifest = (over: Record<string, unknown> = {}) => ({
  id: 'my-plugin', name: 'My Plugin', version: '2.0.0', engine: { api: 0.9 }, scope: 'app', permissions: ['storage'], contributes: { help: {} }, ...over,
});

const pluginDir = () => path.join(state.home, '.clubhouse', 'plugins', 'my-plugin');
const installedVersion = () => JSON.parse(fs.readFileSync(path.join(pluginDir(), 'manifest.json'), 'utf-8')).version;

/** Install 1.0.0, then offer 2.0.0 as an archive holding `body`. */
async function offerUpdate(body: unknown, listed: Record<string, unknown> = {}): Promise<void> {
  fs.mkdirSync(pluginDir(), { recursive: true });
  fs.writeFileSync(path.join(pluginDir(), 'manifest.json'), JSON.stringify(manifest({ version: '1.0.0' })));

  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify(body), 'utf-8'));
  const archive = zip.toBuffer();
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
  const release = { api: 0.9, asset: ASSET_URL, sha256, permissions: ['storage'], size: archive.length, ...listed };
  const registry = { version: 1, updated: '', plugins: [{ id: 'my-plugin', name: 'My Plugin', latest: '2.0.0', releases: { '2.0.0': release } }] };

  mockFetch.mockImplementation(async (url: string) => {
    if (url === ASSET_URL) return { ok: true, arrayBuffer: async () => new Uint8Array(archive).buffer };
    if (url.endsWith('/registry.json')) return { ok: true, status: 200, json: async () => registry };
    return { ok: false, status: 404 };
  });
  expect((await checkForPluginUpdates()).updates.map((u) => u.pluginId)).toEqual(['my-plugin']);
}

describe('updatePlugin archive manifest checks', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    state.home = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-plugin-update-'));
    _resetCache();
    _resetState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(state.home, { recursive: true, force: true });
  });

  it('installs an update whose manifest matches its listing', async () => {
    await offerUpdate(manifest());
    expect(await updatePlugin('my-plugin')).toEqual({ success: true, pluginId: 'my-plugin', newVersion: '2.0.0' });
    expect(installedVersion()).toBe('2.0.0');
  });

  it('refuses an update whose listing leaves out its permissions, keeping the installed version and the offer', async () => {
    await offerUpdate(manifest({ permissions: ['storage', 'logging'] }), { permissions: undefined });
    const result = await updatePlugin('my-plugin');
    expect(result.success).toBe(false);
    expect(result.error).toContain('its listing in the official marketplace is incomplete');
    expect(mockFetch).not.toHaveBeenCalledWith(ASSET_URL, expect.anything());
    expect(installedVersion()).toBe('1.0.0');
    expect(getPluginUpdatesStatus().updates.map((u) => u.pluginId)).toEqual(['my-plugin']);
  });

  it.each([
    ['another id', manifest({ id: 'other-plugin' }), {}, 'has id "other-plugin", expected "my-plugin"'],
    ['another version', manifest({ version: '2.0.1' }), {}, 'has version "2.0.1", expected "2.0.0"'],
    ['a reserved id', manifest({ id: 'files' }), {}, 'reserved for a built-in plugin'],
    ['a malformed id', manifest({ id: 'My_Plugin' }), {}, 'Invalid plugin id'],
    ['an unsupported plugin API', manifest({ engine: { api: 0.6 } }), {}, 'plugin API 0.6'],
    ['an incomplete manifest', { id: 'my-plugin', version: '2.0.0' }, {}, 'invalid manifest.json'],
    ['a plugin API its listing does not name', manifest(), { api: 0.8 }, 'but its listing says 0.8'],
    ['permissions its listing does not name', manifest({ permissions: ['storage', 'logging'] }), {}, 'permissions do not match its listing'],
  ])('refuses an update with %s, keeping the installed version and the offer', async (_label, body, listed, message) => {
    await offerUpdate(body, listed);

    const result = await updatePlugin('my-plugin');

    expect(result.success).toBe(false);
    expect(result.error).toContain(message);
    expect(installedVersion()).toBe('1.0.0');
    expect(fs.readdirSync(path.join(state.home, '.clubhouse', '.plugin-staging'))).toEqual([]);
    expect(getPluginUpdatesStatus().updating).toEqual({});
    expect(getPluginUpdatesStatus().updates.map((u) => u.pluginId)).toEqual(['my-plugin']);
  });
});
