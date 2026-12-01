import { beforeEach, expect, it, vi } from 'vitest';
import { usePluginStore } from './plugin-store';
import { initPluginSettingSyncListener } from './plugin-setting-sync';

let emit: (c: { pluginId: string; scope: string; key: string; value: unknown }) => void;
const off = vi.fn();
beforeEach(() => {
  usePluginStore.setState({ pluginSettings: {} });
  (window as unknown as { clubhouse: unknown }).clubhouse = { plugin: { onSettingSynced: (cb: typeof emit) => { emit = cb; return off; } } };
});

it('updates only a setting entry the window already holds', () => {
  usePluginStore.getState().loadPluginSettings('app:dirs', { other: 1 });
  const stop = initPluginSettingSyncListener();
  emit({ pluginId: 'dirs', scope: 'app', key: 'dir', value: '/host/out' });
  expect(usePluginStore.getState().pluginSettings['app:dirs']).toEqual({ other: 1, dir: '/host/out' });
  emit({ pluginId: 'unloaded', scope: 'app', key: 'dir', value: '/x' });
  expect(usePluginStore.getState().pluginSettings['app:unloaded']).toBeUndefined();
  stop(); expect(off).toHaveBeenCalledTimes(1);
});

it('is inert when the bridge has no listener', () => {
  (window as unknown as { clubhouse: unknown }).clubhouse = { plugin: {} };
  expect(() => initPluginSettingSyncListener()()).not.toThrow();
});
