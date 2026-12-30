import { serialQueue } from '../util/serial-queue';
import { createSettingsStore, peekStoredSettingsSync } from './settings-store';
import type { UpdateSettings } from '../../shared/types';

/**
 * The saved update settings, including the Preview opt-in. Kept apart from
 * auto-update-service so isPreviewEligible, which every experimental flag read
 * now goes through, doesn't pull the updater and its imports into that path.
 */
export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  autoUpdate: true,
  previewChannel: false,
  lastCheck: null,
  lastCheckError: null,
  dismissedVersion: null,
  lastSeenVersion: null,
};
const FILENAME = 'update-settings.json';
// A theme selection and a Preview change can stage independently. Neither can
// publish between the other's final check and committed cache update.
export const publishAppearanceSettings = serialQueue();
const settingsStore = createSettingsStore<UpdateSettings>(FILENAME, DEFAULT_UPDATE_SETTINGS, undefined, { publicationQueue: publishAppearanceSettings, displaySnapshot: true, rollBackFailedSaves: true, skipUnchangedUpdates: true, audit: { key: 'update', ignore: ['lastCheck', 'lastCheckError', 'dismissedVersion', 'lastSeenVersion'] } });

export const getSettings = settingsStore.get;
export const saveSettings = settingsStore.save;
/** Serialized read-modify-write over the persisted settings. */
export const updateSettings = settingsStore.update;

/** Eligibility reads never initialize the updater cache, recover, sweep or write. */
export function readPreviewChannelForEligibility(): boolean | undefined {
  // Keep the ordinary reader's readable-source compatibility; this peek never recovers.
  const primary = peekStoredSettingsSync(FILENAME);
  if (primary === 'unreadable' || typeof primary === 'object' && 'previewChannel' in primary && typeof primary.previewChannel !== 'boolean') return undefined;
  const cached = settingsStore.peekLoaded?.();
  if (cached) {
    // Retain the established runtime value, while unreadable evidence never authorizes opt-in.
    if (cached.primary === 'unreadable') return undefined;
    return typeof cached.value.previewChannel === 'boolean' ? cached.value.previewChannel : undefined;
  }
  // A missing cold primary (including backup-only) is no verified opt-in evidence.
  if (primary === 'missing') return undefined;
  return typeof primary.previewChannel === 'boolean' ? primary.previewChannel : DEFAULT_UPDATE_SETTINGS.previewChannel;
}
