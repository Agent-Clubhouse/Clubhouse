/**
 * installPlugin against a real filesystem rooted in a per-test os.tmpdir()
 * home directory. Covers the audit finding that failure cleanup could delete
 * outside the plugins root (unsafe ids) or remove the existing install (any
 * failure during an update).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import AdmZip from 'adm-zip';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('electron', () => ({
  app: { getPath: (_name: string) => state.home },
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

// Real fs/promises, with rename wrapped so a test can inject a swap failure.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

import * as fsp from 'fs/promises';
import { _resetCache, fetchCustomRegistry, fetchRegistry, installPlugin, installedPluginIdentity, saveMarketplaceSettings } from './marketplace-service';
import { installListed, listRelease } from './__fixtures__/listed-plugin-release';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function pluginsDir(): string {
  return path.join(state.home, '.clubhouse', 'plugins');
}

function stagingRoot(): string {
  return path.join(state.home, '.clubhouse', '.plugin-staging');
}

function makeZip(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content, 'utf-8'));
  }
  return zip.toBuffer();
}

function sha(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function serve(buffer: Buffer): void {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  });
}

/** A valid manifest.json for a fixture archive. */
const manifest = (id = 'my-plugin', version = '2.0.0', permissions = ['storage']) => ({ id, name: 'Fixture', version, engine: { api: 0.9 }, scope: 'app', main: 'main.js', permissions, contributes: { help: { topics: [{ id: 'help', title: 'Help', content: 'Inert fixture' }] } } });

const OFFICIAL = 'https://raw.githubusercontent.com/Agent-Clubhouse/Clubhouse-Workshop/main/registry/registry.json';
const STORE = { id: 'cm-1', name: 'Store', url: 'https://example.com/registry.json', enabled: true };

/** The saved custom marketplaces. */
function saveMarketplaces(marketplaces: Array<typeof STORE>): void {
  const file = path.join(state.home, '.clubhouse', 'plugin-data', '_system', 'kv', 'custom-marketplaces.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(marketplaces));
}

/** Seed an existing install of `id` at v1.0.0. */
function seedExisting(id: string): string {
  const dir = path.join(pluginsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id, version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'old-only.txt'), 'v1');
  return dir;
}

function readVersion(dir: string): string {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf-8')).version;
}

function expectStagingClean(): void {
  const leftovers = fs.existsSync(stagingRoot()) ? fs.readdirSync(stagingRoot()) : [];
  expect(leftovers).toEqual([]);
}

describe('installPlugin (real filesystem)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetCache();
    state.home = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-marketplace-install-'));
  });

  afterEach(() => {
    fs.rmSync(state.home, { recursive: true, force: true });
  });

  describe('unsafe plugin ids', () => {
    const unsafeIds = [
      '../escape',
      '..',
      '.',
      '',
      'a/b',
      'a\\b',
      path.join(os.tmpdir(), 'abs-target'),
      'UPPER',
      'dots.in.id',
    ];

    it.each(unsafeIds)('rejects %j without fetching or touching the filesystem', async (pluginId) => {
      // Sentinel directly outside the plugins root — what '../escape' would hit.
      const sentinel = path.join(state.home, '.clubhouse', 'escape');
      fs.mkdirSync(sentinel, { recursive: true });
      fs.writeFileSync(path.join(sentinel, 'keep.txt'), 'keep');
      mockFetch.mockRejectedValue(new Error('network down'));

      const result = await installPlugin({ pluginId, version: '1.0.0', assetUrl: 'https://example.com/x.zip', sha256: 'abc' });

      expect(fs.existsSync(path.join(sentinel, 'keep.txt'))).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Invalid plugin id/);
    });
  });

  describe('failures leave an existing install untouched', () => {
    it('network rejection during update', async () => {
      const dir = seedExisting('my-plugin');
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));

      const result = await installListed({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: 'abc' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('fetch failed');
      expect(readVersion(dir)).toBe('1.0.0');
      expect(fs.existsSync(path.join(dir, 'old-only.txt'))).toBe(true);
      expectStagingClean();
    });

    it('HTTP error response', async () => {
      const dir = seedExisting('my-plugin');
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });

      const result = await installListed({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: 'abc' });

      expect(result.success).toBe(false);
      expect(readVersion(dir)).toBe('1.0.0');
      expectStagingClean();
    });

    it('integrity check failure', async () => {
      const dir = seedExisting('my-plugin');
      serve(makeZip({ 'manifest.json': JSON.stringify(manifest()) }));

      const result = await installListed({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: 'wrong' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Integrity check failed');
      expect(readVersion(dir)).toBe('1.0.0');
      expectStagingClean();
    });

    it('archive without a manifest.json', async () => {
      const dir = seedExisting('my-plugin');
      const zip = makeZip({ 'readme.txt': 'no manifest here' });
      serve(zip);

      const result = await installListed({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: sha(zip) });

      expect(result.success).toBe(false);
      expect(result.error).toContain('manifest.json');
      expect(readVersion(dir)).toBe('1.0.0');
      expectStagingClean();
    });

    it('corrupt archive', async () => {
      const dir = seedExisting('my-plugin');
      const garbage = Buffer.from('not a zip file at all');
      serve(garbage);

      const result = await installListed({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: sha(garbage) });

      expect(result.success).toBe(false);
      expect(readVersion(dir)).toBe('1.0.0');
      expectStagingClean();
    });

    it('restores the previous install when the final swap fails', async () => {
      const dir = seedExisting('my-plugin');
      const zip = makeZip({ 'manifest.json': JSON.stringify(manifest()) });
      serve(zip);

      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
        // Fail only the "move new install into place" step.
        if (String(to) === dir && path.basename(String(from)) === 'plugin') {
          throw Object.assign(new Error('EPERM: simulated swap failure'), { code: 'EPERM' });
        }
        return actual.rename(from, to);
      });

      const result = await installListed({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: sha(zip) });

      expect(result.success).toBe(false);
      expect(result.error).toContain('simulated swap failure');
      expect(readVersion(dir)).toBe('1.0.0');
      expect(fs.existsSync(path.join(dir, 'old-only.txt'))).toBe(true);
      expectStagingClean();

      vi.mocked(fsp.rename).mockImplementation(actual.rename);
    });
  });

  describe('archive manifest checks', () => {
    const request = (zip: Buffer, pluginId = 'my-plugin') => ({ pluginId, version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: sha(zip) });

    it.each([
      ['another id', manifest('other-plugin'), 'has id "other-plugin", expected "my-plugin"'],
      ['another version', manifest('my-plugin', '3.0.0'), 'has version "3.0.0", expected "2.0.0"'],
      ['a malformed id', manifest('My_Plugin'), 'Invalid plugin id'],
      ['a reserved id', manifest('terminal'), 'reserved for a built-in plugin'],
      ['an unsupported plugin API', { ...manifest(), engine: { api: 0.6 } }, 'plugin API 0.6'],
      ['no plugin API', { ...manifest(), engine: undefined }, 'Missing required field: engine'],
      ['an unknown permission', manifest('my-plugin', '2.0.0', ['not-a-permission']), 'unknown permission'],
      ['only an id and version', { id: 'my-plugin', version: '2.0.0' }, 'invalid manifest.json'],
      ['a manifest that is not an object', null, 'must be a JSON object'],
    ])('refuses an archive with %s and keeps the existing install', async (_label, body, message) => {
      const dir = seedExisting('my-plugin');
      const zip = makeZip({ 'manifest.json': JSON.stringify(body), 'main.js': '// inert fixture' });
      serve(zip);

      const result = await installListed(request(zip));

      expect(result.success).toBe(false);
      expect(result.error).toContain(message);
      expect(readVersion(dir)).toBe('1.0.0');
      expect(fs.existsSync(path.join(dir, 'old-only.txt'))).toBe(true);
      expect(fs.readdirSync(pluginsDir())).toEqual(['my-plugin']);
      expectStagingClean();
    });

    it('refuses a manifest.json that is not JSON', async () => {
      const dir = seedExisting('my-plugin');
      const zip = makeZip({ 'manifest.json': '{ not json' });
      serve(zip);

      expect((await installListed(request(zip))).success).toBe(false);
      expect(readVersion(dir)).toBe('1.0.0');
      expectStagingClean();
    });

    it('refuses a built-in plugin id even when the archive matches the request', async () => {
      const zip = makeZip({ 'manifest.json': JSON.stringify(manifest('files')) });
      serve(zip);

      const result = await installListed(request(zip, 'files'));

      expect(result.success).toBe(false);
      expect(result.error).toContain('reserved for a built-in plugin');
      expect(fs.readdirSync(pluginsDir())).toEqual([]);
      expectStagingClean();
    });

    describe('against the registry listing', () => {
      const list = async (kind: 'official' | 'custom', zip: Buffer, release: Record<string, unknown>) => {
        const registry = { version: 1, updated: '', plugins: [{ id: 'my-plugin', latest: '2.0.0', releases: { '2.0.0': { asset: 'https://example.com/p.zip', sha256: sha(zip), size: 1, ...release } } }] };
        mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => registry });
        if (kind === 'official') {
          mockFetch.mockResolvedValueOnce({ ok: false }); // Only the official registry has a featured list.
          await fetchRegistry();
        } else {
          saveMarketplaces([STORE]);
          await fetchCustomRegistry(STORE);
        }
      };

      it.each(['official', 'custom'] as const)('installs when the %s listing matches, in any permission order', async (kind) => {
        const zip = makeZip({ 'manifest.json': JSON.stringify(manifest('my-plugin', '2.0.0', ['storage', 'logging'])) });
        await list(kind, zip, { api: 0.9, permissions: ['logging', 'storage'] });
        serve(zip);
        expect(await installPlugin(request(zip))).toEqual({ success: true });
      });

      it.each([
        ['official', { api: 0.8, permissions: ['storage'] }, 'uses plugin API 0.9, but its listing says 0.8'],
        ['custom', { api: 0.8, permissions: ['storage'] }, 'uses plugin API 0.9, but its listing says 0.8'],
        ['official', { api: 0.9, permissions: [] }, 'permissions do not match its listing'],
        ['custom', { api: 0.9, permissions: ['storage', 'logging'] }, 'permissions do not match its listing'],
      ] as const)('refuses an archive that differs from its %s listing %j', async (kind, release, message) => {
        const dir = seedExisting('my-plugin');
        const zip = makeZip({ 'manifest.json': JSON.stringify(manifest()) });
        await list(kind, zip, release);
        serve(zip);

        const result = await installPlugin(request(zip));

        expect(result.success).toBe(false);
        expect(result.error).toContain(message);
        expect(readVersion(dir)).toBe('1.0.0');
        expectStagingClean();
      });

      it('ignores removed permissions, which the validator drops from the manifest', async () => {
        const zip = makeZip({ 'manifest.json': JSON.stringify(manifest('my-plugin', '2.0.0', ['storage', 'mcp.tools'])) });
        await list('official', zip, { api: 0.9, permissions: ['storage', 'mcp.tools'] });
        serve(zip);
        expect(await installPlugin(request(zip))).toEqual({ success: true });
      });

      const archive = () => makeZip({ 'manifest.json': JSON.stringify(manifest()) });
      /** Answers each address with its registry, and the archive's with the archive. Any other is a 404. */
      const serveRegistries = (zip: Buffer, registries: Record<string, unknown>) => mockFetch.mockImplementation(async (url: string) => {
        if (url === 'https://example.com/p.zip') return { ok: true, arrayBuffer: async () => new Uint8Array(zip).buffer };
        const plugins = registries[url];
        return plugins ? { ok: true, status: 200, json: async () => ({ version: 1, updated: '', plugins }) } : { ok: false, status: 404, statusText: 'Not Found' };
      });
      const listing = (zip: Buffer) => [{ id: 'my-plugin', latest: '2.0.0', releases: { '2.0.0': { api: 0.9, asset: 'https://example.com/p.zip', sha256: sha(zip), permissions: ['storage'], size: 1 } } }];
      const downloads = () => mockFetch.mock.calls.filter(([url]) => String(url).endsWith('.zip'));
      afterEach(() => { mockFetch.mockReset(); });

      it.each([
        ['no permissions', { permissions: undefined }],
        ['permissions that are not a list', { permissions: 'storage' }],
        ['a permission that is not text', { permissions: ['storage', 1] }],
        ['no API version', { api: undefined }],
        ['an API version that is not a number', { api: '0.9' }],
      ])('refuses a release listed with %s, naming the marketplace and downloading nothing', async (_label, change) => {
        const dir = seedExisting('my-plugin');
        const zip = archive();
        const [plugin] = listing(zip);
        const incomplete = [{ ...plugin, releases: { '2.0.0': { ...plugin.releases['2.0.0'], ...change } } }];
        for (const [url, name] of [[OFFICIAL, 'the official marketplace'], [STORE.url, 'the marketplace "Store"']]) {
          _resetCache();
          saveMarketplaces([STORE]);
          serveRegistries(zip, { [OFFICIAL]: [], [STORE.url]: [], [url]: incomplete });
          const result = await installPlugin(request(zip));
          expect(result.success).toBe(false);
          expect(result.error).toContain(`its listing in ${name} is incomplete`);
        }
        expect(downloads()).toEqual([]);
        expect(readVersion(dir)).toBe('1.0.0');
        expectStagingClean();
      });

      it('installs from a complete listing when another marketplace lists the same release incompletely', async () => {
        const zip = archive();
        const [plugin] = listing(zip);
        const incomplete = [{ ...plugin, releases: { '2.0.0': { ...plugin.releases['2.0.0'], permissions: undefined } } }];
        for (const [first, second] of [[incomplete, listing(zip)], [listing(zip), incomplete]]) {
          _resetCache();
          saveMarketplaces([STORE]);
          serveRegistries(zip, { [OFFICIAL]: first, [STORE.url]: second });
          await fetchRegistry(); // The other marketplace isn't fetched yet, and is still asked.
          expect(await installPlugin(request(zip))).toEqual({ success: true });
        }
      });

      it.each<[string, { permissions?: string[]; api?: number }]>([
        ['permissions', { permissions: ['storage', 'logging'] }],
        ['API version', { api: 0.8 }],
      ])('refuses a release whose listed %s changed after it was shown', async (_label, change) => {
        const dir = seedExisting('my-plugin');
        const zip = makeZip({ 'manifest.json': JSON.stringify({ ...manifest('my-plugin', '2.0.0', change.permissions), engine: { api: change.api ?? 0.9 } }) });
        const [plugin] = listing(zip);
        serveRegistries(zip, { [OFFICIAL]: [plugin] });
        await fetchRegistry();
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
        serveRegistries(zip, { [OFFICIAL]: [{ ...plugin, releases: { '2.0.0': { ...plugin.releases['2.0.0'], ...change } } }] });

        const result = await installPlugin({ ...request(zip), api: 0.9, permissions: ['storage'] });

        expect(result.success).toBe(false);
        expect(result.error).toContain('its listing in the official marketplace changed after you opened the marketplace. Reopen the marketplace');
        expect(downloads()).toEqual([]);
        expect(readVersion(dir)).toBe('1.0.0');
        expectStagingClean();
      });

      it('installs a release listed as it was shown, in any permission order', async () => {
        const zip = makeZip({ 'manifest.json': JSON.stringify(manifest('my-plugin', '2.0.0', ['storage', 'logging'])) });
        serve(zip);
        await listRelease(request(zip), { permissions: ['logging', 'storage'] });
        expect(await installPlugin({ ...request(zip), api: 0.9, permissions: ['storage', 'logging'] })).toEqual({ success: true });
      });

      it('installs an official release while another marketplace does not answer', async () => {
        const zip = archive();
        saveMarketplaces([STORE]);
        serveRegistries(zip, { [OFFICIAL]: listing(zip) });
        const answer = mockFetch.getMockImplementation()!;
        mockFetch.mockImplementation((url: string) => (url === STORE.url ? new Promise(() => {}) : answer(url)));
        expect(await installPlugin(request(zip))).toEqual({ success: true });
      });

      it('installs a release listed with no permissions only when its archive asks for none', async () => {
        const asksForNone = makeZip({ 'manifest.json': JSON.stringify(manifest('my-plugin', '2.0.0', [])) });
        serve(asksForNone);
        expect(await installListed(request(asksForNone), { permissions: [] })).toEqual({ success: true });

        const asksForStorage = archive();
        serve(asksForStorage);
        expect((await installListed(request(asksForStorage), { permissions: [] })).error).toContain('permissions do not match its listing');
      });

      it('fetches a registry again once its copy is old, and refuses a release no longer listed', async () => {
        const zip = archive();
        serveRegistries(zip, { [OFFICIAL]: listing(zip) });
        await fetchRegistry();
        const later = Date.now() + 6 * 60_000;
        vi.spyOn(Date, 'now').mockReturnValue(later);

        serveRegistries(zip, {});
        expect((await installPlugin(request(zip))).error).toContain("couldn't be loaded");
        serveRegistries(zip, { [OFFICIAL]: [] });
        expect((await installPlugin(request(zip))).error).toContain('no plugin marketplace you use lists this exact release');
        expect(downloads()).toEqual([]);

        _resetCache();
        serveRegistries(zip, { [OFFICIAL]: listing(zip) });
        expect(await installPlugin(request(zip))).toEqual({ success: true });
      });

      it.each([
        ['another id', { pluginId: 'other-plugin' }],
        ['another version', { version: '2.0.1' }],
        ['another address', { assetUrl: 'https://example.com/other.zip' }],
        ['another checksum', { sha256: 'a'.repeat(64) }],
        ['a version named like an object member', { version: 'constructor' }],
      ])('refuses a request with %s, downloading nothing', async (_label, change) => {
        const dir = seedExisting('my-plugin');
        const zip = archive();
        serveRegistries(zip, { [OFFICIAL]: listing(zip) });
        await fetchRegistry();

        const result = await installPlugin({ ...request(zip), ...change });

        expect(result.success).toBe(false);
        expect(result.error).toContain('no plugin marketplace you use lists this exact release');
        expect(downloads()).toEqual([]);
        expect(readVersion(dir)).toBe('1.0.0');
        expectStagingClean();
      });

      it.each([['official', OFFICIAL], ['custom', STORE.url]])('fetches the registries when none has been fetched, and installs from the %s one', async (_kind, url) => {
        const zip = archive();
        saveMarketplaces([STORE]);
        serveRegistries(zip, { [OFFICIAL]: [], [STORE.url]: [], [url]: listing(zip) });
        expect(await installPlugin(request(zip))).toEqual({ success: true });
      });

      it('installs from a custom marketplace while the official registry cannot be loaded', async () => {
        const zip = archive();
        saveMarketplaces([STORE]);
        serveRegistries(zip, { [STORE.url]: listing(zip) });
        expect(await installPlugin(request(zip))).toEqual({ success: true });
      });

      it('says why when the registries cannot be loaded', async () => {
        const zip = archive();
        serveRegistries(zip, {});
        const result = await installPlugin(request(zip));
        expect(result.success).toBe(false);
        expect(result.error).toContain("couldn't be loaded: Failed to fetch registry: 404 Not Found. Check your connection, then try again.");
        expect(downloads()).toEqual([]);
      });

      it.each([['turned off', [{ id: 'cm-1', name: 'Store', url: 'https://example.com/registry.json', enabled: false }]], ['removed', []]])('refuses a release only a marketplace since %s lists', async (_label, saved) => {
        const zip = archive();
        saveMarketplaces([STORE]);
        serveRegistries(zip, { [OFFICIAL]: [], [STORE.url]: listing(zip) });
        await fetchCustomRegistry(STORE);
        saveMarketplaces(saved);
        const result = await installPlugin(request(zip));
        expect(result.success).toBe(false);
        expect(result.error).toContain('no plugin marketplace you use lists this exact release');
        expect(downloads()).toEqual([]);
      });

      it('installs a preview release while preview plugins are on, and not once they are off', async () => {
        const zip = archive();
        serveRegistries(zip, { [OFFICIAL]: [], [OFFICIAL.replace('registry.json', 'preview-registry.json')]: listing(zip) });
        await saveMarketplaceSettings({ showBetaPlugins: true });
        try { expect(await installPlugin(request(zip))).toEqual({ success: true }); }
        finally { await saveMarketplaceSettings({ showBetaPlugins: false }); }
        expect((await installPlugin(request(zip))).error).toContain('no plugin marketplace you use lists this exact release');
      });
    });
  });

  describe('successful installs', () => {
    it('replaces an existing install only after the new one validates', async () => {
      const dir = seedExisting('my-plugin');
      const zip = makeZip({
        'my-plugin/manifest.json': JSON.stringify(manifest()),
        'my-plugin/main.js': 'export {}',
      });
      serve(zip);

      const result = await installListed({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://example.com/p.zip', sha256: sha(zip) });

      expect(result).toEqual({ success: true });
      expect(readVersion(dir)).toBe('2.0.0');
      // Single top-level folder was hoisted
      expect(fs.existsSync(path.join(dir, 'main.js'))).toBe(true);
      // Old files do not linger
      expect(fs.existsSync(path.join(dir, 'old-only.txt'))).toBe(false);
      expect(fs.existsSync(path.join(dir, '.marketplace'))).toBe(true);
      // Plugins root contains only the plugin itself — no staging/temp artifacts
      expect(fs.readdirSync(pluginsDir())).toEqual(['my-plugin']);
      expectStagingClean();
    });

    it('performs a fresh install', async () => {
      const zip = makeZip({ 'manifest.json': JSON.stringify(manifest('new-plugin', '1.0.0')) });
      serve(zip);

      const result = await installListed({ pluginId: 'new-plugin', version: '1.0.0', assetUrl: 'https://example.com/p.zip', sha256: sha(zip) });

      expect(result).toEqual({ success: true });
      const dir = path.join(pluginsDir(), 'new-plugin');
      expect(readVersion(dir)).toBe('1.0.0');
      expect(fs.existsSync(path.join(dir, '.marketplace'))).toBe(true);
      expect(fs.readdirSync(pluginsDir())).toEqual(['new-plugin']);
      expectStagingClean();
    });
  });
  describe('reviewed remote execution through the shared local installer', () => {
    const execution = () => ({ check: vi.fn(), progress: vi.fn(), expected: { api: 0.9, permissions: ['storage'], installedIdentity: installedPluginIdentity('my-plugin') } });
    it('publishes exactly the reviewed inert archive and returns its inspected installation identity', async () => {
      seedExisting('my-plugin'); const reviewed = execution(); const zip = makeZip({ 'manifest.json': JSON.stringify(manifest()), 'main.js': '// inert reviewed bytes' }); serve(zip);
      const result = await installPlugin({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://fixture.invalid/plugin.zip', sha256: sha(zip) }, reviewed);
      expect(result).toMatchObject({ success: true, disposition: 'committed', installedIdentity: installedPluginIdentity('my-plugin') });
      expect(fs.readFileSync(path.join(pluginsDir(), 'my-plugin', 'main.js'), 'utf8')).toBe('// inert reviewed bytes'); expectStagingClean();
    });
    it.each(['same-manifest replacement', 'changed executable bytes'])('refuses %s against the reviewed installation', async kind => {
      const dir = seedExisting('my-plugin'); const reviewed = execution(); const old = fs.readFileSync(path.join(dir, 'manifest.json'));
      if (kind === 'same-manifest replacement') { fs.renameSync(dir, `${dir}-old`); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'manifest.json'), old); fs.writeFileSync(path.join(dir, 'old-only.txt'), 'v1'); }
      else fs.writeFileSync(path.join(dir, 'old-only.txt'), 'changed inert executable bytes');
      expect(await installPlugin({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://fixture.invalid/plugin.zip', sha256: 'a'.repeat(64) }, reviewed)).toMatchObject({ success: false, error: 'stale_installed_plugin' });
      expect(mockFetch).not.toHaveBeenCalled();
    });
    it('reports unknown after publication if original authority is lost, without claiming a precommit refusal', async () => {
      seedExisting('my-plugin'); const reviewed = execution(); const zip = makeZip({ 'manifest.json': JSON.stringify(manifest()), 'main.js': '// inert reviewed bytes' }); serve(zip);
      reviewed.check.mockImplementation(() => { if (readVersion(path.join(pluginsDir(), 'my-plugin')) === '2.0.0') throw new Error('retired after publication'); });
      // During the backup interval the destination is absent, so only inspect an existing destination.
      reviewed.check.mockImplementation(() => { const dir = path.join(pluginsDir(), 'my-plugin'); if (fs.existsSync(path.join(dir, 'manifest.json')) && readVersion(dir) === '2.0.0') throw new Error('retired after publication'); });
      expect(await installPlugin({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://fixture.invalid/plugin.zip', sha256: sha(zip) }, reviewed)).toMatchObject({ success: false, disposition: 'unknown' });
      expect(readVersion(path.join(pluginsDir(), 'my-plugin'))).toBe('2.0.0');
    });
    it('refuses a different artifact ID/version/permissions and leaves the original install intact', async () => {
      const dir = seedExisting('my-plugin');
      for (const body of [manifest('other-plugin'), manifest('my-plugin', '3.0.0'), manifest('my-plugin', '2.0.0', ['storage', 'process'])]) {
        const zip = makeZip({ 'manifest.json': JSON.stringify(body), 'main.js': '// inert fixture' }); serve(zip);
        const result = await installPlugin({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://fixture.invalid/plugin.zip', sha256: sha(zip) }, execution());
        expect(result).toMatchObject({ success: false, error: 'reviewed_artifact_manifest_mismatch' });
        expect(readVersion(dir)).toBe('1.0.0'); expectStagingClean();
      }
    });
    it('refuses a stale installed identity before downloading', async () => {
      const dir = seedExisting('my-plugin'); const reviewed = execution();
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'my-plugin', version: 'competing-version' }));
      expect(await installPlugin({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://fixture.invalid/plugin.zip', sha256: 'a'.repeat(64) }, reviewed)).toMatchObject({ success: false, error: 'stale_installed_plugin' });
      expect(mockFetch).not.toHaveBeenCalled(); expect(readVersion(dir)).toBe('competing-version');
    });
    it('restores the old install when authority is revoked after moving it aside', async () => {
      const dir = seedExisting('my-plugin'); const zip = makeZip({ 'manifest.json': JSON.stringify(manifest()), 'main.js': '// inert fixture' }); serve(zip);
      let allowed = true; const reviewed = execution(); reviewed.check.mockImplementation(() => { if (!allowed) throw new Error('revoked'); });
      reviewed.check.mockImplementation(() => {
        const previousMoved = fs.existsSync(stagingRoot()) && fs.readdirSync(stagingRoot()).some(name => fs.existsSync(path.join(stagingRoot(), name, 'previous')));
        if (previousMoved && !fs.existsSync(dir)) { allowed = false; throw new Error('revoked'); }
        if (!allowed) throw new Error('revoked');
      });
      expect(await installPlugin({ pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://fixture.invalid/plugin.zip', sha256: sha(zip) }, reviewed)).toMatchObject({ success: false });
      expect(readVersion(dir)).toBe('1.0.0'); expect(fs.readFileSync(path.join(dir, 'old-only.txt'), 'utf8')).toBe('v1'); expectStagingClean();
    });
    it('serializes a local install and refuses a queued stale remote update without a second download', async () => {
      seedExisting('my-plugin'); const reviewed = execution();
      const zip = makeZip({ 'manifest.json': JSON.stringify(manifest()), 'main.js': '// inert fixture' });
      let release!: () => void;
      mockFetch.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { ok: true, arrayBuffer: async () => zip }; });
      const req = { pluginId: 'my-plugin', version: '2.0.0', assetUrl: 'https://fixture.invalid/plugin.zip', sha256: sha(zip) };
      await listRelease(req);
      const local = installPlugin(req); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      const remote = installPlugin(req, reviewed); expect(mockFetch).toHaveBeenCalledTimes(1);
      release(); expect(await local).toEqual({ success: true });
      expect(await remote).toMatchObject({ success: false, error: 'stale_installed_plugin' }); expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

});
