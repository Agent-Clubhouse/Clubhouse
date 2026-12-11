import { app } from 'electron';
import * as path from 'path';
import * as fsp from 'fs/promises';
import { createSettingsStore } from './settings-store';
import { pathExists } from './fs-utils';
import { SoundPackImportStorage, withSoundPackWriter } from './sound-pack-import-storage';
import {
  SoundSettings,
  SoundPackInfo,
  SoundEvent,
  ALL_SOUND_EVENTS,
  SUPPORTED_SOUND_EXTENSIONS,
} from '../../shared/types';

// ── Settings persistence ──────────────────────────────────────────────

const DEFAULT_EVENT_SETTINGS = {
  enabled: true,
  volume: 80,
};

const defaultSettings: SoundSettings = {
  slotAssignments: {},
  eventSettings: {
    'agent-done': { ...DEFAULT_EVENT_SETTINGS },
    'error': { ...DEFAULT_EVENT_SETTINGS },
    'permission': { ...DEFAULT_EVENT_SETTINGS },
    'permission-granted': { ...DEFAULT_EVENT_SETTINGS },
    'permission-denied': { ...DEFAULT_EVENT_SETTINGS },
    'agent-wake': { ...DEFAULT_EVENT_SETTINGS },
    'agent-sleep': { ...DEFAULT_EVENT_SETTINGS },
    'agent-focus': { ...DEFAULT_EVENT_SETTINGS },
    'notification': { ...DEFAULT_EVENT_SETTINGS },
  },
};

/**
 * Fill in the per-event switches for users upgrading from older versions. Pack
 * choices (`activePack`, `slotAssignments`, `projectOverrides`) are no longer
 * read, and are left as saved.
 */
function migrateSettings(raw: Record<string, unknown>): SoundSettings {
  const settings = raw as unknown as SoundSettings;

  // Ensure slotAssignments exists
  if (!settings.slotAssignments) {
    settings.slotAssignments = {};
  }

  // Ensure all event keys exist in eventSettings
  if (!settings.eventSettings) {
    settings.eventSettings = { ...defaultSettings.eventSettings };
  } else {
    for (const event of ALL_SOUND_EVENTS) {
      if (!settings.eventSettings[event]) {
        settings.eventSettings[event] = { ...DEFAULT_EVENT_SETTINGS };
      }
    }
  }

  return settings;
}

const store = createSettingsStore<SoundSettings>('sound-settings.json', defaultSettings, migrateSettings, { audit: { key: 'sound' } });

export const getSettings = store.get;
export const saveSettings = store.save;

// ── Sound packs for paired computers ──────────────────────────────────
// This computer no longer plays or imports packs. What follows only serves the
// Annex pack routes that an older paired computer can still call (#5496).

export function getSoundPacksDir(): string {
  return path.join(app.getPath('home'), '.clubhouse', 'sounds');
}

function isSupportedSoundFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return (SUPPORTED_SOUND_EXTENSIONS as readonly string[]).includes(ext);
}

async function readPackManifest(packDir: string): Promise<{ name?: string; description?: string; author?: string }> {
  const manifestPath = path.join(packDir, 'manifest.json');
  try {
    if (await pathExists(manifestPath)) {
      return JSON.parse(await fsp.readFile(manifestPath, 'utf-8'));
    }
  } catch {
    // Ignore parse errors
  }
  return {};
}

async function discoverSoundsInPack(packDir: string): Promise<Partial<Record<SoundEvent, string>>> {
  const sounds: Partial<Record<SoundEvent, string>> = {};
  try {
    const files = await fsp.readdir(packDir);
    for (const event of ALL_SOUND_EVENTS) {
      const match = files.find((f) => {
        const name = path.basename(f, path.extname(f));
        return name === event && isSupportedSoundFile(f);
      });
      if (match) {
        sounds[event] = match;
      }
    }
  } catch {
    // Directory not readable
  }
  return sounds;
}

export async function getAllSoundPacks(): Promise<SoundPackInfo[]> {
  const dir = getSoundPacksDir();
  if (!await pathExists(dir)) return [];

  const packs: SoundPackInfo[] = [];
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const packDir = path.join(dir, entry.name);
      const manifest = await readPackManifest(packDir);
      const sounds = await discoverSoundsInPack(packDir);

      // Only include directories that have at least one sound file
      if (Object.keys(sounds).length === 0) continue;

      packs.push({
        id: entry.name,
        name: manifest.name || entry.name,
        description: manifest.description,
        author: manifest.author,
        sounds,
        source: 'user',
      });
    }
  } catch {
    // Directory not readable
  }
  return packs;
}

export async function deleteSoundPack(packId: string, assertAuthorized?: () => void): Promise<boolean> {
  // Don't allow deleting plugin packs through this method
  if (packId.startsWith('plugin:')) return false;

  return withSoundPackWriter(getSoundPacksDir(), async () => {
    await new SoundPackImportStorage({ root: getSoundPacksDir() }).assertIdle();
    const packDir = path.join(getSoundPacksDir(), packId);
    if (!await pathExists(packDir)) return false;

    assertAuthorized?.();
    await fsp.rm(packDir, { recursive: true, force: true });

    // Remove this pack from any slot assignments
    const settings = getSettings();
    let changed = false;
    const slots = { ...settings.slotAssignments };
    for (const [event, assignment] of Object.entries(slots)) {
      if (assignment?.packId === packId) {
        delete slots[event as SoundEvent];
        changed = true;
      }
    }

    // Also clean up project overrides
    const overrides = settings.projectOverrides ? { ...settings.projectOverrides } : undefined;
    if (overrides) {
      for (const [pid, override] of Object.entries(overrides)) {
        if (override.slotAssignments) {
          const pSlots = { ...override.slotAssignments };
          for (const [event, assignment] of Object.entries(pSlots)) {
            if (assignment?.packId === packId) {
              delete pSlots[event as SoundEvent];
              changed = true;
            }
          }
          overrides[pid] = { ...override, slotAssignments: pSlots };
        }
      }
    }

    if (changed) {
      await saveSettings({ ...settings, slotAssignments: slots, projectOverrides: overrides });
    }

    return true;
  });
}
