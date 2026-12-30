import type { HljsColors, ThemeColors, ThemeDefinition } from '../../shared/types';
import { checkedGradients, gradientBackdrops, withCompletePalette } from '../../shared/theme-colors';
import { isAuthoredPairPalette, selectedThemeSide, type PairedAppearance } from '../../shared/theme-pairs';
import { caretColor, onAccentColor, placeholderColor, selectionColors, toolLinkColor, turnFooterColor } from './theme-contrast';

export function hexToRgbChannels(hex: string): string {
  if (!hex) return '0 0 0';
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  return `${r} ${g} ${b}`;
}

/**
 * The chevron every native select draws (#2443), in the theme's overlay1 color.
 * A data URI can't read a CSS variable, so each theme sets its own.
 */
export function selectChevron(hex: string | undefined): string {
  const color = `rgb(${hexToRgbChannels(hex ?? '#7f849c').split(' ').join(',')})`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><path d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='${color}' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const COLOR_KEYS = [
  'base', 'mantle', 'crust', 'text', 'subtext0', 'subtext1', 'surface0', 'surface1', 'surface2', 'accent',
  'link', 'warning', 'error', 'info', 'success', 'accent2', 'overlay', 'overlay0', 'overlay1', 'emphasis',
] as const satisfies readonly (keyof ThemeColors)[];

const HLJS_KEYS = [
  'keyword', 'string', 'number', 'comment', 'function', 'type', 'variable', 'regexp',
  'tag', 'attribute', 'symbol', 'meta', 'addition', 'deletion', 'property', 'punctuation',
] as const satisfies readonly (keyof HljsColors)[];

/**
 * The chat turn footer's own colors, set for paired sides only (`.turn-footer`,
 * `.turn-stop` and `.turn-error` in index.css). Unset, each keeps its usual color.
 */
const TURN_FOOTER_VARS = ['--turn-footer-text', '--turn-stop-text', '--turn-error-text'] as const;

function mutedTextColor(colors: ThemeColors, authoredPair: boolean): string {
  return authoredPair ? colors.subtext0 : colors.overlay0;
}

/** Channels for TURN_FOOTER_VARS on a paired side; one is undefined when its usual color already reads. */
function turnFooterChannels(
  colors: ThemeColors, authoredPair: boolean, stops: readonly string[] = [],
): Record<(typeof TURN_FOOTER_VARS)[number], string | undefined> {
  // Every paired side is a built-in or authored palette, so no role is missing.
  const channels = (hex: string | undefined) => (hex === undefined ? undefined : hexToRgbChannels(hex));
  const label = (color: string) => channels(turnFooterColor(colors, color, stops, color));
  return {
    '--turn-footer-text': channels(turnFooterColor(colors, mutedTextColor(colors, authoredPair), stops)),
    '--turn-stop-text': label(colors.subtext0),
    '--turn-error-text': label(colors.error),
  };
}

/** RGB channels shared by the root and scoped themes. Only the mascot tints are optional. */
function colorVars(theme: ThemeDefinition, authoredPair: boolean): Record<string, string | undefined> {
  const { colors, type, gradients } = theme;
  const stops = gradientBackdrops(gradients?.background, colors.base);
  const selection = selectionColors(colors);
  const hexes: Record<string, string | undefined> = {
    ...Object.fromEntries(COLOR_KEYS.map((key) => [`--ctp-${key}`, colors[key]])),
    // Text on accent-filled buttons and tiles (#3086).
    '--ctp-on-accent': onAccentColor(colors),
    '--ctp-tool-link': toolLinkColor(colors, stops),
    '--ctp-muted-text': mutedTextColor(colors, authoredPair),
    '--ctp-secondary-text': authoredPair ? colors.subtext1 : colors.overlay1,
    // Derived renderer-only tokens guaranteed to clear WCAG contrast floors on every input backdrop.
    '--ctp-placeholder': placeholderColor(colors, stops),
    '--ctp-caret': caretColor(colors, type, stops),
    '--ctp-selection-bg': selection.bg,
    '--ctp-selection-fg': selection.fg,
    '--brand-claude': colors.brandClaude,
    '--brand-claude-ink': colors.brandClaudeInk,
    '--brand-copilot': colors.brandCopilot,
    '--brand-codex': colors.brandCodex,
  };
  return {
    ...Object.fromEntries(Object.entries(hexes).map(([name, hex]) => [name, hex === undefined ? undefined : hexToRgbChannels(hex)])),
    '--select-chevron': selectChevron(colors.overlay1),
  };
}

/** Shadows and the grid follow the theme's type. */
const SHADOW_VARS = {
  dark: {
    '--shadow-depth': '0 4px 24px rgba(0, 0, 0, 0.5)',
    '--shadow-elevation': '0 12px 40px rgba(0, 0, 0, 0.6)',
    '--grid-dot-color': 'rgba(255, 255, 255, 0.1)',
  },
  light: {
    '--shadow-depth': '0 4px 24px rgba(0, 0, 0, 0.1)',
    '--shadow-elevation': '0 12px 40px rgba(0, 0, 0, 0.08)',
    '--grid-dot-color': 'rgba(0, 0, 0, 0.08)',
  },
};

export interface ApplyThemeOptions {
  /** When true, apply font and gradient CSS variables from the theme. */
  experimentalGradients?: boolean;
  /**
   * Write the flash-prevention caches in localStorage (default true). localStorage is
   * shared by every window of the app, so a pop-out sets this false: it applies themes
   * to itself without replacing the main window's cache, e.g. with the Mocha fallback (#5635).
   */
  persistCache?: boolean;
  /** The paired selection, while paired mode is on; absent for single or paused themes. */
  paired?: PairedAppearance;
}

/** The root CSS variables for `theme`; an undefined one is to be cleared. */
function rootVars(theme: ThemeDefinition, experimentalGradients: boolean): Record<string, string | undefined> {
  // A saved or synced theme can predate a colour role and bypass registration.
  const authored = isAuthoredPairPalette(theme);
  const active = authored
    ? { ...theme, gradients: experimentalGradients ? checkedGradients(theme.gradients, theme.colors.base) : undefined }
    : withCompletePalette(theme, experimentalGradients);
  // The theme's own fonts and gradients apply only while the feature is on.
  const extras = experimentalGradients ? active : undefined;
  return {
    'color-scheme': theme.type === 'light' ? 'light' : 'dark',
    ...colorVars(active, authored),
    ...Object.fromEntries(HLJS_KEYS.map((key) => [`--hljs-${key}`, active.hljs[key]])),
    ...SHADOW_VARS[theme.type],
    '--theme-font-ui': extras?.fonts?.ui || undefined,
    '--theme-font-mono': extras?.fonts?.mono || undefined,
    '--theme-gradient-bg': extras?.gradients?.background || undefined,
    '--theme-gradient-surface': extras?.gradients?.surface || undefined,
    '--theme-gradient-accent': extras?.gradients?.accent || undefined,
  };
}

/**
 * What applyTheme would cache for `theme`, for main to hand a new window (#2755).
 * `gradientVersion` and `themeMono` are markers index.html reads, not CSS.
 */
export function bootThemeVars(theme: ThemeDefinition, experimentalGradients: boolean): Record<string, string> {
  const vars = Object.fromEntries(Object.entries(rootVars(theme, experimentalGradients)).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return {
    ...vars,
    ...(vars['--theme-gradient-bg'] ? { gradientVersion: '1' } : {}),
    ...(theme.fontOverride ? { themeMono: '1' } : {}),
  };
}

export function applyTheme(theme: ThemeDefinition, options?: ApplyThemeOptions): void {
  const el = document.documentElement;
  const cache: Record<string, string> = {};
  const vars = rootVars(theme, !!options?.experimentalGradients);
  // An unset variable is cleared, so the previous theme's value doesn't linger and the index.css default applies.
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) {
      el.style.removeProperty(name);
    } else {
      el.style.setProperty(name, value);
      cache[name] = value;
    }
  }
  // Outside rootVars, so the first-paint cache and launch palette never carry it.
  const footer = selectedThemeSide(theme.id, options?.paired)
    ? turnFooterChannels(theme.colors, isAuthoredPairPalette(theme),
      options?.experimentalGradients ? gradientBackdrops(theme.gradients?.background, theme.colors.base) : [])
    : undefined;
  for (const name of TURN_FOOTER_VARS) {
    const value = footer?.[name];
    if (value === undefined) el.style.removeProperty(name);
    else el.style.setProperty(name, value);
  }
  // Classes on <html> to avoid the Windows compositing bug caused by always setting background-image: none on body.
  for (const name of ['theme-font-ui', 'theme-font-mono', 'theme-gradient-bg']) el.classList.toggle(name, vars[`--${name}`] !== undefined);
  el.classList.toggle('theme-mono', !!theme.fontOverride);

  if (options?.persistCache === false) return;
  if (theme.fontOverride) localStorage.setItem('clubhouse-theme-font', theme.fontOverride);
  else localStorage.removeItem('clubhouse-theme-font');
  // index.html can restore a background only after the whole gradient has
  // passed the shared parser. Keep this version out of the CSS properties.
  if (cache['--theme-gradient-bg']) cache.gradientVersion = '1';
  localStorage.setItem('clubhouse-theme-vars', JSON.stringify(cache));
}

/** Generate CSS variable overrides as a React style object for scoped theme application (zones). */
export function themeToStyleVars(theme: ThemeDefinition, options?: { pairedSide?: boolean }): Record<string, string> {
  const authored = isAuthoredPairPalette(theme);
  const zone = authored ? { ...theme, gradients: undefined } : withCompletePalette(theme, false);
  const { colors } = zone;
  const footer = options?.pairedSide ? turnFooterChannels(colors, authored) : undefined;
  // React expects camelCase style properties (`colorScheme`, `accentColor`), whereas
  // custom properties (`--*`) keep their hyphenated names. Defaults that follow text
  // use the zone's own text color rather than inheriting the app theme's.
  const vars = {
    colorScheme: theme.type === 'light' ? 'light' : 'dark',
    accentColor: caretColor(colors, theme.type),
    ...colorVars(zone, authored),
    ...(authored ? Object.fromEntries(HLJS_KEYS.map((key) => [`--hljs-${key}`, zone.hljs[key]])) : {}),
    '--brand-codex': hexToRgbChannels(colors.brandCodex ?? colors.text),
    // Always set: `initial` stops a zone inheriting the window's footer colors.
    ...Object.fromEntries(TURN_FOOTER_VARS.map((name) => [name, footer?.[name] ?? 'initial'])),
  };
  return Object.fromEntries(Object.entries(vars).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
