import { DEFAULT_PLUGIN_IDS, DISABLED_BUILTINS_KEY } from '../../shared/builtin-plugin-defaults';
import { usePluginStore } from './plugin-store';

/** The host's own values in plugin storage: which plugins are on, and their settings. */
const slot = (key: string) => ({ pluginId: '_system', scope: 'global' as const, key });

export const readSystemValue = (key: string): Promise<unknown> => window.clubhouse.plugin.storageRead(slot(key));

/** The last write of each key that hasn't ended yet. */
const writes = new Map<string, Promise<void>>();

/** Saves one of the host's values. Writes of the same key go one after the other, so the last one stays on disk. */
export async function writeSystemValue(key: string, value: unknown): Promise<void> {
  const write = async () => { await window.clubhouse.plugin.storageWrite({ ...slot(key), value }); };
  const writing = writes.get(key)?.then(write, write) ?? write();
  writes.set(key, writing);
  try {
    await writing;
  } finally {
    if (writes.get(key) === writing) writes.delete(key);
  }
}

/** The built-in plugins turned off for the whole app. None when nothing was saved yet. */
export async function readDisabledBuiltins(): Promise<ReadonlySet<unknown>> {
  const saved = await readSystemValue(DISABLED_BUILTINS_KEY);
  return new Set(Array.isArray(saved) ? saved : []);
}

/** Remember which plugins are on for the whole app, and which built-in ones are off, as the store has them now. */
export async function saveAppEnabled(): Promise<void> {
  const { appEnabled, plugins } = usePluginStore.getState();
  const off = DEFAULT_PLUGIN_IDS.filter((id) => plugins[id]?.source === 'builtin' && !appEnabled.includes(id));
  await Promise.all([writeSystemValue(DISABLED_BUILTINS_KEY, off), writeSystemValue('app-enabled', appEnabled)]);
}
