import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { ESLint } from 'eslint';
import { createPluginAPI } from './plugin-api-factory';
import { usePluginStore } from './plugin-store';
import { useProjectStore } from '../stores/projectStore';
import type { PluginManifest, PluginModule } from '../../shared/plugin-types';

// We need to mock window.clubhouse before importing plugin-loader
const mockPlugin = {
  startupMarkerRead: vi.fn(),
  startupMarkerWrite: vi.fn(),
  startupMarkerClear: vi.fn(),
  isSafeModeActive: vi.fn(),
  discoverCommunity: vi.fn(),
  storageRead: vi.fn(),
  storageWrite: vi.fn(),
  storageDelete: vi.fn(),
  storageList: vi.fn(),
  refreshManifestFromDisk: vi.fn(),
  setPendingApproval: vi.fn(),
};
const mockFile = { read: vi.fn(), write: vi.fn(), delete: vi.fn(), readTree: vi.fn() };
const mockGit = { info: vi.fn(), diff: vi.fn() };
const mockAgent = { listDurable: vi.fn(), killAgent: vi.fn() };
const mockPty = { kill: vi.fn() };

const mockApp = {
  getExperimentalSettings: vi.fn().mockResolvedValue({}),
  saveExperimentalSettings: vi.fn().mockResolvedValue(undefined),
};

Object.defineProperty(globalThis, 'window', {
  value: {
    clubhouse: {
      plugin: mockPlugin,
      file: mockFile,
      git: mockGit,
      agent: mockAgent,
      pty: mockPty,
      app: mockApp,
    },
    confirm: vi.fn(),
    prompt: vi.fn(),
  },
  writable: true,
});

// No plugin API or widget code is executed by these inert loader fixtures.
vi.mock('./plugin-api-factory', () => ({ createPluginAPI: vi.fn(() => ({ agents: {} })), computeWorkspaceRoot: vi.fn(() => '/inert/workspace') }));

// Mock the builtin module
vi.mock('./renderer-logger', () => ({ rendererLog: vi.fn() }));
const logLines = () => vi.mocked(rendererLog).mock.calls.map(([ns, level, msg]) => ({ ns, level, msg }));

vi.mock('./builtin', () => ({
  getBuiltinPlugins: vi.fn(() => []),
  getDefaultEnabledIds: vi.fn(() => new Set<string>()),
}));

// Mock dynamic-import module for community plugin loading tests
vi.mock('./dynamic-import', () => ({
  dynamicImportModule: vi.fn(),
}));

// Mock theme registry for pack plugin tests
vi.mock('../themes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../themes')>()),
  registerTheme: vi.fn(),
  unregisterTheme: vi.fn(),
}));

import {
  initializePluginSystem,
  activatePlugin,
  deactivatePlugin,
  startPlugin,
  stopPlugin,
  handleProjectSwitch,
  getActiveContext,
  getBuiltinProjectPluginIds,
  refreshCommunityPlugins,
  pluginSystemReady,
  hotReloadPlugin,
  approvePluginPermissions,
  rejectPluginPermissions,
  answerByTurningOn,
  _resetActiveContexts,
  _resetPluginSystemReady,
  withTimeout,
  retryPluginActivation,
  activationRetryDelay,
  PluginActivationTimeoutError,
  PLUGIN_IPC_TIMEOUT_MS,
  PLUGIN_ACTIVATE_TIMEOUT_MS,
  PLUGIN_DEACTIVATE_TIMEOUT_MS,
  MAX_ACTIVATION_ATTEMPTS,
  ACTIVATION_RETRY_BASE_MS,
  ACTIVATION_RETRY_MAX_MS,
} from './plugin-loader';
import { acceptPermissions, forgetPlugin } from './accepted-permissions';
import { getContextManifest } from './context-manifests';
import { _resetEnforcedViolations, handlePermissionViolation } from './plugin-api-shared';
import { _setPluginIsolationEnabledForTests } from './isolation/gate';
import { pluginFrameHost } from './isolation/frame-host';
import { pluginHotkeyRegistry } from './plugin-hotkeys';
import { dynamicImportModule } from './dynamic-import';
import { getBuiltinPlugins, getDefaultEnabledIds } from './builtin';
import { saveAppEnabled } from './system-storage';
import { registerTheme, unregisterTheme } from '../themes';
import { rendererLog } from './renderer-logger';

function makeManifest(overrides?: Partial<PluginManifest>): PluginManifest {
  return {
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'project',
    permissions: [],
    contributes: {
      help: { topics: [{ id: 'test', title: 'Test', content: 'Test help' }] },
    },
    ...overrides,
  };
}

function resetPluginStore(): void {
  usePluginStore.setState({
    plugins: {},
    projectEnabled: {},
    appEnabled: [],
    modules: {},
    safeModeActive: false,
    pluginSettings: {},
    externalPluginsEnabled: false,
  });
}

/** Turns a plugin on in the app, and in these projects. */
function switchOn(id: string, ...projectIds: string[]): void {
  const store = usePluginStore.getState();
  store.enableApp(id);
  for (const projectId of projectIds) store.enableForProject(projectId, id);
}

describe('plugin-loader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPluginStore();
    _resetActiveContexts();
    _resetPluginSystemReady();
    mockPlugin.startupMarkerRead.mockResolvedValue(null);
    mockPlugin.startupMarkerWrite.mockResolvedValue(undefined);
    mockPlugin.startupMarkerClear.mockResolvedValue(undefined);
    mockPlugin.isSafeModeActive.mockResolvedValue(false);
    mockPlugin.discoverCommunity.mockResolvedValue([]);
    mockPlugin.storageRead.mockResolvedValue(undefined);
    (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([]);
  });

  // ── initializePluginSystem ──────────────────────────────────────────

  describe('initializePluginSystem()', () => {
    it('discovers community plugins and registers them', async () => {
      const manifest = makeManifest({ id: 'community-1' });
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest, pluginPath: '/plugins/community-1', fromMarketplace: false },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        return undefined;
      });

      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(store.plugins['community-1']).toBeDefined();
      expect(store.plugins['community-1'].source).toBe('community');
      expect(store.plugins['community-1'].status).toBe('registered');
    });

    it('registers marketplace-installed plugins with marketplace source', async () => {
      const manifest = makeManifest({ id: 'market-1' });
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest, pluginPath: '/plugins/market-1', fromMarketplace: true },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        return undefined;
      });

      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(store.plugins['market-1']).toBeDefined();
      expect(store.plugins['market-1'].source).toBe('marketplace');
    });

    it('registers invalid community plugins as incompatible', async () => {
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: { id: 'bad-plugin' }, pluginPath: '/plugins/bad', fromMarketplace: false },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        return undefined;
      });

      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(store.plugins['bad-plugin']).toBeDefined();
      expect(store.plugins['bad-plugin'].status).toBe('incompatible');
    });

    it.each(['builtin-1', 'terminal'])('keeps built-in plugin %s when a community folder uses its id', async (id) => {
      const manifest = makeManifest({ id, name: 'Built-in' });
      const module: PluginModule = {};
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([{ manifest, module }]);
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id, name: 'Community' }), pluginPath: '/plugins/folder', fromMarketplace: false },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => req.key === 'external-plugins-enabled' ? true : undefined);

      await initializePluginSystem();

      expect(usePluginStore.getState().plugins[id]).toMatchObject({ manifest: { name: 'Built-in' }, source: 'builtin', status: 'registered' });
      expect(usePluginStore.getState().modules[id]).toBe(module);
      expect(mockPlugin.refreshManifestFromDisk).not.toHaveBeenCalled();
      expect(logLines()).toContainEqual(expect.objectContaining({ level: 'warn', msg: expect.stringContaining('belongs to a built-in plugin') }));
    });

    it('keeps the first of two community folders with the same id', async () => {
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'shared-id', name: 'First' }), pluginPath: '/plugins/first', fromMarketplace: false },
        { manifest: makeManifest({ id: 'shared-id', name: 'Second' }), pluginPath: '/plugins/second', fromMarketplace: true },
        { manifest: { id: 'shared-id' }, pluginPath: '/plugins/third', fromMarketplace: false },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => req.key === 'external-plugins-enabled' ? true : undefined);

      await initializePluginSystem();

      expect(usePluginStore.getState().plugins['shared-id']).toMatchObject({ manifest: { name: 'First' }, pluginPath: '/plugins/first', status: 'registered' });
      expect(mockPlugin.refreshManifestFromDisk).toHaveBeenCalledTimes(1);
      expect(logLines().filter((l) => l.msg.includes('already registered from /plugins/first'))).toHaveLength(2);
    });

    it('refuses a community plugin on a removed API, naming the version, and keeps the version on its entry (#2757)', async () => {
      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: { id: 'old-tool', name: 'Old Tool', version: '1.2.0', engine: { api: 0.6 }, scope: 'project', permissions: [], contributes: { help: {} } },
          pluginPath: '/plugins/old-tool',
          fromMarketplace: true,
        },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        return undefined;
      });

      await initializePluginSystem();

      const entry = usePluginStore.getState().plugins['old-tool'];
      expect(entry.status).toBe('incompatible');
      expect(entry.manifest.engine.api).toBe(0.6);
      expect(entry.error).toBe("This plugin uses plugin API 0.6, which was removed in Clubhouse 1.0. Clubhouse loads plugins built for API 0.7, 0.8 or 0.9. Install an update built for one of those, or ask the plugin's author for one.");
    });

    it('registers an installed retired Workshop plugin as incompatible, saying why, and never activates it (#2756)', async () => {
      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: { id: 'lounge', name: 'Lounge', version: '2.1.0', engine: { api: 0.6 }, scope: 'app', permissions: [], contributes: { help: {} } },
          pluginPath: '/plugins/lounge',
          fromMarketplace: true,
        },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        if (req.key === 'app-enabled') return ['lounge'];
        return undefined;
      });

      await initializePluginSystem();

      // Retirement wins over the API version: one message, about the retirement.
      const entry = usePluginStore.getState().plugins['lounge'];
      expect(entry.status).toBe('incompatible');
      expect(entry.manifest.name).toBe('Lounge');
      expect(entry.error).toContain('Lounge was retired');
      expect(entry.error).not.toContain('plugin API 0.6');
      expect(usePluginStore.getState().modules['lounge']).toBeUndefined();
    });

    it.each(['review', 'goobers'])('loads a profile saved with the removed %s plugin enabled without errors or rewriting it (#5495, #4720)', async (id) => {
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'app-enabled') return [id];
        return undefined;
      });

      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(store.plugins[id]).toBeUndefined();
      expect(store.modules[id]).toBeUndefined();
      expect(mockPlugin.storageWrite.mock.calls.map(([req]) => req.key).filter((key) => !key.startsWith('accepted-plugin-permissions'))).toEqual([]);
      expect(mockPlugin.storageDelete).not.toHaveBeenCalled();
      expect(logLines().filter((l) => l.level === 'error' || l.level === 'warn')).toEqual([]);
    });

    it('activates safe mode when main reports safe mode active', async () => {
      mockPlugin.isSafeModeActive.mockResolvedValue(true);

      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(store.safeModeActive).toBe(true);
      // Should not discover community plugins
      expect(mockPlugin.discoverCommunity).not.toHaveBeenCalled();
    });

    it('does not activate safe mode when main reports it inactive', async () => {
      mockPlugin.isSafeModeActive.mockResolvedValue(false);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        return undefined;
      });

      await initializePluginSystem();

      expect(usePluginStore.getState().safeModeActive).toBe(false);
      expect(mockPlugin.discoverCommunity).toHaveBeenCalled();
    });

    it('loads app-enabled config from storage', async () => {
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        if (req.key === 'app-enabled') return ['plugin-a', 'plugin-b'];
        return undefined;
      });

      await initializePluginSystem();

      expect(usePluginStore.getState().appEnabled).toEqual(['plugin-a', 'plugin-b']);
    });

    it('handles missing app-enabled config gracefully', async () => {
      mockPlugin.storageRead.mockRejectedValue(new Error('no config'));

      await initializePluginSystem();

      // Should not crash, appEnabled remains default
      expect(usePluginStore.getState().appEnabled).toEqual([]);
    });

    it('clears startup marker after successful init', async () => {
      await initializePluginSystem();
      expect(mockPlugin.startupMarkerClear).toHaveBeenCalled();
    });

    it('ignores a stale startup marker when main reports safe mode inactive', async () => {
      // "Try Again Normally": main decided against safe mode, so a leftover
      // marker must not put the renderer into safe mode.
      mockPlugin.startupMarkerRead.mockResolvedValue({ timestamp: Date.now(), attempt: 3, lastEnabledPlugins: [] });
      mockPlugin.isSafeModeActive.mockResolvedValue(false);

      await initializePluginSystem();

      expect(usePluginStore.getState().safeModeActive).toBe(false);
      expect(mockPlugin.startupMarkerWrite).toHaveBeenCalled();
    });

    it('enters safe mode with no marker when main reports safe mode active', async () => {
      // "Start in Safe Mode" / --safe-mode: main clears the marker but the
      // renderer must still skip plugin loading.
      mockPlugin.startupMarkerRead.mockResolvedValue(null);
      mockPlugin.isSafeModeActive.mockResolvedValue(true);

      await initializePluginSystem();

      expect(usePluginStore.getState().safeModeActive).toBe(true);
      expect(mockPlugin.startupMarkerWrite).not.toHaveBeenCalled();
    });

    it('does not clear startup marker in safe mode', async () => {
      mockPlugin.isSafeModeActive.mockResolvedValue(true);

      await initializePluginSystem();

      expect(mockPlugin.startupMarkerClear).not.toHaveBeenCalled();
    });

    it('writes startup marker before plugin activation', async () => {
      const appManifest = makeManifest({ id: 'app-plug', scope: 'app' });
      const mod: PluginModule = { activate: vi.fn() };
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([{ manifest: appManifest, module: mod }]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(new Set(['app-plug']));

      await initializePluginSystem();

      expect(mockPlugin.startupMarkerWrite).toHaveBeenCalled();
      // Marker should include the enabled plugin list
      const writeArgs = mockPlugin.startupMarkerWrite.mock.calls[0][0];
      expect(writeArgs).toContain('app-plug');
    });

    it('writes startup marker before activation, clears after', async () => {
      const callOrder: string[] = [];
      mockPlugin.startupMarkerWrite.mockImplementation(async () => {
        callOrder.push('write');
      });
      mockPlugin.startupMarkerClear.mockImplementation(async () => {
        callOrder.push('clear');
      });

      await initializePluginSystem();

      expect(callOrder).toEqual(['write', 'clear']);
    });

    it('does not write startup marker in safe mode', async () => {
      mockPlugin.isSafeModeActive.mockResolvedValue(true);

      await initializePluginSystem();

      expect(mockPlugin.startupMarkerWrite).not.toHaveBeenCalled();
    });

    // ── Built-in plugin registration ────────────────────────────────

    it('registers built-in plugins', async () => {
      const manifest = makeManifest({ id: 'builtin-1', scope: 'app' });
      const module: PluginModule = { activate: vi.fn() };
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([{ manifest, module }]);

      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(store.plugins['builtin-1']).toBeDefined();
      expect(store.plugins['builtin-1'].source).toBe('builtin');
      expect(store.plugins['builtin-1'].status).toBe('registered');
    });

    it('sets module directly for built-in plugins', async () => {
      const manifest = makeManifest({ id: 'builtin-1', scope: 'app' });
      const module: PluginModule = {};
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([{ manifest, module }]);

      await initializePluginSystem();

      expect(usePluginStore.getState().modules['builtin-1']).toBe(module);
    });

    it('auto-enables default built-in plugins at app level', async () => {
      const appManifest = makeManifest({ id: 'builtin-app', scope: 'app' });
      const dualManifest = makeManifest({ id: 'builtin-dual', scope: 'dual' });
      const projManifest = makeManifest({ id: 'builtin-proj', scope: 'project' });
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: appManifest, module: {} },
        { manifest: dualManifest, module: {} },
        { manifest: projManifest, module: {} },
      ]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(
        new Set(['builtin-app', 'builtin-dual', 'builtin-proj']),
      );

      await initializePluginSystem();

      const { appEnabled } = usePluginStore.getState();
      expect(appEnabled).toContain('builtin-app');
      expect(appEnabled).toContain('builtin-dual');
      expect(appEnabled).toContain('builtin-proj');
    });

    it('does not auto-enable non-default built-in plugins', async () => {
      const defaultManifest = makeManifest({ id: 'default-plug', scope: 'project' });
      const optionalManifest = makeManifest({ id: 'optional-plug', scope: 'project' });
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: defaultManifest, module: {} },
        { manifest: optionalManifest, module: {} },
      ]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(
        new Set(['default-plug']),
      );

      await initializePluginSystem();

      const { appEnabled, plugins } = usePluginStore.getState();
      expect(appEnabled).toContain('default-plug');
      expect(appEnabled).not.toContain('optional-plug');
      // Non-default plugin is still registered
      expect(plugins['optional-plug']).toBeDefined();
      expect(plugins['optional-plug'].source).toBe('builtin');
    });

    it('registers multiple built-in plugins', async () => {
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: makeManifest({ id: 'b1', scope: 'app' }), module: {} },
        { manifest: makeManifest({ id: 'b2', scope: 'project' }), module: {} },
        { manifest: makeManifest({ id: 'b3', scope: 'dual' }), module: {} },
      ]);

      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(Object.keys(store.plugins)).toContain('b1');
      expect(Object.keys(store.plugins)).toContain('b2');
      expect(Object.keys(store.plugins)).toContain('b3');
    });

    // ── External plugins master switch ─────────────────────────────

    it('skips community discovery when external plugins disabled', async () => {
      // Default: storageRead returns undefined (falsy) for external-plugins-enabled
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'community-x' }), pluginPath: '/plugins/community-x' },
      ]);

      await initializePluginSystem();

      expect(mockPlugin.discoverCommunity).not.toHaveBeenCalled();
      expect(usePluginStore.getState().plugins['community-x']).toBeUndefined();
      expect(usePluginStore.getState().externalPluginsEnabled).toBe(false);
    });

    it('sets externalPluginsEnabled from persisted value', async () => {
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        return undefined;
      });

      await initializePluginSystem();

      expect(usePluginStore.getState().externalPluginsEnabled).toBe(true);
      expect(mockPlugin.discoverCommunity).toHaveBeenCalled();
    });

    // ── Realistic built-in plugin discovery ──────────────────────────

    describe('realistic built-in plugin discovery', () => {
      const hubManifest = makeManifest({
        id: 'hub',
        name: 'Hub',
        scope: 'dual',
        engine: { api: 0.9 },
        permissions: ['commands', 'storage', 'agents', 'projects', 'widgets', 'navigation', 'notifications'],
      });
      const terminalManifest = makeManifest({
        id: 'terminal',
        name: 'Terminal',
        scope: 'project',
        engine: { api: 0.9 },
        permissions: ['terminal', 'commands', 'agents'],
      });
      const filesManifest = makeManifest({
        id: 'files',
        name: 'Files',
        scope: 'project',
        engine: { api: 0.9 },
        permissions: ['files', 'files.watch', 'git', 'commands', 'notifications', 'storage'],
      });

      const hubModule: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
      const terminalModule: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
      const filesModule: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };

      function setupRealisticBuiltins(): void {
        (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
          { manifest: hubManifest, module: hubModule },
          { manifest: terminalManifest, module: terminalModule },
          { manifest: filesManifest, module: filesModule },
        ]);
        (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(
          new Set(['hub', 'terminal', 'files']),
        );
      }

      beforeEach(() => {
        vi.mocked(hubModule.activate!).mockReset();
        vi.mocked(terminalModule.activate!).mockReset();
        vi.mocked(filesModule.activate!).mockReset();
      });

      it('registers all three built-in plugins (hub, terminal, files)', async () => {
        setupRealisticBuiltins();

        await initializePluginSystem();

        const store = usePluginStore.getState();
        expect(store.plugins['hub']).toBeDefined();
        expect(store.plugins['terminal']).toBeDefined();
        expect(store.plugins['files']).toBeDefined();

        for (const id of ['hub', 'terminal', 'files']) {
          expect(store.plugins[id].source).toBe('builtin');
        }
      });

      it('preserves correct scope for each built-in plugin', async () => {
        setupRealisticBuiltins();

        await initializePluginSystem();

        const store = usePluginStore.getState();
        expect(store.plugins['hub'].manifest.scope).toBe('dual');
        expect(store.plugins['terminal'].manifest.scope).toBe('project');
        expect(store.plugins['files'].manifest.scope).toBe('project');
      });

      it('auto-enables all three built-in plugins at app level', async () => {
        setupRealisticBuiltins();

        await initializePluginSystem();

        const { appEnabled } = usePluginStore.getState();
        expect(appEnabled).toContain('hub');
        expect(appEnabled).toContain('terminal');
        expect(appEnabled).toContain('files');
      });

      it('sets modules for all built-in plugins', async () => {
        setupRealisticBuiltins();

        await initializePluginSystem();

        const store = usePluginStore.getState();
        expect(store.modules['hub']).toBe(hubModule);
        expect(store.modules['terminal']).toBe(terminalModule);
        expect(store.modules['files']).toBe(filesModule);
      });

      it('does not call registerManifest for built-in plugins (loaded at startup)', async () => {
        setupRealisticBuiltins();

        await initializePluginSystem();

        // Built-in manifests are loaded by initializeTrustedManifests in the
        // main process — no IPC registration should happen for them.
        expect(mockPlugin.refreshManifestFromDisk).not.toHaveBeenCalledWith('hub');
        expect(mockPlugin.refreshManifestFromDisk).not.toHaveBeenCalledWith('terminal');
        expect(mockPlugin.refreshManifestFromDisk).not.toHaveBeenCalledWith('files');
      });

      it('does not activate project-scoped builtins during init (terminal, files)', async () => {
        setupRealisticBuiltins();

        await initializePluginSystem();

        const store = usePluginStore.getState();
        // terminal and files are project-scoped → not activated until a project switch
        expect(store.plugins['terminal'].status).toBe('registered');
        expect(store.plugins['files'].status).toBe('registered');
        expect(terminalModule.activate).not.toHaveBeenCalled();
        expect(filesModule.activate).not.toHaveBeenCalled();
      });

      it('activates realistic builtins correctly via activatePlugin', async () => {
        setupRealisticBuiltins();
        await initializePluginSystem();

        // Directly activate hub (dual-scoped) at app level
        switchOn('hub');
        await activatePlugin('hub');
        expect(usePluginStore.getState().plugins['hub'].status).toBe('activated');
        expect(hubModule.activate).toHaveBeenCalledTimes(1);

        // Directly activate terminal (project-scoped) with project context
        switchOn('terminal', 'proj-1');
        await activatePlugin('terminal', 'proj-1', '/path/to/proj-1');
        expect(usePluginStore.getState().plugins['terminal'].status).toBe('activated');
        expect(terminalModule.activate).toHaveBeenCalledTimes(1);

        // Directly activate files (project-scoped) with project context
        switchOn('files', 'proj-1');
        await activatePlugin('files', 'proj-1', '/path/to/proj-1');
        expect(usePluginStore.getState().plugins['files'].status).toBe('activated');
        expect(filesModule.activate).toHaveBeenCalledTimes(1);
      });

      it('merges persisted app-enabled config with auto-enabled builtins', async () => {
        setupRealisticBuiltins();
        mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
          if (req.key === 'app-enabled') return ['custom-plugin'];
          return undefined;
        });

        await initializePluginSystem();

        const { appEnabled } = usePluginStore.getState();
        // Should contain both persisted and auto-enabled builtins
        expect(appEnabled).toContain('hub');
        expect(appEnabled).toContain('terminal');
        expect(appEnabled).toContain('files');
        expect(appEnabled).toContain('custom-plugin');
      });

      it('activates project-scoped builtins on project switch', async () => {
        setupRealisticBuiltins();
        await initializePluginSystem();

        // Enable terminal and files for a project
        const store = usePluginStore.getState();
        store.loadProjectPluginConfig('proj-1', ['terminal', 'files']);

        await handleProjectSwitch(null, 'proj-1', '/path/to/proj-1');

        const updated = usePluginStore.getState();
        expect(updated.plugins['terminal'].status).toBe('activated');
        expect(updated.plugins['files'].status).toBe('activated');
        expect(terminalModule.activate).toHaveBeenCalledTimes(1);
        expect(filesModule.activate).toHaveBeenCalledTimes(1);
      });

      it('writes startup marker with all enabled builtins', async () => {
        setupRealisticBuiltins();

        await initializePluginSystem();

        expect(mockPlugin.startupMarkerWrite).toHaveBeenCalledTimes(1);
        const writeArgs = mockPlugin.startupMarkerWrite.mock.calls[0][0];
        expect(writeArgs).toContain('hub');
        expect(writeArgs).toContain('terminal');
        expect(writeArgs).toContain('files');
      });
    });
  });

  // ── canvas experimental flag migration ─────────────────────────────

  describe('canvas experimental flag migration', () => {
    const canvasManifest = makeManifest({ id: 'canvas', name: 'Canvas', scope: 'dual' });
    const gpManifest = makeManifest({ id: 'group-project', name: 'Group Project', scope: 'dual' });
    const aqManifest = makeManifest({ id: 'agent-queue', name: 'Agent Queue', scope: 'dual' });
    const canvasModule: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
    const gpModule: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
    const aqModule: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };

    function setupCanvasBuiltins(): void {
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: makeManifest({ id: 'hub', scope: 'dual' }), module: { activate: vi.fn(), deactivate: vi.fn() } },
        { manifest: canvasManifest, module: canvasModule },
        { manifest: gpManifest, module: gpModule },
        { manifest: aqManifest, module: aqModule },
      ]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(
        new Set(['hub']),
      );
    }

    beforeEach(() => {
      vi.mocked(canvasModule.activate!).mockReset();
      vi.mocked(gpModule.activate!).mockReset();
      vi.mocked(aqModule.activate!).mockReset();
      mockApp.getExperimentalSettings.mockResolvedValue({});
      mockApp.saveExperimentalSettings.mockResolvedValue(undefined);
    });

    it('migrates only canvas to appEnabled when experimentalFlags.canvas is true', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ canvas: true });

      await initializePluginSystem();

      const { appEnabled } = usePluginStore.getState();
      expect(appEnabled).toContain('canvas');
      // The canvas-flag migration only enables canvas. Sub-plugin defaults are
      // owned by BASE_DEFAULT_IDS in builtin/index.ts (group-project + sticky-note
      // are now default-enabled there for fresh installs); the migration path
      // itself does not add them.
      expect(appEnabled).not.toContain('group-project');
      expect(appEnabled).not.toContain('agent-queue');
    });

    it('persists migrated appEnabled list to storage', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ canvas: true });

      await initializePluginSystem();

      expect(mockPlugin.storageWrite).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: '_system',
          scope: 'global',
          key: 'app-enabled',
          value: expect.arrayContaining(['canvas']),
        }),
      );
    });

    it('clears stale canvas and mcp experimental flags in one pass', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ canvas: true, mcp: true });

      await initializePluginSystem();

      expect(mockApp.saveExperimentalSettings).toHaveBeenCalledWith({});
    });

    it('clears the stale annex, clubhouseMcp and review flags, keeping the rest', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ annex: true, clubhouseMcp: true, review: false, chat: false });

      await initializePluginSystem();

      expect(mockApp.saveExperimentalSettings).toHaveBeenCalledWith({ chat: false });
    });

    it('clears stale mcp flag even when canvas is not present', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ mcp: true });

      await initializePluginSystem();

      const { appEnabled } = usePluginStore.getState();
      expect(appEnabled).not.toContain('canvas');
      expect(mockApp.saveExperimentalSettings).toHaveBeenCalledWith({});
    });

    it('clears flags for removed features (assistant, agentQueue, sessions)', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({
        assistant: true, agentQueue: true, sessions: false, otherFeature: true,
      });

      await initializePluginSystem();

      expect(mockApp.saveExperimentalSettings).toHaveBeenCalledWith({ otherFeature: true });
    });

    it('does not migrate canvas when experimentalFlags.canvas is falsy', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ otherFeature: true });

      await initializePluginSystem();

      const { appEnabled } = usePluginStore.getState();
      expect(appEnabled).not.toContain('canvas');
      expect(mockApp.saveExperimentalSettings).not.toHaveBeenCalled();
    });

    it('does not double-add canvas if already in appEnabled', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ canvas: true });
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'app-enabled') return ['hub', 'canvas'];
        return undefined;
      });

      await initializePluginSystem();

      const { appEnabled } = usePluginStore.getState();
      const canvasCount = appEnabled.filter((id: string) => id === 'canvas').length;
      expect(canvasCount).toBe(1);
    });

    it('activates migrated canvas at app level', async () => {
      setupCanvasBuiltins();
      mockApp.getExperimentalSettings.mockResolvedValue({ canvas: true });

      await initializePluginSystem();

      expect(canvasModule.activate).toHaveBeenCalledTimes(1);
      // Sub-plugins should NOT be activated by migration
      expect(gpModule.activate).not.toHaveBeenCalled();
      expect(aqModule.activate).not.toHaveBeenCalled();
    });
  });

  // ── activatePlugin ──────────────────────────────────────────────────

  describe('activatePlugin()', () => {
    it('does not activate unknown plugin', async () => {
      vi.mocked(rendererLog).mockClear();
      await activatePlugin('nonexistent');
      expect(logLines()).toContainEqual(expect.objectContaining({ ns: 'core:plugins', level: 'error', msg: expect.stringContaining('Cannot activate unknown plugin') }));
    });

    it('skips activation of incompatible plugin', async () => {
      vi.mocked(rendererLog).mockClear();
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'bad' }), 'community', '/path', 'incompatible', 'bad engine'
      );

      switchOn('bad');
      await activatePlugin('bad');

      expect(logLines()).toContainEqual(expect.objectContaining({ ns: 'core:plugins', level: 'warn', msg: expect.stringContaining('Skipping activation') }));
      expect(usePluginStore.getState().plugins['bad'].status).toBe('incompatible');
    });

    it('retries an errored plugin rather than skipping it permanently', async () => {
      // An errored status is not terminal: a transient activation failure (busy
      // main process during an app update) must not require an app restart.
      const mod: PluginModule = { activate: vi.fn() };
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'err', scope: 'app' }), 'builtin', '', 'errored', 'load failed'
      );
      usePluginStore.getState().setPluginModule('err', mod);

      switchOn('err');
      await activatePlugin('err');

      expect(mod.activate).toHaveBeenCalled();
      expect(usePluginStore.getState().plugins['err'].status).toBe('activated');
    });

    it('skips activation of disabled plugin', async () => {
      vi.mocked(rendererLog).mockClear();
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'dis' }), 'community', '/path', 'disabled', 'permission violation'
      );

      switchOn('dis');
      await activatePlugin('dis');

      expect(logLines()).toContainEqual(expect.objectContaining({ ns: 'core:plugins', level: 'warn', msg: expect.stringContaining('Skipping activation') }));
      expect(usePluginStore.getState().plugins['dis'].status).toBe('disabled');
    });

    it('does not activate same plugin twice (idempotent)', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'p1', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('p1', mod);

      switchOn('p1');
      await activatePlugin('p1');
      await activatePlugin('p1');

      expect(mod.activate).toHaveBeenCalledTimes(1);
    });

    it('activates builtin plugin without dynamic import', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'builtin-p', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('builtin-p', mod);

      switchOn('builtin-p');
      await activatePlugin('builtin-p');

      expect(mod.activate).toHaveBeenCalledTimes(1);
      expect(usePluginStore.getState().plugins['builtin-p'].status).toBe('activated');
    });

    it('passes context and api to activate()', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'bp', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('bp', mod);

      switchOn('bp');
      await activatePlugin('bp');

      expect(createPluginAPI).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'bp', scope: 'app' }), undefined, usePluginStore.getState().plugins.bp.manifest);
      expect(mod.activate).toHaveBeenCalledWith(
        expect.objectContaining({ pluginId: 'bp', scope: 'app' }),
        expect.objectContaining({ agents: expect.any(Object) }),
      );
      expect(vi.mocked(mod.activate!).mock.calls[0][1]).toBe(vi.mocked(createPluginAPI).mock.results[0].value);
    });

    it('sets status to activated on success', async () => {
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'p2', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('p2', {});

      switchOn('p2');
      await activatePlugin('p2');

      expect(usePluginStore.getState().plugins['p2'].status).toBe('activated');
    });

    it('sets status to errored when activate() throws', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const mod: PluginModule = {
        activate: vi.fn().mockRejectedValue(new Error('boom')),
      };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'fail', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('fail', mod);

      switchOn('fail');
      await activatePlugin('fail');

      expect(usePluginStore.getState().plugins['fail'].status).toBe('errored');
      spy.mockRestore();
    });

    it('loads saved settings into context', async () => {
      usePluginStore.setState({
        pluginSettings: { 'app:settings-p': { color: 'blue' } },
      });
      const mod: PluginModule = { activate: vi.fn() };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'settings-p', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('settings-p', mod);

      switchOn('settings-p');
      await activatePlugin('settings-p');

      const call = (mod.activate as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(call[0].settings).toEqual({ color: 'blue' });
    });

    it('loads settings from storage when not in memory store', async () => {
      // Settings are NOT in the Zustand store but ARE persisted on disk
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'settings-proj-1-storage-p') return { dataPath: '/data', dataFormat: 'json' };
        return undefined;
      });

      const mod: PluginModule = { activate: vi.fn() };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'storage-p', scope: 'project' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('storage-p', mod);

      switchOn('storage-p', 'proj-1');
      await activatePlugin('storage-p', 'proj-1', '/p1');

      // Settings should have been loaded from storage and passed to context
      const call = (mod.activate as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(call[0].settings).toEqual({ dataPath: '/data', dataFormat: 'json' });
      // Settings should also be in the store now
      expect(usePluginStore.getState().pluginSettings['proj-1:storage-p']).toEqual({ dataPath: '/data', dataFormat: 'json' });
    });

    it('falls back gracefully when storage read fails', async () => {
      mockPlugin.storageRead.mockRejectedValue(new Error('storage unavailable'));

      const mod: PluginModule = { activate: vi.fn() };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'no-storage', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('no-storage', mod);

      switchOn('no-storage');
      await activatePlugin('no-storage');

      // Should still activate, just with empty settings
      const call = (mod.activate as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(call[0].settings).toEqual({});
      expect(usePluginStore.getState().plugins['no-storage'].status).toBe('activated');
    });

    it('creates unique context per project for project-scoped plugins', async () => {
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'pp', scope: 'project' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('pp', {});

      switchOn('pp', 'proj-1', 'proj-2');
      await activatePlugin('pp', 'proj-1', '/p1');
      await activatePlugin('pp', 'proj-2', '/p2');

      expect(getActiveContext('pp', 'proj-1')).toBeDefined();
      expect(getActiveContext('pp', 'proj-2')).toBeDefined();
      expect(getActiveContext('pp', 'proj-1')!.projectPath).toBe('/p1');
      expect(getActiveContext('pp', 'proj-2')!.projectPath).toBe('/p2');
    });

    it('activates dual-scoped plugin with project context', async () => {
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'dp', scope: 'dual' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('dp', {});

      switchOn('dp', 'proj-1');
      await activatePlugin('dp', 'proj-1', '/p1');

      const ctx = getActiveContext('dp', 'proj-1');
      expect(ctx).toBeDefined();
      expect(ctx!.scope).toBe('dual');
      expect(ctx!.projectId).toBe('proj-1');
    });
  });

  // ── deactivatePlugin ─────────────────────────────────────────────────

  describe('deactivatePlugin()', () => {
    it('does nothing for non-active plugin', async () => {
      await expect(deactivatePlugin('nonexistent')).resolves.toBeUndefined();
    });

    it('calls deactivate() on module', async () => {
      const mod: PluginModule = { deactivate: vi.fn() };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'deact', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('deact', mod);
      switchOn('deact');
      await activatePlugin('deact');

      await deactivatePlugin('deact');

      expect(mod.deactivate).toHaveBeenCalled();
      expect(usePluginStore.getState().plugins['deact'].status).toBe('deactivated');
    });

    it('disposes subscriptions in reverse order', async () => {
      const order: number[] = [];
      const mod: PluginModule = {
        activate: (ctx) => {
          ctx.subscriptions.push({ dispose: () => order.push(1) });
          ctx.subscriptions.push({ dispose: () => order.push(2) });
          ctx.subscriptions.push({ dispose: () => order.push(3) });
        },
      };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'subs', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('subs', mod);
      switchOn('subs');
      await activatePlugin('subs');

      await deactivatePlugin('subs');

      expect(order).toEqual([3, 2, 1]);
    });

    it('removes context after deactivation', async () => {
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'ctx-rm', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('ctx-rm', {});
      switchOn('ctx-rm');
      await activatePlugin('ctx-rm');
      expect(getActiveContext('ctx-rm')).toBeDefined();

      await deactivatePlugin('ctx-rm');

      expect(getActiveContext('ctx-rm')).toBeUndefined();
    });

    it('handles deactivate() throwing without crashing', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const mod: PluginModule = {
        deactivate: vi.fn().mockRejectedValue(new Error('oops')),
      };
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'err-d', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('err-d', mod);
      switchOn('err-d');
      await activatePlugin('err-d');

      await expect(deactivatePlugin('err-d')).resolves.toBeUndefined();
      spy.mockRestore();
    });

    describe('LB-PU-002: subscription chain resilience', () => {
      it('continues disposing remaining subscriptions when one throws', async () => {
        const disposed: string[] = [];
        const mod: PluginModule = {
          activate: (ctx) => {
            ctx.subscriptions.push({ dispose: () => disposed.push('first') });
            ctx.subscriptions.push({ dispose: () => { throw new Error('sub dispose blew up'); } });
            ctx.subscriptions.push({ dispose: () => disposed.push('third') });
          },
        };
        usePluginStore.getState().registerPlugin(makeManifest({ id: 'sub-throw', scope: 'app' }), 'builtin', '', 'registered');
        usePluginStore.getState().setPluginModule('sub-throw', mod);
        switchOn('sub-throw');
        await activatePlugin('sub-throw');

        // Should not throw even though the middle subscription's dispose() throws
        await expect(deactivatePlugin('sub-throw')).resolves.toBeUndefined();

        // All disposables that don't throw should still run (reversed: third, first)
        expect(disposed).toContain('first');
        expect(disposed).toContain('third');
      });

      it('clears the subscriptions array after deactivation', async () => {
        let capturedCtx: any;
        const mod: PluginModule = {
          activate: (ctx) => {
            capturedCtx = ctx;
            ctx.subscriptions.push({ dispose: vi.fn() });
            ctx.subscriptions.push({ dispose: vi.fn() });
          },
        };
        usePluginStore.getState().registerPlugin(makeManifest({ id: 'subs-clear', scope: 'app' }), 'builtin', '', 'registered');
        usePluginStore.getState().setPluginModule('subs-clear', mod);
        switchOn('subs-clear');
        await activatePlugin('subs-clear');

        expect(capturedCtx.subscriptions.length).toBeGreaterThanOrEqual(2);
        await deactivatePlugin('subs-clear');
        // Subscriptions array cleared — no stale references retained
        expect(capturedCtx.subscriptions).toHaveLength(0);
      });
    });
  });

  // ── stopPlugin ───────────────────────────────────────────────────────

  describe('stopPlugin()', () => {
    const mockDynamicImport = vi.mocked(dynamicImportModule);
    const entryStatus = () => usePluginStore.getState().plugins.many.status;

    /** Registers a local plugin that is on in the app and in two projects. */
    function register(scope: PluginManifest['scope'] = 'dual', source: 'community' | 'builtin' = 'community'): void {
      const store = usePluginStore.getState();
      store.registerPlugin(makeManifest({ id: 'many', scope }), source, '/plugins/many', 'registered');
      store.enableApp('many');
      for (const project of ['proj-1', 'proj-2']) store.enableForProject(project, 'many');
    }

    /** Runs the plugin in one more context, from a module of its own. */
    async function run(projectId?: string) {
      const mod = { activate: vi.fn(), deactivate: vi.fn() };
      mockDynamicImport.mockResolvedValueOnce(mod);
      await activatePlugin('many', projectId, projectId && `/${projectId}`);
      expect(getActiveContext('many', projectId)).toBeDefined();
      return mod;
    }

    /** Begins a start whose activate() runs until `finish`. */
    async function begin(projectId?: string) {
      let finish!: () => void;
      const dispose = vi.fn();
      const mod = {
        activate: vi.fn((ctx: { subscriptions: Array<{ dispose(): void }> }) => {
          ctx.subscriptions.push({ dispose });
          return new Promise<void>((resolve) => { finish = resolve; });
        }),
        deactivate: vi.fn(),
      };
      mockDynamicImport.mockResolvedValueOnce(mod as unknown as PluginModule);
      const starting = activatePlugin('many', projectId, projectId && `/${projectId}`);
      await vi.waitFor(() => expect(mod.activate).toHaveBeenCalled());
      return { mod, dispose, end: async () => { finish(); await starting; } };
    }

    afterEach(() => {
      pluginHotkeyRegistry.clear();
      _resetEnforcedViolations();
      useProjectStore.setState({ activeProjectId: null });
    });

    /** A built-in that is on, with an activate() that runs until `finish` when `slow`. */
    function builtin(id: string, scope: PluginManifest['scope'], slow = false) {
      let finish: () => void = () => {};
      const module = {
        activate: vi.fn(() => slow ? new Promise<void>((resolve) => { finish = resolve; }) : undefined),
        deactivate: vi.fn(),
      };
      const manifest = makeManifest({ id, scope });
      usePluginStore.getState().registerPlugin(manifest, 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule(id, module);
      return { manifest, module, finish: () => finish() };
    }

    it.each(['throws', 'makes a call it did not declare'])('cleans up after an activate() that subscribes and then %s', async (how) => {
      register('app');
      const dispose = vi.fn();
      const mod = {
        activate: vi.fn((ctx: { subscriptions: Array<{ dispose(): void }> }) => {
          ctx.subscriptions.push({ dispose });
          if (how !== 'throws') handlePermissionViolation('many', 'git', 'git.status');
          throw new Error('no');
        }),
        deactivate: vi.fn(),
      };
      mockDynamicImport.mockResolvedValueOnce(mod as unknown as PluginModule);

      await activatePlugin('many');

      expect(dispose).toHaveBeenCalledOnce();
      expect(mod.deactivate).toHaveBeenCalledOnce();
      expect(getActiveContext('many')).toBeUndefined();
      expect(usePluginStore.getState().modules.many).toBeUndefined();
      await vi.waitFor(() => expect(entryStatus()).toBe(how === 'throws' ? 'errored' : 'disabled'));
      await stopPlugin('many');
      expect(mod.deactivate).toHaveBeenCalledOnce();
    });

    it('cleans up after an activate() that times out, and again when it ends', async () => {
      vi.useFakeTimers();
      try {
        register('app');
        const [early, late] = [vi.fn(), vi.fn()];
        let finish!: () => void;
        const mod = {
          activate: vi.fn(async (ctx: { subscriptions: Array<{ dispose(): void }> }) => {
            ctx.subscriptions.push({ dispose: early });
            await new Promise<void>((resolve) => { finish = resolve; });
            ctx.subscriptions.push({ dispose: late });
          }),
          deactivate: vi.fn(),
        };
        mockDynamicImport.mockResolvedValueOnce(mod as unknown as PluginModule);

        const starting = activatePlugin('many');
        await vi.advanceTimersByTimeAsync(PLUGIN_ACTIVATE_TIMEOUT_MS + 1);
        await starting;
        expect(entryStatus()).toBe('errored');
        expect(early).toHaveBeenCalledOnce();
        expect(mod.deactivate).toHaveBeenCalledOnce();

        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(late).toHaveBeenCalledOnce();
        expect(early).toHaveBeenCalledOnce();
        expect(mod.deactivate).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows no error for a failed start that is stopped while it is cleaned up', async () => {
      register('app');
      let release!: () => void;
      const mod = {
        activate: vi.fn(() => { throw new Error('no'); }),
        deactivate: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })),
      };
      mockDynamicImport.mockResolvedValueOnce(mod);
      const starting = activatePlugin('many');
      await vi.waitFor(() => expect(mod.deactivate).toHaveBeenCalled());
      usePluginStore.getState().disableApp('many');
      await stopPlugin('many');

      release();
      await starting;

      expect(entryStatus()).toBe('registered');
    });

    it('cleans up a reviewed start whose permission to go on ends after activate()', async () => {
      register('app');
      let allowed = true;
      const dispose = vi.fn();
      const mod = {
        activate: vi.fn((ctx: { subscriptions: Array<{ dispose(): void }> }) => { ctx.subscriptions.push({ dispose }); allowed = false; }),
        deactivate: vi.fn(),
      };
      mockDynamicImport.mockResolvedValueOnce(mod as unknown as PluginModule);

      await expect(activatePlugin('many', undefined, undefined, async () => { if (!allowed) throw new Error('ended'); })).rejects.toThrow('Reviewed plugin authority or artifact changed');

      expect(dispose).toHaveBeenCalledOnce();
      expect(mod.deactivate).toHaveBeenCalledOnce();
      expect(getActiveContext('many')).toBeUndefined();
      expect(usePluginStore.getState().modules.many).toBeUndefined();
      expect(entryStatus()).toBe('registered');
    });

    it('does not start a plugin that is off', async () => {
      const { module } = builtin('inside', 'dual');
      await activatePlugin('inside');
      switchOn('inside');
      await activatePlugin('inside', 'proj-1', '/proj-1');
      expect(module.activate).not.toHaveBeenCalled();

      switchOn('inside', 'proj-1');
      await activatePlugin('inside', 'proj-1', '/proj-1');
      expect(module.activate).toHaveBeenCalledOnce();
    });

    it('does not start a plugin turned off while a project switch starts another one', async () => {
      const slow = builtin('slow', 'project', true);
      const other = builtin('other', 'project');
      switchOn('slow', 'proj-1');
      switchOn('other', 'proj-1');
      const switching = handleProjectSwitch(null, 'proj-1', '/proj-1');
      await vi.waitFor(() => expect(slow.module.activate).toHaveBeenCalled());
      usePluginStore.getState().disableApp('other');

      slow.finish();
      await switching;

      expect(getActiveContext('slow', 'proj-1')).toBeDefined();
      expect(other.module.activate).not.toHaveBeenCalled();
    });

    it('does not start a plugin turned off while another one starts at startup', async () => {
      const slow = builtin('slow', 'app', true);
      const other = builtin('other', 'app');
      vi.mocked(getBuiltinPlugins).mockReturnValue([slow, other]);
      vi.mocked(getDefaultEnabledIds).mockReturnValue(new Set(['slow', 'other']));
      const initializing = initializePluginSystem();
      await vi.waitFor(() => expect(slow.module.activate).toHaveBeenCalled());
      usePluginStore.getState().disableApp('other');

      slow.finish();
      await initializing;

      expect(getActiveContext('slow')).toBeDefined();
      expect(other.module.activate).not.toHaveBeenCalled();
    });

    it('does not start a plugin again where it is turned off while local plugins reload', async () => {
      register();
      await run();
      await run('proj-1');
      usePluginStore.setState({ externalPluginsEnabled: true });
      mockPlugin.discoverCommunity.mockResolvedValue([{ manifest: makeManifest({ id: 'many', scope: 'dual' }), pluginPath: '/plugins/many', fromMarketplace: false }]);
      let finish!: () => void;
      const slow = { activate: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })), deactivate: vi.fn() };
      mockDynamicImport.mockResolvedValueOnce(slow);
      const reloading = refreshCommunityPlugins({ reloadActive: true });
      await vi.waitFor(() => expect(slow.activate).toHaveBeenCalled());
      usePluginStore.getState().disableForProject('proj-1', 'many');

      finish();
      await reloading;

      expect(getActiveContext('many')).toBeDefined();
      expect(getActiveContext('many', 'proj-1')).toBeUndefined();
    });

    it.each([
      ['another project is opened', 'proj-2', false],
      ['Home is opened', null, true],
    ])('starts in the project that was open unless %s meanwhile: %s', async (_what, next, starts) => {
      const { module, finish } = builtin('inside', 'dual', true);
      switchOn('inside', 'proj-1');
      useProjectStore.setState({ activeProjectId: 'proj-1' });
      const starting = startPlugin('inside', { activeProjectId: 'proj-1', activeProjectPath: '/proj-1' });
      await vi.waitFor(() => expect(module.activate).toHaveBeenCalledOnce());
      useProjectStore.setState({ activeProjectId: next });
      module.activate.mockReturnValue(undefined);

      finish();
      await starting;

      expect(getActiveContext('inside')).toBeDefined();
      expect(!!getActiveContext('inside', 'proj-1')).toBe(starts);
    });

    it('keeps running when it is started again just as it becomes active', async () => {
      register('app');
      const dispose = vi.fn();
      const mod = {
        activate: vi.fn((ctx: { subscriptions: Array<{ dispose(): void }> }) => { ctx.subscriptions.push({ dispose }); }),
        deactivate: vi.fn(),
      };
      mockDynamicImport.mockResolvedValue(mod as unknown as PluginModule);
      let again: Promise<void> | undefined;
      const unsubscribe = usePluginStore.subscribe(() => {
        if (!again && getActiveContext('many')) again = activatePlugin('many');
      });

      await activatePlugin('many');
      unsubscribe();
      expect(again).toBeDefined();
      await again;

      expect(mod.activate).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();
      expect(mod.deactivate).not.toHaveBeenCalled();
      expect(getActiveContext('many')).toBeDefined();
    });

    it('stops a start that has only just begun', async () => {
      register('app');
      const mod = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const starting = activatePlugin('many');
      await stopPlugin('many');
      await starting;

      expect(mod.activate).not.toHaveBeenCalled();
      expect(getActiveContext('many')).toBeUndefined();
    });

    it('runs when it is turned on again while it still stops', async () => {
      const { module } = builtin('inside', 'app');
      switchOn('inside');
      await activatePlugin('inside');
      let release!: () => void;
      module.deactivate.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
      usePluginStore.getState().disableApp('inside');
      const stopping = stopPlugin('inside');

      switchOn('inside');
      await activatePlugin('inside');
      release();
      await stopping;

      expect(getActiveContext('inside')).toBeDefined();
      expect(module.activate).toHaveBeenCalledTimes(2);
      expect(usePluginStore.getState().plugins.inside.status).toBe('activated');
    });

    it('turns a plugin off again for the same undeclared call once it was turned on again', async () => {
      register('app');
      handlePermissionViolation('many', 'git', 'git.status');
      await vi.waitFor(() => expect(entryStatus()).toBe('disabled'));

      usePluginStore.getState().setPluginStatus('many', 'registered');
      await answerByTurningOn('many');
      usePluginStore.getState().enableApp('many');
      await run();
      handlePermissionViolation('many', 'git', 'git.status');

      await vi.waitFor(() => expect(entryStatus()).toBe('disabled'));
      expect(usePluginStore.getState().appEnabled).not.toContain('many');
      expect(getActiveContext('many')).toBeUndefined();
    });

    it('saves that a plugin is off while it still stops', async () => {
      register('app');
      const mod = await run();
      let release!: () => void;
      mod.deactivate.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));

      handlePermissionViolation('many', 'git', 'git.status');

      await vi.waitFor(() => expect(mod.deactivate).toHaveBeenCalled());
      expect(mockPlugin.storageWrite).toHaveBeenCalledWith(expect.objectContaining({ key: 'app-enabled', value: [] }));
      release();
    });

    it('stops a plugin whose off state cannot be saved', async () => {
      register('app');
      const mod = await run();
      mockPlugin.storageWrite.mockRejectedValue(new Error('ENOSPC'));
      try {
        handlePermissionViolation('many', 'git', 'git.status');
        await vi.waitFor(() => expect(mod.deactivate).toHaveBeenCalledOnce());
        expect(getActiveContext('many')).toBeUndefined();
      } finally {
        mockPlugin.storageWrite.mockReset();
      }
    });

    it('stops the plugin app-wide and in every project', async () => {
      register();
      const mods = [await run(), await run('proj-1'), await run('proj-2')];
      usePluginStore.getState().disableApp('many');

      await stopPlugin('many');

      for (const project of [undefined, 'proj-1', 'proj-2']) expect(getActiveContext('many', project)).toBeUndefined();
      for (const mod of mods) expect(mod.deactivate).toHaveBeenCalledOnce();
      expect(entryStatus()).toBe('deactivated');
      expect(usePluginStore.getState().modules.many).toBeUndefined();
    });

    it.each(['community', 'builtin'] as const)('starts a %s plugin app-wide and in the open project once it is turned on again, and elsewhere when opened', async (source) => {
      register('dual', source);
      const mod = { activate: vi.fn(), deactivate: vi.fn() };
      usePluginStore.getState().setPluginModule('many', mod);
      mockDynamicImport.mockResolvedValue(mod);
      await activatePlugin('many');
      for (const project of ['proj-1', 'proj-2']) await activatePlugin('many', project, `/${project}`);
      usePluginStore.getState().disableApp('many');
      await stopPlugin('many');

      usePluginStore.getState().enableApp('many');
      await startPlugin('many', { activeProjectId: 'proj-1', activeProjectPath: '/open' });

      expect(getActiveContext('many')).toBeDefined();
      expect(getActiveContext('many', 'proj-1')?.projectPath).toBe('/open');
      expect(getActiveContext('many', 'proj-2')).toBeUndefined();
      await handleProjectSwitch('proj-1', 'proj-2', '/proj-2');
      expect(getActiveContext('many', 'proj-2')?.projectPath).toBe('/proj-2');
    });

    it('does not start in the open project when it is off there', async () => {
      register('project');
      usePluginStore.getState().disableForProject('proj-1', 'many');

      await startPlugin('many', { activeProjectId: 'proj-1', activeProjectPath: '/proj-1' });

      expect(getActiveContext('many', 'proj-1')).toBeUndefined();
    });

    it.each(['before', 'after'] as const)('runs once when a slow start ends %s the switch away and back does', async (when) => {
      register('project');
      const slow = await begin('proj-1');
      const again = { activate: vi.fn(), deactivate: vi.fn() };
      const elsewhere = { activate: vi.fn(), deactivate: vi.fn() };
      mockDynamicImport.mockResolvedValueOnce(elsewhere).mockResolvedValueOnce(again);

      await handleProjectSwitch('proj-1', 'proj-2', '/proj-2');
      if (when === 'before') await slow.end();
      await handleProjectSwitch('proj-2', 'proj-1', '/proj-1');
      if (when === 'after') await slow.end();

      expect(getActiveContext('many', 'proj-1')).toBeDefined();
      expect(getActiveContext('many', 'proj-2')).toBeUndefined();
      expect(slow.dispose).toHaveBeenCalledOnce();
      expect(slow.mod.deactivate).toHaveBeenCalledOnce();
      expect(again.activate).toHaveBeenCalledOnce();
      expect(again.deactivate).not.toHaveBeenCalled();
      expect(usePluginStore.getState().modules.many).toBe(again);
      expect(entryStatus()).toBe('activated');
    });

    it('stops the other contexts when one deactivate() throws and another hangs', async () => {
      vi.useFakeTimers();
      try {
        register();
        const [appWide, first, second] = [await run(), await run('proj-1'), await run('proj-2')];
        appWide.deactivate.mockImplementation(() => { throw new Error('stuck'); });
        first.deactivate.mockReturnValue(new Promise(() => { /* never settles */ }));

        const stopping = stopPlugin('many');
        await vi.advanceTimersByTimeAsync(0);
        for (const project of [undefined, 'proj-1', 'proj-2']) expect(getActiveContext('many', project)).toBeUndefined();
        expect(second.deactivate).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(PLUGIN_DEACTIVATE_TIMEOUT_MS + 1);
        await expect(stopping).resolves.toBeUndefined();
        expect(entryStatus()).toBe('deactivated');
      } finally {
        vi.useRealTimers();
      }
    });

    it('cancels a retry that waits in a project', async () => {
      vi.useFakeTimers();
      try {
        register('project');
        mockDynamicImport.mockRejectedValue(new Error('no module'));
        await activatePlugin('many', 'proj-1', '/proj-1');
        expect(mockDynamicImport).toHaveBeenCalledTimes(1);

        await stopPlugin('many');
        await vi.advanceTimersByTimeAsync(60_000);

        expect(mockDynamicImport).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('cancels a start under way, also when the plugin is turned on again before it ends', async () => {
      register('project');
      const start = await begin('proj-1');
      usePluginStore.getState().disableApp('many');
      await stopPlugin('many');
      expect(start.dispose).toHaveBeenCalledOnce();
      usePluginStore.getState().enableApp('many');

      await start.end();

      expect(getActiveContext('many', 'proj-1')).toBeUndefined();
      expect(start.dispose).toHaveBeenCalledOnce();
      expect(start.mod.deactivate).toHaveBeenCalledOnce();
    });

    it('stops a project plugin that makes a call it did not declare, and keeps the reason', async () => {
      _resetEnforcedViolations();
      register('project');
      const mods = [await run('proj-1'), await run('proj-2')];

      handlePermissionViolation('many', 'git', 'git.status');

      await vi.waitFor(() => { for (const mod of mods) expect(mod.deactivate).toHaveBeenCalledOnce(); });
      for (const project of ['proj-1', 'proj-2']) expect(getActiveContext('many', project)).toBeUndefined();
      expect(usePluginStore.getState().appEnabled).not.toContain('many');
      expect(usePluginStore.getState().plugins.many).toMatchObject({ status: 'disabled', error: expect.stringContaining('api.git.status') });
      _resetEnforcedViolations();
    });

    it('stops only one project when it is turned off there, and goes back to a running module', async () => {
      register();
      const appWide = await run();
      const inProject = await run('proj-1');

      await deactivatePlugin('many', 'proj-1');

      expect(getActiveContext('many', 'proj-1')).toBeUndefined();
      expect(inProject.deactivate).toHaveBeenCalledOnce();
      expect(getActiveContext('many')).toBeDefined();
      expect(appWide.deactivate).not.toHaveBeenCalled();
      expect(entryStatus()).toBe('activated');
      expect(usePluginStore.getState().modules.many).toBe(appWide);
    });

    it.each([
      ['app-wide', 'first', undefined, 'proj-1'],
      ['app-wide', 'last', undefined, 'proj-1'],
      ['project', 'first', 'proj-1', undefined],
      ['project', 'last', 'proj-1', undefined],
    ] as const)('leaves the other start alone when the %s one, which began %s, is stopped', async (_which, order, stopped, kept) => {
      register();
      const older = await begin(order === 'first' ? stopped : kept);
      const newer = await begin(order === 'first' ? kept : stopped);
      const [stop, keep] = order === 'first' ? [older, newer] : [newer, older];
      pluginHotkeyRegistry.register('many', 'run', 'Run', vi.fn(), 'Meta+Shift+9');

      await deactivatePlugin('many', stopped);
      await stop.end();

      expect(stop.mod.deactivate).toHaveBeenCalledOnce();
      expect(pluginHotkeyRegistry.getByPlugin('many')).toHaveLength(1);
      expect(usePluginStore.getState().modules.many).toBe(keep.mod);

      await keep.end();
      expect(getActiveContext('many', kept)).toBeDefined();
      expect(getActiveContext('many', stopped)).toBeUndefined();
      expect(keep.mod.deactivate).not.toHaveBeenCalled();
    });

    it('does not deactivate a built-in while another of its starts is under way', async () => {
      register('dual', 'builtin');
      const finish: Array<() => void> = [];
      const mod: PluginModule = { activate: vi.fn(() => new Promise<void>((resolve) => { finish.push(resolve); })), deactivate: vi.fn() };
      usePluginStore.getState().setPluginModule('many', mod);
      const starts = [activatePlugin('many'), activatePlugin('many', 'proj-1', '/proj-1')];
      await vi.waitFor(() => expect(finish).toHaveLength(2));

      await deactivatePlugin('many', 'proj-1');
      finish[1]();
      await starts[1];
      expect(mod.deactivate).not.toHaveBeenCalled();
      finish[0]();
      await starts[0];

      expect(getActiveContext('many')).toBeDefined();
      expect(getActiveContext('many', 'proj-1')).toBeUndefined();
      expect(usePluginStore.getState().modules.many).toBe(mod);
    });

    it.each(['older', 'newer'] as const)('keeps only the newer of two starts of one context when the %s ends first', async (first) => {
      register('app');
      const older = await begin();
      const newer = await begin();

      for (const start of first === 'older' ? [older, newer] : [newer, older]) await start.end();

      expect(older.dispose).toHaveBeenCalledOnce();
      expect(older.mod.deactivate).toHaveBeenCalledOnce();
      expect(newer.dispose).not.toHaveBeenCalled();
      expect(newer.mod.deactivate).not.toHaveBeenCalled();
      expect(getActiveContext('many')).toBeDefined();
      expect(usePluginStore.getState().modules.many).toBe(newer.mod);
      expect(entryStatus()).toBe('activated');
    });
  });

  // ── handleProjectSwitch ──────────────────────────────────────────────

  describe('handleProjectSwitch()', () => {
    beforeEach(async () => {
      // Register plugins of different scopes
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'proj-plug', scope: 'project' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('proj-plug', {});
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'dual-plug', scope: 'dual' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('dual-plug', {});
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'app-plug', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('app-plug', {});
      // App-first gate: plugins must be app-enabled to activate at project level
      usePluginStore.getState().enableApp('proj-plug');
      usePluginStore.getState().enableApp('dual-plug');
      usePluginStore.getState().enableApp('app-plug');
    });

    it('activates project-scoped plugins for new project', async () => {
      usePluginStore.setState({
        projectEnabled: { 'proj-2': ['proj-plug'] },
      });

      await handleProjectSwitch(null, 'proj-2', '/p2');

      expect(getActiveContext('proj-plug', 'proj-2')).toBeDefined();
    });

    it('activates dual-scoped plugins for new project', async () => {
      usePluginStore.setState({
        projectEnabled: { 'proj-2': ['dual-plug'] },
      });

      await handleProjectSwitch(null, 'proj-2', '/p2');

      expect(getActiveContext('dual-plug', 'proj-2')).toBeDefined();
    });

    it('deactivates project-scoped plugins on old project', async () => {
      usePluginStore.setState({
        projectEnabled: { 'proj-1': ['proj-plug'], 'proj-2': [] },
      });
      await activatePlugin('proj-plug', 'proj-1', '/p1');
      expect(getActiveContext('proj-plug', 'proj-1')).toBeDefined();

      await handleProjectSwitch('proj-1', 'proj-2', '/p2');

      expect(getActiveContext('proj-plug', 'proj-1')).toBeUndefined();
    });

    it('deactivates dual-scoped plugins on old project', async () => {
      usePluginStore.setState({
        projectEnabled: { 'proj-1': ['dual-plug'], 'proj-2': [] },
      });
      await activatePlugin('dual-plug', 'proj-1', '/p1');

      await handleProjectSwitch('proj-1', 'proj-2', '/p2');

      expect(getActiveContext('dual-plug', 'proj-1')).toBeUndefined();
    });

    it('does NOT deactivate app-scoped plugins on project switch', async () => {
      await activatePlugin('app-plug');
      expect(getActiveContext('app-plug')).toBeDefined();

      usePluginStore.setState({
        projectEnabled: { 'proj-1': [], 'proj-2': [] },
      });

      await handleProjectSwitch('proj-1', 'proj-2', '/p2');

      expect(getActiveContext('app-plug')).toBeDefined();
    });

    it('handles null oldProjectId (first load)', async () => {
      usePluginStore.setState({
        projectEnabled: { 'proj-1': ['proj-plug'] },
      });

      await handleProjectSwitch(null, 'proj-1', '/p1');

      expect(getActiveContext('proj-plug', 'proj-1')).toBeDefined();
    });

    it('handles empty enabled list for new project', async () => {
      usePluginStore.setState({
        projectEnabled: { 'proj-2': [] },
      });

      await handleProjectSwitch(null, 'proj-2', '/p2');

      expect(getActiveContext('proj-plug', 'proj-2')).toBeUndefined();
    });

    it('handles project switch with no enabled plugins at all', async () => {
      await expect(handleProjectSwitch('proj-1', 'proj-2', '/p2')).resolves.toBeUndefined();
    });
  });

  // ── Community plugin ESM loading (P0a) ───────────────────────────────

  describe('community plugin loading', () => {
    it('rejects disallowed host imports in builtin plugins at lint time', async () => {
      const eslint = new ESLint({
        overrideConfigFile: path.resolve(process.cwd(), 'eslint.config.mjs'),
      });
      const [result] = await eslint.lintText(
        "import { useProjectStore } from '../../../stores/project-store';",
        {
          filePath: path.resolve(
            process.cwd(),
            'src/renderer/plugins/builtin/example/main.ts',
          ),
        },
      );

      expect(result.errorCount).toBeGreaterThan(0);
      expect(result.messages.map((message) => message.message)).toContain(
        'Builtin plugins may not import host internals outside the documented allowlist.',
      );
    }, 15_000); // ESLint cold-loads the full TypeScript rule set on shared CI workers.
    const mockDynamicImport = dynamicImportModule as ReturnType<typeof vi.fn>;

    it('builds a clubhouse-plugin: URL from a unix path for dynamic import', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-1' }), 'community', '/home/user/.clubhouse/plugins/comm-1', 'registered'
      );

      switchOn('comm-1', 'proj-1');
      await activatePlugin('comm-1', 'proj-1', '/p1');

      expect(mockDynamicImport).toHaveBeenCalledTimes(1);
      const importedUrl = mockDynamicImport.mock.calls[0][0] as string;
      expect(importedUrl).toMatch(
        /^clubhouse-plugin:\/\/plugin\/v\d+\/home\/user\/\.clubhouse\/plugins\/comm-1\/main\.js$/,
      );
    });

    it('uses custom main path from manifest', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-main', main: 'dist/index.js' }), 'community', '/plugins/comm-main', 'registered'
      );

      switchOn('comm-main', 'proj-1');
      await activatePlugin('comm-main', 'proj-1', '/p1');

      const importedUrl = mockDynamicImport.mock.calls[0][0] as string;
      expect(importedUrl).toMatch(/^clubhouse-plugin:\/\/plugin\/v\d+\/plugins\/comm-main\/dist\/index\.js$/);
    });

    it('normalizes ./ prefix in manifest main path', async () => {
      // Regression (#1499): manifest.main of "./dist/main.js" was producing
      // "pluginPath/./dist/main.js" which the ESM loader cannot resolve. Kept.
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-dotslash', main: './dist/main.js' }),
        'community',
        '/Users/masonallen/.clubhouse/plugins/automations',
        'registered',
      );

      switchOn('comm-dotslash', 'proj-1');
      await activatePlugin('comm-dotslash', 'proj-1', '/p1');

      const importedUrl = mockDynamicImport.mock.calls[0][0] as string;
      // Must NOT contain "/./": the ./ prefix must be stripped before joining.
      expect(importedUrl).not.toContain('/./');
      expect(importedUrl).toMatch(
        /^clubhouse-plugin:\/\/plugin\/v\d+\/Users\/masonallen\/\.clubhouse\/plugins\/automations\/dist\/main\.js$/,
      );
    });

    it('normalizes nested ./ prefix in manifest main — e.g. ./lib/index.js', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-nested', main: './lib/index.js' }),
        'community',
        '/plugins/comm-nested',
        'registered',
      );

      switchOn('comm-nested', 'proj-1');
      await activatePlugin('comm-nested', 'proj-1', '/p1');

      const importedUrl = mockDynamicImport.mock.calls[0][0] as string;
      expect(importedUrl).not.toContain('/./');
      expect(importedUrl).toMatch(/^clubhouse-plugin:\/\/plugin\/v\d+\/plugins\/comm-nested\/lib\/index\.js$/);
    });

    it('sets errored status when dynamic import fails', async () => {
      mockDynamicImport.mockRejectedValue(new Error('Module not found'));

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-fail' }), 'community', '/plugins/comm-fail', 'registered'
      );

      switchOn('comm-fail', 'proj-1');
      await activatePlugin('comm-fail', 'proj-1', '/p1');

      const entry = usePluginStore.getState().plugins['comm-fail'];
      expect(entry.status).toBe('errored');
      expect(entry.error).toContain('module-graph resolution');
      expect(entry.error).toContain('Module not found');
    });

    it('sets errored status when module exports are invalid', async () => {
      mockDynamicImport.mockResolvedValue(null);

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-invalid' }), 'community', '/plugins/comm-invalid', 'registered'
      );

      switchOn('comm-invalid', 'proj-1');
      await activatePlugin('comm-invalid', 'proj-1', '/p1');

      const entry = usePluginStore.getState().plugins['comm-invalid'];
      expect(entry.status).toBe('errored');
      expect(entry.error).toContain('did not export a valid module object');
    });

    it('stores module on successful load', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-ok' }), 'community', '/plugins/comm-ok', 'registered'
      );

      switchOn('comm-ok', 'proj-1');
      await activatePlugin('comm-ok', 'proj-1', '/p1');

      expect(usePluginStore.getState().modules['comm-ok']).toBe(mod);
      expect(usePluginStore.getState().plugins['comm-ok'].status).toBe('activated');
    });

    it('includes stack trace in activation error', async () => {
      const err = new Error('activate crashed');
      err.stack = 'Error: activate crashed\n    at Plugin.activate (main.js:10:5)';
      const mod: PluginModule = { activate: vi.fn().mockRejectedValue(err) };
      mockDynamicImport.mockResolvedValue(mod);

      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-stack' }), 'community', '/plugins/comm-stack', 'registered'
      );

      switchOn('comm-stack', 'proj-1');
      await activatePlugin('comm-stack', 'proj-1', '/p1');

      const entry = usePluginStore.getState().plugins['comm-stack'];
      expect(entry.status).toBe('errored');
      expect(entry.error).toContain('Activation failed: activate crashed');
      expect(entry.error).toContain('at Plugin.activate');
    });

    it('embeds a cache-busting version in the URL path', async () => {
      const mod: PluginModule = {};
      mockDynamicImport.mockResolvedValue(mod);

      const before = Date.now();
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'comm-cache' }), 'community', '/plugins/comm-cache', 'registered'
      );

      switchOn('comm-cache', 'proj-1');
      await activatePlugin('comm-cache', 'proj-1', '/p1');

      const importedUrl = mockDynamicImport.mock.calls[0][0] as string;
      // Version lives in the path (v<ts>), not a query — so it propagates to
      // sibling imports for whole-subtree cache-busting.
      const match = importedUrl.match(/\/plugin\/v(\d+)\//);
      expect(match).not.toBeNull();
      const timestamp = parseInt(match![1], 10);
      expect(timestamp).toBeGreaterThanOrEqual(before);
      expect(timestamp).toBeLessThanOrEqual(Date.now());
    });
  });

  // ── getActiveContext ──────────────────────────────────────────────────

  describe('getActiveContext()', () => {
    it('returns undefined for non-active plugin', () => {
      expect(getActiveContext('nonexistent')).toBeUndefined();
    });

    it('returns context for active app-scoped plugin', async () => {
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'ap', scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('ap', {});
      switchOn('ap');
      await activatePlugin('ap');

      const ctx = getActiveContext('ap');
      expect(ctx).toBeDefined();
      expect(ctx!.pluginId).toBe('ap');
    });

    it('returns context keyed by projectId for project-scoped plugin', async () => {
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'pp', scope: 'project' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('pp', {});
      switchOn('pp', 'proj-1');
      await activatePlugin('pp', 'proj-1', '/p1');

      expect(getActiveContext('pp', 'proj-1')).toBeDefined();
      expect(getActiveContext('pp', 'proj-2')).toBeUndefined();
      expect(getActiveContext('pp')).toBeUndefined(); // Without projectId, different key
    });
  });

  // ── Pack plugin activation ────────────────────────────────────────────

  describe('pack plugin activation', () => {
    const mockRegisterTheme = registerTheme as ReturnType<typeof vi.fn>;
    const mockUnregisterTheme = unregisterTheme as ReturnType<typeof vi.fn>;
    const mockDynamicImport = dynamicImportModule as ReturnType<typeof vi.fn>;

    const packManifest = makeManifest({
      id: 'spring-themes',
      name: 'Spring Themes',
      scope: 'app',
      kind: 'pack',
      engine: { api: 0.7 },
      permissions: undefined,
      contributes: {
        themes: [
          {
            id: 'cherry-blossom',
            name: 'Cherry Blossom',
            type: 'light' as const,
            colors: { base: '#fef6f8', mantle: '#fceef2', crust: '#fae5ec', text: '#3d2233', subtext0: '#846b78', subtext1: '#6e5462', surface0: '#f5d5df', surface1: '#f0c5d2', surface2: '#e8b3c3', accent: '#d4728a', link: '#c4607a', warning: '#b8892e', error: '#c44d5e', info: '#6b8fb8', success: '#5d9068' },
            hljs: { keyword: '#b85e8a', string: '#5d9068', number: '#c07838', comment: '#b0a0a8', function: '#6b8fb8', type: '#b8892e', variable: '#3d2233', regexp: '#d4728a', tag: '#6b8fb8', attribute: '#4e9898', symbol: '#b85e8a', meta: '#8b6e9e', addition: '#5d9068', deletion: '#c44d5e', property: '#4e9898', punctuation: '#6e5462' },
            terminal: { background: '#fef6f8', foreground: '#3d2233', cursor: '#d4728a', cursorAccent: '#fef6f8', selectionBackground: '#f0c5d2', selectionForeground: '#3d2233', black: '#3d2233', red: '#c44d5e', green: '#5d9068', yellow: '#b8892e', blue: '#6b8fb8', magenta: '#b85e8a', cyan: '#4e9898', white: '#fae5ec', brightBlack: '#846b78', brightRed: '#d45e70', brightGreen: '#6ea078', brightYellow: '#c89a40', brightBlue: '#7ba0c8', brightMagenta: '#c86e9a', brightCyan: '#60a8a8', brightWhite: '#fef6f8' },
          },
          {
            id: 'moonlit-garden',
            name: 'Moonlit Garden',
            type: 'dark' as const,
            colors: { base: '#161b28', mantle: '#121722', crust: '#0e121c', text: '#d0d8ea', subtext0: '#8e98b5', subtext1: '#a5aec8', surface0: '#222840', surface1: '#2c3350', surface2: '#363e60', accent: '#a88ed0', link: '#88c0d8', warning: '#d8c070', error: '#e08898', info: '#78b0d0', success: '#78c088' },
            hljs: { keyword: '#c8a0e0', string: '#78c088', number: '#d8a060', comment: '#586880', function: '#78b0d0', type: '#d8c070', variable: '#d0d8ea', regexp: '#e0a0c0', tag: '#78b0d0', attribute: '#68c8c0', symbol: '#c8a0e0', meta: '#e0a0c0', addition: '#78c088', deletion: '#e08898', property: '#68c8c0', punctuation: '#a5aec8' },
            terminal: { background: '#161b28', foreground: '#d0d8ea', cursor: '#a88ed0', cursorAccent: '#161b28', selectionBackground: '#363e60', selectionForeground: '#d0d8ea', black: '#222840', red: '#e08898', green: '#78c088', yellow: '#d8c070', blue: '#78b0d0', magenta: '#c8a0e0', cyan: '#68c8c0', white: '#a5aec8', brightBlack: '#586880', brightRed: '#f098a8', brightGreen: '#88d0a0', brightYellow: '#e8d080', brightBlue: '#88c0e0', brightMagenta: '#d8b0f0', brightCyan: '#78d8d0', brightWhite: '#d0d8ea' },
          },
        ],
      },
    });

    it('activates pack plugin without dynamic import', async () => {
      usePluginStore.getState().registerPlugin(packManifest, 'community', '/plugins/spring-themes', 'registered');

      switchOn('spring-themes');
      await activatePlugin('spring-themes');

      expect(mockDynamicImport).not.toHaveBeenCalled();
      expect(usePluginStore.getState().plugins['spring-themes'].status).toBe('activated');
    });

    it('registers contributed themes on activation', async () => {
      usePluginStore.getState().registerPlugin(packManifest, 'community', '/plugins/spring-themes', 'registered');

      switchOn('spring-themes');
      await activatePlugin('spring-themes');

      expect(mockRegisterTheme).toHaveBeenCalledTimes(2);
      expect(mockRegisterTheme).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'plugin:spring-themes:cherry-blossom',
          name: 'Cherry Blossom',
          type: 'light',
        }),
      );
      expect(mockRegisterTheme).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'plugin:spring-themes:moonlit-garden',
          name: 'Moonlit Garden',
          type: 'dark',
        }),
      );
    });

    it('unregisters themes on deactivation', async () => {
      usePluginStore.getState().registerPlugin(packManifest, 'community', '/plugins/spring-themes', 'registered');
      switchOn('spring-themes');
      await activatePlugin('spring-themes');

      await deactivatePlugin('spring-themes');

      expect(mockUnregisterTheme).toHaveBeenCalledTimes(2);
      expect(mockUnregisterTheme).toHaveBeenCalledWith('plugin:spring-themes:cherry-blossom');
      expect(mockUnregisterTheme).toHaveBeenCalledWith('plugin:spring-themes:moonlit-garden');
      expect(usePluginStore.getState().plugins['spring-themes'].status).toBe('deactivated');
    });

    it('stores a synthetic empty module for pack plugins', async () => {
      usePluginStore.getState().registerPlugin(packManifest, 'community', '/plugins/spring-themes', 'registered');

      switchOn('spring-themes');
      await activatePlugin('spring-themes');

      const mod = usePluginStore.getState().modules['spring-themes'];
      expect(mod).toBeDefined();
      expect(mod).toEqual({});
    });

    it('does not call createPluginAPI for pack plugins', async () => {
      usePluginStore.getState().registerPlugin(packManifest, 'community', '/plugins/spring-themes', 'registered');

      // Pack activation should not throw even though createPluginAPI
      // might fail without proper window.clubhouse setup for all APIs
      switchOn('spring-themes');
      await activatePlugin('spring-themes');

      expect(usePluginStore.getState().plugins['spring-themes'].status).toBe('activated');
    });

    it('activates pack plugin with no themes gracefully', async () => {
      const noThemesManifest = makeManifest({
        id: 'agent-config-pack',
        name: 'Agent Config Pack',
        scope: 'app',
        kind: 'pack',
        engine: { api: 0.7 },
        permissions: undefined,
        contributes: {},
      });
      usePluginStore.getState().registerPlugin(noThemesManifest, 'community', '/plugins/agent-config-pack', 'registered');

      switchOn('agent-config-pack');
      await activatePlugin('agent-config-pack');

      expect(mockRegisterTheme).not.toHaveBeenCalled();
      expect(usePluginStore.getState().plugins['agent-config-pack'].status).toBe('activated');
    });
  });

  // ── hotReloadPlugin ──────────────────────────────────────────────────

  describe('hotReloadPlugin()', () => {
    const mockDynamicImport = dynamicImportModule as ReturnType<typeof vi.fn>;

    it('does nothing for unknown plugin', async () => {
      await hotReloadPlugin('nonexistent');
      // Should log error and return without crashing
      expect(logLines()).toContainEqual(expect.objectContaining({ ns: 'core:plugins', level: 'error', msg: expect.stringContaining('Cannot hot-reload unknown plugin') }));
    });

    it('retires a reviewed reload after discovery before registering or activating new bytes', async () => {
      const manifest = makeManifest({ id: 'reviewed-reload', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/inert/reviewed', 'registered');
      let allowed = true;
      mockPlugin.discoverCommunity.mockImplementation(async () => { allowed = false; return [{ manifest: { ...manifest, version: '2.0.0' }, pluginPath: '/inert/reviewed', fromMarketplace: true }]; });
      await expect(hotReloadPlugin('reviewed-reload', async () => { if (!allowed) throw new Error('retired pairing/artifact'); })).rejects.toThrow('Reviewed plugin authority or artifact changed');
      expect(usePluginStore.getState().plugins['reviewed-reload'].manifest.version).toBe('1.0.0');
      expect(mockDynamicImport).not.toHaveBeenCalled(); expect(mockPlugin.refreshManifestFromDisk).not.toHaveBeenCalled();
    });
    it('does not continue a reviewed reload after an awaited inert deactivation retires authority', async () => {
      const manifest = makeManifest({ id: 'reviewed-deactivate', scope: 'app' }); let allowed = true;
      const module: PluginModule = { activate: vi.fn(), deactivate: vi.fn(async () => { allowed = false; }) };
      mockDynamicImport.mockResolvedValue(module);
      usePluginStore.getState().registerPlugin(manifest, 'community', '/inert/reviewed', 'registered');
      switchOn('reviewed-deactivate');
      await activatePlugin('reviewed-deactivate'); mockPlugin.discoverCommunity.mockClear();
      await expect(hotReloadPlugin('reviewed-deactivate', async () => { if (!allowed) throw new Error('retired'); })).rejects.toThrow('Reviewed plugin authority or artifact changed');
      expect(module.deactivate).toHaveBeenCalledOnce(); expect(mockPlugin.discoverCommunity).not.toHaveBeenCalled();
      expect(module.activate).toHaveBeenCalledOnce();
    });
    it('does not invoke inert activation or schedule an unfenced retry when an awaited import retires authority', async () => {
      const manifest = makeManifest({ id: 'reviewed-import', scope: 'app' }); let allowed = true;
      const module: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockImplementation(async () => { allowed = false; return module; });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/inert/reviewed', 'registered');
      switchOn('reviewed-import');
      await expect(activatePlugin('reviewed-import', undefined, undefined, async () => { if (!allowed) throw new Error('retired'); })).rejects.toThrow('Reviewed plugin authority or artifact changed');
      expect(module.activate).not.toHaveBeenCalled(); expect(getActiveContext('reviewed-import')).toBeUndefined();
      expect(usePluginStore.getState().plugins['reviewed-import'].status).not.toBe('errored');
    });
    it('refuses to hot-reload builtin plugin', async () => {
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'builtin-p', scope: 'app' }), 'builtin', '', 'registered');
      await hotReloadPlugin('builtin-p');
      expect(logLines()).toContainEqual(expect.objectContaining({ ns: 'core:plugins', level: 'warn', msg: expect.stringContaining('Cannot hot-reload built-in plugin') }));
    });

    it('deactivates and re-activates a community plugin', async () => {
      const mod: PluginModule = { activate: vi.fn(), deactivate: vi.fn(), MainPanel: () => null };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'reload-me', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/reload-me', 'registered');
      usePluginStore.getState().enableApp('reload-me');

      // Activate first
      await activatePlugin('reload-me');
      expect(getActiveContext('reload-me')).toBeDefined();

      // Mock re-discovery for hot-reload
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'reload-me', scope: 'app', version: '2.0.0' }), pluginPath: '/plugins/reload-me', fromMarketplace: false },
      ]);

      await hotReloadPlugin('reload-me');

      // Should have called deactivate on the old module
      expect(mod.deactivate).toHaveBeenCalledTimes(1);
      // Should have re-activated
      expect(getActiveContext('reload-me')).toBeDefined();
      expect(usePluginStore.getState().plugins['reload-me'].manifest.version).toBe('2.0.0');
    });

    it('continues activating remaining contexts when one fails', async () => {
      // Set up a plugin active in multiple project contexts
      const mod: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'multi-ctx', scope: 'project' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/multi-ctx', 'registered');
      usePluginStore.getState().enableApp('multi-ctx');
      usePluginStore.getState().enableForProject('proj-1', 'multi-ctx');
      usePluginStore.getState().enableForProject('proj-2', 'multi-ctx');

      // Activate in two projects
      await activatePlugin('multi-ctx', 'proj-1', '/p1');
      await activatePlugin('multi-ctx', 'proj-2', '/p2');
      expect(getActiveContext('multi-ctx', 'proj-1')).toBeDefined();
      expect(getActiveContext('multi-ctx', 'proj-2')).toBeDefined();

      // Mock re-discovery
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'multi-ctx', scope: 'project', version: '2.0.0' }), pluginPath: '/plugins/multi-ctx', fromMarketplace: false },
      ]);

      // Make the first activation fail but the second succeed.
      // After deactivation, the module was removed, so activatePlugin will
      // do a fresh dynamic import for each context.
      let callCount = 0;
      mockDynamicImport.mockImplementation(async () => {
        callCount++;
        if (callCount === 1) throw new Error('Module load failed');
        return { activate: vi.fn() };
      });

      // Should throw because at least one context failed
      await expect(hotReloadPlugin('multi-ctx')).rejects.toThrow('Hot-reload activation failed');

      // The second context should still have been attempted even though the
      // first failed — the hot-reload resets 'errored' to 'registered' before
      // retrying the next context.
      expect(callCount).toBeGreaterThanOrEqual(2);
      // The second context should have successfully activated
      expect(getActiveContext('multi-ctx', 'proj-2')).toBeDefined();
    });

    it('throws when re-activation fails', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'fail-reload', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/fail-reload', 'registered');
      usePluginStore.getState().enableApp('fail-reload');

      await activatePlugin('fail-reload');

      // Mock re-discovery
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'fail-reload', scope: 'app', version: '2.0.0' }), pluginPath: '/plugins/fail-reload', fromMarketplace: false },
      ]);

      // Make re-activation fail
      mockDynamicImport.mockRejectedValue(new Error('Syntax error in updated module'));

      await expect(hotReloadPlugin('fail-reload')).rejects.toThrow('Hot-reload activation failed');
    });

    it('sets errored status when plugin not found on disk after update', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'vanished', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/vanished', 'registered');
      switchOn('vanished');
      await activatePlugin('vanished');

      // Discovery returns nothing
      mockPlugin.discoverCommunity.mockResolvedValue([]);

      await hotReloadPlugin('vanished');

      expect(usePluginStore.getState().plugins['vanished'].status).toBe('errored');
      expect(usePluginStore.getState().plugins['vanished'].error).toContain('not found');
    });

    it('an update on a removed API is refused, and the entry names the refused version (#2757)', async () => {
      const manifest = makeManifest({ id: 'downgraded', scope: 'app', engine: { api: 0.8 } });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/downgraded', 'registered');
      switchOn('downgraded');
      await activatePlugin('downgraded');

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'downgraded', scope: 'app', version: '2.0.0', engine: { api: 0.6 } }), pluginPath: '/plugins/downgraded', fromMarketplace: false },
      ]);

      await hotReloadPlugin('downgraded');

      const entry = usePluginStore.getState().plugins['downgraded'];
      expect(entry.status).toBe('incompatible');
      expect(entry.manifest.engine.api).toBe(0.6);
      expect(entry.source).toBe('community');
      expect(entry.pluginPath).toBe('/plugins/downgraded');
      expect(entry.error).toContain('plugin API 0.6, which was removed in Clubhouse 1.0');
    });

    it('re-activates app-level plugin when no contexts were active', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'app-reactivate', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/app-reactivate', 'registered');
      usePluginStore.getState().enableApp('app-reactivate');
      // Don't activate — simulate a plugin that has no active contexts

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'app-reactivate', scope: 'app', version: '2.0.0' }), pluginPath: '/plugins/app-reactivate', fromMarketplace: false },
      ]);

      await hotReloadPlugin('app-reactivate');

      expect(getActiveContext('app-reactivate')).toBeDefined();
      expect(usePluginStore.getState().plugins['app-reactivate'].status).toBe('activated');
    });

    it('restores the app-wide context and the projects that were running', async () => {
      const mod: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      // Set up a dual-scoped plugin enabled at app and project level
      const manifest = makeManifest({ id: 'dual-reload', scope: 'dual' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/dual-reload', 'registered');
      usePluginStore.getState().enableApp('dual-reload');
      usePluginStore.getState().enableForProject('proj-1', 'dual-reload');

      // Activate at both levels
      await activatePlugin('dual-reload');
      await activatePlugin('dual-reload', 'proj-1', '/path/to/proj-1');
      expect(getActiveContext('dual-reload')).toBeDefined();
      expect(getActiveContext('dual-reload', 'proj-1')).toBeDefined();

      // Mock re-discovery
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'dual-reload', scope: 'dual', version: '2.0.0' }), pluginPath: '/plugins/dual-reload', fromMarketplace: false },
      ]);

      await hotReloadPlugin('dual-reload');

      // Both app and project contexts should be restored
      expect(getActiveContext('dual-reload')).toBeDefined();
      expect(getActiveContext('dual-reload', 'proj-1')).toBeDefined();
      expect(usePluginStore.getState().plugins['dual-reload'].manifest.version).toBe('2.0.0');
    });

    it('starts in the projects that were running and in the open one, each with its own path', async () => {
      mockDynamicImport.mockResolvedValue({ activate: vi.fn(), deactivate: vi.fn() });
      const store = usePluginStore.getState();
      store.registerPlugin(makeManifest({ id: 'projects', scope: 'project' }), 'community', '/plugins/projects', 'registered');
      store.enableApp('projects');
      for (const project of ['running', 'loaded', 'open']) store.enableForProject(project, 'projects');
      await activatePlugin('projects', 'running', '/running');
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'projects', scope: 'project', version: '2.0.0' }), pluginPath: '/plugins/projects', fromMarketplace: false },
      ]);

      await hotReloadPlugin('projects', undefined, { activeProjectId: 'open', activeProjectPath: '/open' });

      expect(getActiveContext('projects', 'running')?.projectPath).toBe('/running');
      expect(getActiveContext('projects', 'open')?.projectPath).toBe('/open');
      expect(getActiveContext('projects', 'loaded')).toBeUndefined();

      await handleProjectSwitch('open', 'loaded', '/loaded');
      expect(getActiveContext('projects', 'loaded')?.projectPath).toBe('/loaded');
    });

    it.each([
      ['the folder cannot be read', 'unreadable', 'errored', 'EACCES'],
      ['its files are gone', undefined, 'errored', 'not found'],
      ['its manifest is refused', { engine: { api: 0.1 } }, 'incompatible', ''],
      ['its id changed', { id: 'someone-else' }, 'incompatible', 'someone-else'],
    ] as const)('stops a start that came while the folder was read, and says why, when %s', async (_what, change, status, reason) => {
      const mod = { activate: vi.fn(), deactivate: vi.fn() };
      const manifest = makeManifest({ id: 'slipped', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/slipped', 'registered');
      switchOn('slipped');
      mockDynamicImport.mockResolvedValue(mod);
      mockPlugin.discoverCommunity.mockImplementation(async () => {
        await activatePlugin('slipped');
        if (change === 'unreadable') throw new Error('EACCES');
        return change ? [{ manifest: { ...manifest, ...change }, pluginPath: '/plugins/slipped', fromMarketplace: false }] : [];
      });

      const reloading = hotReloadPlugin('slipped');
      if (change === 'unreadable') await expect(reloading).rejects.toThrow('EACCES');
      else await reloading;

      expect(mod.activate).toHaveBeenCalledOnce();
      expect(mod.deactivate).toHaveBeenCalledOnce();
      expect(getActiveContext('slipped')).toBeUndefined();
      const entry = usePluginStore.getState().plugins.slipped;
      expect(entry.status).toBe(status);
      expect(entry.error).toBeTruthy();
      expect(entry.error).toContain(reason);
    });

    it.each([false, true])('starts the new version where a start came while the folder was read (only what was running: %s)', async (restoreActiveOnly) => {
      const [old, updated] = [{ activate: vi.fn(), deactivate: vi.fn() }, { activate: vi.fn(), deactivate: vi.fn() }];
      const manifest = makeManifest({ id: 'slipped', scope: 'dual' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/slipped', 'registered');
      switchOn('slipped', 'opened');
      mockDynamicImport.mockResolvedValue(old);
      mockPlugin.discoverCommunity.mockImplementation(async () => {
        await activatePlugin('slipped', 'opened', '/opened');
        mockDynamicImport.mockResolvedValue(updated);
        return [{ manifest: { ...manifest, version: '2.0.0' }, pluginPath: '/plugins/slipped', fromMarketplace: false }];
      });

      await hotReloadPlugin('slipped', undefined, { restoreActiveOnly });

      expect(old.activate).toHaveBeenCalledOnce();
      expect(old.deactivate).toHaveBeenCalledOnce();
      expect(updated.deactivate).not.toHaveBeenCalled();
      const ctx = getActiveContext('slipped', 'opened')!;
      expect(ctx.projectPath).toBe('/opened');
      expect(getContextManifest(ctx)?.version).toBe('2.0.0');
      expect(usePluginStore.getState().modules.slipped).toBe(updated);
    });

    it('does not start in the open project when the plugin is off there', async () => {
      mockDynamicImport.mockResolvedValue({ activate: vi.fn() });
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'projects', scope: 'project' }), 'community', '/plugins/projects', 'registered');
      usePluginStore.getState().enableApp('projects');
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'projects', scope: 'project', version: '2.0.0' }), pluginPath: '/plugins/projects', fromMarketplace: false },
      ]);

      await hotReloadPlugin('projects', undefined, { activeProjectId: 'open', activeProjectPath: '/open' });

      expect(getActiveContext('projects', 'open')).toBeUndefined();
    });

    it('says why a plugin is stopped when the plugins folder cannot be read', async () => {
      mockDynamicImport.mockResolvedValue({ activate: vi.fn() });
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'unread', scope: 'app' }), 'community', '/plugins/unread', 'registered');
      usePluginStore.getState().enableApp('unread');
      await activatePlugin('unread');
      mockPlugin.discoverCommunity.mockRejectedValue(new Error('EACCES'));

      await expect(hotReloadPlugin('unread')).rejects.toThrow('Could not read the plugins folder: EACCES');

      expect(usePluginStore.getState().plugins.unread).toMatchObject({
        status: 'errored', error: 'Could not read the plugins folder: EACCES. Restart Clubhouse to try again.',
      });
      expect(getActiveContext('unread')).toBeUndefined();
    });

    it('preserves plugin settings across hot-reload', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'settings-persist', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/settings-persist', 'registered');
      usePluginStore.getState().enableApp('settings-persist');
      usePluginStore.getState().setPluginSetting('app', 'settings-persist', 'theme', 'dark');

      await activatePlugin('settings-persist');

      // Mock re-discovery
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'settings-persist', scope: 'app', version: '2.0.0' }), pluginPath: '/plugins/settings-persist', fromMarketplace: false },
      ]);

      await hotReloadPlugin('settings-persist');

      // Settings should still be in the store
      const settings = usePluginStore.getState().pluginSettings['app:settings-persist'];
      expect(settings).toEqual({ theme: 'dark' });
    });

    it('retries discovery when plugin not found on first attempt', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'retry-discover', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/retry-discover', 'registered');
      usePluginStore.getState().enableApp('retry-discover');
      await activatePlugin('retry-discover');

      // First call returns empty (files still being written), second succeeds
      mockPlugin.discoverCommunity
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { manifest: makeManifest({ id: 'retry-discover', scope: 'app', version: '2.0.0' }), pluginPath: '/plugins/retry-discover', fromMarketplace: false },
        ]);

      await hotReloadPlugin('retry-discover');

      // Should have retried and succeeded
      expect(mockPlugin.discoverCommunity).toHaveBeenCalledTimes(2);
      expect(getActiveContext('retry-discover')).toBeDefined();
      expect(usePluginStore.getState().plugins['retry-discover'].manifest.version).toBe('2.0.0');
    });

    it('preserves app-enabled and project-enabled lists across hot-reload', async () => {
      const mod: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'enabled-persist', scope: 'dual' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/enabled-persist', 'registered');
      usePluginStore.getState().enableApp('enabled-persist');
      usePluginStore.getState().enableForProject('proj-a', 'enabled-persist');
      usePluginStore.getState().enableForProject('proj-b', 'enabled-persist');

      await activatePlugin('enabled-persist');

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'enabled-persist', scope: 'dual', version: '3.0.0' }), pluginPath: '/plugins/enabled-persist', fromMarketplace: false },
      ]);

      await hotReloadPlugin('enabled-persist');

      // Enabled lists should be preserved
      const store = usePluginStore.getState();
      expect(store.appEnabled).toContain('enabled-persist');
      expect(store.projectEnabled['proj-a']).toContain('enabled-persist');
      expect(store.projectEnabled['proj-b']).toContain('enabled-persist');
    });

    it('does not reload into a different plugin id', async () => {
      const manifest = makeManifest({ id: 'renamed', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/renamed', 'registered');
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'new-name', scope: 'app' }), pluginPath: '/plugins/renamed', fromMarketplace: false },
      ]);

      await hotReloadPlugin('renamed');

      const { plugins } = usePluginStore.getState();
      expect(plugins['renamed']).toMatchObject({ manifest, status: 'incompatible', error: 'Updated manifest has id "new-name", expected "renamed"' });
      expect(plugins['new-name']).toBeUndefined();
    });

    it('blocks activation when update adds elevated permissions', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      // Original plugin with baseline permissions before escalation
      const manifest = makeManifest({ id: 'perm-escalate', scope: 'app', permissions: ['storage', 'commands'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/perm-escalate', 'registered');
      usePluginStore.getState().enableApp('perm-escalate');
      await acceptPermissions('perm-escalate', manifest.permissions!);
      await activatePlugin('perm-escalate');
      expect(usePluginStore.getState().plugins['perm-escalate'].status).toBe('activated');

      // Update adds 'process' (elevated) and 'terminal' (elevated)
      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: makeManifest({
            id: 'perm-escalate', scope: 'app', version: '2.0.0',
            permissions: ['storage', 'commands', 'process', 'terminal'],
            allowedCommands: ['node'],
          }),
          pluginPath: '/plugins/perm-escalate',
          fromMarketplace: false,
        },
      ]);

      await hotReloadPlugin('perm-escalate');

      // Plugin should be in pending-approval state, NOT activated
      const entry = usePluginStore.getState().plugins['perm-escalate'];
      expect(entry.status).toBe('pending-approval');
      expect(entry.pendingPermissions).toEqual(['process', 'terminal']);
      expect(getActiveContext('perm-escalate')).toBeUndefined();
    });

    it('blocks activation and requires approval when update newly adds storage permission (#4939, #1682)', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'storage-add', scope: 'app', permissions: ['commands'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/storage-add', 'registered');
      usePluginStore.getState().enableApp('storage-add');
      await activatePlugin('storage-add');

      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: makeManifest({
            id: 'storage-add', scope: 'app', version: '2.0.0',
            permissions: ['commands', 'storage'],
          }),
          pluginPath: '/plugins/storage-add',
          fromMarketplace: false,
        },
      ]);

      await hotReloadPlugin('storage-add');

      const entry = usePluginStore.getState().plugins['storage-add'];
      expect(entry.status).toBe('pending-approval');
      expect(entry.pendingPermissions).toEqual(['storage']);
      expect(getActiveContext('storage-add')).toBeUndefined();
    });

    it('re-activates without prompting when a plugin already declared storage and adds no new permissions', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'storage-existing', scope: 'app', permissions: ['commands', 'storage'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/storage-existing', 'registered');
      usePluginStore.getState().enableApp('storage-existing');
      await acceptPermissions('storage-existing', manifest.permissions!);
      await activatePlugin('storage-existing');
      expect(usePluginStore.getState().plugins['storage-existing'].status).toBe('activated');

      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: makeManifest({
            id: 'storage-existing', scope: 'app', version: '2.0.0',
            permissions: ['commands', 'storage'],
          }),
          pluginPath: '/plugins/storage-existing',
          fromMarketplace: false,
        },
      ]);

      await hotReloadPlugin('storage-existing');

      const entry = usePluginStore.getState().plugins['storage-existing'];
      expect(entry.status).toBe('activated');
      expect(entry.pendingPermissions).toBeUndefined();
      expect(getActiveContext('storage-existing')).toBeDefined();
    });

    it('blocks activation when update adds annex permission', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'annex-escalate', scope: 'app', engine: { api: 0.8 }, permissions: ['storage'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/annex-escalate', 'registered');
      usePluginStore.getState().enableApp('annex-escalate');
      await acceptPermissions('annex-escalate', manifest.permissions!);
      await activatePlugin('annex-escalate');
      expect(usePluginStore.getState().plugins['annex-escalate'].status).toBe('activated');

      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: makeManifest({
            id: 'annex-escalate', scope: 'app', version: '2.0.0', engine: { api: 0.8 },
            permissions: ['storage', 'annex'],
          }),
          pluginPath: '/plugins/annex-escalate',
          fromMarketplace: false,
        },
      ]);

      await hotReloadPlugin('annex-escalate');

      const entry = usePluginStore.getState().plugins['annex-escalate'];
      expect(entry.status).toBe('pending-approval');
      expect(entry.pendingPermissions).toEqual(['annex']);
      expect(getActiveContext('annex-escalate')).toBeUndefined();
    });

    it('allows activation when update only adds safe permissions', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'safe-update', scope: 'app', permissions: ['storage'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/safe-update', 'registered');
      usePluginStore.getState().enableApp('safe-update');
      await acceptPermissions('safe-update', manifest.permissions!);
      await activatePlugin('safe-update');
      expect(usePluginStore.getState().plugins['safe-update'].status).toBe('activated');

      // Update adds only safe permissions
      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: makeManifest({
            id: 'safe-update', scope: 'app', version: '2.0.0',
            permissions: ['storage', 'commands', 'events'],
          }),
          pluginPath: '/plugins/safe-update',
          fromMarketplace: false,
        },
      ]);

      await hotReloadPlugin('safe-update');

      // Should proceed without blocking
      const entry = usePluginStore.getState().plugins['safe-update'];
      expect(entry.status).toBe('activated');
      expect(entry.pendingPermissions).toBeUndefined();
    });

    it('blocks on dangerous permissions', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'danger-update', scope: 'app', permissions: ['agents'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/danger-update', 'registered');
      usePluginStore.getState().enableApp('danger-update');
      await acceptPermissions('danger-update', manifest.permissions!);
      await activatePlugin('danger-update');
      expect(usePluginStore.getState().plugins['danger-update'].status).toBe('activated');

      // Update adds 'agents.free-agent-mode' (dangerous)
      mockPlugin.discoverCommunity.mockResolvedValue([
        {
          manifest: makeManifest({
            id: 'danger-update', scope: 'app', version: '2.0.0',
            permissions: ['agents', 'agents.free-agent-mode'],
          }),
          pluginPath: '/plugins/danger-update',
          fromMarketplace: false,
        },
      ]);

      await hotReloadPlugin('danger-update');

      const entry = usePluginStore.getState().plugins['danger-update'];
      expect(entry.status).toBe('pending-approval');
      expect(entry.pendingPermissions).toContain('agents.free-agent-mode');
    });
  });

  // ── approvePluginPermissions / rejectPluginPermissions ─────────────

  describe('approvePluginPermissions()', () => {
    const mockDynamicImport = dynamicImportModule as ReturnType<typeof vi.fn>;

    it('activates plugin after approval', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      const manifest = makeManifest({ id: 'approve-me', scope: 'app', permissions: ['process'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/approve-me', 'pending-approval');
      usePluginStore.getState().enableApp('approve-me');
      usePluginStore.getState().setPendingPermissions('approve-me', ['process']);

      await approvePluginPermissions('approve-me');

      const entry = usePluginStore.getState().plugins['approve-me'];
      expect(entry.status).toBe('activated');
      expect(entry.pendingPermissions).toBeUndefined();
      expect(getActiveContext('approve-me')).toBeDefined();
    });

    it('does nothing for non-pending plugin', async () => {
      const manifest = makeManifest({ id: 'not-pending', scope: 'app' });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/not-pending', 'activated');

      await approvePluginPermissions('not-pending');

      // Status unchanged
      expect(usePluginStore.getState().plugins['not-pending'].status).toBe('activated');
    });
  });

  // ── getBuiltinProjectPluginIds ─────────────────────────────────────

  describe('getBuiltinProjectPluginIds()', () => {
    it('returns all project-scoped and dual-scoped built-in plugin IDs', () => {
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: makeManifest({ id: 'hub', scope: 'dual' }), module: {} },
        { manifest: makeManifest({ id: 'terminal', scope: 'project' }), module: {} },
        { manifest: makeManifest({ id: 'files', scope: 'project' }), module: {} },
      ]);

      const result = getBuiltinProjectPluginIds();

      expect(result).toContain('hub');
      expect(result).toContain('terminal');
      expect(result).toContain('files');
      expect(result).toHaveLength(3);
    });

    it('excludes app-scoped built-in plugins', () => {
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: makeManifest({ id: 'app-only', scope: 'app' }), module: {} },
        { manifest: makeManifest({ id: 'terminal', scope: 'project' }), module: {} },
      ]);

      const result = getBuiltinProjectPluginIds();

      expect(result).not.toContain('app-only');
      expect(result).toContain('terminal');
      expect(result).toHaveLength(1);
    });

    it('includes non-default dual-scoped builtins (app-first gate controls activation)', () => {
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: makeManifest({ id: 'terminal', scope: 'project' }), module: {} },
        { manifest: makeManifest({ id: 'canvas', scope: 'dual' }), module: {} },
        { manifest: makeManifest({ id: 'group-project', scope: 'dual' }), module: {} },
      ]);

      const result = getBuiltinProjectPluginIds();

      expect(result).toContain('terminal');
      expect(result).toContain('canvas');
      expect(result).toContain('group-project');
      expect(result).toHaveLength(3);
    });

    it('returns empty array when only app-scoped builtins exist', () => {
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: makeManifest({ id: 'app-only', scope: 'app' }), module: {} },
      ]);

      const result = getBuiltinProjectPluginIds();

      expect(result).toEqual([]);
    });
  });

  describe('rejectPluginPermissions()', () => {
    it('disables plugin on rejection', () => {
      const manifest = makeManifest({ id: 'reject-me', scope: 'app', permissions: ['process'] });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/reject-me', 'pending-approval');
      usePluginStore.getState().setPendingPermissions('reject-me', ['process']);

      rejectPluginPermissions('reject-me');

      const entry = usePluginStore.getState().plugins['reject-me'];
      expect(entry.status).toBe('disabled');
      expect(entry.error).toContain('not approved');
      expect(entry.pendingPermissions).toBeUndefined();
    });
  });

  // ── pluginSystemReady ───────────────────────────────────────────────

  describe('pluginSystemReady', () => {
    it('resolves after initializePluginSystem completes', async () => {
      let resolved = false;
      // Read the current promise BEFORE calling init
      const readyPromise = pluginSystemReady;
      readyPromise.then(() => { resolved = true; });

      // Not resolved yet
      await Promise.resolve(); // flush microtasks
      expect(resolved).toBe(false);

      await initializePluginSystem();

      // Now it should resolve
      await readyPromise;
      expect(resolved).toBe(true);
    });

    it('resolves in safe mode', async () => {
      mockPlugin.isSafeModeActive.mockResolvedValue(true);

      await initializePluginSystem();

      // Should resolve without hanging
      await pluginSystemReady;
      expect(usePluginStore.getState().safeModeActive).toBe(true);
    });

    it('resolves even when community plugin discovery throws', async () => {
      mockPlugin.storageRead.mockImplementation(async ({ key }: { key: string }) => {
        if (key === 'external-plugins-enabled') return true;
        return undefined;
      });
      mockPlugin.discoverCommunity.mockRejectedValue(new Error('network error'));

      await initializePluginSystem();

      // pluginSystemReady must resolve — not hang
      await pluginSystemReady;
    });
  });

  // ── initializePluginSystem: app-scoped activation ───────────────────

  describe('initializePluginSystem() app-scoped activation', () => {
    it('activates app-scoped community pack plugins during init', async () => {
      const packManifest = makeManifest({
        id: 'my-theme',
        scope: 'app',
        kind: 'pack',
        engine: { api: 0.7 },
        permissions: [],
        contributes: {
          themes: [{
            id: 'dark',
            name: 'My Dark Theme',
            type: 'dark' as const,
            colors: {} as Record<string, string>,
            hljs: {} as Record<string, string>,
            terminal: {} as Record<string, string>,
          }],
        },
      });

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: packManifest, pluginPath: '/plugins/my-theme', fromMarketplace: false },
      ]);
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        if (req.key === 'external-plugins-enabled') return true;
        if (req.key === 'app-enabled') return ['my-theme'];
        return undefined;
      });

      await initializePluginSystem();

      const state = usePluginStore.getState();
      expect(state.plugins['my-theme']).toBeDefined();
      expect(state.plugins['my-theme'].status).toBe('activated');
      expect(registerTheme).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'plugin:my-theme:dark' }),
      );
    });

    it('activates app-scoped built-in plugins during init', async () => {
      const appManifest = makeManifest({ id: 'app-builtin', scope: 'app' });
      const mod: PluginModule = { activate: vi.fn() };
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([{ manifest: appManifest, module: mod }]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(new Set(['app-builtin']));

      await initializePluginSystem();

      expect(usePluginStore.getState().plugins['app-builtin'].status).toBe('activated');
      expect(mod.activate).toHaveBeenCalledTimes(1);
    });

    it('activates dual-scoped built-in plugins at app level during init', async () => {
      const dualManifest = makeManifest({ id: 'dual-builtin', scope: 'dual' });
      const mod: PluginModule = { activate: vi.fn() };
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([{ manifest: dualManifest, module: mod }]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(new Set(['dual-builtin']));

      await initializePluginSystem();

      expect(usePluginStore.getState().plugins['dual-builtin'].status).toBe('activated');
      expect(mod.activate).toHaveBeenCalledTimes(1);
    });

    it('does not activate project-scoped plugins during init', async () => {
      const projManifest = makeManifest({ id: 'proj-builtin', scope: 'project' });
      const mod: PluginModule = { activate: vi.fn() };
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([{ manifest: projManifest, module: mod }]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(new Set(['proj-builtin']));

      await initializePluginSystem();

      expect(usePluginStore.getState().plugins['proj-builtin'].status).toBe('registered');
      expect(mod.activate).not.toHaveBeenCalled();
    });
  });

  // ── refreshCommunityPlugins ─────────────────────────────────────────

  describe('refreshCommunityPlugins()', () => {
    const mockDynamicImport = dynamicImportModule as ReturnType<typeof vi.fn>;

    describe('with reloadActive (#1679)', () => {
      /** Register an app-enabled plugin that is also what discovery finds on disk. */
      const install = (id: string, overrides: Partial<PluginManifest> = {}, fromMarketplace = false) => {
        const manifest = makeManifest({ id, scope: 'app', ...overrides });
        const source = fromMarketplace ? 'marketplace' : 'community';
        usePluginStore.getState().registerPlugin(manifest, source, `/plugins/${id}`, 'registered');
        usePluginStore.getState().enableApp(id);
        usePluginStore.setState({ externalPluginsEnabled: true });
        mockPlugin.discoverCommunity.mockResolvedValue([{ manifest, pluginPath: `/plugins/${id}`, fromMarketplace }]);
      };

      it('imports a running local plugin again', async () => {
        const before: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
        const after: PluginModule = { activate: vi.fn() };
        mockDynamicImport.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
        install('dev-plug');
        await activatePlugin('dev-plug');

        const result = await refreshCommunityPlugins({ reloadActive: true });

        expect(before.deactivate).toHaveBeenCalledTimes(1);
        expect(mockDynamicImport).toHaveBeenCalledTimes(2);
        expect(after.activate).toHaveBeenCalledTimes(1);
        expect(usePluginStore.getState().plugins['dev-plug'].status).toBe('activated');
        expect(result.refreshed).toEqual(['dev-plug']);
        expect(result.activated).toEqual([]);
        expect(result.failed).toBeUndefined();
      });

      it('restarts nothing unless asked', async () => {
        const mod: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
        mockDynamicImport.mockResolvedValue(mod);
        install('dev-plug');
        await activatePlugin('dev-plug');

        await refreshCommunityPlugins();

        expect(mockDynamicImport).toHaveBeenCalledTimes(1);
        expect(mod.deactivate).not.toHaveBeenCalled();
      });

      it('leaves a running marketplace plugin alone', async () => {
        const mod: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
        mockDynamicImport.mockResolvedValue(mod);
        install('store-plug', {}, true);
        await activatePlugin('store-plug');

        await refreshCommunityPlugins({ reloadActive: true });

        expect(mockDynamicImport).toHaveBeenCalledTimes(1);
        expect(mod.deactivate).not.toHaveBeenCalled();
      });

      it('brings back only the contexts that were running, with their project paths', async () => {
        mockDynamicImport.mockResolvedValue({ activate: vi.fn() });
        install('proj-dev', { scope: 'project' });
        usePluginStore.getState().enableForProject('proj-1', 'proj-dev');
        usePluginStore.getState().enableForProject('proj-2', 'proj-dev');
        await activatePlugin('proj-dev', 'proj-1', '/p1');

        await refreshCommunityPlugins({ reloadActive: true });

        expect(mockDynamicImport).toHaveBeenCalledTimes(2);
        expect(getActiveContext('proj-dev', 'proj-1')?.projectPath).toBe('/p1');
        expect(getActiveContext('proj-dev', 'proj-2')).toBeUndefined();
      });

      it('stops every context and reports a plugin that will not import', async () => {
        const mod: PluginModule = { activate: vi.fn() };
        // Two activations, then a reload where the second import fails.
        mockDynamicImport
          .mockResolvedValueOnce(mod)
          .mockResolvedValueOnce(mod)
          .mockResolvedValueOnce(mod)
          .mockRejectedValueOnce(new Error('Syntax error in updated module'));
        install('broken-plug', { scope: 'dual' });
        usePluginStore.getState().enableForProject('proj-1', 'broken-plug');
        await activatePlugin('broken-plug');
        await activatePlugin('broken-plug', 'proj-1', '/p1');

        const result = await refreshCommunityPlugins({
          activeProjectId: 'proj-1', activeProjectPath: '/p1', reloadActive: true,
        });

        expect(result.failed).toEqual(['broken-plug']);
        expect(result.refreshed).toEqual([]);
        expect(mockDynamicImport).toHaveBeenCalledTimes(4);
        expect(getActiveContext('broken-plug')).toBeUndefined();
        expect(getActiveContext('broken-plug', 'proj-1')).toBeUndefined();
        const state = usePluginStore.getState();
        expect(state.modules['broken-plug']).toBeUndefined();
        expect(state.plugins['broken-plug'].status).toBe('errored');
        expect(state.plugins['broken-plug'].error).toContain('Syntax error in updated module');
      });

      it('holds a plugin that now asks for more permissions for approval', async () => {
        mockDynamicImport.mockResolvedValue({ activate: vi.fn() });
        install('grabby-plug', { permissions: ['commands'] });
        await activatePlugin('grabby-plug');
        mockPlugin.discoverCommunity.mockResolvedValue([{
          manifest: makeManifest({ id: 'grabby-plug', scope: 'app', permissions: ['commands', 'terminal'] }),
          pluginPath: '/plugins/grabby-plug',
          fromMarketplace: false,
        }]);

        await refreshCommunityPlugins({ reloadActive: true });

        expect(mockDynamicImport).toHaveBeenCalledTimes(1);
        expect(usePluginStore.getState().plugins['grabby-plug'].status).toBe('pending-approval');
        expect(getActiveContext('grabby-plug')).toBeUndefined();
      });
    });

    it('returns empty result when external plugins are disabled', async () => {
      usePluginStore.setState({ externalPluginsEnabled: false });

      const result = await refreshCommunityPlugins();

      expect(result).toEqual({ discovered: [], refreshed: [], activated: [], incompatible: [] });
      expect(mockPlugin.discoverCommunity).not.toHaveBeenCalled();
    });

    it('discovers new plugins', async () => {
      usePluginStore.setState({ externalPluginsEnabled: true });
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'new-plug' }), pluginPath: '/plugins/new-plug', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins();

      expect(result.discovered).toEqual(['new-plug']);
      expect(result.refreshed).toEqual([]);
      expect(usePluginStore.getState().plugins['new-plug']).toBeDefined();
      expect(usePluginStore.getState().plugins['new-plug'].status).toBe('registered');
    });

    it('refreshes existing plugins without re-activating them unnecessarily', async () => {
      // Pre-register a plugin as activated
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'existing-plug', scope: 'app', version: '1.0.0' }),
        'community', '/plugins/existing-plug', 'activated',
      );
      usePluginStore.setState({ externalPluginsEnabled: true });

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'existing-plug', scope: 'app', version: '1.1.0' }), pluginPath: '/plugins/existing-plug', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins();

      expect(result.refreshed).toEqual(['existing-plug']);
      expect(result.activated).toEqual([]);
      // Manifest should be updated
      expect(usePluginStore.getState().plugins['existing-plug'].manifest.version).toBe('1.1.0');
      // Status should remain activated
      expect(usePluginStore.getState().plugins['existing-plug'].status).toBe('activated');
    });

    it('activates enabled-but-not-active plugins', async () => {
      const mod = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      // Plugin is registered but not activated, and is in app-enabled
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'stale-plug', scope: 'app' }),
        'community', '/plugins/stale-plug', 'registered',
      );
      usePluginStore.getState().enableApp('stale-plug');
      usePluginStore.setState({ externalPluginsEnabled: true });

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'stale-plug', scope: 'app' }), pluginPath: '/plugins/stale-plug', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins();

      expect(result.activated).toEqual(['stale-plug']);
      expect(usePluginStore.getState().plugins['stale-plug'].status).toBe('activated');
    });

    it('leaves a running plugin alone when another folder uses its id', async () => {
      usePluginStore.setState({ externalPluginsEnabled: true });
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'owned', name: 'Owner', scope: 'app' }),
        'community', '/plugins/owner', 'activated',
      );
      const before = usePluginStore.getState().plugins['owned'];
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'owned', name: 'Other', scope: 'app' }), pluginPath: '/plugins/other', fromMarketplace: true },
        { manifest: before.manifest, pluginPath: '/plugins/owner', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins();

      expect(result).toEqual({ discovered: [], refreshed: ['owned'], activated: [], incompatible: [] });
      expect(usePluginStore.getState().plugins['owned']).toMatchObject({
        manifest: { name: 'Owner' }, source: 'community', pluginPath: '/plugins/owner', status: 'activated',
      });
      expect(mockPlugin.refreshManifestFromDisk).toHaveBeenCalledTimes(1);
    });

    it('moves a running plugin to its renamed folder', async () => {
      const before: PluginModule = { activate: vi.fn(), deactivate: vi.fn() };
      const after: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
      const manifest = makeManifest({ id: 'moved', scope: 'app' });
      usePluginStore.setState({ externalPluginsEnabled: true });
      usePluginStore.getState().registerPlugin(manifest, 'community', '/plugins/old-name', 'registered');
      usePluginStore.getState().enableApp('moved');
      await activatePlugin('moved');
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest, pluginPath: '/plugins/new-name', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins({ reloadActive: true });

      expect(before.deactivate).toHaveBeenCalledTimes(1);
      expect(after.activate).toHaveBeenCalledTimes(1);
      expect(mockDynamicImport).toHaveBeenLastCalledWith(expect.stringContaining('new-name'));
      expect(usePluginStore.getState().plugins['moved']).toMatchObject({ pluginPath: '/plugins/new-name', status: 'activated' });
      expect(usePluginStore.getState().appEnabled).toContain('moved');
      expect(mockPlugin.refreshManifestFromDisk).toHaveBeenCalledWith('moved');
      expect(result.activated).toEqual(['moved']);
    });

    it('keeps a registered plugin when its folder is missing and nothing else uses its id', async () => {
      usePluginStore.setState({ externalPluginsEnabled: true });
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'missing' }), 'community', '/plugins/missing', 'registered');
      const before = usePluginStore.getState().plugins['missing'];

      await refreshCommunityPlugins();

      expect(usePluginStore.getState().plugins['missing']).toBe(before);
    });

    it('reports incompatible plugins', async () => {
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'was-ok', scope: 'app' }),
        'community', '/plugins/was-ok', 'activated',
      );
      usePluginStore.setState({ externalPluginsEnabled: true });

      // The plugin's manifest is now invalid (missing required fields)
      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: { id: 'was-ok' }, pluginPath: '/plugins/was-ok', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins();

      expect(result.incompatible).toEqual(['was-ok']);
      expect(usePluginStore.getState().plugins['was-ok'].status).toBe('incompatible');
    });

    it('does not activate project-scoped plugins at app level', async () => {
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'proj-plug', scope: 'project' }),
        'community', '/plugins/proj-plug', 'registered',
      );
      usePluginStore.getState().enableApp('proj-plug');
      usePluginStore.setState({ externalPluginsEnabled: true });

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'proj-plug', scope: 'project' }), pluginPath: '/plugins/proj-plug', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins();

      // Should NOT activate project-scoped plugins at app level
      expect(result.activated).toEqual([]);
      expect(usePluginStore.getState().plugins['proj-plug'].status).toBe('registered');
    });

    it('re-registers pack themes when refreshing already-active pack plugins', async () => {
      const oldThemes = [{
        id: 'dark',
        name: 'Old Dark',
        type: 'dark' as const,
        colors: {} as Record<string, string>,
        hljs: {} as Record<string, string>,
        terminal: {} as Record<string, string>,
      }];
      const newThemes = [{
        id: 'dark',
        name: 'New Dark',
        type: 'dark' as const,
        colors: {} as Record<string, string>,
        hljs: {} as Record<string, string>,
        terminal: {} as Record<string, string>,
      }];

      // Pre-register an activated pack plugin with old themes
      usePluginStore.getState().registerPlugin(
        makeManifest({
          id: 'theme-pack',
          scope: 'app',
          kind: 'pack',
          engine: { api: 0.7 },
          permissions: [],
          contributes: { themes: oldThemes },
        }),
        'community', '/plugins/theme-pack', 'activated',
      );
      usePluginStore.setState({ externalPluginsEnabled: true });

      // Disk now has updated themes
      mockPlugin.discoverCommunity.mockResolvedValue([{
        manifest: makeManifest({
          id: 'theme-pack',
          scope: 'app',
          kind: 'pack',
          engine: { api: 0.7 },
          permissions: [],
          contributes: { themes: newThemes },
        }),
        pluginPath: '/plugins/theme-pack',
        fromMarketplace: false,
      }]);

      vi.mocked(registerTheme).mockClear();
      vi.mocked(unregisterTheme).mockClear();

      await refreshCommunityPlugins();

      // Registers over the existing entry. A theme kept by the new manifest is never
      // unregistered, so the active theme can't go missing mid-refresh (#2096).
      expect(registerTheme).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'plugin:theme-pack:dark', name: 'New Dark' }),
      );
      expect(unregisterTheme).not.toHaveBeenCalled();
      expect(usePluginStore.getState().plugins['theme-pack'].status).toBe('activated');
    });

    it('unregisters only the pack themes the refreshed manifest removed', async () => {
      const theme = (id: string) => ({
        id,
        name: id,
        type: 'dark' as const,
        colors: {} as Record<string, string>,
        hljs: {} as Record<string, string>,
        terminal: {} as Record<string, string>,
      });
      const packManifest = (themes: ReturnType<typeof theme>[]) => makeManifest({
        id: 'theme-pack',
        scope: 'app',
        kind: 'pack',
        engine: { api: 0.7 },
        permissions: [],
        contributes: { themes },
      });

      usePluginStore.getState().registerPlugin(
        packManifest([theme('keep'), theme('drop')]),
        'community', '/plugins/theme-pack', 'activated',
      );
      usePluginStore.setState({ externalPluginsEnabled: true });
      mockPlugin.discoverCommunity.mockResolvedValue([{
        manifest: packManifest([theme('keep'), theme('added')]),
        pluginPath: '/plugins/theme-pack',
        fromMarketplace: false,
      }]);

      vi.mocked(registerTheme).mockClear();
      vi.mocked(unregisterTheme).mockClear();

      await refreshCommunityPlugins();

      expect(vi.mocked(registerTheme).mock.calls.map(([t]) => t.id)).toEqual([
        'plugin:theme-pack:keep',
        'plugin:theme-pack:added',
      ]);
      expect(vi.mocked(unregisterTheme).mock.calls).toEqual([['plugin:theme-pack:drop']]);
    });

    it('unregisters every pack theme when the refreshed manifest drops contributes.themes', async () => {
      const theme = { id: 'dark', name: 'Dark', type: 'dark' as const, colors: {}, hljs: {}, terminal: {} };
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'theme-pack', scope: 'app', kind: 'pack', engine: { api: 0.7 }, permissions: [], contributes: { themes: [theme] } }),
        'community', '/plugins/theme-pack', 'activated',
      );
      usePluginStore.setState({ externalPluginsEnabled: true });
      mockPlugin.discoverCommunity.mockResolvedValue([{
        manifest: makeManifest({
          id: 'theme-pack', scope: 'app', kind: 'pack', engine: { api: 0.7 }, permissions: [],
          contributes: { sounds: { name: 'Sounds', sounds: { 'agent-done': 'done.mp3' } } },
        }),
        pluginPath: '/plugins/theme-pack',
        fromMarketplace: false,
      }]);
      vi.mocked(registerTheme).mockClear();
      vi.mocked(unregisterTheme).mockClear();

      await refreshCommunityPlugins();

      expect(registerTheme).not.toHaveBeenCalled();
      expect(vi.mocked(unregisterTheme).mock.calls).toEqual([['plugin:theme-pack:dark']]);
    });

    it('handles mix of new, existing, and incompatible plugins', async () => {
      const mod = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      // One existing active plugin
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'active-plug', scope: 'app' }),
        'community', '/plugins/active-plug', 'activated',
      );
      // One enabled-but-not-active plugin
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'dormant-plug', scope: 'app' }),
        'community', '/plugins/dormant-plug', 'registered',
      );
      usePluginStore.getState().enableApp('dormant-plug');
      usePluginStore.setState({ externalPluginsEnabled: true });

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'active-plug', scope: 'app' }), pluginPath: '/plugins/active-plug', fromMarketplace: false },
        { manifest: makeManifest({ id: 'dormant-plug', scope: 'app' }), pluginPath: '/plugins/dormant-plug', fromMarketplace: false },
        { manifest: makeManifest({ id: 'brand-new', scope: 'app' }), pluginPath: '/plugins/brand-new', fromMarketplace: false },
        { manifest: { id: 'broken' }, pluginPath: '/plugins/broken', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins();

      expect(result.refreshed).toContain('active-plug');
      expect(result.refreshed).toContain('dormant-plug');
      expect(result.discovered).toEqual(['brand-new']);
      expect(result.activated).toEqual(['dormant-plug']);
      expect(result.incompatible).toEqual(['broken']);
    });

    it('activates project-scoped plugins for the active project on refresh', async () => {
      // Mason regression: After toggling external master flag from off→on,
      // calling refreshCommunityPlugins should re-activate previously-enabled
      // project-scope plugins for the active project, not just app/dual ones.
      const projMod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(projMod);

      // Existing persisted state: external master on, plugin previously
      // enabled at app + project level for proj-1. Plugin is not yet
      // registered (e.g. external master was off at startup).
      usePluginStore.setState({
        externalPluginsEnabled: true,
        appEnabled: ['ext-proj-plug'],
        projectEnabled: { 'proj-1': ['ext-proj-plug'] },
      });

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'ext-proj-plug', scope: 'project' }), pluginPath: '/plugins/ext-proj-plug', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins({ activeProjectId: 'proj-1', activeProjectPath: '/p1' });

      // Plugin is newly discovered (not previously registered) so it
      // shows up in `discovered`, not `refreshed`.
      expect(result.discovered).toContain('ext-proj-plug');
      expect(result.activated).toContain('ext-proj-plug');
      // Plugin should be active under the project context
      expect(getActiveContext('ext-proj-plug', 'proj-1')).toBeDefined();
      expect(projMod.activate).toHaveBeenCalledTimes(1);
    });

    it('activates dual-scoped plugins for the active project on refresh', async () => {
      // Same scenario but for dual-scope: must activate at both app and
      // project level when refreshing with active project context.
      const dualMod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(dualMod);

      usePluginStore.setState({
        externalPluginsEnabled: true,
        appEnabled: ['ext-dual'],
        projectEnabled: { 'proj-2': ['ext-dual'] },
      });

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'ext-dual', scope: 'dual' }), pluginPath: '/plugins/ext-dual', fromMarketplace: false },
      ]);

      const result = await refreshCommunityPlugins({ activeProjectId: 'proj-2', activeProjectPath: '/p2' });

      expect(result.activated).toContain('ext-dual');
      expect(getActiveContext('ext-dual')).toBeDefined();
      expect(getActiveContext('ext-dual', 'proj-2')).toBeDefined();
    });
  });

  // ── Persistence across simulated restart ─────────────────────────────
  //
  // Mason regression (Mission 69): "On app restart, external plugins toggle
  // off; you have to retoggle and reload locals, then you need to toggle the
  // ones you want to work in app and project level — extremely busted."
  //
  // These tests use a Map-backed fake storage so we can write enable state
  // through the full code path (toggle handlers persist via storageWrite),
  // then simulate restart by resetting the in-memory store and re-running
  // `initializePluginSystem` against the same storage. The state should be
  // restored as-is.

  describe('persistence across restart', () => {
    /** Map-backed fake storage shared across writes/reads. */
    let fakeStorage: Map<string, unknown>;
    const mockDynamicImport = dynamicImportModule as ReturnType<typeof vi.fn>;

    beforeEach(() => {
      fakeStorage = new Map<string, unknown>();
      mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
        return fakeStorage.has(req.key) ? fakeStorage.get(req.key) : undefined;
      });
      mockPlugin.storageWrite.mockImplementation(async (req: { key: string; value: unknown }) => {
        fakeStorage.set(req.key, req.value);
      });
    });

    /**
     * Mimic what App.tsx does on a project switch: read the per-project
     * enabled list from storage, seed with built-in project IDs only on
     * first load, load into the store, then call handleProjectSwitch.
     * The plugin-loader tests normally bypass App.tsx and call
     * handleProjectSwitch directly, but the bug we're chasing involves the
     * storage round-trip.
     */
    async function simulateProjectSwitch(prevProjectId: string | null, newProjectId: string, newProjectPath: string): Promise<void> {
      const saved = await window.clubhouse.plugin.storageRead({
        pluginId: '_system',
        scope: 'global',
        key: `project-enabled-${newProjectId}`,
      }) as string[] | undefined;
      // First load: seed with built-in defaults. Subsequent loads: use
      // saved as-is so user-disabled built-ins stay disabled (Mission 69).
      const merged = Array.isArray(saved) ? saved : getBuiltinProjectPluginIds();
      usePluginStore.getState().loadProjectPluginConfig(newProjectId, merged);
      await handleProjectSwitch(prevProjectId, newProjectId, newProjectPath);
    }

    it('round-trips an external plugin enabled at app level only', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      // Pre-existing persisted state: master flag on, plugin enabled at app level
      fakeStorage.set('external-plugins-enabled', true);
      fakeStorage.set('app-enabled', ['ext-app-plug']);

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'ext-app-plug', scope: 'app' }), pluginPath: '/plugins/ext-app-plug', fromMarketplace: false },
      ]);

      // Cold start
      await initializePluginSystem();

      const store = usePluginStore.getState();
      expect(store.externalPluginsEnabled).toBe(true);
      expect(store.appEnabled).toContain('ext-app-plug');
      expect(store.plugins['ext-app-plug']?.status).toBe('activated');
      expect(getActiveContext('ext-app-plug')).toBeDefined();
    });

    it('round-trips an external plugin enabled at app + project level across restart', async () => {
      const mod: PluginModule = { activate: vi.fn() };
      mockDynamicImport.mockResolvedValue(mod);

      // Pre-existing persisted state: master flag on, plugin enabled at app
      // and project level (the user explicitly enabled it for proj-1)
      fakeStorage.set('external-plugins-enabled', true);
      fakeStorage.set('app-enabled', ['ext-proj-plug']);
      fakeStorage.set('project-enabled-proj-1', ['ext-proj-plug']);

      mockPlugin.discoverCommunity.mockResolvedValue([
        { manifest: makeManifest({ id: 'ext-proj-plug', scope: 'project' }), pluginPath: '/plugins/ext-proj-plug', fromMarketplace: false },
      ]);

      await initializePluginSystem();
      await simulateProjectSwitch(null, 'proj-1', '/p1');

      const store = usePluginStore.getState();
      expect(store.externalPluginsEnabled).toBe(true);
      expect(store.appEnabled).toContain('ext-proj-plug');
      expect(store.projectEnabled['proj-1']).toContain('ext-proj-plug');
      // The actual symptom Mason reports: plugin should be ACTIVE after restart
      expect(getActiveContext('ext-proj-plug', 'proj-1')).toBeDefined();
    });

    describe('built-in plugins turned off for the app (#6414)', () => {
      const start = async (ids: string[]) => {
        (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue(
          ids.map((id) => ({ manifest: makeManifest({ id, scope: 'app' }), module: { activate: vi.fn() } })));
        (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(new Set(ids));
        _resetActiveContexts();
        resetPluginStore();
        await initializePluginSystem();
        return usePluginStore.getState();
      };

      it('stay off after a restart, and come back on when turned on again', async () => {
        (await start(['files', 'git'])).disableApp('files');
        await saveAppEnabled();
        let store = await start(['files', 'git']);
        expect(store.appEnabled).toEqual(['git']);
        expect(store.plugins['files'].status).toBe('registered');

        store.enableApp('files');
        await saveAppEnabled();
        store = await start(['files', 'git']);
        expect(store.appEnabled).toEqual(expect.arrayContaining(['files', 'git']));
      });

      it('do not keep off a built-in that is new in a later version', async () => {
        (await start(['files', 'git'])).disableApp('files');
        await saveAppEnabled();
        const store = await start(['files', 'git', 'browser']);
        expect([...store.appEnabled].sort()).toEqual(['browser', 'git']);
      });

      it.each([['nothing', undefined], ['something unreadable', 'files']])('are all on for a list saved by an earlier version, with %s saved about the ones turned off', async (_label, saved) => {
        fakeStorage.set('app-enabled', ['git', 'my-plugin']);
        if (saved !== undefined) fakeStorage.set('app-disabled-builtins', saved);
        const store = await start(['files', 'git']);
        expect([...store.appEnabled].sort()).toEqual(['files', 'git', 'my-plugin']);
      });
    });

    it('preserves per-project disabled state for built-in plugins across restart', async () => {
      // User explicitly disabled `terminal` at project level for proj-1.
      // After restart, terminal should remain disabled at proj-1 — the
      // project switch must not silently re-merge it back from the builtin
      // defaults list.
      (getBuiltinPlugins as ReturnType<typeof vi.fn>).mockReturnValue([
        { manifest: makeManifest({ id: 'terminal', scope: 'project' }), module: { activate: vi.fn() } },
        { manifest: makeManifest({ id: 'files', scope: 'project' }), module: { activate: vi.fn() } },
      ]);
      (getDefaultEnabledIds as ReturnType<typeof vi.fn>).mockReturnValue(new Set(['terminal', 'files']));

      // Persisted: terminal explicitly removed from proj-1's enabled list
      fakeStorage.set('app-enabled', ['terminal', 'files']);
      fakeStorage.set('project-enabled-proj-1', ['files']);

      await initializePluginSystem();
      await simulateProjectSwitch(null, 'proj-1', '/p1');

      const store = usePluginStore.getState();
      // Terminal should NOT be in projectEnabled for proj-1
      expect(store.projectEnabled['proj-1']).not.toContain('terminal');
      // Terminal should NOT be activated for proj-1
      expect(getActiveContext('terminal', 'proj-1')).toBeUndefined();
    });

    describe('accepted permissions', () => {
      const RECORD = 'accepted-plugin-permissions';
      const accepted = () => (fakeStorage.get(RECORD) as { plugins: Record<string, { accepted: string[]; declined?: string[] }> }).plugins;
      const status = (id = 'ext') => usePluginStore.getState().plugins[id]?.status;
      const pending = (id = 'ext') => usePluginStore.getState().plugins[id]?.pendingPermissions;

      /** What discovery finds on disk: one app-wide plugin asking for these permissions. */
      function onDisk(permissions: string[], overrides: Partial<PluginManifest> = {}, fromMarketplace = false): void {
        mockPlugin.discoverCommunity.mockResolvedValue([{
          manifest: makeManifest({
            id: 'ext', scope: 'app', permissions: permissions as PluginManifest['permissions'],
            ...(permissions.includes('process') && { allowedCommands: ['node'] }), ...overrides,
          }),
          pluginPath: '/plugins/ext',
          fromMarketplace,
        }]);
      }

      async function restart(): Promise<void> {
        resetPluginStore();
        _resetActiveContexts();
        await initializePluginSystem();
      }

      beforeEach(() => {
        mockDynamicImport.mockResolvedValue({ activate: vi.fn(), deactivate: vi.fn() });
        fakeStorage.set('external-plugins-enabled', true);
        fakeStorage.set('app-enabled', ['ext']);
      });

      it('starts the plugins that were already on at the first start, without asking', async () => {
        onDisk(['storage', 'process']);

        await restart();

        expect(status()).toBe('activated');
        expect(accepted().ext.accepted).toEqual(['storage', 'process']);
      });

      it('records them at the first start even while external plugins are off', async () => {
        onDisk(['storage']);
        fakeStorage.set('external-plugins-enabled', false);
        await restart();
        expect(status()).toBeUndefined();

        fakeStorage.set('external-plugins-enabled', true);
        await restart();

        expect(status()).toBe('activated');
      });

      it('does not record a plugin that is off', async () => {
        onDisk(['storage']);
        fakeStorage.set('app-enabled', []);

        await restart();

        expect(accepted()).toEqual({});
        expect(status()).toBe('registered');
      });

      it.each([
        ['at startup', () => restart()],
        ['on a refresh', () => refreshCommunityPlugins()],
        ['on a reload of local plugins', () => refreshCommunityPlugins({ reloadActive: true })],
        ['on a hot reload', () => hotReloadPlugin('ext')],
      ])('waits for approval when a plugin asks for more %s, and starts once it is approved', async (_when, run) => {
        onDisk(['storage']);
        await restart();
        mockDynamicImport.mockClear();
        onDisk(['storage', 'process']);

        await run();

        expect(status()).toBe('pending-approval');
        expect(pending()).toEqual(['process']);
        expect(getActiveContext('ext')).toBeUndefined();
        expect(mockDynamicImport).not.toHaveBeenCalled();

        // Another refresh and a restart keep asking.
        await refreshCommunityPlugins();
        expect(status()).toBe('pending-approval');
        await restart();
        expect(status()).toBe('pending-approval');

        await approvePluginPermissions('ext');
        expect(status()).toBe('activated');
        await restart();
        expect(status()).toBe('activated');
      });

      it('starts without asking when a plugin asks for less, or only for more low-risk permissions', async () => {
        onDisk(['storage', 'process']);
        await restart();

        onDisk(['storage', 'commands']);
        await restart();
        expect(status()).toBe('activated');

        // It had this one before, so having it back doesn't ask either.
        onDisk(['storage', 'process']);
        await refreshCommunityPlugins();
        expect(status()).toBe('activated');
      });

      it('remembers a rejection, and asks again for something else or once the plugin is turned on again', async () => {
        onDisk(['storage']);
        await restart();
        onDisk(['storage', 'process']);
        await restart();
        rejectPluginPermissions('ext');
        await vi.waitFor(() => expect(accepted().ext).toEqual({ accepted: ['storage'], declined: ['process'] }));

        await restart();
        expect(status()).toBe('disabled');
        expect(usePluginStore.getState().plugins.ext.error).toContain('turn the plugin off and then on');
        await refreshCommunityPlugins();
        expect(status()).toBe('disabled');

        await answerByTurningOn('ext');
        expect(status()).toBe('pending-approval');
        expect(accepted().ext).toEqual({ accepted: ['storage'] });

        rejectPluginPermissions('ext');
        await vi.waitFor(() => expect(accepted().ext.declined).toEqual(['process']));
        onDisk(['storage', 'process', 'terminal']);
        await restart();
        expect(status()).toBe('pending-approval');
        expect(pending()).toEqual(['process', 'terminal']);
      });

      it('accepts what a local plugin asks for when it is turned on for the first time', async () => {
        onDisk(['storage']);
        fakeStorage.set('app-enabled', []);
        await restart();

        await answerByTurningOn('ext');
        usePluginStore.getState().enableApp('ext');
        await activatePlugin('ext');

        expect(status()).toBe('activated');
        expect(accepted().ext.accepted).toEqual(['storage']);
      });

      it('asks when a marketplace plugin nobody accepted here is turned on', async () => {
        onDisk(['storage'], {}, true);
        fakeStorage.set('app-enabled', []);
        await restart();

        await answerByTurningOn('ext');
        usePluginStore.getState().enableApp('ext');
        await activatePlugin('ext');

        expect(status()).toBe('pending-approval');
        expect(accepted()).toEqual({ ext: { accepted: [] } });
      });

      it('still asks after a later first start when a plugin was turned on and not approved yet', async () => {
        onDisk(['storage'], {}, true);
        // This start can't read which plugins are on, so it records nothing.
        mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
          if (req.key === 'app-enabled') throw new Error('EIO');
          return fakeStorage.get(req.key);
        });
        await restart();
        await answerByTurningOn('ext');
        expect(status()).toBe('pending-approval');
        mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => fakeStorage.get(req.key));

        await restart();

        expect(status()).toBe('pending-approval');
        expect(accepted()).toEqual({ ext: { accepted: [] } });
      });

      it('holds a plugin turned on per project until its added permissions are approved', async () => {
        onDisk(['storage'], { scope: 'project' });
        fakeStorage.set('project-enabled-proj-1', ['ext']);
        await restart();
        onDisk(['storage', 'process'], { scope: 'project' });
        await restart();

        await simulateProjectSwitch(null, 'proj-1', '/p1');
        usePluginStore.getState().loadProjectPluginConfig('proj-2', ['ext']);
        expect(status()).toBe('pending-approval');
        expect(getActiveContext('ext', 'proj-1')).toBeUndefined();

        await approvePluginPermissions('ext', { listed: ['process'], activeProjectId: 'proj-1', activeProjectPath: '/p1' });

        expect(getActiveContext('ext', 'proj-1')?.projectPath).toBe('/p1');
        // Another project starts it when it is opened, with its own path.
        expect(getActiveContext('ext', 'proj-2')).toBeUndefined();
        await handleProjectSwitch('proj-1', 'proj-2', '/p2');
        expect(getActiveContext('ext', 'proj-2')?.projectPath).toBe('/p2');
      });

      it('stops a plugin that runs app-wide and in several projects when a refresh finds it asks for more', async () => {
        onDisk(['storage'], { scope: 'dual' });
        await restart();
        for (const project of ['proj-1', 'proj-2']) {
          usePluginStore.getState().enableForProject(project, 'ext');
          await activatePlugin('ext', project, `/${project}`);
          expect(getActiveContext('ext', project)).toBeDefined();
        }
        onDisk(['storage', 'process'], { scope: 'dual' });

        await refreshCommunityPlugins({ activeProjectId: 'proj-1', activeProjectPath: '/proj-1' });

        expect(status()).toBe('pending-approval');
        for (const project of [undefined, 'proj-1', 'proj-2']) expect(getActiveContext('ext', project)).toBeUndefined();
      });

      describe('while the plugin is still starting', () => {
        /** Starts version 1, app-wide or in a project, and leaves its activate() running until `finish` or `fail`. */
        async function startSlowly(scope: PluginManifest['scope'] = 'app', projectId?: string) {
          onDisk(['storage'], { scope });
          fakeStorage.set('app-enabled', []);
          await restart();
          await acceptPermissions('ext', ['storage']);
          usePluginStore.getState().enableApp('ext');
          if (projectId) {
            usePluginStore.getState().enableForProject(projectId, 'ext');
            if (scope === 'dual') await activatePlugin('ext');
          }
          let finish!: () => void;
          let fail!: (err: Error) => void;
          const activate = vi.fn(() => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }));
          const deactivate = vi.fn();
          mockDynamicImport.mockResolvedValueOnce({ activate, deactivate });
          const starting = activatePlugin('ext', projectId, projectId && `/${projectId}`);
          await vi.waitFor(() => expect(activate).toHaveBeenCalled());
          const dispose = vi.fn();
          (activate.mock.calls as unknown as Array<[{ subscriptions: Array<{ dispose(): void }> }]>)[0][0].subscriptions.push({ dispose });
          return { starting, dispose, deactivate, finish: () => finish(), fail: () => fail(new Error('stopped')) };
        }

        it.each([
          ['a refresh', 'finishes', () => refreshCommunityPlugins()],
          ['a refresh', 'fails', () => refreshCommunityPlugins()],
          ['a hot reload', 'finishes', () => hotReloadPlugin('ext')],
          ['a hot reload', 'fails', () => hotReloadPlugin('ext')],
        ] as const)('keeps waiting for approval when %s finds it asks for more and the start then %s', async (_what, end, run) => {
          const start = await startSlowly();
          onDisk(['storage', 'process'], { version: '2.0.0' });

          await run();
          expect(status()).toBe('pending-approval');
          if (end === 'finishes') start.finish();
          else start.fail();
          await start.starting;

          expect(status()).toBe('pending-approval');
          expect(pending()).toEqual(['process']);
          expect(getActiveContext('ext')).toBeUndefined();
          expect(start.dispose).toHaveBeenCalledOnce();
          expect(start.deactivate).toHaveBeenCalledOnce();
          expect(usePluginStore.getState().modules.ext).toBeUndefined();
        });

        it('keeps running when it is approved while an older check still stops it', async () => {
          // App-wide it takes long to stop; in the project it starts meanwhile.
          onDisk(['storage'], { scope: 'dual' });
          fakeStorage.set('app-enabled', []);
          await restart();
          await acceptPermissions('ext', ['storage']);
          switchOn('ext', 'proj-1');
          let release!: () => void;
          mockDynamicImport.mockResolvedValueOnce({
            activate: vi.fn(), deactivate: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })),
          });
          await activatePlugin('ext');
          const store = usePluginStore.getState();
          store.registerPlugin(
            { ...store.plugins.ext.manifest, version: '2.0.0', permissions: ['storage', 'process'], allowedCommands: ['node'] },
            'community', '/plugins/ext', 'registered',
          );
          const slow = activatePlugin('ext', 'proj-1', '/proj-1');
          await vi.waitFor(() => expect(release).toBeDefined());
          await activatePlugin('ext', 'proj-1', '/proj-1');
          expect(status()).toBe('pending-approval');
          await approvePluginPermissions('ext', { activeProjectId: 'proj-1', activeProjectPath: '/proj-1' });
          expect(status()).toBe('activated');

          release();
          await slow;

          expect(status()).toBe('activated');
          expect(pending()).toBeUndefined();
          expect(getActiveContext('ext')).toBeDefined();
          expect(getActiveContext('ext', 'proj-1')).toBeDefined();
        });

        it('starts again what its own check stopped when the permissions are accepted meanwhile', async () => {
          onDisk(['storage'], { scope: 'dual' });
          fakeStorage.set('app-enabled', []);
          await restart();
          await acceptPermissions('ext', ['storage']);
          switchOn('ext', 'proj-1');
          let release!: () => void;
          mockDynamicImport.mockResolvedValueOnce({
            activate: vi.fn(), deactivate: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })),
          });
          await activatePlugin('ext');
          const store = usePluginStore.getState();
          store.registerPlugin(
            { ...store.plugins.ext.manifest, version: '2.0.0', permissions: ['storage', 'process'], allowedCommands: ['node'] },
            'community', '/plugins/ext', 'registered',
          );
          const starting = activatePlugin('ext', 'proj-1', '/proj-1');
          await vi.waitFor(() => expect(release).toBeDefined());
          await acceptPermissions('ext', ['storage', 'process']);

          release();
          await starting;

          expect(status()).toBe('activated');
          expect(getActiveContext('ext')).toBeDefined();
          expect(getActiveContext('ext', 'proj-1')?.projectPath).toBe('/proj-1');
        });

        it('stops only the old version when a hot reload already started the new one', async () => {
          const start = await startSlowly();
          const updated = { activate: vi.fn(), deactivate: vi.fn() };
          mockDynamicImport.mockResolvedValue(updated);
          onDisk(['storage'], { version: '2.0.0' });
          await hotReloadPlugin('ext');

          start.finish();
          await start.starting;

          expect(start.deactivate).toHaveBeenCalledOnce();
          expect(updated.deactivate).not.toHaveBeenCalled();
          expect(status()).toBe('activated');
          expect(usePluginStore.getState().modules.ext).toBe(updated);
          expect(getContextManifest(getActiveContext('ext')!)?.version).toBe('2.0.0');
        });

        it('drops everything of an overtaken start when its deactivate() fails', async () => {
          const start = await startSlowly();
          start.deactivate.mockImplementation(() => { throw new Error('stuck'); });
          pluginHotkeyRegistry.register('ext', 'run', 'Run', vi.fn(), 'Meta+Shift+9');
          onDisk(['storage', 'process'], { version: '2.0.0' });
          await refreshCommunityPlugins();

          start.finish();
          await start.starting;

          expect(status()).toBe('pending-approval');
          expect(start.dispose).toHaveBeenCalledOnce();
          expect(usePluginStore.getState().modules.ext).toBeUndefined();
          expect(pluginHotkeyRegistry.getByPlugin('ext')).toEqual([]);
        });

        it.each([
          ['the app', 'app', undefined],
          ['the project it starts in', 'project', 'proj-1'],
          ['the app while it starts in a project', 'project', 'proj-1'],
        ] as const)('stays off when it is turned off in %s', async (where, scope, projectId) => {
          const start = await startSlowly(scope, projectId);
          if (where === 'the project it starts in') usePluginStore.getState().disableForProject('proj-1', 'ext');
          else usePluginStore.getState().disableApp('ext');

          start.finish();
          await start.starting;

          expect(status()).toBe('registered');
          expect(getActiveContext('ext', projectId)).toBeUndefined();
          expect(start.dispose).toHaveBeenCalledOnce();
          expect(start.deactivate).toHaveBeenCalledOnce();
          expect(usePluginStore.getState().modules.ext).toBeUndefined();
        });

        it('keeps running app-wide when it is turned off in a project it is starting in', async () => {
          const appWide = { activate: vi.fn(), deactivate: vi.fn() };
          mockDynamicImport.mockResolvedValueOnce(appWide);
          const start = await startSlowly('dual', 'proj-1');
          usePluginStore.getState().disableForProject('proj-1', 'ext');

          start.finish();
          await start.starting;

          expect(getActiveContext('ext', 'proj-1')).toBeUndefined();
          expect(start.deactivate).toHaveBeenCalledOnce();
          expect(getActiveContext('ext')).toBeDefined();
          expect(status()).toBe('activated');
          expect(appWide.deactivate).not.toHaveBeenCalled();
          expect(usePluginStore.getState().modules.ext).toBe(appWide);
        });

        it('stays off when a built-in is turned off, and keeps its module for the next start', async () => {
          let finish!: () => void;
          const mod: PluginModule = { activate: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })), deactivate: vi.fn() };
          usePluginStore.getState().registerPlugin(makeManifest({ id: 'inside', scope: 'app' }), 'builtin', '', 'registered');
          usePluginStore.getState().setPluginModule('inside', mod);
          usePluginStore.getState().enableApp('inside');
          const starting = activatePlugin('inside');
          await vi.waitFor(() => expect(mod.activate).toHaveBeenCalled());
          usePluginStore.getState().disableApp('inside');

          finish();
          await starting;

          expect(status('inside')).toBe('registered');
          expect(getActiveContext('inside')).toBeUndefined();
          expect(mod.deactivate).toHaveBeenCalledOnce();
          expect(usePluginStore.getState().modules.inside).toBe(mod);
        });

        it.each([
          ['its files are gone', 'errored', () => mockPlugin.discoverCommunity.mockResolvedValue([])],
          ['the new version cannot run here', 'incompatible', () => onDisk(['storage'], { version: '2.0.0', engine: { api: 0.6 } })],
        ] as const)('stays stopped when a hot reload finds that %s', async (_what, expected, change) => {
          const start = await startSlowly();
          change();
          await hotReloadPlugin('ext');
          expect(status()).toBe(expected);

          start.finish();
          await start.starting;

          expect(status()).toBe(expected);
          expect(getActiveContext('ext')).toBeUndefined();
          expect(start.deactivate).toHaveBeenCalledOnce();
        });

        it('finishes the start when only its start in a project failed meanwhile', async () => {
          const start = await startSlowly('dual');
          usePluginStore.getState().enableForProject('proj-1', 'ext');
          mockDynamicImport.mockRejectedValueOnce(new Error('no module'));
          await activatePlugin('ext', 'proj-1', '/p1');
          expect(status()).toBe('errored');

          start.finish();
          await start.starting;

          expect(status()).toBe('activated');
          expect(getActiveContext('ext')).toBeDefined();
          expect(start.deactivate).not.toHaveBeenCalled();
        });

        it('registers no themes for a pack that is turned off first', async () => {
          onDisk([], { kind: 'pack', contributes: { themes: [{ id: 'night', name: 'Night', type: 'dark', colors: {}, hljs: {}, terminal: {} }] } } as unknown as Partial<PluginManifest>);
          fakeStorage.set('app-enabled', []);
          await restart();
          usePluginStore.getState().enableApp('ext');
          let release!: () => void;
          const held = new Promise<void>((resolve) => { release = resolve; });
          mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
            if (req.key === 'settings-app-ext') await held;
            return fakeStorage.get(req.key);
          });
          vi.mocked(registerTheme).mockClear();
          const starting = activatePlugin('ext');
          await vi.waitFor(() => expect(mockPlugin.storageRead).toHaveBeenCalledWith(expect.objectContaining({ key: 'settings-app-ext' })));

          usePluginStore.getState().disableApp('ext');
          release();
          await starting;

          expect(registerTheme).not.toHaveBeenCalled();
          expect(status()).toBe('registered');
          expect(usePluginStore.getState().modules.ext).toBeUndefined();
        });

        it('finishes the start when a refresh finds the same manifest', async () => {
          const start = await startSlowly();
          usePluginStore.getState().registerPlugin(makeManifest({ id: 'ext', scope: 'app', permissions: ['storage'] }), 'community', '/plugins/ext', 'registered');

          start.finish();
          await start.starting;

          expect(status()).toBe('activated');
          expect(start.dispose).not.toHaveBeenCalled();
        });
      });

      it('keeps the manifest a running plugin started with after a refresh registers a newer one', async () => {
        onDisk(['storage']);
        await restart();
        onDisk(['storage', 'commands'], { version: '2.0.0' });

        await refreshCommunityPlugins();

        expect(usePluginStore.getState().plugins.ext.manifest.version).toBe('2.0.0');
        expect(getContextManifest(getActiveContext('ext')!)?.permissions).toEqual(['storage']);
      });

      it('approves only the permissions the row listed', async () => {
        onDisk(['storage']);
        await restart();
        onDisk(['storage', 'process', 'terminal']);
        await refreshCommunityPlugins();

        await approvePluginPermissions('ext', { listed: ['process'] });
        expect(status()).toBe('pending-approval');
        expect(accepted().ext.accepted).toEqual(['storage']);

        await approvePluginPermissions('ext', { listed: ['process', 'terminal'] });
        expect(status()).toBe('activated');
      });

      it('keeps a plugin that is off as it is once approved', async () => {
        onDisk(['storage']);
        await restart();
        await deactivatePlugin('ext');
        usePluginStore.getState().disableApp('ext');
        onDisk(['storage', 'process']);
        await hotReloadPlugin('ext');
        expect(status()).toBe('pending-approval');

        await approvePluginPermissions('ext');

        expect(status()).toBe('registered');
        expect(getActiveContext('ext')).toBeUndefined();
        expect(usePluginStore.getState().appEnabled).not.toContain('ext');
        expect(accepted().ext.accepted).toEqual(['storage', 'process']);
      });

      it('takes a local plugin that a marketplace update replaced as a marketplace one', async () => {
        onDisk(['storage']);
        await restart();
        expect(usePluginStore.getState().plugins.ext.source).toBe('community');
        onDisk(['storage'], { version: '2.0.0' }, true);

        await hotReloadPlugin('ext');

        expect(usePluginStore.getState().plugins.ext.source).toBe('marketplace');
      });

      describe('with isolation on', () => {
        beforeEach(() => { _setPluginIsolationEnabledForTests(true); });
        afterEach(() => { _setPluginIsolationEnabledForTests(null); });

        it('releases and holds the plugin in the main process at startup', async () => {
          onDisk(['storage'], { scope: 'project' });
          await restart();
          expect(mockPlugin.setPendingApproval).toHaveBeenLastCalledWith('ext', false);

          onDisk(['storage', 'process'], { scope: 'project' });
          await restart();
          expect(mockPlugin.setPendingApproval).toHaveBeenLastCalledWith('ext', true);
        });

        it('releases a local plugin turned on for the first time, and holds a marketplace one', async () => {
          fakeStorage.set('app-enabled', []);
          onDisk(['storage']);
          await restart();
          await answerByTurningOn('ext');
          expect(mockPlugin.setPendingApproval).toHaveBeenLastCalledWith('ext', false);

          await forgetPlugin('ext');
          onDisk(['storage'], {}, true);
          await restart();
          await answerByTurningOn('ext');
          expect(mockPlugin.setPendingApproval).toHaveBeenLastCalledWith('ext', true);
        });

        it('checks the manifest the main process reads before starting', async () => {
          fakeStorage.set('app-enabled', []);
          onDisk(['storage']);
          await restart();
          await answerByTurningOn('ext');
          usePluginStore.getState().enableApp('ext');
          mockPlugin.refreshManifestFromDisk.mockResolvedValue(makeManifest({
            id: 'ext', scope: 'app', version: '2.0.0', permissions: ['storage', 'process'], allowedCommands: ['node'],
          }));

          await activatePlugin('ext');

          expect(status()).toBe('pending-approval');
          expect(pending()).toEqual(['process']);
        });

        /** Turns the plugin on, with a frame that starts when `activate` settles. */
        async function turnOn(activate: () => Promise<void>) {
          fakeStorage.set('app-enabled', []);
          onDisk(['storage']);
          await restart();
          await answerByTurningOn('ext');
          usePluginStore.getState().enableApp('ext');
          return {
            activateIsolated: vi.spyOn(pluginFrameHost, 'activateIsolated').mockImplementation(activate),
            deactivateIsolated: vi.spyOn(pluginFrameHost, 'deactivateIsolated').mockResolvedValue(undefined),
          };
        }

        it('removes the frame of a start that is turned off meanwhile', async () => {
          let finish!: () => void;
          const { activateIsolated, deactivateIsolated } = await turnOn(() => new Promise<void>((resolve) => { finish = resolve; }));
          const starting = activatePlugin('ext');
          await vi.waitFor(() => expect(activateIsolated).toHaveBeenCalled());
          usePluginStore.getState().disableApp('ext');

          finish();
          await starting;

          expect(deactivateIsolated).toHaveBeenCalledWith('ext');
          expect(getActiveContext('ext')).toBeUndefined();
          expect(status()).toBe('registered');
        });

        it('runs when it is turned on again while its frame still closes', async () => {
          const { activateIsolated, deactivateIsolated } = await turnOn(() => Promise.resolve());
          await activatePlugin('ext');
          let closed!: () => void;
          deactivateIsolated.mockReturnValueOnce(new Promise<void>((resolve) => { closed = resolve; }));
          const hasFrame = vi.spyOn(pluginFrameHost, 'hasActiveFrame').mockReturnValue(true);
          usePluginStore.getState().disableApp('ext');
          const stopping = stopPlugin('ext');
          expect(deactivateIsolated).toHaveBeenCalledWith('ext');

          usePluginStore.getState().enableApp('ext');
          await activatePlugin('ext');
          closed();
          await stopping;
          hasFrame.mockRestore();

          expect(activateIsolated).toHaveBeenCalledTimes(2);
          expect(getActiveContext('ext')).toBeDefined();
          expect(status()).toBe('activated');
        });

        it('leaves the frame and hotkeys of a newer start alone', async () => {
          let finish!: () => void;
          const { activateIsolated, deactivateIsolated } = await turnOn(() => Promise.resolve());
          activateIsolated.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
          const starting = activatePlugin('ext');
          await vi.waitFor(() => expect(activateIsolated).toHaveBeenCalled());
          onDisk(['storage'], { version: '2.0.0' });
          await hotReloadPlugin('ext');
          expect(status()).toBe('activated');
          const hotkey = pluginHotkeyRegistry.register('ext', 'run', 'Run', vi.fn(), 'Meta+Shift+9');

          finish();
          await starting;

          expect(deactivateIsolated).not.toHaveBeenCalled();
          expect(pluginHotkeyRegistry.getByPlugin('ext')).toHaveLength(1);
          expect(status()).toBe('activated');
          expect(getContextManifest(getActiveContext('ext')!)?.version).toBe('2.0.0');
          hotkey.dispose();
        });

        it('tries again on its own when the manifest could not be read', async () => {
          const { activateIsolated } = await turnOn(() => Promise.resolve());
          mockPlugin.refreshManifestFromDisk.mockRejectedValueOnce(new Error('timed out'));
          vi.useFakeTimers();
          try {
            await activatePlugin('ext');
            expect(status()).toBe('errored');
            expect(activateIsolated).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(ACTIVATION_RETRY_BASE_MS + 1);
          } finally {
            vi.useRealTimers();
          }
          await vi.waitFor(() => expect(status()).toBe('activated'));
        });
      });

      it('takes the next start as the first one when the record could not be saved', async () => {
        onDisk(['storage']);
        mockPlugin.storageWrite.mockImplementation(async (req: { key: string; value: unknown }) => {
          if (req.key === RECORD) throw new Error('ENOSPC');
          fakeStorage.set(req.key, req.value);
        });
        await restart();
        expect(status()).toBe('activated');
        expect(fakeStorage.has(`${RECORD}-started`)).toBe(false);

        mockPlugin.storageWrite.mockImplementation(async (req: { key: string; value: unknown }) => { fakeStorage.set(req.key, req.value); });
        await restart();

        expect(status()).toBe('activated');
        expect(accepted().ext.accepted).toEqual(['storage']);
        expect(fakeStorage.get(`${RECORD}-started`)).toBe(true);
      });

      it.each(['the list of plugins that are on', 'the plugins folder'])('records nothing at a first start that cannot read %s', async (what) => {
        onDisk(['storage']);
        if (what === 'the plugins folder') mockPlugin.discoverCommunity.mockRejectedValue(new Error('EACCES'));
        else {
          mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
            if (req.key === 'app-enabled') throw new Error('EIO');
            return fakeStorage.get(req.key);
          });
        }
        await restart();
        expect(fakeStorage.has(RECORD)).toBe(false);
        expect(fakeStorage.has(`${RECORD}-started`)).toBe(false);

        mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => fakeStorage.get(req.key));
        onDisk(['storage']);
        await restart();
        expect(status()).toBe('activated');
      });

      it('finishes the first start when a plugin that is on is no longer installed', async () => {
        mockPlugin.discoverCommunity.mockResolvedValue([]);
        await restart();
        expect(fakeStorage.get(`${RECORD}-started`)).toBe(true);
      });

      it('changes only the answered plugin in the saved record', async () => {
        onDisk(['storage']);
        await restart();
        fakeStorage.set(RECORD, { started: true, plugins: { ...accepted(), other: { accepted: ['files'] } } });

        await acceptPermissions('ext', ['storage', 'terminal']);

        expect(accepted()).toEqual({ ext: { accepted: ['storage', 'terminal'] }, other: { accepted: ['files'] } });
      });

      it('still forgets a plugin that was uninstalled while the record could not be read', async () => {
        onDisk(['storage']);
        await restart();
        fakeStorage.set(RECORD, { started: true, plugins: { ...accepted(), other: { accepted: ['files'] } } });
        let broken = true;
        mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
          if (broken && req.key === RECORD) throw new Error('EIO');
          return fakeStorage.get(req.key);
        });
        await restart();
        await forgetPlugin('ext');
        broken = false;

        await acceptPermissions('third', ['git']);

        expect(accepted()).toEqual({ other: { accepted: ['files'] }, third: { accepted: ['git'] } });
      });

      it('never accepts added permissions from a paired computer', async () => {
        onDisk(['storage'], {}, true);
        await restart();
        onDisk(['storage', 'process'], { version: '2.0.0' }, true);
        const fence = Object.assign(async () => {}, { refreshManifest: async () => {} });

        await hotReloadPlugin('ext', fence);

        expect(status()).toBe('pending-approval');
        expect(accepted().ext.accepted).toEqual(['storage']);
      });

      it('holds a plugin a paired computer installed again after it was uninstalled', async () => {
        onDisk(['storage'], {}, true);
        await restart();
        await deactivatePlugin('ext');
        await forgetPlugin('ext');
        expect(accepted()).toEqual({});
        usePluginStore.getState().registerPlugin(makeManifest({ id: 'ext', scope: 'app', permissions: ['storage'] }), 'marketplace', '/plugins/ext', 'registered');

        await activatePlugin('ext', undefined, undefined, Object.assign(async () => {}, { refreshManifest: async () => {} }));

        expect(status()).toBe('pending-approval');
      });

      it('starts a pack without asking', async () => {
        onDisk([], { kind: 'pack', contributes: { sounds: { name: 'Sounds', sounds: { 'agent-done': 'done.mp3' } } } });
        await restart();
        fakeStorage.delete(RECORD);
        await restart();
        expect(status()).toBe('activated');
      });

      it('leaves the record alone in safe mode', async () => {
        onDisk(['storage']);
        mockPlugin.isSafeModeActive.mockResolvedValue(true);

        await restart();

        expect(fakeStorage.has(RECORD)).toBe(false);
        expect(status()).toBeUndefined();
      });

      it.each([
        ['is missing', () => fakeStorage.delete(RECORD)],
        ['has another shape', () => fakeStorage.set(RECORD, ['ext'])],
        ['has an entry of another shape', () => fakeStorage.set(RECORD, { started: true, plugins: { ext: { accepted: 'storage' } } })],
      ])('asks again, one plugin at a time, when a record that was started %s', async (_how, lose) => {
        const plain = { manifest: makeManifest({ id: 'plain', scope: 'app', permissions: ['commands'] }), pluginPath: '/plugins/plain', fromMarketplace: false };
        const risky = { manifest: makeManifest({ id: 'ext', scope: 'app', permissions: ['storage'] }), pluginPath: '/plugins/ext', fromMarketplace: false };
        mockPlugin.discoverCommunity.mockResolvedValue([plain, risky]);
        fakeStorage.set('app-enabled', ['ext', 'plain']);
        await restart();
        lose();

        await restart();

        expect(status()).toBe('pending-approval');
        expect(status('plain')).toBe('activated');
        await approvePluginPermissions('ext');
        await restart();
        expect(status()).toBe('activated');
      });

      it('asks without writing over a record it cannot read, and keeps the other answers once it can', async () => {
        onDisk(['storage']);
        await restart();
        const saved = { started: true, plugins: { ext: { accepted: ['storage'] }, other: { accepted: ['files'] } } };
        fakeStorage.set(RECORD, saved);
        let broken = true;
        mockPlugin.storageRead.mockImplementation(async (req: { key: string }) => {
          if (broken && req.key === RECORD) throw new Error('EIO');
          return fakeStorage.get(req.key);
        });

        await restart();
        expect(status()).toBe('pending-approval');
        await approvePluginPermissions('ext');
        expect(status()).toBe('activated');
        expect(fakeStorage.get(RECORD)).toBe(saved);

        broken = false;
        await acceptPermissions('third', ['git']);
        expect(accepted()).toEqual({ ...saved.plugins, third: { accepted: ['git'] } });
      });
    });
  });

  // ── activation timeouts & retry/backoff ─────────────────────────────

  describe('activation timeouts', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function registerBuiltin(id: string, mod: PluginModule): void {
      usePluginStore.getState().registerPlugin(makeManifest({ id, scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule(id, mod);
    }

    it('times out a hung activate() and marks the plugin errored', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const never = new Promise<void>(() => { /* never settles */ });
      const mod: PluginModule = { activate: vi.fn().mockReturnValue(never) };
      registerBuiltin('hang', mod);

      switchOn('hang');
      const pending = activatePlugin('hang');
      await vi.advanceTimersByTimeAsync(PLUGIN_ACTIVATE_TIMEOUT_MS + 1);
      await pending;

      const entry = usePluginStore.getState().plugins['hang'];
      expect(entry.status).toBe('errored');
      expect(entry.error).toContain('timed out');
      expect(getActiveContext('hang')).toBeUndefined();
      spy.mockRestore();
    });

    it('does not block activation when the settings IPC read hangs', async () => {
      mockPlugin.storageRead.mockReturnValue(new Promise(() => { /* never settles */ }));
      const mod: PluginModule = { activate: vi.fn() };
      registerBuiltin('slow-settings', mod);

      switchOn('slow-settings');
      const pending = activatePlugin('slow-settings');
      await vi.advanceTimersByTimeAsync(PLUGIN_IPC_TIMEOUT_MS + 1);
      await pending;

      // Falls back to default settings and activates rather than spinning.
      expect(usePluginStore.getState().plugins['slow-settings'].status).toBe('activated');
      expect(mod.activate).toHaveBeenCalled();
    });

    it('withTimeout resolves normally when work finishes in time', async () => {
      const result = await withTimeout('fast', 1_000, async () => 'ok');
      expect(result).toBe('ok');
    });

    it('withTimeout aborts the signal when it fires', async () => {
      let seen: AbortSignal | undefined;
      const pending = withTimeout('slow', 100, (signal) => {
        seen = signal;
        return new Promise<never>(() => { /* never settles */ });
      });
      const assertion = expect(pending).rejects.toBeInstanceOf(PluginActivationTimeoutError);
      await vi.advanceTimersByTimeAsync(101);
      await assertion;
      expect(seen?.aborted).toBe(true);
    });
  });

  describe('activation retry & backoff', () => {
    let consoleSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.useFakeTimers();
      consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleSpy.mockRestore();
      vi.useRealTimers();
    });

    function registerBuiltin(id: string, mod: PluginModule): void {
      usePluginStore.getState().registerPlugin(makeManifest({ id, scope: 'app' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule(id, mod);
    }

    it('retries a failed activation after a backoff and recovers', async () => {
      const activate = vi.fn()
        .mockRejectedValueOnce(new Error('main process busy'))
        .mockResolvedValueOnce(undefined);
      registerBuiltin('flaky', { activate });

      switchOn('flaky');
      await activatePlugin('flaky');
      expect(usePluginStore.getState().plugins['flaky'].status).toBe('errored');
      expect(activate).toHaveBeenCalledTimes(1);

      // Nothing retries before the backoff elapses...
      await vi.advanceTimersByTimeAsync(ACTIVATION_RETRY_BASE_MS - 1);
      expect(activate).toHaveBeenCalledTimes(1);

      // ...and the scheduled retry succeeds on its own, no restart needed.
      await vi.advanceTimersByTimeAsync(1);
      expect(activate).toHaveBeenCalledTimes(2);
      expect(usePluginStore.getState().plugins['flaky'].status).toBe('activated');
      expect(getActiveContext('flaky')).toBeDefined();
    });

    it('backs off exponentially and gives up after MAX_ACTIVATION_ATTEMPTS', async () => {
      const activate = vi.fn().mockRejectedValue(new Error('still broken'));
      registerBuiltin('broken', { activate });

      switchOn('broken');
      await activatePlugin('broken');
      expect(activate).toHaveBeenCalledTimes(1);

      // Attempt 2 after 1s, attempt 3 after 2s, attempt 4 after 4s.
      await vi.advanceTimersByTimeAsync(activationRetryDelay(1));
      expect(activate).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(activationRetryDelay(2));
      expect(activate).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(activationRetryDelay(3));
      expect(activate).toHaveBeenCalledTimes(MAX_ACTIVATION_ATTEMPTS);

      // Budget spent — no further automatic retries.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(activate).toHaveBeenCalledTimes(MAX_ACTIVATION_ATTEMPTS);
      expect(usePluginStore.getState().plugins['broken'].status).toBe('errored');

      // And an explicit activation request is skipped once retries are spent.
      vi.mocked(rendererLog).mockClear();
      await activatePlugin('broken');
      expect(activate).toHaveBeenCalledTimes(MAX_ACTIVATION_ATTEMPTS);
      expect(logLines()).toContainEqual(expect.objectContaining({ msg: expect.stringContaining('retries exhausted') }));
    });

    it('defers a caller-initiated activation while a retry is already scheduled', async () => {
      const activate = vi.fn().mockRejectedValue(new Error('boom'));
      registerBuiltin('deferred', { activate });

      switchOn('deferred');
      await activatePlugin('deferred');
      expect(activate).toHaveBeenCalledTimes(1);

      // A project switch mid-backoff must not burn an attempt early.
      await activatePlugin('deferred');
      expect(activate).toHaveBeenCalledTimes(1);
    });

    it('activationRetryDelay grows exponentially and is capped', () => {
      expect(activationRetryDelay(1)).toBe(ACTIVATION_RETRY_BASE_MS);
      expect(activationRetryDelay(2)).toBe(ACTIVATION_RETRY_BASE_MS * 2);
      expect(activationRetryDelay(3)).toBe(ACTIVATION_RETRY_BASE_MS * 4);
      expect(activationRetryDelay(99)).toBe(ACTIVATION_RETRY_MAX_MS);
    });

    it('retryPluginActivation revives a plugin whose retries are exhausted', async () => {
      const activate = vi.fn().mockRejectedValue(new Error('boom'));
      registerBuiltin('revive', { activate });

      switchOn('revive');
      await activatePlugin('revive');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(usePluginStore.getState().plugins['revive'].status).toBe('errored');

      activate.mockResolvedValue(undefined);
      expect(retryPluginActivation('revive')).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(usePluginStore.getState().plugins['revive'].status).toBe('activated');
    });

    it('retryPluginActivation reuses the project context of the failed attempt', async () => {
      const activate = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
      usePluginStore.getState().registerPlugin(
        makeManifest({ id: 'proj-plugin', scope: 'project' }), 'builtin', '', 'registered'
      );
      usePluginStore.getState().setPluginModule('proj-plugin', { activate });
      switchOn('proj-plugin', 'proj-1');
      await activatePlugin('proj-plugin', 'proj-1', '/p1');
      expect(usePluginStore.getState().plugins['proj-plugin'].status).toBe('errored');

      // The canvas widget only knows the plugin id — the project context comes
      // from the recorded attempt.
      expect(retryPluginActivation('proj-plugin')).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      const ctx = getActiveContext('proj-plugin', 'proj-1');
      expect(ctx?.projectId).toBe('proj-1');
      expect(ctx?.projectPath).toBe('/p1');
    });

    it('retryPluginActivation leaves a plugin alone that was turned off in its project', async () => {
      const activate = vi.fn().mockRejectedValue(new Error('boom'));
      usePluginStore.getState().registerPlugin(makeManifest({ id: 'proj-off', scope: 'project' }), 'builtin', '', 'registered');
      usePluginStore.getState().setPluginModule('proj-off', { activate });
      usePluginStore.getState().enableForProject('proj-1', 'proj-off');
      switchOn('proj-off');
      await activatePlugin('proj-off', 'proj-1', '/p1');
      usePluginStore.getState().disableForProject('proj-1', 'proj-off');
      await deactivatePlugin('proj-off', 'proj-1');

      expect(retryPluginActivation('proj-off')).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(activate).toHaveBeenCalledTimes(1);
    });

    it('retryPluginActivation returns false for a plugin that is off in the app', async () => {
      const activate = vi.fn();
      registerBuiltin('app-off', { activate });

      expect(retryPluginActivation('app-off')).toBe(false);
      await vi.advanceTimersByTimeAsync(0);

      expect(activate).not.toHaveBeenCalled();
    });

    it('retryPluginActivation returns false for an unknown plugin', () => {
      expect(retryPluginActivation('nope')).toBe(false);
    });

    it('deactivation cancels a pending activation retry', async () => {
      const activate = vi.fn().mockRejectedValue(new Error('boom'));
      registerBuiltin('cancelled', { activate });

      switchOn('cancelled');
      await activatePlugin('cancelled');
      expect(activate).toHaveBeenCalledTimes(1);

      await deactivatePlugin('cancelled');
      await vi.advanceTimersByTimeAsync(60_000);

      expect(activate).toHaveBeenCalledTimes(1);
    });

    it('clears failure state after a successful activation', async () => {
      const activate = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
      registerBuiltin('recovered', { activate });

      switchOn('recovered');
      await activatePlugin('recovered');
      await vi.advanceTimersByTimeAsync(ACTIVATION_RETRY_BASE_MS);
      expect(usePluginStore.getState().plugins['recovered'].status).toBe('activated');

      // Fresh budget: a later failure gets the full retry allowance again.
      await deactivatePlugin('recovered');
      usePluginStore.getState().setPluginStatus('recovered', 'registered');
      activate.mockRejectedValue(new Error('boom again'));

      await activatePlugin('recovered');
      expect(activate).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(ACTIVATION_RETRY_BASE_MS);
      expect(activate).toHaveBeenCalledTimes(4);
    });
  });
});
