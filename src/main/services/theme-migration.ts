import { BUILTIN_THEMES } from '../../renderer/themes';
import { bootThemeVars } from '../../renderer/themes/apply-theme';
import { bootThemeArg, type BootThemePalette } from '../../shared/boot-theme';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import type { BuiltinThemeId } from '../../shared/types';
import { resolveThemeSide, themeSidePalette } from '../../shared/theme-pairs';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import * as experimentalSettings from './experimental-settings';
import { appLog } from './log-service';
import { postNotice } from './one-time-notices';
import { peekStoredSettingsSync } from './settings-store';
import { getActiveThemeDefinition } from './active-theme-store';
import { getSettings, getSettingsAfterPendingChanges, updateSettings } from './theme-service';

/** Set when this run found an old id saved: the window's cached palette may be for anything. */
let foundReplacedTheme = false;

/**
 * The first-paint palette for a new main window, when this run replaced the
 * saved theme. It is the current built-in selection, so a later choice wins.
 */
export function bootThemeArgs(): string[] {
  try {
    const { themeId, paired } = getSettings();
    if (!foundReplacedTheme && !paired) return [];
    const theme = BUILTIN_THEMES[themeId as BuiltinThemeId];
    if (!theme) return [];
    const reference = paired?.pairId ? resolveThemeSide(paired.pairId, paired.side) : undefined;
    const palette = reference ? themeSidePalette(reference, theme) : theme;
    return [bootThemeArg(bootThemeVars(palette, isGraduatedFlagOn(experimentalSettings.getSettings(), 'themeGradients')))];
  } catch {
    // telemetry-exempt: the window paints from its cache, and applies the theme once loaded.
    return [];
  }
}

/** Read on each document load, even when the window's launch arguments are stale. */
export function currentBootTheme(): BootThemePalette {
  const { themeId, themeType, paired } = getSettings();
  const builtin = Object.prototype.hasOwnProperty.call(BUILTIN_THEMES, themeId) ? BUILTIN_THEMES[themeId as BuiltinThemeId] : undefined;
  const reference = paired?.pairId ? resolveThemeSide(paired.pairId, paired.side) : undefined;
  const available = builtin && reference ? themeSidePalette(reference, builtin) : builtin ?? getActiveThemeDefinition(themeId);
  const fallback = BUILTIN_THEMES[themeType === 'light' ? 'catppuccin-latte' : 'catppuccin-mocha'];
  const gradients = isGraduatedFlagOn(experimentalSettings.getSettings(), 'themeGradients');
  return { themeId, gradients, allowCache: !available, vars: bootThemeVars(available ?? fallback, gradients) };
}

/**
 * Write a saved theme that has a replacement as the replacement, and say so
 * once. Reads already give the replacement (theme-service), so this only makes
 * the file agree. It rewrites whatever is current, never the value read here,
 * so a choice made meanwhile is kept. Never throws.
 */
export async function migrateStoredTheme(): Promise<void> {
  try {
    const stored = peekStoredSettingsSync('theme-settings.json');
    if (typeof stored !== 'object' || typeof stored.themeId !== 'string') return;
    const replacement = resolveThemeReplacement(stored.themeId);
    if (replacement === stored.themeId) return;
    // Before the first await, so the window created next gets the palette.
    foundReplacedTheme = true;
    await updateSettings((current) => current);
    const saved = await getSettingsAfterPendingChanges();
    if (saved.themeId !== replacement) return;
    postNotice({
      id: 'theme-pack-built-in',
      text: `Your theme now uses ${BUILTIN_THEMES[replacement as BuiltinThemeId].name}, which is built into Clubhouse. Some colors may look slightly different.`,
      kind: 'info',
      once: true,
      mainOnly: true,
    });
  } catch (err) {
    // telemetry-exempt: logged; reads still give the replacement, and the next start tries again.
    appLog('core:theme', 'warn', 'Could not save the replacement theme', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
}
