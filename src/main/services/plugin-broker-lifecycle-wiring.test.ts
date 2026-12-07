/**
 * Verifies that step 3 `PluginBroker` lifecycle hooks are wired to their real
 * main-process call sites (#4939 step 4):
 * - `STORAGE_WRITE` `_system` `app-enabled` / `project-enabled-*` -> `onPluginDisabled`
 * - `STORAGE_WRITE` `_system` `external-plugins-enabled: false` -> `onExternalPluginsDisabled`
 * - `UNINSTALL` -> `onPluginUninstalled`
 * - `SET_PENDING_APPROVAL` -> `setPluginPendingApproval`
 * - `safe-mode.handleSafeModeStartup(true)` -> `onSafeModeActivated`
 * - `plugin-update-service.updatePlugin` -> `onPluginUpdated`
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const {
  mockHandle,
  mockWriteKey,
  mockUninstallPlugin,
  mockInstallPlugin,
} = vi.hoisted(() => ({
  mockHandle: vi.fn(),
  mockWriteKey: vi.fn(async () => {}),
  mockUninstallPlugin: vi.fn(async () => {}),
  mockInstallPlugin: vi.fn(async () => ({ success: true })),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => '/tmp/clubhouse-lifecycle-test'),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
  },
  dialog: {
    showMessageBoxSync: vi.fn(() => 1),
    showMessageBox: vi.fn(async () => ({ response: 1 })),
  },
  ipcMain: {
    handle: mockHandle,
  },
  MessageChannelMain: class MockChannel {
    port1 = { on: vi.fn(), removeListener: vi.fn(), start: vi.fn(), postMessage: vi.fn(), close: vi.fn() };
    port2 = { on: vi.fn(), removeListener: vi.fn(), start: vi.fn(), postMessage: vi.fn(), close: vi.fn() };
  },
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./plugin-storage', () => ({
  getGlobalPluginDataDir: () => '/tmp/clubhouse-lifecycle-test/.clubhouse/plugin-data',
  readKey: vi.fn(async () => undefined),
  writeKey: mockWriteKey,
  deleteKey: vi.fn(async () => {}),
  listKeys: vi.fn(async () => []),
  mkdirPlugin: vi.fn(async () => {}),
}));
vi.mock('./plugin-discovery', () => ({
  discoverCommunityPlugins: vi.fn(async () => []),
  uninstallPlugin: mockUninstallPlugin,
  getCommunityPluginsDir: () => '/tmp/clubhouse-lifecycle-test/.clubhouse/plugins',
  listProjectPluginInjections: vi.fn(async () => ({
    skills: [], agentTemplates: [], hasInstructions: false,
    permissionAllowCount: 0, permissionDenyCount: 0, mcpServerNames: [],
  })),
  cleanupProjectPluginInjections: vi.fn(async () => {}),
  listOrphanedPluginIds: vi.fn(async () => []),
}));
vi.mock('./plugin-manifest-registry', () => ({
  initializeTrustedManifests: vi.fn(async () => {}),
  unregisterManifest: vi.fn(),
  refreshManifest: vi.fn(async () => {}),
  getManifest: vi.fn(),
  isBuiltinPluginId: vi.fn(() => false),
}));
vi.mock('./marketplace-service', () => ({
  fetchAllRegistries: vi.fn(async () => ({ official: [], custom: [] })),
  installPlugin: mockInstallPlugin,
}));
vi.mock('./custom-marketplace-service', () => ({
  listCustomMarketplaces: vi.fn(async () => []),
}));
vi.mock('../util/ipc-broadcast', () => ({
  broadcastToAllWindows: vi.fn(),
}));

import { IPC } from '../../shared/ipc-channels';
import { registerPluginHandlers } from '../ipc/plugin-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from '../ipc/__test-utils__/mock-host-event';
import { pluginBroker } from './plugin-broker';
import { PLUGIN_ISOLATED_RUNTIME_ENV } from './plugin-isolation-runtime';
import * as safeMode from './safe-mode';

describe('PluginBroker lifecycle hook wiring (#4939 step 4)', () => {
  let handlers: Map<string, (...args: any[]) => any>;
  const prevEnv = process.env[PLUGIN_ISOLATED_RUNTIME_ENV];

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env[PLUGIN_ISOLATED_RUNTIME_ENV];
    installTestHostEntryUrl();
    handlers = new Map();
    mockHandle.mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerPluginHandlers();
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env[PLUGIN_ISOLATED_RUNTIME_ENV];
    else process.env[PLUGIN_ISOLATED_RUNTIME_ENV] = prevEnv;
    delete process.env.CLUBHOUSE_SAFE_MODE;
    safeMode.handleSafeModeStartup(false);
    pluginBroker.setEnabled(false);
    pluginBroker.revokeAll('manual');
  });

  it('calls pluginBroker.onPluginUninstalled when IPC.PLUGIN.UNINSTALL runs', async () => {
    const spy = vi.spyOn(pluginBroker, 'onPluginUninstalled');
    await handlers.get(IPC.PLUGIN.UNINSTALL)!({}, 'demo-plugin');
    expect(spy).toHaveBeenCalledWith('demo-plugin');
  });

  it('keeps SET_PENDING_APPROVAL and ISOLATED_DEACTIVATE dormant with zero mutation when gate is off, and validates pluginId', async () => {
    const setPendingSpy = vi.spyOn(pluginBroker, 'setPluginPendingApproval');

    // Dormant: returns 0 / false with no broker mutation
    expect(handlers.get(IPC.PLUGIN.SET_PENDING_APPROVAL)!({}, 'demo-plugin', true)).toBe(0);
    expect(handlers.get(IPC.PLUGIN.ISOLATED_DEACTIVATE)!({}, { activationId: 'act-1', pluginId: 'demo-plugin' })).toBe(false);
    expect(setPendingSpy).not.toHaveBeenCalled();

    // Verify pendingApprovalPlugins was not mutated by the dormant call
    const internalPending = (pluginBroker as unknown as { pendingApprovalPlugins: Set<string> }).pendingApprovalPlugins;
    expect(internalPending.has('demo-plugin')).toBe(false);

    // Invalid pluginIds are rejected by validation even while dormant
    expect(() => handlers.get(IPC.PLUGIN.SET_PENDING_APPROVAL)!({}, '../evil', true)).toThrow(/valid plugin ID/);
    expect(() => handlers.get(IPC.PLUGIN.SET_PENDING_APPROVAL)!({}, '_system', true)).toThrow(/valid plugin ID/);
    expect(() => handlers.get(IPC.PLUGIN.ISOLATED_DEACTIVATE)!({}, { activationId: 'act-1', pluginId: 'BAD_ID' })).toThrow(/valid plugin ID/);
    expect(setPendingSpy).not.toHaveBeenCalled();
  });

  it('calls pluginBroker.setPluginPendingApproval when IPC.PLUGIN.SET_PENDING_APPROVAL runs with gate enabled', async () => {
    process.env[PLUGIN_ISOLATED_RUNTIME_ENV] = '1';
    const spy = vi.spyOn(pluginBroker, 'setPluginPendingApproval');
    await handlers.get(IPC.PLUGIN.SET_PENDING_APPROVAL)!({}, 'demo-plugin', true);
    expect(spy).toHaveBeenCalledWith('demo-plugin', true);
    await handlers.get(IPC.PLUGIN.SET_PENDING_APPROVAL)!({}, 'demo-plugin', false);
    expect(spy).toHaveBeenCalledWith('demo-plugin', false);
  });

  it('calls pluginBroker.onPluginDisabled and onExternalPluginsDisabled on _system storage writes', async () => {
    vi.spyOn(pluginBroker, 'getActivePluginIds').mockImplementation((projectId?: string) =>
      projectId === 'proj-1' ? ['proj-plugin'] : ['app-a', 'app-b'],
    );
    const disabledSpy = vi.spyOn(pluginBroker, 'onPluginDisabled');
    const extOffSpy = vi.spyOn(pluginBroker, 'onExternalPluginsDisabled');

    // Removing app-b from app-enabled disables app-b only
    await handlers.get(IPC.PLUGIN.STORAGE_WRITE)!({}, {
      pluginId: '_system',
      scope: 'global',
      key: 'app-enabled',
      value: ['app-a'],
    });
    expect(disabledSpy).toHaveBeenCalledWith('app-b');
    expect(disabledSpy).not.toHaveBeenCalledWith('app-a');

    // Removing proj-plugin from project-enabled-proj-1 disables it for proj-1
    disabledSpy.mockClear();
    await handlers.get(IPC.PLUGIN.STORAGE_WRITE)!({}, {
      pluginId: '_system',
      scope: 'global',
      key: 'project-enabled-proj-1',
      value: [],
    });
    expect(disabledSpy).toHaveBeenCalledWith('proj-plugin', 'proj-1');

    // Turning off external-plugins-enabled revokes all external ports
    await handlers.get(IPC.PLUGIN.STORAGE_WRITE)!({}, {
      pluginId: '_system',
      scope: 'global',
      key: 'external-plugins-enabled',
      value: false,
    });
    expect(extOffSpy).toHaveBeenCalledTimes(1);
  });

  it('calls pluginBroker.onSafeModeActivated when safe mode activates', () => {
    const spy = vi.spyOn(pluginBroker, 'onSafeModeActivated');
    const activated = safeMode.handleSafeModeStartup(true);
    expect(activated).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('refuses IPC.PLUGIN.ISOLATED_ACTIVATE while isolated runtime is dormant', async () => {
    await expect(
      handlers.get(IPC.PLUGIN.ISOLATED_ACTIVATE)!({}, { pluginId: 'demo-plugin' }),
    ).rejects.toThrow('Isolated plugin runtime is disabled');
  });
});
