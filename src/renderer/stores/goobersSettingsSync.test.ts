import { beforeEach, expect, it, vi } from 'vitest';
import { initGoobersSettingsSyncListener, useGoobersSettingsStore } from './goobersSettingsStore';

let emit: () => void;
const off = vi.fn(), loadSettings = vi.fn(async () => undefined);
beforeEach(() => {
  off.mockClear(); loadSettings.mockClear();
  useGoobersSettingsStore.setState({ loadSettings } as never);
  (window as unknown as { clubhouse: unknown }).clubhouse = { goobers: { onSettingsChanged: (cb: () => void) => { emit = cb; return off; } } };
});

it('reloads the store when a paired computer saves a Goobers setting', () => {
  const stop = initGoobersSettingsSyncListener();
  emit(); expect(loadSettings).toHaveBeenCalledTimes(1);
  stop(); expect(off).toHaveBeenCalledTimes(1);
});

it('is inert when the bridge has no listener', () => {
  (window as unknown as { clubhouse: unknown }).clubhouse = { goobers: {} };
  expect(() => initGoobersSettingsSyncListener()()).not.toThrow();
});
