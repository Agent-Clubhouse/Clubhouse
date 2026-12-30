/**
 * Main-process copy of the theme the renderer has applied.
 *
 * Plugin and custom themes live only in the renderer's registry, so main
 * can't look their colors up by id. The renderer pushes the resolved theme
 * here whenever it applies one, and Annex sends phones those colors instead
 * of falling back to Catppuccin Mocha (the same pattern as plugin-theme-store).
 */
import { isRecord } from '../../shared/records';
import { BUILTIN_THEME_IDS, type TerminalColors, type ThemeColors, type ThemeDefinition, type ThemeGradients } from '../../shared/types';
import { checkedGradients, completeThemePalette, type ColorsInput, type SyncedEmphasis } from '../../shared/theme-colors';

export interface ActiveThemeSnapshot extends SyncedEmphasis {
  /** The selection these colours represent, even when its pack is temporarily unavailable. */
  id: string;
  /** Anything but 'light' (including missing) is treated as dark (#2472). */
  /** Verified manifest palette while the renderer is waiting for the owner. */
  provisional?: true;
  type?: 'dark' | 'light' | (string & {});
  /** Any key may be missing or malformed: resolveAnnexTheme completes them (#2472). */
  colors: ColorsInput;
  terminal?: ColorsInput;
  gradients?: object;
  /**
   * The whole theme, sent only for a theme a pop-out can't look up by id (a plugin or
   * custom one). Pop-outs have no plugin registry, so they apply this instead of
   * falling back to Mocha (#5635). Annex never reads it: phones get colors, terminal
   * and gradients above, so their wire is unchanged.
   */
  definition?: ThemeDefinition & SyncedEmphasis;
}

/** What Annex sends phones for the selected theme. */
export interface AnnexTheme {
  colors: ThemeColors;
  terminal: TerminalColors;
  /** Only when the theme defines at least one gradient. */
  gradients?: ThemeGradients;
}

const FALLBACK_THEME_ID = 'catppuccin-mocha';

let activeTheme: ActiveThemeSnapshot | null = null;

/** Store the renderer's applied theme. Returns true when it differs from the last one. */
export function syncActiveTheme(theme: ActiveThemeSnapshot): boolean {
  const changed = JSON.stringify(theme) !== JSON.stringify(activeTheme);
  activeTheme = theme;
  return changed;
}

export function getActiveTheme(): ActiveThemeSnapshot | null {
  return activeTheme;
}

/** The registered full definition for a pop-out. Pending manifests are verified separately. */
export function getActiveThemeDefinition(themeId: string): ActiveThemeSnapshot['definition'] {
  if (activeTheme?.id !== themeId || activeTheme.provisional) return undefined;
  const definition = activeTheme.definition;
  if (definition?.id !== themeId || (BUILTIN_THEME_IDS as readonly string[]).includes(themeId)) return undefined;
  if (definition.type !== 'light' && definition.type !== 'dark') return undefined;
  if (!isRecord(definition.colors) || !isRecord(definition.terminal) || !isRecord(definition.hljs)) return undefined;
  return definition;
}

const GRADIENT_KEYS: ReadonlyArray<keyof ThemeGradients> = ['background', 'surface', 'accent'];

/** The known, non-empty gradients, or undefined when there are none. */
function nonEmptyGradients(gradients: object | undefined): ThemeGradients | undefined {
  const g = (gradients ?? {}) as Record<string, unknown>;
  const known = GRADIENT_KEYS.filter((key) => typeof g[key] === 'string' && g[key]);
  return known.length ? Object.fromEntries(known.map((key) => [key, g[key]])) as ThemeGradients : undefined;
}

/**
 * The synced theme when it is the selected one, completed so a phone always
 * gets a full palette (#2472); else the built-in for the id (Mocha for an
 * unknown id, or Latte when `selectedType` says it was light). A synced theme
 * that is not the selected one is stale or a fallback the renderer applied
 * while a plugin theme loads.
 */
export function resolveAnnexTheme(
  selectedId: string,
  synced: ActiveThemeSnapshot | null,
  builtins: Record<string, ThemeDefinition>,
  selectedType?: string,
  gradientsOn = true,
): AnnexTheme {
  const fallbackId = selectedType === 'light' ? 'catppuccin-latte' : FALLBACK_THEME_ID;
  const theme = synced && synced.id === selectedId ? synced : builtins[selectedId] ?? builtins[fallbackId];
  const { colors, terminal } = completeThemePalette(gradientsOn ? theme : { ...theme, gradients: undefined });
  const gradients = gradientsOn ? checkedGradients(nonEmptyGradients(theme.gradients), colors.base) : undefined;
  return { colors, terminal, ...(gradients ? { gradients } : {}) };
}

function assertObject(value: unknown, name: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
}

/**
 * IPC validation for SYNC_ACTIVE_THEME (withValidatedArgs' objectArg validate).
 * Checks only the shape: missing or malformed colors and gradients are
 * completed or dropped by resolveAnnexTheme, and an unknown or missing type
 * is treated as dark, so nothing but an empty id or non-object parts is
 * refused (#2472).
 */
export function validateActiveThemeSnapshot(v: ActiveThemeSnapshot, name: string): void {
  if (typeof v.id !== 'string' || !v.id) throw new Error(`${name}.id must be a non-empty string`);
  if (v.provisional !== undefined && v.provisional !== true) throw new Error(`${name}.provisional must be true`);
  assertObject(v.colors, `${name}.colors`);
  if (v.terminal !== undefined) assertObject(v.terminal, `${name}.terminal`);
  if (v.gradients !== undefined) assertObject(v.gradients, `${name}.gradients`);
  if (v.definition !== undefined) assertObject(v.definition, `${name}.definition`);
}

/** Reset store state — useful for testing. */
export function _reset(): void {
  activeTheme = null;
}
