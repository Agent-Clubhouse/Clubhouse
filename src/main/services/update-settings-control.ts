/** The human update-preference save and its existing updater effects, shared by local and paired Settings. */
import type { UpdateSettings } from '../../shared/types';
import type { SettingsCommitPrecondition } from './settings-store';
import * as updater from './auto-update-service';
import { settingsChanged } from '../telemetry/feature-events';

export async function saveUpdateSettings(settings: UpdateSettings, precondition?: SettingsCommitPrecondition): Promise<void> {
  if (precondition) await updater.saveSettings(settings, precondition);
  else await updater.saveSettings(settings);
  settingsChanged('update');
  if (settings.autoUpdate) await updater.startPeriodicChecks();
  else updater.stopPeriodicChecks();
}
