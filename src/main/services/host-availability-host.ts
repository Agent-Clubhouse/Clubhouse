import { app, powerSaveBlocker } from 'electron';
import { HostAvailabilityService } from './host-availability';
import { parseHostAvailabilityChange } from '../../shared/host-availability';
import { appendSettingsAudit, currentSettingsOrigin } from './settings-audit';

/** Constructing the owner never touches power or login registration. */
export const hostAvailability = new HostAvailabilityService({
  platform: process.platform,
  power: powerSaveBlocker,
  login: { read: () => app.getLoginItemSettings(), set: value => app.setLoginItemSettings(value) },
});

export async function changeHostAvailability(raw: unknown, assertCurrent: () => void) {
  const change = parseHostAvailabilityChange(raw);
  const result = await hostAvailability.change(raw, assertCurrent);
  if (change && result.outcome !== 'unchanged') await appendSettingsAudit({
    ...currentSettingsOrigin(), scope: 'app', key: `availability.${change.key}`, changed: true,
    outcome: result.outcome === 'applied' ? 'ok' : 'error', ...(result.reason && { code: result.reason }),
  });
  return result;
}
