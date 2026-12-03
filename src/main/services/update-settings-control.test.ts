import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('./auto-update-service', () => ({ saveSettings: vi.fn(), startPeriodicChecks: vi.fn(), stopPeriodicChecks: vi.fn() }));
vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn() }));
import * as updater from './auto-update-service';
import { settingsChanged } from '../telemetry/feature-events';
import { saveUpdateSettings } from './update-settings-control';
import { DEFAULT_UPDATE_SETTINGS } from './update-settings';
beforeEach(() => vi.clearAllMocks());
it.each([true, false])('preserves local save/event/periodic-check behavior for autoUpdate=%s', async autoUpdate => {
  const settings = { ...DEFAULT_UPDATE_SETTINGS, autoUpdate };
  await saveUpdateSettings(settings);
  expect(updater.saveSettings).toHaveBeenCalledWith(settings);
  expect(settingsChanged).toHaveBeenCalledWith('update');
  expect(updater.saveSettings).toHaveBeenCalledBefore(vi.mocked(settingsChanged));
  expect(autoUpdate ? updater.startPeriodicChecks : updater.stopPeriodicChecks).toHaveBeenCalledOnce();
  expect(autoUpdate ? updater.stopPeriodicChecks : updater.startPeriodicChecks).not.toHaveBeenCalled();
});
it('forwards the exact commit precondition and performs no runtime effects when persistence refuses', async () => {
  const condition = { prepare: vi.fn(), check: vi.fn() };
  vi.mocked(updater.saveSettings).mockRejectedValueOnce(new Error('revoked'));
  await expect(saveUpdateSettings(DEFAULT_UPDATE_SETTINGS, condition)).rejects.toThrow('revoked');
  expect(updater.saveSettings).toHaveBeenCalledWith(DEFAULT_UPDATE_SETTINGS, condition);
  expect(settingsChanged).not.toHaveBeenCalled();
  expect(updater.startPeriodicChecks).not.toHaveBeenCalled();
  expect(updater.stopPeriodicChecks).not.toHaveBeenCalled();
});
