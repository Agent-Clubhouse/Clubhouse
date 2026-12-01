import { expect, it, vi } from 'vitest';
const os = vi.hoisted(() => ({ active: false, login: vi.fn(() => ({ openAtLogin: false, status: 'not-registered' })), set: vi.fn(), start: vi.fn(() => { os.active = true; return 1; }) }));
vi.mock('electron', () => ({ app: { getLoginItemSettings: os.login, setLoginItemSettings: os.set },
  powerSaveBlocker: { start: os.start, stop: vi.fn(() => { os.active = false; return true; }), isStarted: () => os.active } }));
vi.mock('../telemetry/facade', () => ({ tel: {} }));
import * as audit from './settings-audit';
import { hostAvailability, changeHostAvailability } from './host-availability-host';
it('does no OS read/change at import and audits the committed human surface without native data', async () => {
  expect(os.start).not.toHaveBeenCalled(); expect(os.login).not.toHaveBeenCalled(); expect(os.set).not.toHaveBeenCalled();
  const recorded = vi.spyOn(audit, 'appendSettingsAudit').mockResolvedValue(undefined);
  try {
    const patch = { version: 1, expectedRevision: hostAvailability.read().revision, key: 'keepAwake', value: true };
    await audit.withSettingsSurface('annex_desktop', 'paired-human', () => changeHostAvailability(patch, () => {}));
    expect(os.start).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension');
    expect(recorded).toHaveBeenCalledExactlyOnceWith({ surface: 'annex_desktop', actorId: 'paired-human', scope: 'app', key: 'availability.keepAwake', changed: true, outcome: 'ok' });
  } finally { recorded.mockRestore(); }
});
