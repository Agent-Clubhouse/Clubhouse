import { BUILTIN_THEME_IDS, ThemeId } from '../../shared/types';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import { getPluginThemes } from './plugin-theme-store';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';

export interface ThemeSettings {
  themeId: ThemeId;
  /** Kept for plugin themes only, so a missing one falls back to the same light or dark. */
  themeType?: 'dark' | 'light';
}

const store = createSettingsStore<ThemeSettings>('theme-settings.json', {
  themeId: 'catppuccin-mocha',
}, (raw) => {
  const settings = raw as unknown as ThemeSettings;
  return typeof settings.themeId === 'string' ? { ...settings, themeId: resolveThemeReplacement(settings.themeId) } : settings;
}, { audit: { key: 'theme', keys: ['themeId'], ignore: ['themeType'] } });

/** Every save goes through this: replaced ids are never written, and `themeType` is never stale. */
function normalize(next: ThemeSettings, current: ThemeSettings): ThemeSettings {
  const { themeType: _previous, ...rest } = next;
  const themeId = resolveThemeReplacement(next.themeId);
  if ((BUILTIN_THEME_IDS as readonly string[]).includes(themeId)) return { ...rest, themeId };
  const themeType = getPluginThemes().find((theme) => theme.id === themeId)?.type
    ?? (current.themeId === themeId ? current.themeType : undefined);
  return { ...rest, themeId, ...(themeType ? { themeType } : {}) };
}

export const getSettings = store.get;
export const saveSettings = (settings: ThemeSettings, precondition?: SettingsCommitPrecondition): Promise<void> =>
  store.save(normalize(settings, store.get()), precondition);
export const updateSettings = (fn: (current: ThemeSettings) => ThemeSettings, precondition?: SettingsCommitPrecondition): Promise<ThemeSettings> =>
  store.update((current) => normalize(fn(current), current), precondition);
