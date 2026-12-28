import { BUILTIN_THEMES } from '../../renderer/themes';
import { bootThemeVars } from '../../renderer/themes/apply-theme';
import { bootThemeArg } from '../../shared/boot-theme';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import type { BuiltinThemeId } from '../../shared/types';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import * as experimentalSettings from './experimental-settings';
import { appLog } from './log-service';
import { postNotice } from './one-time-notices';
import { peekStoredSettingsSync } from './settings-store';
import { getSettings, updateSettings } from './theme-service';

/** Set when this run found an old id saved: the window's cached palette may be for anything. */
let foundReplacedTheme = false;

/**
 * The first-paint palette for a new main window, when this run replaced the
 * saved theme. It is the current built-in selection, so a later choice wins.
 */
export function bootThemeArgs(): string[] {
  if (!foundReplacedTheme) return [];
  try {
    const theme = BUILTIN_THEMES[getSettings().themeId as BuiltinThemeId];
    if (!theme) return [];
    return [bootThemeArg(bootThemeVars(theme, isGraduatedFlagOn(experimentalSettings.getSettings(), 'themeGradients')))];
  } catch {
    // telemetry-exempt: the window paints from its cache, and applies the theme once loaded.
    return [];
  }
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
    const saved = await updateSettings((current) => current);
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
