/**
 * Whether Scribes are on (Settings > Dispatcher). On unless turned off. The
 * file still holds the storage caps, default alert and judge switches of the
 * first Scribe: nothing reads them, and a save writes them back as they were.
 */
import { createSettingsStore } from '../settings-store';

export interface ScribeSettings {
  enabled?: boolean;
}

function normalize(raw: Record<string, unknown>): ScribeSettings {
  const { enabled, ...rest } = raw;
  return { ...rest, ...(typeof enabled === 'boolean' && { enabled }) };
}

const store = createSettingsStore<ScribeSettings>('scribe-settings.json', {}, normalize, { audit: { key: 'scribe', keys: ['enabled'] } });

export function isScribeEnabled(): boolean {
  return store.get().enabled !== false;
}

export async function setScribeEnabled(enabled: boolean): Promise<void> {
  await store.update((current) => ({ ...current, enabled }));
}
