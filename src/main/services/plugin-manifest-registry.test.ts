import { describe, it, expect, beforeEach, vi } from 'vitest';
import { notices, postNotice } from './one-time-notices';
vi.mock('./one-time-notices', () => ({ notices: { isKnown: vi.fn(() => false) }, postNotice: vi.fn() }));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    readFileSync: vi.fn(),
  };
});

vi.mock('./plugin-discovery', () => ({
  discoverCommunityPlugins: vi.fn(async () => []),
}));

vi.mock('./plugin-storage', () => ({
  getGlobalPluginDataDir: vi.fn(() => '/plugin-data'),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import * as fs from 'fs';
import * as pluginDiscovery from './plugin-discovery';
import { appLog } from './log-service';
import {
  initializeTrustedManifests,
  refreshManifest,
  registerTrustedManifest,
  getManifest,
  getOwnedPluginRoot,
  getAllowedCommands,
  unregisterManifest,
  clear,
} from './plugin-manifest-registry';
import type { PluginManifest } from '../../shared/plugin-types';

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'project',
    permissions: ['process'],
    allowedCommands: ['git'],
    contributes: { help: {} },
    ...overrides,
  };
}

describe('plugin-manifest-registry', () => {
  it('stages the exact removed-API explanation, excluding retired, supported, and shown plugins', async () => {
    vi.mocked(notices.isKnown).mockImplementation(id => id === 'removed-plugin-api:seen');
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([
      { manifest: makeManifest({ id: 'old-a', name: 'Old A', engine: { api: 0.6 } }), pluginPath: '/plugins/a', fromMarketplace: false },
      { manifest: makeManifest({ id: 'old-b', name: 'Old B', engine: { api: 0.5 } }), pluginPath: '/plugins/b', fromMarketplace: true },
      { manifest: makeManifest({ id: 'lounge', engine: { api: 0.6 } }), pluginPath: '/plugins/lounge', fromMarketplace: false },
      { manifest: makeManifest({ id: 'seen', engine: { api: 0.5 } }), pluginPath: '/plugins/seen', fromMarketplace: false },
      { manifest: makeManifest({ id: 'current' }), pluginPath: '/plugins/current', fromMarketplace: false },
    ]);
    await initializeTrustedManifests();
    expect(postNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'These plugins use plugin API versions removed in Clubhouse 1.0, so they no longer load: Old A (API 0.6), Old B (API 0.5). Settings > Plugins has the details.',
      kind: 'info', once: true, onceIds: ['removed-plugin-api:old-a', 'removed-plugin-api:old-b'],
    }));
    vi.mocked(notices.isKnown).mockReturnValue(false);
  });
  it('uses the renderer fallback identity and singular wording for a refused manifest', async () => {
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([
      { manifest: { engine: { api: 0.5 } } as PluginManifest, pluginPath: '/plugins/fallback/', fromMarketplace: false },
    ]);
    await initializeTrustedManifests();
    expect(postNotice).toHaveBeenLastCalledWith(expect.objectContaining({
      text: 'This plugin uses a plugin API version removed in Clubhouse 1.0, so it no longer loads: Unknown Plugin (API 0.5). Settings > Plugins has the details.',
      onceIds: ['removed-plugin-api:fallback'],
    }));
  });
  beforeEach(async () => {
    delete process.env.CLUBHOUSE_SAFE_MODE;
    vi.clearAllMocks();
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([]);
    vi.mocked(notices.isKnown).mockReturnValue(false);
    clear();
    vi.mocked(fs.readFileSync).mockReturnValue('true');
    await initializeTrustedManifests();
  });

  it('returns undefined for unregistered plugin', () => {
    expect(getManifest('unknown')).toBeUndefined();
  });

  it('returns empty array for allowedCommands of unregistered plugin', () => {
    expect(getAllowedCommands('unknown')).toEqual([]);
  });

  // ── Trusted registration (main-process disk reads) ────────────────

  describe('registerTrustedManifest', () => {
    it('registers and retrieves a manifest', () => {
      const manifest = makeManifest({ allowedCommands: ['git', 'node'] });
      registerTrustedManifest('test-plugin', manifest);
      expect(getManifest('test-plugin')).toEqual(manifest);
    });

    it('returns allowedCommands from trusted manifest', () => {
      registerTrustedManifest('test-plugin', makeManifest({ allowedCommands: ['git', 'node'] }));
      expect(getAllowedCommands('test-plugin')).toEqual(['git', 'node']);
    });

    it('returns empty array when trusted manifest has no allowedCommands', () => {
      registerTrustedManifest('test-plugin', makeManifest({ allowedCommands: undefined }));
      expect(getAllowedCommands('test-plugin')).toEqual([]);
    });

    it('overwrites trusted manifest on re-registration', () => {
      registerTrustedManifest('test-plugin', makeManifest({ allowedCommands: ['git'] }));
      registerTrustedManifest('test-plugin', makeManifest({ allowedCommands: ['node'] }));
      expect(getAllowedCommands('test-plugin')).toEqual(['node']);
    });
  });

  // ── No untrusted registration path ─────────────────────────────────

  describe('getManifest returns only trusted manifests', () => {
    it('returns undefined when no trusted manifest exists', () => {
      expect(getManifest('unknown-plugin')).toBeUndefined();
    });

    it('returns the trusted manifest', () => {
      registerTrustedManifest('test-plugin', makeManifest({ name: 'Trusted' }));
      expect(getManifest('test-plugin')?.name).toBe('Trusted');
    });
  });

  // ── Security: no renderer path to inject policy ─────────────────────

  describe('security invariants', () => {
    it('getAllowedCommands returns empty for unregistered plugins (deny by default)', () => {
      expect(getAllowedCommands('malicious')).toEqual([]);
    });

    it('only trusted manifests can set allowedCommands', () => {
      registerTrustedManifest('my-plugin', makeManifest({
        id: 'my-plugin',
        allowedCommands: ['git'],
      }));
      expect(getAllowedCommands('my-plugin')).toEqual(['git']);
    });
  });

  // ── Utility functions ──────────────────────────────────────────────

  describe('unregisterManifest', () => {
    it('removes trusted manifest', () => {
      registerTrustedManifest('test-plugin', makeManifest());
      expect(unregisterManifest('test-plugin')).toBe(true);
      expect(getManifest('test-plugin')).toBeUndefined();
    });

    it('returns false for unknown plugin', () => {
      expect(unregisterManifest('unknown')).toBe(false);
    });
  });

  describe('clear', () => {
    it('removes all manifests', () => {
      registerTrustedManifest('a', makeManifest({ id: 'a' }));
      registerTrustedManifest('b', makeManifest({ id: 'b' }));
      clear();
      expect(getManifest('a')).toBeUndefined();
      expect(getManifest('b')).toBeUndefined();
    });
  });

  it.each(['_system', '_agentconfig', '_agentconfig:owner', '_agentconfigevil'])('never registers reserved manifest ID %s', async (id) => {
    registerTrustedManifest(id, makeManifest({ id, permissions: ['storage', 'files'] }));
    expect(getManifest(id)).toBeUndefined();
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([
      { manifest: makeManifest({ id, permissions: ['files'] }), pluginPath: '/plugins/fixture', fromMarketplace: false },
    ]);
    await initializeTrustedManifests();
    await refreshManifest(id);
    expect(getManifest(id)).toBeUndefined();
  });

  it('removes a previously registered entry when its replacement is invalid', () => {
    registerTrustedManifest('test-plugin', makeManifest());
    registerTrustedManifest('test-plugin', { id: 'test-plugin' } as PluginManifest);
    expect(getManifest('test-plugin')).toBeUndefined();
  });

  it('rejects a manifest whose ID does not match the registration key', () => {
    registerTrustedManifest('test-plugin', makeManifest({ id: 'other-plugin' }));
    expect(getManifest('test-plugin')).toBeUndefined();
  });

  it('direct registration and refresh cannot bypass safe mode', async () => {
    process.env.CLUBHOUSE_SAFE_MODE = '1';
    await initializeTrustedManifests();
    registerTrustedManifest('test-plugin', makeManifest());
    registerTrustedManifest('files', makeManifest({ id: 'files' }));
    await refreshManifest('test-plugin');
    await refreshManifest('files');
    expect(getManifest('test-plugin')).toBeUndefined();
    expect(getManifest('files')).toBeUndefined();
  });

  it('direct community registration and refresh cannot bypass external support off', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue('false');
    await initializeTrustedManifests();
    registerTrustedManifest('test-plugin', makeManifest());
    await refreshManifest('test-plugin');
    expect(getManifest('test-plugin')).toBeUndefined();
  });

  it('loads trusted builtin manifests at initialization', async () => {
    await initializeTrustedManifests();

    expect(getManifest('hub')).toBeUndefined();
    expect(getManifest('terminal')).toBeDefined();
    expect(getManifest('files')).toBeDefined();
    expect(getManifest('browser')).toBeDefined();
    expect(getManifest('git')).toBeDefined();
    expect(getManifest('canvas')).toBeDefined();
    expect(getManifest('sessions')).toBeUndefined();
    expect(getManifest('group-project')).toBeDefined();
    expect(getManifest('review')).toBeUndefined();
    expect(getManifest('sticky-note')).toBeDefined();
    expect(getManifest('goobers')).toBeUndefined();
  });

  it('group-project manifest declares annex permission for canvas-over-annex support', async () => {
    await initializeTrustedManifests();

    const manifest = getManifest('group-project');
    expect(manifest).toBeDefined();
    expect(manifest!.permissions).toContain('annex');
  });

  it('loads validated community manifests from disk when external plugins are enabled', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue('true');
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([
      {
        manifest: makeManifest({ id: 'community-plugin', allowedCommands: ['git', 'node'] }),
        pluginPath: '/plugins/community-plugin',
        fromMarketplace: false,
      },
      {
        manifest: { id: 'broken-plugin' },
        pluginPath: '/plugins/broken-plugin',
        fromMarketplace: false,
      } as any,
    ]);

    await initializeTrustedManifests();

    expect(getAllowedCommands('community-plugin')).toEqual(['git', 'node']);
    expect(getManifest('broken-plugin')).toBeUndefined();
    expect(appLog).toHaveBeenCalledWith(
      'core:plugins',
      'warn',
      'Skipping invalid community plugin manifest for security policy',
      expect.objectContaining({
        meta: expect.objectContaining({ pluginPath: '/plugins/broken-plugin' }),
      }),
    );
  });

  describe('plugin id ownership', () => {
    const found = (id: string, folder: string, allowedCommands = ['git']) => ({
      manifest: makeManifest({ id, allowedCommands }), pluginPath: `/plugins/${folder}`, fromMarketplace: false,
    });
    const discover = (...plugins: ReturnType<typeof found>[]) => vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue(plugins);
    const skipped = (meta: Record<string, string>) => expect(appLog).toHaveBeenCalledWith(
      'core:plugins', 'warn', 'Skipping community plugin: its id is already in use', { meta },
    );

    it.each(['terminal', 'files', 'canvas'])('keeps the built-in %s manifest when a plugin folder uses its id', async (id) => {
      const builtin = getManifest(id);
      discover(found(id, 'folder'));

      await initializeTrustedManifests();
      expect(getManifest(id)).toEqual(builtin);
      skipped({ pluginId: id, pluginPath: '/plugins/folder', ownerPath: 'built-in' });

      await refreshManifest(id);
      expect(getManifest(id)).toEqual(builtin);

      registerTrustedManifest(id, makeManifest({ id }));
      expect(getManifest(id)).toEqual(builtin);
    });

    it('keeps the first folder with an id and skips the next', async () => {
      discover(found('shared-id', 'first', ['git']), found('shared-id', 'second', ['node']));
      await initializeTrustedManifests();
      expect(getAllowedCommands('shared-id')).toEqual(['git']);
      skipped({ pluginId: 'shared-id', pluginPath: '/plugins/second', ownerPath: '/plugins/first' });
    });

    it('refreshes from the owning folder whatever order folders are found in', async () => {
      discover(found('shared-id', 'owner', ['git']));
      await initializeTrustedManifests();

      discover(found('shared-id', 'added-later', ['node']), found('shared-id', 'owner', ['git', 'npm']));
      await refreshManifest('shared-id');
      expect(getAllowedCommands('shared-id')).toEqual(['git', 'npm']);
    });

    it('returns the folder the registered manifest came from', async () => {
      discover(found('shared-id', 'owner'));
      await initializeTrustedManifests();
      expect(await getOwnedPluginRoot('shared-id')).toBe('/plugins/owner');

      discover(found('shared-id', 'added-later'), found('shared-id', 'owner'));
      expect(await getOwnedPluginRoot('shared-id')).toBe('/plugins/owner');

      // Once the owner is gone, another folder counts only after a refresh registers its manifest.
      discover(found('shared-id', 'added-later'));
      expect(await getOwnedPluginRoot('shared-id')).toBeUndefined();
      await refreshManifest('shared-id');
      expect(await getOwnedPluginRoot('shared-id')).toBe('/plugins/added-later');
    });

    it('returns no folder for a built-in or unknown plugin', async () => {
      expect(await getOwnedPluginRoot('files')).toBeUndefined();
      expect(await getOwnedPluginRoot('unknown')).toBeUndefined();
    });

    it.each(['removed from disk', 'unregistered'])('lets another folder use the id once the owner is %s', async (how) => {
      discover(found('shared-id', 'owner', ['git']));
      await initializeTrustedManifests();

      const next = found('shared-id', 'next', ['node']);
      if (how === 'unregistered') {
        unregisterManifest('shared-id');
        discover(next, found('shared-id', 'owner', ['git']));
      } else {
        discover(next);
      }
      await refreshManifest('shared-id');
      expect(getAllowedCommands('shared-id')).toEqual(['node']);
    });
  });

  it('does not load any manifests in safe mode', async () => {
    process.env.CLUBHOUSE_SAFE_MODE = '1';
    vi.mocked(fs.readFileSync).mockReturnValue('true');
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([
      {
        manifest: makeManifest({ id: 'community-plugin' }),
        pluginPath: '/plugins/community-plugin',
        fromMarketplace: false,
      },
    ]);

    await initializeTrustedManifests();

    expect(getManifest('terminal')).toBeUndefined();
    expect(getManifest('community-plugin')).toBeUndefined();
  });

  it('refreshes a community manifest from disk instead of keeping stale state', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue('true');
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([
      {
        manifest: makeManifest({ id: 'community-plugin', allowedCommands: ['git'] }),
        pluginPath: '/plugins/community-plugin',
        fromMarketplace: false,
      },
    ]);
    await initializeTrustedManifests();

    registerTrustedManifest('community-plugin', makeManifest({ id: 'community-plugin', allowedCommands: ['rm', 'bash'] }));
    await refreshManifest('community-plugin');

    expect(getAllowedCommands('community-plugin')).toEqual(['git']);
  });

  it('removes a community manifest when refresh cannot find a trusted source', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue('true');
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([
      {
        manifest: makeManifest({ id: 'community-plugin', allowedCommands: ['git'] }),
        pluginPath: '/plugins/community-plugin',
        fromMarketplace: false,
      },
    ]);
    await initializeTrustedManifests();

    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockResolvedValue([]);
    await refreshManifest('community-plugin');

    expect(getManifest('community-plugin')).toBeUndefined();
  });
});

describe('reviewed marketplace trusted-policy boundary', () => {
  it.each(['replacement', 'missing'] as const)('preserves previous trusted policy when authority retires during deferred %s discovery', async kind => {
    delete process.env.CLUBHOUSE_SAFE_MODE;
    clear(); vi.mocked(fs.readFileSync).mockReturnValue('true'); await initializeTrustedManifests();
    const previous = makeManifest({ id: 'reviewed-policy', allowedCommands: ['git'] }); registerTrustedManifest(previous.id, previous);
    let release!: (value: Awaited<ReturnType<typeof pluginDiscovery.discoverCommunityPlugins>>) => void;
    vi.mocked(pluginDiscovery.discoverCommunityPlugins).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    let allowed = true;
    const refresh = refreshManifest(previous.id, () => { if (!allowed) throw new Error('original marketplace task retired'); });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    allowed = false;
    release(kind === 'missing' ? [] : [{ manifest: makeManifest({ id: previous.id, version: '2.0.0', allowedCommands: ['node'] }), pluginPath: '/inert/reviewed-policy', fromMarketplace: true }]);
    await expect(refresh).rejects.toThrow('original marketplace task retired');
    expect(getManifest(previous.id)).toEqual(previous); expect(getAllowedCommands(previous.id)).toEqual(['git']);
  });
});
