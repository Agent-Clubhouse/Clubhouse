import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const data = vi.hoisted(() => ({ dir: '', postNotice: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => data.dir }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./one-time-notices', () => ({ postNotice: data.postNotice }));

import { resetAllSettingsStoresForTests } from './settings-store';
import { bootThemeArgs, migrateStoredTheme } from './theme-migration';
import { parseBootThemeArg } from '../../shared/boot-theme';
import { BUILTIN_THEMES } from '../../renderer/themes';
import { bootThemeVars } from '../../renderer/themes/apply-theme';
import { getSettings, rememberThemeType, saveSettings, updateSettings } from './theme-service';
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
afterEach(() => removeTestTempDirSync(data.dir));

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
