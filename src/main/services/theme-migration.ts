import { BUILTIN_THEMES } from '../../renderer/themes';
import type { BuiltinThemeId } from '../../shared/types';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import { appLog } from './log-service';
import { postNotice } from './one-time-notices';
import { peekStoredSettingsSync } from './settings-store';
import { updateSettings } from './theme-service';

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
