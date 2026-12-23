import { usePluginStore } from './plugin-store';

/** The host's own values in plugin storage: which plugins are on, and their settings. */
const slot = (key: string) => ({ pluginId: '_system', scope: 'global' as const, key });

export const readSystemValue = (key: string): Promise<unknown> => window.clubhouse.plugin.storageRead(slot(key));

export const writeSystemValue = (key: string, value: unknown): Promise<void> =>
  window.clubhouse.plugin.storageWrite({ ...slot(key), value });

/** Remember which plugins are on for the whole app, as the store has them now. */
export const saveAppEnabled = (): Promise<void> => writeSystemValue('app-enabled', usePluginStore.getState().appEnabled);
