import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import type { UpdateSettings } from '../../shared/types';
vi.mock('./auto-update-service', () => ({ saveSettings: vi.fn(), updateSettings: vi.fn(), startPeriodicChecks: vi.fn(), stopPeriodicChecks: vi.fn() }));
const themeEvents = vi.hoisted(() => ({
  eligible: false, windows: vi.fn(), annex: vi.fn(),
}));
vi.mock('./preview-eligible', () => ({ isPreviewEligible: () => themeEvents.eligible }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: themeEvents.windows }));
vi.mock('./annex-app-events', () => ({ broadcastThemeChanged: themeEvents.annex }));
vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn() }));
import * as updater from './auto-update-service';
import { settingsChanged } from '../telemetry/feature-events';
import { saveUpdatePreferences, saveUpdateSettings } from './update-settings-control';
import { DEFAULT_UPDATE_SETTINGS } from './update-settings';
beforeEach(() => { vi.clearAllMocks(); themeEvents.eligible = false; });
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
  expect(themeEvents.windows).not.toHaveBeenCalled();
  expect(themeEvents.annex).not.toHaveBeenCalled();
});
describe('saveUpdatePreferences (#4140)', () => {
  let saved: UpdateSettings;
  beforeEach(() => {
    saved = { ...DEFAULT_UPDATE_SETTINGS, dismissedVersion: '2.0.0', lastSeenVersion: '1.9.0', lastCheck: '2026-12-01T00:00:00.000Z', lastCheckError: 'offline' };
    vi.mocked(updater.updateSettings).mockImplementation(async (change) => { saved = change(saved); return saved; });
  });
  it('merges only window-owned fields, so a stale whole copy keeps the updater-owned values', async () => {
    await saveUpdatePreferences({ ...DEFAULT_UPDATE_SETTINGS, autoUpdate: false, lastSeenVersion: '1.9.0' });
    expect(saved).toEqual({ ...DEFAULT_UPDATE_SETTINGS, autoUpdate: false, dismissedVersion: '2.0.0', lastSeenVersion: '1.9.0', lastCheck: '2026-12-01T00:00:00.000Z', lastCheckError: 'offline' });
    expect(updater.saveSettings).not.toHaveBeenCalled();
    expect(settingsChanged).toHaveBeenCalledWith('update');
    expect(updater.stopPeriodicChecks).toHaveBeenCalledOnce();
  });
  it('saves a last seen version without touching periodic checks, and refuses a null or bad type', async () => {
    await saveUpdatePreferences({ lastSeenVersion: '2.0.0' });
    expect(saved.lastSeenVersion).toBe('2.0.0');
    expect(updater.startPeriodicChecks).not.toHaveBeenCalled();
    expect(updater.stopPeriodicChecks).not.toHaveBeenCalled();
    for (const bad of [null, '', ' ', ' 2.0.0', '2.0.0 ', 'not-a-version', '2.0', 'v2.0.0', 7]) {
      await expect(saveUpdatePreferences({ lastSeenVersion: bad }), String(bad)).rejects.toThrow('lastSeenVersion must be a version string');
    }
    await expect(saveUpdatePreferences({ autoUpdate: 'yes' })).rejects.toThrow('autoUpdate must be a boolean');
    expect(saved.lastSeenVersion).toBe('2.0.0');
    for (const good of ['0.43.0-beta.10', '1.0.0', '0.34.0rc']) {
      await saveUpdatePreferences({ lastSeenVersion: good });
      expect(saved.lastSeenVersion).toBe(good);
    }
  });

  it('starts or stops periodic checks only when autoUpdate actually changes', async () => {
    await saveUpdatePreferences({ autoUpdate: true });
    expect(updater.startPeriodicChecks).not.toHaveBeenCalled();
    expect(updater.stopPeriodicChecks).not.toHaveBeenCalled();
    await saveUpdatePreferences({ autoUpdate: false });
    expect(updater.stopPeriodicChecks).toHaveBeenCalledOnce();
    await saveUpdatePreferences({ autoUpdate: false });
    expect(updater.stopPeriodicChecks).toHaveBeenCalledOnce();
    await saveUpdatePreferences({ autoUpdate: true });
    expect(updater.startPeriodicChecks).toHaveBeenCalledOnce();
  });
  it('writes nothing for a payload with no window-owned field', async () => {
    await saveUpdatePreferences({ dismissedVersion: null, lastCheck: null });
    expect(updater.updateSettings).not.toHaveBeenCalled();
    expect(settingsChanged).not.toHaveBeenCalled();
    expect(saved.dismissedVersion).toBe('2.0.0');
  });
});


it.each(['local', 'paired'] as const)('refreshes windows and Annex only after a committed %s Preview transition in either direction', async (surface) => {
  let saved = DEFAULT_UPDATE_SETTINGS;
  const install = (next: UpdateSettings) => {
    saved = next;
    themeEvents.eligible = next.previewChannel;
  };
  vi.mocked(updater.updateSettings).mockImplementation(async (change) => {
    const next = change(saved);
    expect(themeEvents.annex.mock.calls.length).toBe(Number(saved.previewChannel));
    install(next);
    return next;
  });
  vi.mocked(updater.saveSettings).mockImplementation(async (next, condition) => {
    await condition?.prepare();
    condition?.check();
    expect(themeEvents.annex.mock.calls.length).toBe(Number(saved.previewChannel));
    install(next);
  });
  const save = (previewChannel: boolean) => surface === 'local'
    ? saveUpdatePreferences({ previewChannel })
    : saveUpdateSettings({ ...saved, previewChannel }, { prepare: async () => {}, check: () => {} });

  await save(true);
  expect(themeEvents.windows).toHaveBeenCalledExactlyOnceWith(IPC.APP.THEME_CHANGED);
  expect(themeEvents.annex).toHaveBeenCalledOnce();
  await save(false);
  expect(themeEvents.windows.mock.calls).toEqual([[IPC.APP.THEME_CHANGED], [IPC.APP.THEME_CHANGED]]);
  expect(themeEvents.annex).toHaveBeenCalledTimes(2);
});
