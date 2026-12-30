import { BUILTIN_THEMES } from '../../renderer/themes';
import { bootThemeVars } from '../../renderer/themes/apply-theme';
import { bootThemeArg, type BootThemePalette } from '../../shared/boot-theme';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import type { BuiltinThemeId, ThemeDefinition } from '../../shared/types';
import { checkedGradients, type SyncedEmphasis } from '../../shared/theme-colors';
import { isValidPluginId } from '../../shared/manifest-validator';
import { resolveThemeSide, themeSidePalette } from '../../shared/theme-pairs';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import { getActiveTheme, getActiveThemeDefinition } from './active-theme-store';
import * as experimentalSettings from './experimental-settings';
import { appLog } from './log-service';
import { postNotice } from './one-time-notices';
import { peekStoredSettingsSync } from './settings-store';
import { getBootThemePack } from './plugin-manifest-registry';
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

function themePackSelection(themeId: string): RegExpExecArray | null {
  const match = /^plugin:([^:]+):([\s\S]+)$/.exec(themeId);
  return match && isValidPluginId(match[1]) ? match : null;
}

/** Use existing discovery with a small budget, only for the effective plugin selection. */
export async function waitForBootThemePack(manifestsReady: Promise<void>): Promise<void> {
  const { themeId } = getSettings();
  if (!themePackSelection(themeId)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([manifestsReady, new Promise<void>((resolve) => { timer = setTimeout(resolve, 150); })]);
  } catch {
    // telemetry-exempt: failed discovery leaves the plugin palette unverified.
  } finally {
    clearTimeout(timer);
  }
}

export function bootThemePack(themeId: string): ThemeDefinition | undefined {
  const match = themePackSelection(themeId);
  if (!match) return undefined;
  const declarations = getBootThemePack(match[1])?.contributes?.themes;
  const matches = declarations?.filter((theme) => theme.id === match[2]);
  if (matches?.length !== 1) return undefined;
  return filterStartupTheme({ ...matches[0], id: themeId });
}

const startupDefaults = BUILTIN_THEMES['catppuccin-mocha'];
const extraColorKeys = ['brandClaude', 'brandClaudeInk', 'brandCopilot', 'brandCodex'];

function startupColor(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 32) return undefined;
  const hex = value.trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex) ? hex : undefined;
}

/** The palette completion step fills missing roles from their normal defaults. */
function startupColors<T extends object>(input: T, defaults: T, extra: readonly string[] = []): T {
  const colors = input as Record<string, unknown> | undefined;
  return Object.fromEntries([...Object.keys(defaults), ...extra].flatMap((key) => {
    const color = startupColor(colors?.[key]);
    return color ? [[key, color]] : [];
  })) as T;
}

function filterStartupTheme(theme: ThemeDefinition & SyncedEmphasis): ThemeDefinition & SyncedEmphasis {
  const font = (value: unknown) => typeof value === 'string' && /^[\w "' ,.-]{1,256}$/.test(value) ? value : undefined;
  const gradient = (value: string | undefined) => checkedGradients({ background: value }, '#000000')?.background;
  const colors = startupColors(theme.colors, startupDefaults.colors, extraColorKeys);
  const source = theme.emphasisSource;
  return {
    id: theme.id,
    name: theme.name,
    type: theme.type === 'light' ? 'light' : 'dark',
    colors,
    terminal: startupColors(theme.terminal, startupDefaults.terminal),
    hljs: startupColors(theme.hljs, startupDefaults.hljs),
    ...(source && source.resolved === colors.emphasis && colors.emphasis
      ? { emphasisSource: { role: source.role, resolved: colors.emphasis, authored: startupColor(source.authored) } }
      : {}),
    fontOverride: font(theme.fontOverride),
    fonts: { ui: font(theme.fonts?.ui), mono: font(theme.fonts?.mono) },
    gradients: {
      background: gradient(theme.gradients?.background),
      surface: gradient(theme.gradients?.surface),
      accent: gradient(theme.gradients?.accent),
    },
  };
}

/** A renderer that has settled to fallback takes precedence over an installed declaration. */
export function bootThemePackForSelection(themeId: string): ThemeDefinition | undefined {
  const active = getActiveTheme();
  if (active?.id === themeId && !active.provisional && !active.definition) return undefined;
  return bootThemePack(themeId);
}

/** Both native windows and document first paint start from this palette. */
export function resolveStartupTheme({ themeId, themeType, paired }: ReturnType<typeof getSettings>): ThemeDefinition {
  const builtin = Object.prototype.hasOwnProperty.call(BUILTIN_THEMES, themeId) ? BUILTIN_THEMES[themeId as BuiltinThemeId] : undefined;
  if (builtin) {
    const reference = paired?.pairId ? resolveThemeSide(paired.pairId, paired.side) : undefined;
    return reference?.id === themeId ? themeSidePalette(reference, builtin) : builtin;
  }
  const registered = getActiveThemeDefinition(themeId);
  if (registered) return filterStartupTheme(registered);
  return bootThemePackForSelection(themeId)
    ?? BUILTIN_THEMES[themeType === 'light' ? 'catppuccin-latte' : 'catppuccin-mocha'];
}

/** Read on each document load, even when the window's launch arguments are stale. */
export function currentBootTheme(): BootThemePalette {
  const settings = getSettings();
  const gradients = isGraduatedFlagOn(experimentalSettings.getSettings(), 'themeGradients');
  return { themeId: settings.themeId, vars: bootThemeVars(resolveStartupTheme(settings), gradients) };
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
