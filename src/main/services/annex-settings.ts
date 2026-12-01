import * as os from 'os';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import type { AnnexSettings } from '../../shared/types';

const defaults: AnnexSettings = {
  enableServer: false,
  enableClient: false,
  loopbackOnly: false,
  deviceName: `Clubhouse on ${os.hostname()}`,
  alias: os.hostname(),
  icon: 'computer',
  color: 'indigo',
  autoReconnect: true,
  statusDebug: false,
};
const store = createSettingsStore<AnnexSettings>('annex-settings.json', defaults, undefined, { rollBackFailedSaves: true, audit: { key: 'annex' } });

export function settingsFromPrimary(raw: Readonly<Record<string, unknown>> | 'missing'): AnnexSettings {
  return migrateSettings({ ...defaults, ...(raw === 'missing' ? {} : raw) });
}

/** Migrate legacy `enabled` field to `enableServer` + `enableClient`. */
function migrateSettings(settings: AnnexSettings): AnnexSettings {
  if (settings.enabled !== undefined) {
    const migrated = { ...settings };
    // Legacy `enabled: true` → enable both server and client (preserves old behavior)
    // Always apply: the store defaults would have set these to false already
    migrated.enableServer = !!settings.enabled;
    migrated.enableClient = !!settings.enabled;
    delete migrated.enabled;
    return migrated;
  }
  return settings;
}

/** Cache-only status read. A cold read must not invoke load/recovery/temp cleanup. */
export function peekStatusSettings(): AnnexSettings | null {
  return store.hasLoaded?.() ? migrateSettings(store.get()) : null;
}

export function getSettings(): AnnexSettings {
  return migrateSettings(store.get());
}

export async function saveSettings(settings: AnnexSettings, precondition?: SettingsCommitPrecondition): Promise<void> {
  const migrated = migrateSettings(settings);
  // Strip legacy field on save
  const clean = { ...migrated };
  delete clean.enabled;
  return store.save(clean, precondition);
}

export async function updateSettings(change: (current: AnnexSettings) => AnnexSettings, precondition?: SettingsCommitPrecondition): Promise<AnnexSettings> {
  return store.update((current) => {
    const updated = change(migrateSettings(current));
    const clean = { ...updated };
    delete clean.enabled;
    return clean;
  }, precondition);
}

/** Whether Annex Network is on for this machine (#3061). On unless turned off. */
export function networkEnabled(settings: AnnexSettings = getSettings()): boolean {
  return settings.networkEnabled !== false;
}

/** Ports the Annex servers last bound, so a phone's remembered pairing survives a relaunch. */
export interface AnnexLastPorts {
  mainPort: number;
  pairingPort: number;
}

// Kept apart from AnnexSettings: the renderer saves that object whole, and
// would drop server-owned fields it never loaded.
const portsStore = createSettingsStore<AnnexLastPorts>('annex-ports.json', {
  mainPort: 0,
  pairingPort: 0,
});

export const getLastPorts = portsStore.get;
export const saveLastPorts = portsStore.save;
