import type { BuiltinTheme, BuiltinThemeId, ThemeId, ThemeDefinition } from '../../shared/types';
import { catppuccinMocha } from './catppuccin-mocha';
import { catppuccinLatte } from './catppuccin-latte';
import { solarizedDark } from './solarized-dark';
import { terminalTheme } from './terminal';
import { nord } from './nord';
import { dracula } from './dracula';
import { tokyoNight } from './tokyo-night';
import { gruvboxDark } from './gruvbox-dark';
import { cyberpunk } from './cyberpunk';
import { completeThemePalette } from '../../shared/theme-colors';
import { aurora, canyon, daybreak, mist } from './gradient-themes';
import { FALL_THEMES } from './packs/fall';
import { WINTER_THEMES } from './packs/winter';
import { SPRING_THEMES } from './packs/spring';
import { SUMMER_THEMES } from './packs/summer';
import { OCEAN_THEMES } from './packs/ocean';
import { TECH_MODERN_THEMES } from './packs/tech-modern';
import { NEON_THEMES } from './packs/neon';

/** The themes from the seven Workshop packs (#2753), in collection order. */
export const PACK_THEMES: readonly BuiltinTheme[] = [
  ...FALL_THEMES, ...WINTER_THEMES, ...SPRING_THEMES, ...SUMMER_THEMES,
  ...OCEAN_THEMES, ...TECH_MODERN_THEMES, ...NEON_THEMES,
];

type OriginalThemeId = 'catppuccin-mocha' | 'catppuccin-latte' | 'solarized-dark' | 'terminal' | 'nord' | 'dracula' | 'tokyo-night' | 'gruvbox-dark' | 'cyberpunk';
type GradientThemeId = 'aurora' | 'canyon' | 'daybreak' | 'mist';

/** Built-in themes — static, never mutated. */
export const BUILTIN_THEMES: Record<BuiltinThemeId, BuiltinTheme> = {
  'catppuccin-mocha': catppuccinMocha,
  'catppuccin-latte': catppuccinLatte,
  'solarized-dark': solarizedDark,
  'terminal': terminalTheme,
  'nord': nord,
  'dracula': dracula,
  'tokyo-night': tokyoNight,
  'gruvbox-dark': gruvboxDark,
  'cyberpunk': cyberpunk,
  // After the originals, so the picker shows them next (#2916).
  'aurora': aurora,
  'canyon': canyon,
  'daybreak': daybreak,
  'mist': mist,
  ...(Object.fromEntries(PACK_THEMES.map((t) => [t.id, t])) as Record<Exclude<BuiltinThemeId, OriginalThemeId | GradientThemeId>, BuiltinTheme>),
};

/** Dynamic theme registry — includes builtins plus plugin-contributed themes. */
const themeRegistry = new Map<ThemeId, ThemeDefinition>(
  Object.entries(BUILTIN_THEMES) as [ThemeId, ThemeDefinition][],
);

/** Callbacks notified when the registry changes. */
const registryListeners = new Set<() => void>();

/** Subscribe to registry changes (theme added/removed). */
export function onRegistryChange(callback: () => void): { dispose: () => void } {
  registryListeners.add(callback);
  return { dispose: () => registryListeners.delete(callback) };
}

function notifyListeners(): void {
  for (const listener of registryListeners) {
    listener();
  }
}

/** A synced pop-out can receive a legacy definition without going through registration. */
export function withCompletePalette(theme: ThemeDefinition): ThemeDefinition {
  const { colors, hljs, terminal } = completeThemePalette(theme);
  const unchanged = colors === theme.colors && hljs === theme.hljs && terminal === theme.terminal;
  return unchanged ? theme : { ...theme, colors, hljs, terminal };
}

/** Apply and sync a full palette even for partial plugin themes (#2472). */
export function registerTheme(theme: ThemeDefinition): void {
  themeRegistry.set(theme.id, withCompletePalette(theme));
  notifyListeners();
}

/** Unregister a plugin-contributed theme. */
export function unregisterTheme(themeId: ThemeId): void {
  // Never remove builtin themes
  if (themeId in BUILTIN_THEMES) return;
  themeRegistry.delete(themeId);
  notifyListeners();
}

/** Get a theme by ID from the registry. */
export function getTheme(id: ThemeId): ThemeDefinition | undefined {
  return themeRegistry.get(id);
}

/** Get all registered theme IDs (builtins + plugins). */
export function getAllThemeIds(): ThemeId[] {
  return Array.from(themeRegistry.keys());
}

/** Get all registered themes as a record. */
export function getAllThemes(): Record<ThemeId, ThemeDefinition> {
  return Object.fromEntries(themeRegistry) as Record<ThemeId, ThemeDefinition>;
}

/** @deprecated Use getAllThemes() or getTheme() for dynamic registry. */
export const THEMES = BUILTIN_THEMES as Record<ThemeId, ThemeDefinition>;
