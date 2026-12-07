import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';

// Mock electron before importing the module under test
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/test-app' },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: {
    handle: vi.fn(),
  },
}));

vi.mock('fs', async () => {
  const { atomicFsPromises } = await import('../../../test/atomic-fs-mock');
  const writeFile = vi.fn(async () => {});
  return {
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
    promises: {
      ...atomicFsPromises(writeFile),
      writeFile,
    },
  };
});

vi.mock('../telemetry/feature-events', async (importActual) => ({
  ...(await importActual<typeof import('../telemetry/feature-events')>()),
  settingsChanged: vi.fn(),
}));

import { ipcMain } from 'electron';
import { settingsChanged } from '../telemetry/feature-events';
import * as fs from 'fs';
import { createSettingsStore, resetAllSettingsStoresForTests } from './settings-store';
import { createManagedSettings } from './managed-settings';
import { createMockHostEvent, installTestHostEntryUrl } from '../ipc/__test-utils__/mock-host-event';
import type { SettingsDefinition } from '../../shared/settings-definitions';

interface TestSettings {
  enabled: boolean;
  name: string;
}

const TEST_DEF: SettingsDefinition<TestSettings> = {
  key: 'test',
  filename: 'test-settings.json',
  defaults: { enabled: false, name: 'default' },
};

describe('managed-settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    resetAllSettingsStoresForTests();
    // Reset readFileSync to throw ENOENT (file not found)
    vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
  });

  describe('createManagedSettings', () => {
    it('returns getSettings, saveSettings, store, and register', () => {
      const managed = createManagedSettings(TEST_DEF);
      expect(typeof managed.getSettings).toBe('function');
      expect(typeof managed.saveSettings).toBe('function');
      expect(typeof managed.register).toBe('function');
      expect(managed.store).toBeDefined();
    });

    it('does NOT register IPC handlers at creation time', () => {
      createManagedSettings(TEST_DEF);
      expect(vi.mocked(ipcMain.handle)).not.toHaveBeenCalled();
    });

    it('registers get and save IPC handlers when register() is called', () => {
      const managed = createManagedSettings(TEST_DEF);
      managed.register();

      const handleCalls = vi.mocked(ipcMain.handle).mock.calls;
      const channels = handleCalls.map(([ch]) => ch);
      expect(channels).toContain('settings:test:get');
      expect(channels).toContain('settings:test:save');
    });

    it('register() is idempotent — only registers once', () => {
      const managed = createManagedSettings(TEST_DEF);
      managed.register();
      managed.register();

      expect(vi.mocked(ipcMain.handle)).toHaveBeenCalledTimes(2); // get + save
    });

    it('get handler returns current settings', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: true, name: 'saved' }));
      const managed = createManagedSettings(TEST_DEF);
      managed.register();

      const getHandler = vi.mocked(ipcMain.handle).mock.calls.find(
        ([ch]) => ch === 'settings:test:get',
      )![1];

      const result = getHandler(createMockHostEvent());
      expect(result).toEqual({ enabled: true, name: 'saved' });
    });

    it('get handler returns defaults when no file exists', () => {
      const managed = createManagedSettings(TEST_DEF);
      managed.register();

      const getHandler = vi.mocked(ipcMain.handle).mock.calls.find(
        ([ch]) => ch === 'settings:test:get',
      )![1];

      expect(getHandler(createMockHostEvent())).toEqual(TEST_DEF.defaults);
    });

    it('save handler persists settings', async () => {
      const managed = createManagedSettings(TEST_DEF);
      managed.register();

      const saveHandler = vi.mocked(ipcMain.handle).mock.calls.find(
        ([ch]) => ch === 'settings:test:save',
      )![1];

      const newSettings: TestSettings = { enabled: true, name: 'updated' };
      await saveHandler(createMockHostEvent(), newSettings);

      expect(vi.mocked(fs.promises.writeFile)).toHaveBeenCalledWith(
        expect.stringContaining('test-settings.json'),
        JSON.stringify(newSettings, null, 2),
        'utf-8',
      );
    });

    it('getSettings reads from the correct file', () => {
      const managed = createManagedSettings(TEST_DEF);
      managed.getSettings();

      expect(vi.mocked(fs.readFileSync)).toHaveBeenCalledWith(
        path.join('/tmp/test-app', 'test-settings.json'),
        'utf-8',
      );
    });

    it('saveSettings persists to the correct file', async () => {
      const managed = createManagedSettings(TEST_DEF);
      await managed.saveSettings({ enabled: true, name: 'direct' });

      expect(vi.mocked(fs.promises.writeFile)).toHaveBeenCalledWith(
        expect.stringContaining('test-settings.json'),
        expect.any(String),
        'utf-8',
      );
    });
  });

  describe('onSave callback', () => {
    it('calls onSave after saving via IPC handler', async () => {
      const onSave = vi.fn();
      const managed = createManagedSettings(TEST_DEF, { onSave });
      managed.register();

      const saveHandler = vi.mocked(ipcMain.handle).mock.calls.find(
        ([ch]) => ch === 'settings:test:save',
      )![1];

      const newSettings: TestSettings = { enabled: true, name: 'callback' };
      await saveHandler(createMockHostEvent(), newSettings);

      expect(onSave).toHaveBeenCalledWith(newSettings);
    });

    it('passes extra args to onSave', async () => {
      const onSave = vi.fn();
      const managed = createManagedSettings(TEST_DEF, { onSave });
      managed.register();

      const saveHandler = vi.mocked(ipcMain.handle).mock.calls.find(
        ([ch]) => ch === 'settings:test:save',
      )![1];

      const newSettings: TestSettings = { enabled: true, name: 'extra' };
      await saveHandler(createMockHostEvent(), newSettings, '/some/path');

      expect(onSave).toHaveBeenCalledWith(newSettings, '/some/path');
    });

    it('does not call onSave when saving directly via saveSettings', async () => {
      const onSave = vi.fn();
      const managed = createManagedSettings(TEST_DEF, { onSave });

      await managed.saveSettings({ enabled: true, name: 'direct' });

      // onSave is only triggered via IPC, not direct calls
      expect(onSave).not.toHaveBeenCalled();
    });
  });

  describe('defaultsOverride', () => {
    it('merges override with definition defaults', () => {
      const managed = createManagedSettings(TEST_DEF, {
        defaultsOverride: { enabled: true },
      });

      const result = managed.getSettings();
      expect(result.enabled).toBe(true);
      expect(result.name).toBe('default');
    });

    it('override values take precedence over definition defaults', () => {
      const managed = createManagedSettings(TEST_DEF, {
        defaultsOverride: { enabled: true, name: 'overridden' },
      });

      const result = managed.getSettings();
      expect(result).toEqual({ enabled: true, name: 'overridden' });
    });
  });

  describe('migrate option', () => {
    it('applies migration function when reading settings', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: true, name: 'old', legacy: true }));

      const managed = createManagedSettings(TEST_DEF, {
        migrate: (raw) => ({
          enabled: raw.enabled as boolean,
          name: raw.legacy ? 'migrated' : (raw.name as string),
        }),
      });

      const result = managed.getSettings();
      expect(result.name).toBe('migrated');
    });
  });

  describe('store access', () => {
    it('exposes the underlying store for advanced operations', () => {
      const managed = createManagedSettings(TEST_DEF);
      expect(typeof managed.store.get).toBe('function');
      expect(typeof managed.store.save).toBe('function');
      expect(typeof managed.store.update).toBe('function');
    });

    it('store.update works for read-modify-write', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: false, name: 'original' }));

      const managed = createManagedSettings(TEST_DEF);
      const result = await managed.store.update((current) => ({ ...current, enabled: true }));

      expect(result.enabled).toBe(true);
      expect(result.name).toBe('original');
    });
  });

  it('reports clubhouse.settings.changed for listed keys only, never coercing others', async () => {
    const handlers = new Map<string, (...a: unknown[]) => Promise<unknown>>();
    vi.mocked(ipcMain.handle).mockImplementation(((ch: string, fn: (...a: unknown[]) => Promise<unknown>) => { handlers.set(ch, fn); }) as never);
    createManagedSettings({ key: 'editor', filename: 'editor-tel.json', defaults: { editorCommand: 'code' } }).register();
    createManagedSettings({ key: 'telemetry', filename: 'telemetry-tel.json', defaults: { enabled: false } }).register();
    await handlers.get('settings:editor:save')!(createMockHostEvent(), { editorCommand: 'zed' });
    await handlers.get('settings:telemetry:save')!(createMockHostEvent(), { enabled: true });
    expect(settingsChanged).toHaveBeenCalledTimes(1);
    expect(settingsChanged).toHaveBeenCalledWith('editor');
  });
});

describe('createManagedSettings with a shared store (#2589)', () => {
  it('reads and writes through the store it is given, so the service holding it sees a save', async () => {
    const shared = createSettingsStore(TEST_DEF.filename, TEST_DEF.defaults);
    const managed = createManagedSettings(TEST_DEF, { store: shared });
    expect(managed.store).toBe(shared);
    const next = { ...TEST_DEF.defaults };
    await managed.saveSettings(next);
    expect(shared.get()).toEqual(next);
  });
});

describe('createManagedSettings with a read option (D61)', () => {
  it('returns the effective value from the get channel, and still saves to the store', async () => {
    installTestHostEntryUrl();
    vi.mocked(ipcMain.handle).mockClear();
    const managed = createManagedSettings(TEST_DEF, { read: () => ({ enabled: true, name: 'effective' }) });
    managed.register();
    const handler = (ch: string) => vi.mocked(ipcMain.handle).mock.calls.find(([c]) => c === ch)![1];
    expect(handler('settings:test:get')(createMockHostEvent())).toEqual({ enabled: true, name: 'effective' });
    expect(managed.getSettings()).toEqual(TEST_DEF.defaults);
    await handler('settings:test:save')(createMockHostEvent(), { enabled: false, name: 'saved' });
    expect(managed.getSettings()).toEqual({ enabled: false, name: 'saved' });
  });
});
