/** Passive fixed-primary evidence. Never import the updater, initialize its settings store or check a feed. */
import * as path from 'path';
import { capturePassivePreferences, passiveField, passiveKey, passivePreference, readPassiveJsonFile, unlessBoolean, type PassiveJson } from './passive-json-file';
import { UPDATE_PREFERENCES_LIMITS, isUpdatePreferencesSnapshot, type UpdatePreferencesSnapshot, type UpdatePreferencesView } from '../../shared/remote-update-preferences';

const FILENAME = 'update-settings.json';
const preference = (file: PassiveJson, key: 'autoUpdate' | 'previewChannel', fallback: boolean) => passivePreference(passiveField<boolean>(file, key, unlessBoolean), fallback);
function capture(root: string) {
  const file = readPassiveJsonFile([root], path.join(root, FILENAME), UPDATE_PREFERENCES_LIMITS.primaryBytes);
  const view: UpdatePreferencesView = { version: 1, state: 'recorded', scope: 'preferences', updaterObserved: false,
    autoUpdate: preference(file, 'autoUpdate', true), previewChannel: preference(file, 'previewChannel', false) };
  if (!isUpdatePreferencesSnapshot(view)) throw new Error('invalid projection');
  return { key: passiveKey([root, file.key]), view };
}
/** The eventual host adapter must also bind its original human/window/pair receipt. */
export const captureUpdatePreferences = (): { current(): boolean; snapshot(): UpdatePreferencesSnapshot } => capturePassivePreferences(capture);
