import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const data = vi.hoisted(() => ({ dir: '', nativeTheme: { shouldUseDarkColors: false }, postNotice: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => data.dir }, BrowserWindow: { getAllWindows: () => [] }, nativeTheme: data.nativeTheme }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./one-time-notices', () => ({ postNotice: data.postNotice }));

import { resetAllSettingsStoresForTests } from './settings-store';
import { bootThemeArgs, currentBootTheme, migrateStoredTheme } from './theme-migration';
import { parseBootThemeArg } from '../../shared/boot-theme';
import { BUILTIN_THEMES } from '../../renderer/themes';
import { bootThemeVars } from '../../renderer/themes/apply-theme';
import { changeSelection, getSettings, rememberThemeType, saveSettings, updateSettings } from './theme-service';
import { _reset, syncPluginThemes } from './plugin-theme-store';

const file = () => path.join(data.dir, 'theme-settings.json');
const write = (settings: object) => fs.writeFileSync(file(), JSON.stringify(settings));
const onDisk = () => JSON.parse(fs.readFileSync(file(), 'utf-8'));

beforeEach(() => {
  data.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-migration-'));
  vi.clearAllMocks();
  resetAllSettingsStoresForTests();
  _reset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTestTempDirSync(data.dir);
});

describe('saved pack themes (#2755)', () => {
  it('reads as the built-in, and startup writes it and says so once', async () => {
    write({ themeId: 'plugin:neon-themes:cyberpunk' });
    expect(getSettings().themeId).toBe('neon-cyberpunk');
    await migrateStoredTheme();
    expect(onDisk()).toEqual({ themeId: 'neon-cyberpunk' });
    expect(data.postNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      once: true, text: expect.stringContaining('Neon Cyberpunk'),
    }));
    resetAllSettingsStoresForTests();
    await migrateStoredTheme();
    expect(data.postNotice).toHaveBeenCalledOnce();
  });

  it.each(['nord', 'cyberpunk', 'plugin:acme:maple'])('leaves %s alone, silently', async (themeId) => {
    write({ themeId });
    await migrateStoredTheme();
    expect(onDisk()).toEqual({ themeId });
    expect(data.postNotice).not.toHaveBeenCalled();
  });

  it('keeps a choice saved while startup was still writing', async () => {
    write({ themeId: 'plugin:fall-themes:maple' });
    const migration = migrateStoredTheme();
    const newer = saveSettings({ themeId: 'dracula' });
    await Promise.all([migration, newer]);
    expect(onDisk()).toEqual({ themeId: 'dracula' });
    expect(data.postNotice).not.toHaveBeenCalled();
  });

  it('never writes an old id, however it is saved', async () => {
    await saveSettings({ themeId: 'plugin:fall-themes:maple' });
    expect(onDisk()).toEqual({ themeId: 'maple' });
    await updateSettings((current) => ({ ...current, themeId: 'plugin:winter-themes:frost' }));
    expect(onDisk()).toEqual({ themeId: 'frost' });
  });

  it('remembers light or dark for a plugin theme only, and never carries it to another theme', async () => {
    syncPluginThemes([{ id: 'plugin:acme:dawn', name: 'Dawn', type: 'light' }]);
    await saveSettings({ themeId: 'plugin:acme:dawn' });
    expect(onDisk()).toEqual({ themeId: 'plugin:acme:dawn', themeType: 'light' });
    syncPluginThemes([]);
    await updateSettings((current) => current);
    expect(onDisk().themeType).toBe('light');
    await updateSettings((current) => ({ ...current, themeId: 'plugin:acme:unknown' }));
    expect(onDisk()).toEqual({ themeId: 'plugin:acme:unknown' });
    await saveSettings({ themeId: 'nord' });
    expect(onDisk()).toEqual({ themeId: 'nord' });
  });
});

describe('first paint after a replacement (#2755)', () => {
  // The flag lasts for the run, so each case loads the module anew.
  const fresh = async () => { vi.resetModules(); return import('./theme-migration'); };

  it('sends nothing when the saved theme was not replaced', async () => {
    const migration = await fresh();
    write({ themeId: 'nord' });
    await migration.migrateStoredTheme();
    expect(migration.bootThemeArgs()).toEqual([]);
  });

  it('sends the built-in palette as soon as migration starts, then follows a later choice', async () => {
    write({ themeId: 'plugin:fall-themes:maple' });
    const running = migrateStoredTheme();
    expect(parseBootThemeArg(bootThemeArgs())).toEqual(bootThemeVars(BUILTIN_THEMES.maple, true));
    await running;
    await saveSettings({ themeId: 'nord' });
    expect(parseBootThemeArg(bootThemeArgs())).toEqual(bootThemeVars(BUILTIN_THEMES.nord, true));
    await saveSettings({ themeId: 'plugin:acme:dusk' });
    expect(bootThemeArgs()).toEqual([]);
  });
});

describe('light or dark for a plugin theme saved without it (#2755)', () => {
  const stamp = () => fs.statSync(file(), { bigint: true }).ino;

  it('is recorded when the plugin registers it, and not written again', async () => {
    write({ themeId: 'plugin:acme:dawn' });
    await rememberThemeType();
    expect(onDisk()).toEqual({ themeId: 'plugin:acme:dawn' });

    syncPluginThemes([{ id: 'plugin:acme:dawn', name: 'Dawn', type: 'light' }]);
    await rememberThemeType();
    expect(onDisk()).toEqual({ themeId: 'plugin:acme:dawn', themeType: 'light' });
    const written = stamp();
    await rememberThemeType();
    expect(stamp()).toBe(written);

    syncPluginThemes([]);
    await rememberThemeType();
    expect(onDisk().themeType).toBe('light');
  });

  it('never replaces a newer choice', async () => {
    write({ themeId: 'plugin:acme:dawn' });
    syncPluginThemes([{ id: 'plugin:acme:dawn', name: 'Dawn', type: 'light' }]);
    const remembering = rememberThemeType();
    const newer = saveSettings({ themeId: 'dracula' });
    await Promise.all([remembering, newer]);
    expect(onDisk()).toEqual({ themeId: 'dracula' });
  });
});


describe('paired selection', () => {
  it('restores the original plugin and its side after restart and intervening legacy writes', async () => {
    const plugin = { id: 'plugin:acme:dawn', name: 'Dawn', type: 'light' } as const;
    await saveSettings({ themeId: plugin.id });
    await changeSelection({ pairedThemes: true });
    await changeSelection({ pairId: 'frost' });
    syncPluginThemes([plugin]);
    await rememberThemeType();
    await saveSettings({ themeId: 'plugin:fall-themes:maple' });
    expect(getSettings()).toMatchObject({ themeId: 'maple', paired: { pairId: 'maple', appearance: 'light' } });
    _reset();
    resetAllSettingsStoresForTests();
    await changeSelection({ pairedThemes: false });
    expect(getSettings()).toEqual({ themeId: plugin.id, themeType: 'light' });
    expect(currentBootTheme().vars).toEqual(bootThemeVars(BUILTIN_THEMES['catppuccin-latte'], true));
  });

  it('keeps a future pair’s concrete palette and restore selection', async () => {
    write({ themeId: 'polar-night', paired: { pairId: 'future-pair', appearance: 'dark', restore: { themeId: 'maple' } } });
    expect(getSettings()).toEqual({ themeId: 'polar-night', paired: { appearance: 'dark', side: 'dark' } });
    expect(currentBootTheme().vars).toEqual(bootThemeVars(BUILTIN_THEMES['polar-night'], true));
    await changeSelection({ appearance: 'light' });
    expect(getSettings().themeId).toBe('polar-night');
    await changeSelection({ pairedThemes: false });
    expect(getSettings()).toEqual({ themeId: 'maple' });
  });

  it('uses a valid saved plugin side and treats malformed values as unknown', () => {
    write({ themeId: 'plugin:acme:palette', themeType: 'light' });
    expect(currentBootTheme().vars).toEqual(bootThemeVars(BUILTIN_THEMES['catppuccin-latte'], true));
    write({ themeId: 'plugin:acme:palette', themeType: { unknown: 'light' } });
    resetAllSettingsStoresForTests();
    expect(getSettings()).toEqual({ themeId: 'plugin:acme:palette' });
    expect(currentBootTheme().vars).toEqual(bootThemeVars(BUILTIN_THEMES['catppuccin-mocha'], true));
  });

  it('uses an editable single theme in ineligible stable builds and resumes the saved pair on Preview', async () => {
    await saveSettings({ themeId: 'frost' });
    await changeSelection({ pairedThemes: true });
    await changeSelection({ pairId: 'horizon' });
    await changeSelection({ appearance: 'dark' });
    expect(getSettings().themeId).toBe('moonrise');

    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    resetAllSettingsStoresForTests();
    expect(getSettings()).toEqual({ themeId: 'frost' });
    await expect(changeSelection({ pairedThemes: true })).rejects.toThrow('Preview');
    await expect(changeSelection({ pairId: 'graphite' })).rejects.toThrow('disabled');
    await saveSettings({ themeId: 'dracula' });
    expect(getSettings()).toEqual({ themeId: 'dracula' });
    expect(onDisk().paired).toMatchObject({ pairId: 'horizon', restore: { themeId: 'dracula' } });

    fs.writeFileSync(path.join(data.dir, 'update-settings.json'), JSON.stringify({ previewChannel: true }));
    resetAllSettingsStoresForTests();
    expect(getSettings()).toMatchObject({ themeId: 'moonrise', paired: { pairId: 'horizon', side: 'dark' } });
    await changeSelection({ pairedThemes: false });
    expect(getSettings()).toEqual({ themeId: 'dracula' });
  });

  it('serializes writes and keeps distinct Seattle stand-ins through restart and OS changes', async () => {
    await saveSettings({ themeId: 'daffodil' });
    await changeSelection({ pairedThemes: true });
    expect(getSettings()).toMatchObject({ themeId: 'daffodil', paired: { pairId: 'daffodil', side: 'light' } });
    await Promise.all([changeSelection({ pairId: 'golden-hour' }), changeSelection({ appearance: 'system' })]);
    data.nativeTheme.shouldUseDarkColors = true;
    expect(getSettings()).toMatchObject({ themeId: 'seattle', paired: { pairId: 'golden-hour', appearance: 'system', side: 'dark' } });
    resetAllSettingsStoresForTests();
    expect(currentBootTheme().vars).toEqual(bootThemeVars(BUILTIN_THEMES.seattle, true));
    data.nativeTheme.shouldUseDarkColors = false;
    expect(currentBootTheme().vars).toEqual(bootThemeVars(BUILTIN_THEMES['golden-hour'], true));
    await changeSelection({ pairedThemes: false });
    expect(getSettings()).toEqual({ themeId: 'daffodil' });
  });
});
