import { usePluginStore } from './plugin-store';

/**
 * A paired computer saved a plugin directory setting on this one. Storage already holds it, so a
 * window only catches up what it has loaded: an entry the store does not hold yet is read from
 * storage at activation, and creating a partial entry here would hide the rest of the saved values.
 */
export function initPluginSettingSyncListener(): () => void {
  const subscribe = window.clubhouse?.plugin?.onSettingSynced;
  if (!subscribe) return () => undefined;
  return subscribe(({ pluginId, scope, key, value }) => {
    const store = usePluginStore.getState();
    if (store.pluginSettings[`${scope}:${pluginId}`]) store.setPluginSetting(scope, pluginId, key, value);
  });
}
