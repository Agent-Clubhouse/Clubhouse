import * as os from 'os';
import { getSettings } from '../../annex-settings';

/** Name the physical destination even when the tool caller is on another computer. */
export function hostWindowLocation(): string {
  const settings = getSettings();
  return settings.alias || settings.deviceName || os.hostname();
}
