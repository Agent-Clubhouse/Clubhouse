import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UpdateSettings } from '../../shared/types';
import type { PeekedSettings, SettingsStore } from './settings-store';

const { createSettingsStore, peekStoredSettingsSync, store } = vi.hoisted(() => {
  const store = {
    get: vi.fn<SettingsStore<UpdateSettings>['get']>(),
    save: vi.fn<SettingsStore<UpdateSettings>['save']>(),
    update: vi.fn<SettingsStore<UpdateSettings>['update']>(),
    // The store merges saved JSON with defaults without validating the flag.
    peekLoaded: vi.fn<() => { primary: PeekedSettings; value: { previewChannel: unknown } } | undefined>(),
  };
  return {
    store,
    createSettingsStore: vi.fn(() => store),
    peekStoredSettingsSync: vi.fn<(filename: string) => PeekedSettings>(),
  };
});
vi.mock('./settings-store', () => ({ createSettingsStore, peekStoredSettingsSync }));

afterEach(() => {
  vi.resetModules();
});

describe('update settings', () => {
  it('rolls back failed saves and uses passive snapshots without auditing check metadata', async () => {
    const { DEFAULT_UPDATE_SETTINGS, publishAppearanceSettings } = await import('./update-settings');
    const defaults: UpdateSettings = {
      autoUpdate: true,
      previewChannel: false,
      lastCheck: null,
      lastCheckError: null,
      dismissedVersion: null,
      lastSeenVersion: null,
    };
    expect(DEFAULT_UPDATE_SETTINGS).toStrictEqual(defaults);
    expect(createSettingsStore).toHaveBeenCalledExactlyOnceWith('update-settings.json', defaults, undefined, {
      publicationQueue: publishAppearanceSettings,
      displaySnapshot: true,
      rollBackFailedSaves: true,
      skipUnchangedUpdates: true,
      audit: { key: 'update', ignore: ['lastCheck', 'lastCheckError', 'dismissedVersion', 'lastSeenVersion'] },
    });
  });

  it('exposes the store read, save and serialized update directly', async () => {
    const { getSettings, saveSettings, updateSettings } = await import('./update-settings');
    expect(getSettings).toBe(store.get);
    expect(saveSettings).toBe(store.save);
    expect(updateSettings).toBe(store.update);
  });
});

describe('readPreviewChannelForEligibility', () => {
  async function read(primary: PeekedSettings) {
    const { readPreviewChannelForEligibility } = await import('./update-settings');
    peekStoredSettingsSync.mockReturnValue(primary);
    const result = readPreviewChannelForEligibility();
    expect(peekStoredSettingsSync).toHaveBeenCalledExactlyOnceWith('update-settings.json');
    expect(store.get).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
    return result;
  }

  it.each<[PeekedSettings, boolean | undefined]>([
    ['missing', undefined],
    ['unreadable', undefined],
    [{}, false],
    [{ previewChannel: true }, true],
    [{ previewChannel: false }, false],
    [{ previewChannel: 'true' }, undefined],
  ])('reads cold primary %j as %s', async (primary, expected) => {
    expect(await read(primary)).toBe(expected);
  });

  it('can read the primary when the store has no snapshot API', async () => {
    createSettingsStore.mockReturnValueOnce({ ...store, peekLoaded: undefined });
    expect(await read({ previewChannel: true })).toBe(true);
  });

  it.each<PeekedSettings>([
    'unreadable',
    { previewChannel: 'true' },
    { previewChannel: 0 },
  ])('rejects %j before consulting a cached opt-in', async primary => {
    store.peekLoaded.mockReturnValue({ primary: {}, value: { previewChannel: true } });
    expect(await read(primary)).toBeUndefined();
    expect(store.peekLoaded).not.toHaveBeenCalled();
  });

  it('rejects a cache loaded from an unreadable source even after a readable opt-in', async () => {
    store.peekLoaded.mockReturnValue({ primary: 'unreadable', value: { previewChannel: true } });
    expect(await read({ previewChannel: true })).toBeUndefined();
  });

  it('rejects a malformed runtime flag even when the primary opts in', async () => {
    const value = { previewChannel: 'false' };
    store.peekLoaded.mockReturnValue({ primary: value, value });
    expect(await read({ previewChannel: true })).toBeUndefined();
  });

  it.each<[PeekedSettings, boolean]>([
    ['missing', true],
    ['missing', false],
    [{}, true],
    [{ previewChannel: false }, true],
    [{ previewChannel: true }, false],
  ])('with primary %j retains the established value %s', async (primary, previewChannel) => {
    const value = { previewChannel };
    store.peekLoaded.mockReturnValue({ primary: value, value });
    expect(await read(primary)).toBe(previewChannel);
  });
});
