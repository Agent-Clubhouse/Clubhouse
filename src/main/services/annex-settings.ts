import * as os from 'os';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import type { AnnexSettings } from '../../shared/types';
import { isMachineFingerprint } from '../../shared/agent-address';
import { normalizeSharedQuotaPools, type SharedQuotaPoolsSetting } from '../../shared/helper-quota-pacing';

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

/** Migrate legacy `enabled` field to `enableServer` + `enableClient` and normalize opt-in fields. */
function migrateSettings(settings: AnnexSettings): AnnexSettings {
  let result = settings;
  if (settings.enabled !== undefined) {
    const migrated = { ...settings };
    // Legacy `enabled: true` → enable both server and client (preserves old behavior)
    // Always apply: the store defaults would have set these to false already
    migrated.enableServer = !!settings.enabled;
    migrated.enableClient = !!settings.enabled;
    delete migrated.enabled;
    result = migrated;
  }
  if (result.sharedQuotaPools !== undefined) {
    const normalized = normalizeSharedQuotaPools(result.sharedQuotaPools);
    const cleaned = { ...result };
    if (Object.keys(normalized).length > 0) cleaned.sharedQuotaPools = normalized;
    else delete cleaned.sharedQuotaPools;
    result = cleaned;
  }
  return result;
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

/**
 * Explicit opt-in per-peer/per-provider shared quota pool map (#5935).
 * Default is empty (unshared): distinct accounts are never auto-merged.
 */
export function getSharedQuotaPools(settings: AnnexSettings = getSettings()): SharedQuotaPoolsSetting {
  return normalizeSharedQuotaPools(settings.sharedQuotaPools);
}

/** Sorted lowercase fingerprints of paired peers explicitly opted in for `provider`. */
export function sharedQuotaPeersForProvider(provider: string, settings: AnnexSettings = getSettings()): string[] {
  const pools = getSharedQuotaPools(settings);
  const peers: string[] = [];
  for (const machine of Object.keys(pools)) {
    if (Object.prototype.hasOwnProperty.call(pools, machine) && pools[machine].includes(provider)) {
      peers.push(machine);
    }
  }
  return peers.sort();
}

/** Toggle explicit opt-in shared-pool forecasting for one paired computer and provider. */
export async function setSharedQuotaPool(
  machineFingerprint: string,
  provider: string,
  shared: boolean,
  precondition?: SettingsCommitPrecondition,
): Promise<AnnexSettings> {
  const machine = machineFingerprint.trim().toLowerCase();
  if (!isMachineFingerprint(machine)) throw new Error('Invalid machine fingerprint.');
  const normalizedCheck = normalizeSharedQuotaPools({ [machine]: [provider] });
  if (!Object.prototype.hasOwnProperty.call(normalizedCheck, machine)) {
    throw new Error('Invalid quota provider.');
  }
  return updateSettings((current) => {
    const nextPools: SharedQuotaPoolsSetting = { ...getSharedQuotaPools(current) };
    const existing = Object.prototype.hasOwnProperty.call(nextPools, machine) ? [...nextPools[machine]] : [];
    const updated = shared
      ? [...new Set([...existing, provider])].sort()
      : existing.filter((p) => p !== provider);
    if (updated.length > 0) nextPools[machine] = updated;
    else delete nextPools[machine];
    const next: AnnexSettings = { ...current };
    if (Object.keys(nextPools).length > 0) next.sharedQuotaPools = nextPools;
    else delete next.sharedQuotaPools;
    return next;
  }, precondition);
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
