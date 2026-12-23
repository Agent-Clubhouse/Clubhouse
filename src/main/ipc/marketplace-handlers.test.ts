import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../services/marketplace-service', () => ({
  fetchRegistry: vi.fn(async () => ({ version: 1, plugins: [] })),
  installPlugin: vi.fn(async () => ({ success: true })),
  saveMarketplaceSettings: vi.fn(async () => {}),
}));

vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn() }));

vi.mock('../services/plugin-update-service', () => ({
  checkForPluginUpdates: vi.fn(async () => []),
  updatePlugin: vi.fn(async () => ({ success: true })),
}));

vi.mock('../services/custom-marketplace-service', () => ({
  listCustomMarketplaces: vi.fn(() => []),
  addCustomMarketplace: vi.fn((req: any) => ({ id: 'cm-1', name: req.name, url: req.url, enabled: true })),
  removeCustomMarketplace: vi.fn(),
  toggleCustomMarketplace: vi.fn((req: any) => ({ id: req.id, name: 'Test', url: 'https://test.com', enabled: req.enabled })),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerMarketplaceHandlers } from './marketplace-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import { settingsChanged } from '../telemetry/feature-events';
import * as marketplaceService from '../services/marketplace-service';
import * as pluginUpdateService from '../services/plugin-update-service';
import * as customMarketplaceService from '../services/custom-marketplace-service';

describe('marketplace-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerMarketplaceHandlers();
  });

  it('registers all marketplace IPC handlers', () => {
    expect(handlers.has(IPC.MARKETPLACE.FETCH_REGISTRY)).toBe(true);
    expect(handlers.has(IPC.MARKETPLACE.INSTALL_PLUGIN)).toBe(true);
    expect(handlers.has(IPC.MARKETPLACE.CHECK_PLUGIN_UPDATES)).toBe(true);
    expect(handlers.has(IPC.MARKETPLACE.UPDATE_PLUGIN)).toBe(true);
    expect(handlers.has(IPC.MARKETPLACE.LIST_CUSTOM)).toBe(true);
    expect(handlers.has(IPC.MARKETPLACE.ADD_CUSTOM)).toBe(true);
    expect(handlers.has(IPC.MARKETPLACE.REMOVE_CUSTOM)).toBe(true);
    expect(handlers.has(IPC.MARKETPLACE.TOGGLE_CUSTOM)).toBe(true);
  });

  it('FETCH_REGISTRY delegates to marketplaceService.fetchRegistry', async () => {
    const handler = handlers.get(IPC.MARKETPLACE.FETCH_REGISTRY)!;
    const result = await handler({});
    expect(marketplaceService.fetchRegistry).toHaveBeenCalled();
    expect(result).toEqual({ version: 1, plugins: [] });
  });

  it('INSTALL_PLUGIN delegates to marketplaceService.installPlugin', async () => {
    const req = { pluginId: 'p1', version: '1.0', assetUrl: 'https://example.com/p1.zip', sha256: 'abc' };
    const handler = handlers.get(IPC.MARKETPLACE.INSTALL_PLUGIN)!;
    const result = await handler({}, req);
    expect(marketplaceService.installPlugin).toHaveBeenCalledWith(req);
    expect(result).toEqual({ success: true });
  });

  it('INSTALL_PLUGIN passes on the API version and permissions shown, and refuses malformed ones', async () => {
    const req = { pluginId: 'p1', version: '1.0', assetUrl: 'https://example.com/p1.zip', sha256: 'abc', api: 0.9, permissions: ['storage'] };
    const handler = handlers.get(IPC.MARKETPLACE.INSTALL_PLUGIN)!;
    await handler({}, req);
    expect(marketplaceService.installPlugin).toHaveBeenCalledWith(req);
    vi.mocked(marketplaceService.installPlugin).mockClear();
    for (const change of [{ api: '0.9' }, { api: null }, { permissions: 'storage' }, { permissions: [1] }, { permissions: null }]) {
      await expect((async () => handler({}, { ...req, ...change }))()).rejects.toThrow(/\.(api|permissions) must be/);
    }
    expect(marketplaceService.installPlugin).not.toHaveBeenCalled();
  });

  it('INSTALL_PLUGIN returns a refused manifest as a failed result', async () => {
    const refused = { success: false, error: 'Downloaded plugin manifest has id "p2", expected "p1"' };
    vi.mocked(marketplaceService.installPlugin).mockResolvedValueOnce(refused);
    const handler = handlers.get(IPC.MARKETPLACE.INSTALL_PLUGIN)!;
    expect(await handler({}, { pluginId: 'p1', version: '1.0', assetUrl: 'https://example.com/p1.zip', sha256: 'abc' })).toEqual(refused);
  });

  it('ADD_CUSTOM passes on a refused URL', async () => {
    vi.mocked(customMarketplaceService.addCustomMarketplace).mockRejectedValueOnce(new Error('Custom marketplace URLs must use https://.'));
    const handler = handlers.get(IPC.MARKETPLACE.ADD_CUSTOM)!;
    await expect(handler({}, { name: 'Store', url: 'http://example.com/registry.json' })).rejects.toThrow('must use https://');
  });

  it('CHECK_PLUGIN_UPDATES delegates to pluginUpdateService', async () => {
    const handler = handlers.get(IPC.MARKETPLACE.CHECK_PLUGIN_UPDATES)!;
    const result = await handler({});
    expect(pluginUpdateService.checkForPluginUpdates).toHaveBeenCalled();
    expect(result).toEqual([]);
  });

  it('UPDATE_PLUGIN delegates to pluginUpdateService.updatePlugin', async () => {
    const req = { pluginId: 'p1' };
    const handler = handlers.get(IPC.MARKETPLACE.UPDATE_PLUGIN)!;
    const result = await handler({}, req);
    expect(pluginUpdateService.updatePlugin).toHaveBeenCalledWith('p1');
    expect(result).toEqual({ success: true });
  });

  // Custom marketplace handler tests

  it('LIST_CUSTOM delegates to customMarketplaceService.listCustomMarketplaces', async () => {
    const handler = handlers.get(IPC.MARKETPLACE.LIST_CUSTOM)!;
    const result = await handler({});
    expect(customMarketplaceService.listCustomMarketplaces).toHaveBeenCalled();
    expect(result).toEqual([]);
  });

  it('ADD_CUSTOM delegates to customMarketplaceService.addCustomMarketplace', async () => {
    const req = { name: 'My Store', url: 'https://store.example.com/registry.json' };
    const handler = handlers.get(IPC.MARKETPLACE.ADD_CUSTOM)!;
    const result = await handler({}, req);
    expect(customMarketplaceService.addCustomMarketplace).toHaveBeenCalledWith(req);
    expect(result.name).toBe('My Store');
    expect(result.enabled).toBe(true);
  });

  it('REMOVE_CUSTOM delegates to customMarketplaceService.removeCustomMarketplace', async () => {
    const req = { id: 'cm-1' };
    const handler = handlers.get(IPC.MARKETPLACE.REMOVE_CUSTOM)!;
    await handler({}, req);
    expect(customMarketplaceService.removeCustomMarketplace).toHaveBeenCalledWith(req);
  });

  it('TOGGLE_CUSTOM delegates to customMarketplaceService.toggleCustomMarketplace', async () => {
    const req = { id: 'cm-1', enabled: false };
    const handler = handlers.get(IPC.MARKETPLACE.TOGGLE_CUSTOM)!;
    const result = await handler({}, req);
    expect(customMarketplaceService.toggleCustomMarketplace).toHaveBeenCalledWith(req);
    expect(result.enabled).toBe(false);
  });

  // --- Input validation ---

  it('rejects non-object for INSTALL_PLUGIN', () => {
    const handler = handlers.get(IPC.MARKETPLACE.INSTALL_PLUGIN)!;
    expect(() => handler({}, 'not-object')).toThrow('must be an object');
  });

  it('rejects INSTALL_PLUGIN with missing pluginId', () => {
    const handler = handlers.get(IPC.MARKETPLACE.INSTALL_PLUGIN)!;
    expect(() => handler({}, { version: '1.0', assetUrl: 'url', sha256: 'abc' })).toThrow('pluginId must be a non-empty string');
  });

  it.each(['../escape', '..', 'a/b', 'a\\b', '/abs/path', 'C:\\abs', 'Upper', 'dot.id'])(
    'rejects INSTALL_PLUGIN with unsafe pluginId %j',
    (pluginId) => {
      const handler = handlers.get(IPC.MARKETPLACE.INSTALL_PLUGIN)!;
      expect(() => handler({}, { pluginId, version: '1.0', assetUrl: 'url', sha256: 'abc' })).toThrow('pluginId must match');
      expect(marketplaceService.installPlugin).not.toHaveBeenCalled();
    },
  );

  it.each([['files', 'built-in plugin'], ['canvas', 'built-in plugin'], ['canvas-hub', 'built-in app view'], ['group-projects', 'built-in app view']])(
    'rejects INSTALL_PLUGIN with reserved pluginId %j before installing',
    (pluginId, owner) => {
      const handler = handlers.get(IPC.MARKETPLACE.INSTALL_PLUGIN)!;
      expect(() => handler({}, { pluginId, version: '1.0', assetUrl: 'url', sha256: 'abc' })).toThrow(`reserved for a ${owner}`);
      expect(marketplaceService.installPlugin).not.toHaveBeenCalled();
    },
  );

  it.each(['../escape', 'a/b', '/abs/path'])('rejects UPDATE_PLUGIN with unsafe pluginId %j', (pluginId) => {
    const handler = handlers.get(IPC.MARKETPLACE.UPDATE_PLUGIN)!;
    expect(() => handler({}, { pluginId })).toThrow('pluginId must match');
    expect(pluginUpdateService.updatePlugin).not.toHaveBeenCalled();
  });

  it('rejects non-object for UPDATE_PLUGIN', () => {
    const handler = handlers.get(IPC.MARKETPLACE.UPDATE_PLUGIN)!;
    expect(() => handler({}, 'not-object')).toThrow('must be an object');
  });

  it('rejects ADD_CUSTOM with missing name', () => {
    const handler = handlers.get(IPC.MARKETPLACE.ADD_CUSTOM)!;
    expect(() => handler({}, { url: 'https://example.com' })).toThrow('name must be a non-empty string');
  });

  it('rejects REMOVE_CUSTOM with missing id', () => {
    const handler = handlers.get(IPC.MARKETPLACE.REMOVE_CUSTOM)!;
    expect(() => handler({}, {})).toThrow('id must be a non-empty string');
  });

  it('rejects TOGGLE_CUSTOM with non-boolean enabled', () => {
    const handler = handlers.get(IPC.MARKETPLACE.TOGGLE_CUSTOM)!;
    expect(() => handler({}, { id: 'cm-1', enabled: 'yes' })).toThrow('enabled must be a boolean');
  });

  it('SAVE_SETTINGS reports clubhouse.settings.changed with key marketplace', async () => {
    await handlers.get(IPC.MARKETPLACE.SAVE_SETTINGS)!({}, { showBetaPlugins: true });
    expect(settingsChanged).toHaveBeenCalledWith('marketplace');
  });
});
