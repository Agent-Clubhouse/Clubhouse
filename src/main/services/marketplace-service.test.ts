import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn((): string[] => []),
  statSync: vi.fn(),
  rmSync: vi.fn(),
  rmdirSync: vi.fn(),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

vi.mock('fs/promises', () => ({
  mkdir: vi.fn(async () => undefined),
  mkdtemp: vi.fn(async (prefix: string) => `${prefix}staging`),
  writeFile: vi.fn(async () => undefined),
  readFile: vi.fn(async () => { throw new Error('ENOENT'); }),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isDirectory: () => false })),
  rm: vi.fn(async () => undefined),
  rmdir: vi.fn(async () => undefined),
  rename: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  unlink: vi.fn(async () => undefined),
}));

const mockExtractAllTo = vi.fn();
vi.mock('adm-zip', () => ({
  default: vi.fn(function () {
    return { extractAllTo: mockExtractAllTo };
  }),
}));

vi.mock('./custom-marketplace-service', () => ({ listCustomMarketplaces: vi.fn(async (): Promise<unknown[]> => []) }));

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import AdmZip from 'adm-zip';
import {
  fetchRegistry,
  fetchCustomRegistry,
  fetchAllRegistries,
  installPlugin,
  _resetCache,
} from './marketplace-service';
import { installListed } from './__fixtures__/listed-plugin-release';

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const sampleRegistry = {
  version: 1,
  updated: '2025-01-01T00:00:00Z',
  plugins: [
    {
      id: 'test-plugin',
      name: 'Test Plugin',
      description: 'A test plugin',
      author: 'Test Author',
      official: true,
      repo: 'https://github.com/test/plugin',
      path: 'plugins/test',
      tags: ['test'],
      latest: '1.0.0',
      releases: {
        '1.0.0': {
          api: 0.9,
          asset: 'https://example.com/test-plugin-1.0.0.zip',
          sha256: 'abc123',
          permissions: ['storage', 'logging'],
          size: 1024,
        },
      },
    },
  ],
};

const sampleFeatured = {
  version: 1,
  updated: '2025-01-01T00:00:00Z',
  featured: [{ id: 'test-plugin', reason: 'Great plugin' }],
};

const sampleCustomRegistry = {
  version: 1,
  updated: '2025-01-01T00:00:00Z',
  plugins: [
    {
      id: 'custom-plugin',
      name: 'Custom Plugin',
      description: 'A private plugin',
      author: 'Private Author',
      official: false,
      repo: 'https://internal.example.com/custom-plugin',
      path: 'plugins/custom',
      tags: ['private'],
      latest: '2.0.0',
      releases: {
        '2.0.0': {
          api: 0.9,
          asset: 'https://internal.example.com/custom-plugin-2.0.0.zip',
          sha256: 'def456',
          permissions: ['storage'],
          size: 2048,
        },
      },
    },
  ],
};

describe('marketplace-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetCache();
  });

  describe('fetchRegistry', () => {
    it('fetches registry and featured JSON', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleFeatured,
        });

      const result = await fetchRegistry();
      expect(result.registry.plugins).toHaveLength(1);
      expect(result.registry.plugins[0].id).toBe('test-plugin');
      expect(result.featured!.featured).toHaveLength(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('throws on failed registry fetch', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      });

      await expect(fetchRegistry()).rejects.toThrow('Failed to fetch registry');
    });

    it('passes AbortSignal.timeout to fetch calls', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleFeatured,
        });

      await fetchRegistry();

      // Both fetch calls should include a signal option
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    it('returns null featured when featured.json fetch fails', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: 'Not Found',
        });

      const result = await fetchRegistry();
      expect(result.registry.plugins).toHaveLength(1);
      expect(result.featured).toBeNull();
    });

    it('returns cached result within TTL', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleFeatured,
        });

      const first = await fetchRegistry();
      const second = await fetchRegistry();

      // Only 2 calls total (registry + featured from first call)
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(second).toEqual(first);
    });
  });

  describe('a registry without a valid list of plugins', () => {
    const store = { id: 'cm-1', name: 'Store', url: 'https://store.example.com/registry.json', enabled: true };
    const other = { id: 'cm-2', name: 'Other', url: 'https://other.example.com/registry.json', enabled: true };

    it.each([['no list', { version: 1 }], ['a list that is not one', { version: 1, plugins: {} }], ['an entry that is not one', { version: 1, plugins: [null] }], ['nothing at all', null]])('is refused each time and leaves the other marketplaces listed, with %s', async (_label, bad) => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url === store.url) return { ok: true, status: 200, json: async () => bad };
        if (url === other.url) return { ok: true, status: 200, json: async () => sampleCustomRegistry };
        if (url.endsWith('/registry/registry.json')) return { ok: true, status: 200, json: async () => sampleRegistry };
        return { ok: false, status: 404 };
      });
      for (let load = 0; load < 2; load++) {
        const { custom, allPlugins } = await fetchAllRegistries([store, other]);
        expect(custom[0].error).toContain('no valid list of plugins');
        expect(custom[1].error).toBeUndefined();
        expect(allPlugins.map((p) => p.id)).toEqual(['test-plugin', 'custom-plugin']);
      }
    });

    it('is not kept for the official one either', async () => {
      mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ version: 1 }) });
      await expect(fetchRegistry()).rejects.toThrow('no valid list of plugins');
      await expect(fetchRegistry()).rejects.toThrow('no valid list of plugins');
    });
  });

  describe('fetchCustomRegistry', () => {
    it('fetches a custom registry from URL', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleCustomRegistry,
        })
        .mockResolvedValueOnce({
          ok: false, // featured not available
        });

      const result = await fetchCustomRegistry({
        id: 'cm-1',
        name: 'My Store',
        url: 'https://internal.example.com/registry/registry.json',
        enabled: true,
      });

      expect(result.registry.plugins).toHaveLength(1);
      expect(result.registry.plugins[0].id).toBe('custom-plugin');
    });

    it('passes AbortSignal.timeout to custom registry fetch calls', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleCustomRegistry,
        })
        .mockResolvedValueOnce({
          ok: false, // featured not available
        });

      await fetchCustomRegistry({
        id: 'cm-1',
        name: 'My Store',
        url: 'https://internal.example.com/registry/registry.json',
        enabled: true,
      });

      // Both fetch calls should include a signal option
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    it('throws on failed custom registry fetch', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
      });

      await expect(
        fetchCustomRegistry({
          id: 'cm-1',
          name: 'Private Store',
          url: 'https://private.example.com/registry.json',
          enabled: true,
        }),
      ).rejects.toThrow('Failed to fetch custom registry');
    });

    it('fetches a registry served from a loopback address', async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => sampleCustomRegistry })
        .mockResolvedValueOnce({ ok: false });

      const result = await fetchCustomRegistry({ id: 'cm-1', name: 'Local', url: 'http://127.0.0.1:8080/registry.json', enabled: true });
      expect(result.registry.plugins).toHaveLength(1);
    });

    it.each(['http://example.com/registry.json', 'file:///tmp/registry.json', 'ftp://example.com/registry.json', 'data:application/json,{}'])(
      'refuses a saved registry URL %s without fetching it',
      async (url) => {
        await expect(fetchCustomRegistry({ id: 'cm-1', name: 'Saved', url, enabled: true })).rejects.toThrow('must use https://');
        expect(mockFetch).not.toHaveBeenCalled();
      },
    );

    describe('redirects', () => {
      const marketplace = { id: 'cm-1', name: 'Redirected', url: 'https://example.com/store/registry.json', enabled: true };
      const redirect = (location?: string, status = 302) => ({
        ok: false, status, statusText: 'Redirect', headers: new Headers(location === undefined ? {} : { location }),
      });
      const file = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      const serveUrls = (responses: Record<string, unknown>) =>
        mockFetch.mockImplementation(async (url: string) => responses[url] ?? { ok: false, status: 404, statusText: 'Not Found' });
      const requested = () => mockFetch.mock.calls.map(([url]) => url);

      it.each([301, 302, 303, 307, 308])('follows a relative %i redirect on https', async (status) => {
        serveUrls({
          [marketplace.url]: redirect('../v2/registry.json', status),
          'https://example.com/v2/registry.json': file(sampleCustomRegistry),
        });

        const { registry } = await fetchCustomRegistry(marketplace);

        expect(registry.plugins.map((p) => p.id)).toEqual(['custom-plugin']);
        expect(requested().slice(0, 2)).toEqual([marketplace.url, 'https://example.com/v2/registry.json']);
        for (const [, init] of mockFetch.mock.calls) expect(init).toMatchObject({ redirect: 'manual' });
      });

      it('stops before requesting an http address, even one that leads back to https', async () => {
        serveUrls({
          [marketplace.url]: redirect('http://cdn.example.com/registry.json'),
          'http://cdn.example.com/registry.json': redirect('https://cdn.example.com/registry.json'),
          'https://cdn.example.com/registry.json': file(sampleCustomRegistry),
        });

        await expect(fetchCustomRegistry(marketplace)).rejects.toThrow('must use https://');
        expect(requested()).toEqual([marketplace.url]);
      });

      it('follows up to five redirects', async () => {
        const hop = (n: number) => `https://example.com/hop-${n}.json`;
        serveUrls({
          [marketplace.url]: redirect(hop(1)),
          ...Object.fromEntries([1, 2, 3, 4].map((n) => [hop(n), redirect(hop(n + 1))])),
          [hop(5)]: file(sampleCustomRegistry),
        });

        expect((await fetchCustomRegistry(marketplace)).registry.plugins).toHaveLength(1);
      });

      it('gives up on a redirect loop', async () => {
        serveUrls({ [marketplace.url]: redirect(marketplace.url) });
        await expect(fetchCustomRegistry(marketplace)).rejects.toThrow('redirected more than 5 times');
        expect(mockFetch).toHaveBeenCalledTimes(6);
      });

      it('refuses a redirect without a Location', async () => {
        serveUrls({ [marketplace.url]: redirect() });
        await expect(fetchCustomRegistry(marketplace)).rejects.toThrow('redirected without saying where');
      });

      it('checks featured.json redirects too, and loads the registry without it', async () => {
        const featuredUrl = 'https://example.com/store/featured.json';
        serveUrls({
          [marketplace.url]: file(sampleCustomRegistry),
          [featuredUrl]: redirect('http://cdn.example.com/featured.json'),
          'http://cdn.example.com/featured.json': file(sampleFeatured),
        });

        const { registry, featured } = await fetchCustomRegistry(marketplace);

        expect(registry.plugins).toHaveLength(1);
        expect(featured).toBeNull();
        expect(requested()).toEqual([marketplace.url, featuredUrl]);
      });

      it('follows an https redirect for featured.json', async () => {
        serveUrls({
          [marketplace.url]: file(sampleCustomRegistry),
          'https://example.com/store/featured.json': redirect('/featured.json'),
          'https://example.com/featured.json': file(sampleFeatured),
        });
        expect((await fetchCustomRegistry(marketplace)).featured).toEqual(sampleFeatured);
      });
    });

    it('caches custom registry results', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleCustomRegistry,
        })
        .mockResolvedValueOnce({
          ok: false,
        });

      const marketplace = {
        id: 'cm-1',
        name: 'My Store',
        url: 'https://internal.example.com/registry.json',
        enabled: true,
      };

      const first = await fetchCustomRegistry(marketplace);
      const second = await fetchCustomRegistry(marketplace);

      // Only 2 fetch calls total (registry + featured attempt from first call)
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(second.registry.plugins).toEqual(first.registry.plugins);
    });
  });

  describe('fetchAllRegistries', () => {
    it('merges official and custom registry plugins', async () => {
      // Official registry fetch (registry + featured)
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleFeatured,
        })
        // Custom registry fetch (registry + featured attempt)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleCustomRegistry,
        })
        .mockResolvedValueOnce({
          ok: false,
        });

      const result = await fetchAllRegistries([
        { id: 'cm-1', name: 'Private Store', url: 'https://private.example.com/registry.json', enabled: true },
      ]);

      expect(result.allPlugins).toHaveLength(2);
      expect(result.allPlugins[0].id).toBe('test-plugin');
      expect(result.allPlugins[0].marketplaceId).toBeUndefined();
      expect(result.allPlugins[1].id).toBe('custom-plugin');
      expect(result.allPlugins[1].marketplaceId).toBe('cm-1');
      expect(result.allPlugins[1].marketplaceName).toBe('Private Store');
    });

    it('leaves retired Workshop plugins out of every listing (#2756)', async () => {
      const retired = (id: string) => ({ ...sampleRegistry.plugins[0], id, name: id });
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: async () => ({ ...sampleRegistry, plugins: [...sampleRegistry.plugins, retired('lounge'), retired('kanboss')] }) })
        .mockResolvedValueOnce({ ok: true, json: async () => sampleFeatured })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ ...sampleCustomRegistry, plugins: [...sampleCustomRegistry.plugins, retired('bug-report')] }) })
        .mockResolvedValueOnce({ ok: false });

      const result = await fetchAllRegistries([
        { id: 'cm-1', name: 'Private Store', url: 'https://private.example.com/registry.json', enabled: true },
      ]);

      expect(result.allPlugins.map((p) => p.id)).toEqual(['test-plugin', 'custom-plugin']);
    });

    it('skips disabled custom marketplaces', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleFeatured,
        });

      const result = await fetchAllRegistries([
        { id: 'cm-1', name: 'Disabled Store', url: 'https://disabled.example.com/registry.json', enabled: false },
      ]);

      // Only official plugins, no custom fetch calls
      expect(result.allPlugins).toHaveLength(1);
      expect(mockFetch).toHaveBeenCalledTimes(2); // official registry + featured only
    });

    it('deduplicates plugins — official takes precedence', async () => {
      const duplicateCustomRegistry = {
        ...sampleCustomRegistry,
        plugins: [
          { ...sampleCustomRegistry.plugins[0], id: 'test-plugin' }, // same ID as official
        ],
      };

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleFeatured,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => duplicateCustomRegistry,
        })
        .mockResolvedValueOnce({
          ok: false,
        });

      const result = await fetchAllRegistries([
        { id: 'cm-1', name: 'Store', url: 'https://store.example.com/registry.json', enabled: true },
      ]);

      // Only 1 plugin — official version wins
      expect(result.allPlugins).toHaveLength(1);
      expect(result.allPlugins[0].marketplaceId).toBeUndefined(); // official
    });

    it('reports a saved marketplace with an unsupported URL and still loads the others', async () => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url === 'https://store.example.com/registry.json') return { ok: true, json: async () => sampleCustomRegistry };
        if (url.endsWith('/registry/registry.json')) return { ok: true, json: async () => sampleRegistry };
        return { ok: false };
      });

      const result = await fetchAllRegistries([
        { id: 'cm-1', name: 'Edited', url: 'http://edited.example.com/registry.json', enabled: true },
        { id: 'cm-2', name: 'Store', url: 'https://store.example.com/registry.json', enabled: true },
      ]);

      expect(result.allPlugins.map((p) => p.id)).toEqual(['test-plugin', 'custom-plugin']);
      expect(result.custom.map((c) => [c.marketplace.id, c.error])).toEqual([
        ['cm-1', expect.stringContaining('must use https://')],
        ['cm-2', undefined],
      ]);
      expect(mockFetch.mock.calls.map(([url]) => url)).not.toContain('http://edited.example.com/registry.json');
    });

    it('handles custom registry fetch failure gracefully', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleRegistry,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => sampleFeatured,
        })
        .mockRejectedValueOnce(new Error('Network error'));

      const result = await fetchAllRegistries([
        { id: 'cm-1', name: 'Bad Store', url: 'https://bad.example.com/registry.json', enabled: true },
      ]);

      // Official plugins still present
      expect(result.allPlugins).toHaveLength(1);
      // Custom entry has error
      expect(result.custom).toHaveLength(1);
      expect(result.custom[0].error).toBe('Network error');
    });
  });

  describe('installPlugin', () => {
    it('refuses a retired Workshop plugin by id, naming it, without downloading (#2756)', async () => {
      const result = await installPlugin({
        pluginId: 'kanboss',
        version: '1.0.0',
        assetUrl: 'https://example.com/kanboss.zip',
        sha256: 'abc123',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('KanBoss was retired');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('passes AbortSignal.timeout to plugin download fetch', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });

      await installListed({
        pluginId: 'test-plugin',
        version: '1.0.0',
        assetUrl: 'https://example.com/test.zip',
        sha256: 'abc123',
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/test.zip',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    it('returns error on download failure', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });

      const result = await installListed({
        pluginId: 'test-plugin',
        version: '1.0.0',
        assetUrl: 'https://example.com/test.zip',
        sha256: 'abc123',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Download failed');
    });

    it('returns error on SHA-256 mismatch', async () => {
      const buffer = Buffer.from('fake zip content');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      });

      const result = await installListed({
        pluginId: 'test-plugin',
        version: '1.0.0',
        assetUrl: 'https://example.com/test.zip',
        sha256: 'definitely-wrong-hash',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Integrity check failed');
    });

    it('returns error when manifest.json is missing after extraction', async () => {
      const crypto = await import('crypto');
      const buffer = Buffer.from('fake zip content');
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      });

      // fsp.access for manifest.json check — reject means file missing
      vi.mocked(fsp.access).mockRejectedValue(new Error('ENOENT'));
      vi.mocked(fsp.readdir).mockResolvedValue([] as any);

      const result = await installListed({
        pluginId: 'test-plugin',
        version: '1.0.0',
        assetUrl: 'https://example.com/test.zip',
        sha256: hash,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('manifest.json');
    });

    it('writes .marketplace marker after successful install', async () => {
      const crypto = await import('crypto');
      const buffer = Buffer.from('fake zip content');
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      });

      // fsp.access for manifest.json check — resolve means file exists
      vi.mocked(fsp.access).mockResolvedValue(undefined);
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
        id: 'test-plugin', name: 'Test Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'project', permissions: [], contributes: { help: {} },
      }));
      vi.mocked(fsp.readdir).mockResolvedValue([] as any);

      const result = await installListed({
        pluginId: 'test-plugin',
        version: '1.0.0',
        assetUrl: 'https://example.com/test.zip',
        sha256: hash,
      }, { permissions: [] });

      expect(result.success).toBe(true);
      // Verify .marketplace marker was written
      expect(fsp.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('.marketplace'),
        '',
        'utf-8',
      );
    });

    it('uses adm-zip for extraction instead of shell command', async () => {
      const crypto = await import('crypto');
      const buffer = Buffer.from('fake zip content');
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      });

      // fsp.access for manifest.json check — resolve means file exists
      vi.mocked(fsp.access).mockResolvedValue(undefined);
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
        id: 'test-plugin', name: 'Test Plugin', version: '1.0.0', engine: { api: 0.9 }, scope: 'project', permissions: [], contributes: { help: {} },
      }));
      vi.mocked(fsp.readdir).mockResolvedValue([] as any);

      const result = await installListed({
        pluginId: 'test-plugin',
        version: '1.0.0',
        assetUrl: 'https://example.com/test.zip',
        sha256: hash,
      }, { permissions: [] });

      expect(result.success).toBe(true);
      expect(AdmZip).toHaveBeenCalledWith(expect.stringContaining('test-plugin.tmp.zip'));
      expect(mockExtractAllTo).toHaveBeenCalledWith(expect.stringContaining('test-plugin'), true);
    });

    it('returns error when adm-zip extraction fails', async () => {
      const crypto = await import('crypto');
      const buffer = Buffer.from('fake zip content');
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      });

      vi.mocked(fs.existsSync).mockImplementation((p: any) => {
        const s = String(p);
        if (s.endsWith('.tmp.zip')) return true;
        return false;
      });

      mockExtractAllTo.mockImplementation(() => {
        throw new Error('Invalid or unsupported zip format');
      });

      const result = await installListed({
        pluginId: 'test-plugin',
        version: '1.0.0',
        assetUrl: 'https://example.com/test.zip',
        sha256: hash,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid or unsupported zip format');
    });
  });
});
