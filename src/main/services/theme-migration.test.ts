import { holdSettingsPublication } from '../../../test/hold-settings-publication';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const data = vi.hoisted(() => ({ dir: '', nativeTheme: { shouldUseDarkColors: false }, postNotice: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => data.dir }, BrowserWindow: { getAllWindows: () => [] }, nativeTheme: data.nativeTheme }));
vi.mock('./auto-update-service', async () => ({
  ...await import('./update-settings'),
  startPeriodicChecks: vi.fn(),
  stopPeriodicChecks: vi.fn(),
}));
vi.mock('./annex-app-events', () => ({ broadcastThemeChanged: vi.fn() }));
vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./one-time-notices', () => ({ postNotice: data.postNotice, notices: { isKnown: () => false } }));

import { resetAllSettingsStoresForTests } from './settings-store';
import { bootThemeArgs, currentBootTheme, migrateStoredTheme, resolveStartupTheme, waitForBootThemePack } from './theme-migration';
import { parseBootThemeArg } from '../../shared/boot-theme';
import { BUILTIN_THEMES } from '../../renderer/themes';
import { bootThemeVars } from '../../renderer/themes/apply-theme';
import { changeSelection, getSettings, rememberThemeType, saveSettings, ThemePairsDisabledError, updateSettings } from './theme-service';
import { _reset, syncPluginThemes } from './plugin-theme-store';
import { clear, initializeTrustedManifests, refreshManifest } from './plugin-manifest-registry';
import { _reset as resetActive, syncActiveTheme } from './active-theme-store';
import { saveSettings as saveUpdateSettings, getSettings as getUpdateSettings } from './update-settings';
import { saveUpdatePreferences } from './update-settings-control';
import { getThemePair, themeSidePalette, type ThemeSelectionChange } from '../../shared/theme-pairs';
import { _resetSettingsAuditForTesting, enableSettingsAudit, withSettingsSurface } from './settings-audit';
import { captureAuditEvents } from '../telemetry/__test-utils__/audit-capture';

const file = () => path.join(data.dir, 'theme-settings.json');
const write = (settings: object) => fs.writeFileSync(file(), JSON.stringify(settings));
const onDisk = () => JSON.parse(fs.readFileSync(file(), 'utf-8'));

beforeEach(() => {
  data.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-migration-'));
  vi.clearAllMocks();
  resetAllSettingsStoresForTests();
  _reset();
  clear();
  resetActive();
});
afterEach(() => {
  vi.restoreAllMocks();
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


describe('paused pair settings audit', () => {
  const paired = { pairId: 'horizon', appearance: 'system', restore: { themeId: 'frost', details: { private: 'example' } } };
  let capture: ReturnType<typeof captureAuditEvents>;

  beforeEach(() => {
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    write({ themeId: 'moonrise', paired });
    capture = captureAuditEvents();
    enableSettingsAudit();
  });

  afterEach(() => {
    _resetSettingsAuditForTesting();
    capture.stop();
  });

  it('audits each committed visible choice once with its caller, preserving the dormant pair', async () => {
    await withSettingsSurface('ui', undefined, () => changeSelection({ themeId: 'dracula' }));
    await withSettingsSurface('annex_desktop', 'paired-computer', () => updateSettings(() => ({ themeId: 'nord' })));
    await withSettingsSurface('mcp', 'agent', () => saveSettings({ themeId: 'maple' }));
    expect(capture.settings()).toEqual([
      { key: 'theme.themeId', scope: 'app', outcome: 'ok', surface: 'ui', before: 'frost', after: 'dracula' },
      { key: 'theme.themeId', scope: 'app', outcome: 'ok', surface: 'annex_desktop', actorId: 'paired-computer', before: 'dracula', after: 'nord' },
      { key: 'theme.themeId', scope: 'app', outcome: 'ok', surface: 'mcp', actorId: 'agent', before: 'nord', after: 'maple' },
    ]);
    const committed = onDisk();
    expect(committed).toEqual({ themeId: 'moonrise', paired: { ...paired, restore: { themeId: 'maple' } } });
    fs.writeFileSync(path.join(data.dir, 'update-settings.json'), JSON.stringify({ previewChannel: true }));
    expect(getSettings()).toMatchObject({ paired: { pairId: 'horizon', appearance: 'system' } });
    expect(onDisk()).toEqual(committed);
    expect(capture.settings()).toHaveLength(3);
  });

  it('records plugin restore choices as changed without any private values', async () => {
    write({ themeId: 'moonrise', paired: { ...paired, restore: { ...paired.restore, themeId: 'plugin:example:private' } } });
    await saveSettings({ themeId: 'plugin:other:private' });
    await changeSelection({ pairedThemes: false });
    expect(capture.settings()).toEqual([
      { key: 'theme.themeId', scope: 'app', outcome: 'ok', surface: 'system', changed: true },
    ]);
  });

  it('records nothing for unchanged, refused or failed writes', async () => {
    await saveSettings({ themeId: 'frost' });
    await expect(changeSelection({ pairId: 'graphite' })).rejects.toThrow(ThemePairsDisabledError);
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('write failed'));
    await expect(saveSettings({ themeId: 'nord' })).rejects.toThrow('write failed');
    expect(getSettings().themeId).toBe('frost');
    expect(capture.settings()).toEqual([]);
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

  it('preserves the dormant one-sided plugin and its type while editing the paused selection', async () => {
    const active = { themeId: 'plugin:acme:dawn', themeType: 'light' };
    const restore = { themeId: 'plugin:acme:dusk', themeType: 'dark' };
    syncPluginThemes([{ id: restore.themeId, name: 'Dusk', type: 'dark' }]);
    write({ ...active, paired: { appearance: 'system', restore: { themeId: 'nord' } } });

    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    await saveSettings({ themeId: restore.themeId });
    expect(getSettings()).toEqual(restore);
    expect(onDisk()).toEqual({ ...active, paired: { restore, appearance: 'system' } });

    await saveUpdatePreferences({ previewChannel: true });
    expect(getSettings()).toEqual({ ...active, paired: { appearance: 'system', side: 'light' } });
    await changeSelection({ pairedThemes: false });
    expect(onDisk()).toEqual(restore);
  });

  it('serializes writes and keeps the authored palette with its Seattle fallback ID through restart and OS changes', async () => {
    await saveSettings({ themeId: 'daffodil' });
    await changeSelection({ pairedThemes: true });
    expect(getSettings()).toMatchObject({ themeId: 'daffodil', paired: { pairId: 'daffodil', side: 'light' } });
    await Promise.all([changeSelection({ pairId: 'golden-hour' }), changeSelection({ appearance: 'system' })]);
    data.nativeTheme.shouldUseDarkColors = true;
    expect(getSettings()).toMatchObject({ themeId: 'seattle', paired: { pairId: 'golden-hour', appearance: 'system', side: 'dark' } });
    resetAllSettingsStoresForTests();
    const authored = themeSidePalette(getThemePair('golden-hour')!.dark, BUILTIN_THEMES.seattle);
    expect(resolveStartupTheme(getSettings())).toBe(authored);
    expect(currentBootTheme().vars).toEqual(bootThemeVars(authored, true));
    expect(currentBootTheme().vars['--ctp-base']).toBe('23 32 57');
    expect(parseBootThemeArg(bootThemeArgs())).toEqual(currentBootTheme().vars);
    const daffodil = themeSidePalette(getThemePair('daffodil')!.dark, BUILTIN_THEMES.seattle);
    expect(daffodil).not.toBe(BUILTIN_THEMES.seattle);
    expect(daffodil.colors.base).not.toBe(authored.colors.base);
    expect(resolveStartupTheme({ themeId: 'seattle', paired: { pairId: 'daffodil', side: 'dark', appearance: 'dark' } })).toBe(daffodil);
    expect(resolveStartupTheme({ themeId: 'seattle', paired: { pairId: 'seattle', side: 'dark', appearance: 'dark' } })).toBe(BUILTIN_THEMES.seattle);
    data.nativeTheme.shouldUseDarkColors = false;
    expect(currentBootTheme().vars).toEqual(bootThemeVars(BUILTIN_THEMES['golden-hour'], true));
    await changeSelection({ pairedThemes: false });
    expect(getSettings()).toEqual({ themeId: 'daffodil' });
  });
});

describe('cold theme-pack palette', () => {
  const themeId = 'plugin:acme:dawn';
  const stock = BUILTIN_THEMES['catppuccin-latte'];
  const fallback = () => bootThemeVars(stock, true);

  function install() {
    const kv = path.join(data.dir, '.clubhouse', 'plugin-data', '_system', 'kv');
    const plugins = path.join(data.dir, '.clubhouse', 'plugins');
    const owner = path.join(plugins, 'first-folder');
    const declare = (base = '#aabbcc') => ({
      id: 'acme', name: 'Acme', version: '1.0.0', scope: 'app', kind: 'pack', engine: { api: 0.7 }, permissions: [],
      contributes: { themes: [{ id: 'dawn', name: 'Dawn', type: 'light', colors: { ...stock.colors, base }, terminal: stock.terminal, hljs: stock.hljs,
        fonts: { ui: 'Test Sans' }, gradients: { accent: 'url(https://invalid.example/)', background: 'linear-gradient(#fff, #eee)' } }] },
    });
    const manifest = path.join(owner, 'manifest.json');
    const key = (name: string, value: unknown) => fs.writeFileSync(path.join(kv, name + '.json'), JSON.stringify(value));
    fs.mkdirSync(kv, { recursive: true });
    fs.mkdirSync(owner, { recursive: true });
    key('external-plugins-enabled', true);
    key('app-enabled', ['acme']);
    fs.writeFileSync(manifest, JSON.stringify(declare()));
    write({ themeId, themeType: 'light' });
    return { declare, manifest, key, plugins };
  }

  it('uses the unchanged installed pack before renderer registration and honors extras off', async () => {
    install();
    const discovery = initializeTrustedManifests();
    expect(currentBootTheme().vars).toEqual(fallback());
    await waitForBootThemePack(discovery);
    expect(currentBootTheme().vars).toMatchObject({
      '--ctp-base': '170 187 204',
      '--theme-font-ui': 'Test Sans',
      '--theme-gradient-bg': 'linear-gradient(#fff, #eee)',
    });
    expect(currentBootTheme().vars).not.toHaveProperty('--theme-gradient-accent');
    expect(currentBootTheme().vars).not.toHaveProperty('themeMono');
    fs.writeFileSync(path.join(data.dir, 'experimental-settings.json'), '{"themeGradients":false}');
    resetAllSettingsStoresForTests();
    const palette = currentBootTheme().vars;
    expect(palette['--ctp-base']).toBe('170 187 204');
    expect(palette).not.toHaveProperty('--theme-gradient-bg');
    expect(palette).not.toHaveProperty('--theme-font-ui');
  });

  it('keeps a provisional admitted pack and does not resurrect it after the renderer unloads it', async () => {
    install();
    await initializeTrustedManifests();
    syncActiveTheme({ ...stock, id: themeId, provisional: true });
    expect(currentBootTheme().vars['--ctp-base']).toBe('170 187 204');
    syncActiveTheme({ ...stock, id: themeId });
    expect(currentBootTheme().vars).toEqual(fallback());
  });

  it('revalidates a provisional same-ID palette when its owner is disabled, changed or removed', async () => {
    const { declare, manifest, key, plugins } = install();
    await initializeTrustedManifests();
    syncActiveTheme({ ...stock, id: themeId, provisional: true, definition: { ...stock, id: themeId, type: 'dark' } });
    key('app-enabled', []);
    expect(currentBootTheme().vars).toEqual(fallback());
    key('app-enabled', ['acme']);
    key('external-plugins-enabled', false);
    expect(currentBootTheme().vars).toEqual(fallback());
    key('external-plugins-enabled', true);
    vi.stubEnv('CLUBHOUSE_SAFE_MODE', '1');
    expect(currentBootTheme().vars).toEqual(fallback());
    vi.unstubAllEnvs();
    fs.writeFileSync(manifest, JSON.stringify(declare('#112233')));
    expect(currentBootTheme().vars).toEqual(fallback());
    fs.rmSync(manifest);
    const duplicate = path.join(plugins, 'second-folder');
    fs.mkdirSync(duplicate);
    fs.writeFileSync(path.join(duplicate, 'manifest.json'), JSON.stringify(declare('#112233')));
    expect(currentBootTheme().vars).toEqual(fallback());
    await refreshManifest('acme');
    expect(currentBootTheme().vars['--ctp-base']).toBe('17 34 51');
  });

  it('requires a supported manifest and recorded approval for elevated pack permissions', async () => {
    const { declare, manifest, key } = install();
    fs.writeFileSync(manifest, JSON.stringify({ ...declare(), permissions: ['files', 'files.external'],
      externalRoots: [{ settingKey: 'paletteDirectory', root: 'palettes' }],
    }));
    await initializeTrustedManifests();
    expect(currentBootTheme().vars).toEqual(fallback());
    key('accepted-plugin-permissions', { plugins: { acme: { accepted: ['files', 'files.external'] } } });
    expect(currentBootTheme().vars['--ctp-base']).toBe('170 187 204');
    fs.writeFileSync(manifest, JSON.stringify({ ...declare(), engine: { api: 0.6 } }));
    await initializeTrustedManifests();
    expect(currentBootTheme().vars).toEqual(fallback());
  });

  it('falls back for a mismatched declaration and accepts an exact registered custom theme', async () => {
    install();
    await initializeTrustedManifests();
    await saveSettings({ themeId: 'plugin:acme:unknown' });
    const dark = BUILTIN_THEMES['catppuccin-mocha'];
    expect(currentBootTheme().vars).toEqual(bootThemeVars(dark, true));
    await saveSettings({ themeId: 'arbitrary' });
    syncActiveTheme({ ...stock, id: 'arbitrary', definition: { ...stock, id: 'arbitrary' } });
    expect(currentBootTheme().vars).toEqual(fallback());
  });

  it.each(['linked', 'project'])('uses the registered %s pack for launch and reload without cold admission', (owner) => {
    const id = `plugin:${owner}:dawn`;
    write({ themeId: id, themeType: 'light' });
    expect(currentBootTheme().vars).toEqual(fallback());

    const definition = {
      ...stock, id,
      colors: { ...stock.colors, base: '#123456', mantle: '#234567', text: ' '.repeat(1024) + '#abcdef' },
      hljs: { ...stock.hljs, string: 'url(invalid)' },
      fonts: { ui: 'Test Sans', mono: 'var(--invalid)' },
      fontOverride: '123; invalid',
      gradients: { background: 'linear-gradient(#fff, #eee)', surface: 'url(invalid)', accent: 'linear-gradient(#fff, #eee)'.repeat(400) },
    };
    syncActiveTheme({ ...stock, id, definition });
    expect(resolveStartupTheme(getSettings()).colors).toMatchObject({ base: '#123456', mantle: '#234567' });
    const opening = currentBootTheme();
    expect(opening).toMatchObject({
      themeId: id,
      vars: { '--ctp-base': '18 52 86', '--ctp-mantle': '35 69 103', '--theme-font-ui': 'Test Sans', '--theme-gradient-bg': 'linear-gradient(#fff, #eee)' },
    });
    expect(opening.vars['--ctp-text']).toBe(fallback()['--ctp-text']);
    expect(opening.vars['--hljs-string']).toMatch(/^#[0-9a-f]{6}$/i);
    for (const extra of ['--theme-font-mono', '--theme-gradient-surface', '--theme-gradient-accent', 'themeMono']) {
      expect(opening.vars).not.toHaveProperty(extra);
    }

    fs.writeFileSync(path.join(data.dir, 'experimental-settings.json'), '{"themeGradients":false}');
    resetAllSettingsStoresForTests();
    const reload = currentBootTheme();
    expect(reload.vars['--ctp-base']).toBe(opening.vars['--ctp-base']);
    expect(reload.vars).not.toHaveProperty('--theme-gradient-bg');
    expect(reload.vars).not.toHaveProperty('--theme-font-ui');

    syncActiveTheme({ ...stock, id });
    expect(currentBootTheme().vars).toEqual(bootThemeVars(stock, false));
  });

  it('prefers the exact registered palette over an admitted manifest and checks both synced IDs', async () => {
    install();
    await initializeTrustedManifests();
    const definition = { ...stock, id: themeId, colors: { ...stock.colors, base: '#112233' } };
    syncActiveTheme({ ...stock, id: themeId, definition });
    expect(currentBootTheme().vars['--ctp-base']).toBe('17 34 51');
    syncActiveTheme({ ...stock, id: themeId, definition: { ...definition, id: 'plugin:acme:old' } });
    expect(currentBootTheme().vars['--ctp-base']).toBe('170 187 204');
    syncActiveTheme({ ...stock, id: 'plugin:acme:old', definition });
    expect(currentBootTheme().vars['--ctp-base']).toBe('170 187 204');
    syncActiveTheme({ ...stock, id: themeId });
    expect(currentBootTheme().vars).toEqual(fallback());
  });

  it('keeps the selected built-in ahead of a same-ID snapshot', () => {
    write({ themeId: stock.id });
    const moonrise = BUILTIN_THEMES.moonrise;
    syncActiveTheme({ ...moonrise, id: stock.id, definition: { ...moonrise, id: stock.id } });
    expect(currentBootTheme().vars).toEqual(fallback());
  });

  it.each(['single', 'paired'])('waits at most 150 ms for the effective %s plugin selection', async (mode) => {
    vi.useFakeTimers();
    try {
      const pending = new Promise<void>(() => {});
      await waitForBootThemePack(pending);
      write(mode === 'paired'
        ? { themeId, paired: { restore: { themeId: 'nord' }, appearance: 'dark' } }
        : { themeId });
      resetAllSettingsStoresForTests();
      const waiting = waitForBootThemePack(pending);
      let settled = false;
      void waiting.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(149);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Preview flips during a staged theme write', () => {
  const paired = { themeId: 'moonrise', paired: { restore: { themeId: 'dracula' }, appearance: 'dark', pairId: 'horizon' } };
  const cases: [string, boolean, boolean, ThemeSelectionChange][] = [
    ['local concrete', true, true, { themeId: 'nord' }],
    ['conditional concrete', false, true, { themeId: 'nord' }],
    ['appearance', true, true, { appearance: 'light' }],
    ['pair', true, true, { pairId: 'graphite' }],
    ['opt-in', true, false, { pairedThemes: true }],
    ['opt-out', false, true, { pairedThemes: false }],
  ];
  it.each(cases)('refuses %s with no hidden-slot write and recovers', async (name, preview, hasPair, change) => {
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    write(hasPair ? paired : { themeId: 'dracula' });
    const setPreview = (previewChannel: boolean) => saveUpdateSettings({ ...getUpdateSettings(), previewChannel });
    await setPreview(preview);
    const before = fs.readFileSync(file(), 'utf8');
    let reached!: () => void;
    let release!: () => void;
    const staged = new Promise<void>((resolve) => { reached = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); reached(); await resume; });
      return handle;
    });
    const fence = { prepare: vi.fn(async () => {}), check: vi.fn(), atomicCommitted: vi.fn() };
    const saving = 'themeId' in change
      ? saveSettings(change, name === 'conditional concrete' ? fence : undefined)
      : changeSelection(change);
    const refused = expect(saving).rejects.toThrow('Preview changed');
    await staged;
    try { await setPreview(!preview); } finally { release(); }
    await refused;
    expect(fence.atomicCommitted).not.toHaveBeenCalled();
    if (name === 'conditional concrete') {
      expect(fence.prepare).toHaveBeenCalled();
      expect(fence.check).toHaveBeenCalled();
    }
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    await saveSettings({ themeId: 'nord' });
    expect(getSettings().themeId).toBe('nord');
    if (hasPair && preview) expect(onDisk()).toMatchObject({ themeId: 'moonrise', paired: { restore: { themeId: 'nord' } } });
    if (hasPair && !preview) expect(onDisk()).toMatchObject({ themeId: 'nord', paired: { restore: { themeId: 'dracula' } } });
  });

  it.each(['theme', 'Preview'])('orders local theme and Preview publication with %s rename held', async (first) => {
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    write(paired);
    await saveUpdateSettings({ ...getUpdateSettings(), previewChannel: true });
    const select = () => changeSelection({ themeId: 'nord' });
    const disable = () => saveUpdatePreferences({ previewChannel: false });
    const [published, following] = first === 'theme'
      ? await holdSettingsPublication(data.dir, 'theme-settings.json', 'update-settings.json', select, disable)
      : await holdSettingsPublication(data.dir, 'update-settings.json', 'theme-settings.json', disable, select);
    expect(published.status).toBe('fulfilled');
    if (first === 'theme') {
      expect(following.status).toBe('fulfilled');
      expect(onDisk()).toMatchObject({ themeId: 'nord', paired: { restore: { themeId: 'dracula' } } });
    } else {
      expect(following).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('Preview changed') }) });
      expect(onDisk()).toEqual(paired);
    }
    expect(getSettings()).toEqual({ themeId: 'dracula' });
  });

  it('keeps unpaired concrete, no-op and legacy identity paths available outside Preview', async () => {
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    write({ themeId: 'plugin:fall-themes:maple' });
    const rename = vi.spyOn(fs.promises, 'rename');
    await changeSelection({ pairedThemes: false });
    expect(rename).not.toHaveBeenCalled();
    await updateSettings((current) => current);
    expect(onDisk()).toEqual({ themeId: 'maple' });
    await saveSettings({ themeId: 'nord' });
    expect(onDisk()).toEqual({ themeId: 'nord' });
  });
});
