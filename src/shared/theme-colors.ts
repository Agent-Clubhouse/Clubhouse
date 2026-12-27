/**
 * Complete palettes for plugin and custom themes (#2472).
 *
 * A theme never fails for a missing or malformed color: plugin packs predate
 * `accent2` and `overlay*`, and a hand-written theme may declare only a few
 * colors. Each missing or non-color value is derived from related keys the
 * theme supplies, else filled from the built-in base for its type (Catppuccin
 * Latte for light, Mocha for dark). The renderer completes themes at
 * registration and main completes what the renderer syncs, so the desktop and
 * phones see the same full palette. The built-in themes leave out what these
 * rules and the shared roles give them (`completeTheme`), so changing a rule can
 * change them too.
 */
import type { BuiltinTheme, HljsColors, TerminalColors, ThemeColors, ThemeDefinition, ThemeGradients } from './types';
import { catppuccinMocha } from '../renderer/themes/catppuccin-mocha';
import { catppuccinLatte } from '../renderer/themes/catppuccin-latte';

/** Untrusted colors (a palette type, or a string map off IPC): any key may be missing, empty or not a color. */
export type ColorsInput = object | null | undefined;

export interface ThemePalette {
  colors: BuiltinTheme['colors'];
  terminal: TerminalColors;
  hljs: HljsColors;
}

/** `#rgb`, `#rrggbb` or `#rrggbbaa`, the forms the renderer and phones parse. */
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** `value` as a color, or undefined when it isn't one. `#rgb` is expanded to `#rrggbb`. */
function asColor(value: unknown): string | undefined {
  if (typeof value !== 'string' || !COLOR_RE.test(value.trim())) return undefined;
  const v = value.trim();
  return v.length === 4 ? v.replace(/[0-9a-f]/gi, '$&$&') : v;
}

function channels(color: string): number[] {
  return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
}

function toHex(rgb: number[]): string {
  return '#' + rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('');
}

/** `from` moved `t` (0–1) of the way to `to`; both are colors (any alpha is dropped). */
export function mixColors(from: string, to: string, t: number): string {
  const a = channels(from);
  const b = channels(to);
  return toHex(a.map((c, i) => c + (b[i] - c) * t));
}

/** How much `warning` tints the fill of chat's "Needs you" callout. index.css has the same number (`.chat-needs-you`): body text must keep 4.5:1 on it. */
export const CALLOUT_FILL_ALPHA = 0.04;

function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '').slice(0, 6);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function luminanceRatio(x: number, y: number): number {
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** WCAG 2 contrast ratio of two `#rrggbb` colors (any alpha is ignored). */
export function contrastRatio(a: string, b: string): number {
  return luminanceRatio(relativeLuminance(a), relativeLuminance(b));
}

export function inputBackdrops(
  colors: { base: string; mantle?: string; crust?: string; surface0?: string },
  stops: readonly string[] = [],
): string[] {
  return [colors.base, colors.mantle, colors.crust, colors.surface0, ...stops].filter((c): c is string => !!c);
}

export function rgbDistance(a: string, b: string): number {
  const other = channels(b);
  return Math.hypot(...channels(a).map((value, i) => value - other[i]));
}

// CSS basic colour keywords, also used by older pack backgrounds.
const BASIC_COLORS = new Map(Object.entries({
  black: '#000000', silver: '#c0c0c0', gray: '#808080', white: '#ffffff',
  maroon: '#800000', red: '#ff0000', purple: '#800080', fuchsia: '#ff00ff',
  green: '#008000', lime: '#00ff00', olive: '#808000', yellow: '#ffff00',
  navy: '#000080', blue: '#0000ff', teal: '#008080', aqua: '#00ffff',
}));

/** The page paints translucent stops over base. */
function stopColour(token: string, base: string): string | undefined {
  if (token === 'transparent') return base;
  if (token.startsWith('#')) {
    if (!/^#[0-9a-f]+$/.test(token)) return undefined;
    const hex = token.length <= 5 ? token.replace(/[0-9a-f]/g, '$&$&') : token;
    if (hex.length === 7) return hex;
    if (hex.length === 9) return mixColors(base, hex, parseInt(hex.slice(7), 16) / 255);
    return undefined;
  }
  if (!/^rgba?\([^()]*\)$/.test(token)) return BASIC_COLORS.get(token);
  // Don't turn an empty channel into zero or mix legacy commas with slashes.
  const args = token.slice(token.indexOf('(') + 1, -1).trim();
  const comma = args.includes(',');
  const parts = args.split(comma ? ',' : '/').map(part => part.trim());
  if (comma) {
    if (parts.length < 3 || parts.length > 4) return undefined;
    if (parts.slice(0, 3).some(p => p.endsWith('%') !== parts[0].endsWith('%'))) return undefined;
  } else {
    const rgb = parts[0].split(/\s+/);
    if (rgb.length !== 3 || parts.length > 2) return undefined;
    parts.splice(0, 1, ...rgb);
  }
  if (parts.some(part => !/^[+-]?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?%?$/.test(part))) return undefined;
  const values = parts.map((part, i) => {
    const limit = i === 3 ? 1 : 255;
    const n = part.endsWith('%') ? Number(part.slice(0, -1)) * limit / 100 : Number(part);
    return Math.min(limit, Math.max(0, n));
  });
  if (!values.every(Number.isFinite)) return undefined;
  return mixColors(base, toHex(values.slice(0, 3)), values[3] ?? 1);
}

// Palette completion also runs on the main process for phone snapshots.
// Bound plugin input before tokenization and before expanding intervals.
const MAX_BACKGROUND_LENGTH = 8192;
const MAX_GRADIENT_STOPS = 128;

const ANGLE = /^(?:0|[+-]?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?(?:deg|grad|rad|turn))$/;
const DIRECTION = /^to\s+(?:(?:top|bottom)(?:\s+(?:left|right))?|(?:left|right)(?:\s+(?:top|bottom))?)$/;
const POSITION = /^(?:0|[+-]?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?(?:%|px|em|rem|vw|vh|vmin|vmax|ch|ex|cm|mm|in|pt|pc))$/;

function gradientStops(gradient: unknown, base: string): string[] | undefined {
  if (typeof gradient !== 'string' || gradient.length > MAX_BACKGROUND_LENGTH) return undefined;
  // JS trims non-breaking spaces too. CSS treats them as part of a token.
  if (/[^\t\n\f\r -~]/.test(gradient)) return undefined;
  const match = /^(?:repeating-)?(linear|radial|conic)-gradient\(([\s\S]*)\)$/.exec(gradient.trim().toLowerCase());
  if (!match) return undefined;
  const [, kind, body] = match;
  // Keep commas inside rgb() together. Reconstructing the list catches empty
  // fields and unmatched parentheses before we count or interpret any stops.
  const fields = body.match(/(?:[^(),]|\([^()]*\))+/g);
  if (!fields || fields.join(',') !== body) return undefined;
  const first = fields[0].trim();
  if (kind === 'linear' && (ANGLE.test(first) || DIRECTION.test(first))) fields.shift();
  if (kind === 'radial' && /^(?:circle|ellipse)(?:\s+at\s+center)?$/.test(first)) fields.shift();
  if (kind === 'conic' && first.startsWith('from ') && ANGLE.test(first.slice(5).trim())) fields.shift();
  if (fields.length < 2 || fields.length > MAX_GRADIENT_STOPS) return undefined;
  const stops: string[] = [];
  for (const field of fields) {
    const stop = /^([^\s()]+(?:\([^()]*\))?)(?:\s+([\s\S]+))?$/.exec(field.trim());
    if (!stop) return undefined;
    const positions = stop[2]?.split(/\s+/) ?? [];
    if (positions.length > 2) return undefined;
    for (const position of positions) {
      const unit = kind === 'conic' && !position.endsWith('%') ? ANGLE : POSITION;
      if (!unit.test(position)) return undefined;
    }
    const colour = stopColour(stop[1], base);
    if (!colour) return undefined;
    stops.push(colour);
  }
  return stops;
}

/** Keep the renderer and Annex on the same solid fallback when a background
 * exceeds the analysis budget or cannot be read in full. */
export function checkedGradients(gradients: ThemeGradients | undefined, base: string): ThemeGradients | undefined {
  if (gradients?.background === undefined || gradientStops(gradients.background, base)) return gradients;
  const { background: _invalid, ...rest } = gradients;
  return Object.keys(rest).length ? rest : undefined;
}

/** Bound sRGB segments too. Opposing channel changes can make a gradient
 * darker between stops, even when both endpoints pass contrast. */
export function gradientBackdrops(gradient: unknown, base: string): string[] {
  const stops = gradientStops(gradient, base) ?? [];
  const backgrounds = new Set(stops);
  for (let i = 1; i < stops.length; i++) {
    const a = channels(stops[i - 1]), b = channels(stops[i]);
    const delta = b.map((v, j) => v - a[j]);
    if (Math.min(...delta) >= 0 || Math.max(...delta) <= 0) continue;
    // Smaller intervals keep the bounds close to colours actually painted.
    // Limit subdivisions for unusually long plugin gradients.
    const intervals = Math.ceil(Math.max(...delta.map(Math.abs)) / 8);
    const steps = Math.min(intervals, Math.floor(MAX_GRADIENT_STOPS / stops.length));
    for (let step = 0; step < steps; step++) {
      for (const bound of [Math.min, Math.max]) {
        backgrounds.add(toHex(a.map((v, j) => v + (step * delta[j] + bound(0, delta[j])) / steps)));
      }
    }
  }
  return [...backgrounds];
}

/** Derive a key from `from`, which name ThemeColors keys. */
type Rule = readonly [from: readonly (keyof ThemeColors)[], derive: (c: ThemeColors) => string];

/** The UI colors rules derive from, and whether a key came from the theme (declared or derived). */
interface Source {
  colors: ThemeColors;
  fromTheme(key: keyof ThemeColors): boolean;
}

/**
 * The valid colors of `input`, plus every key of `base`: derived by its rule
 * when every source key came from the theme, else `base`'s value. Returns
 * `input` itself when it was already complete and valid. `source` is null
 * for the UI colors themselves, whose rules read the palette being built.
 */
function complete<T extends object>(
  input: ColorsInput,
  base: T,
  rules: Partial<Record<keyof T, Rule>>,
  source: Source | null,
): { value: T; source: Source } {
  const out: Record<string, string> = {};
  const fromTheme = new Set<string>();
  let changed = !input;
  for (const [key, value] of Object.entries(input ?? {})) {
    const color = asColor(value);
    if (color !== undefined) {
      out[key] = color;
      fromTheme.add(key);
    }
    if (color !== value) changed = true;
  }
  const self: Source = {
    colors: out as unknown as ThemeColors,
    fromTheme: (key) => (resolve(key), fromTheme.has(key)),
  };
  const src = source ?? self;
  function resolve(key: string): string {
    if (out[key] !== undefined) return out[key];
    changed = true;
    const rule = rules[key as keyof T];
    // fromTheme resolves each source first, so the rule can read them.
    if (rule && rule[0].every((k) => src.fromTheme(k))) {
      out[key] = rule[1](src.colors);
      fromTheme.add(key);
    } else {
      out[key] = (base as Record<string, string>)[key];
    }
    return out[key];
  }
  for (const key of Object.keys(base)) resolve(key);
  return { value: (changed ? out : input) as T, source: self };
}

const COLOR_RULES = {
  subtext1: [['text', 'base'], (c) => mixColors(c.text, c.base, 0.1)],
  subtext0: [['text', 'base'], (c) => mixColors(c.text, c.base, 0.2)],
  surface0: [['base', 'text'], (c) => mixColors(c.base, c.text, 0.1)],
  surface1: [['surface0', 'text'], (c) => mixColors(c.surface0, c.text, 0.125)],
  surface2: [['surface0', 'text'], (c) => mixColors(c.surface0, c.text, 0.25)],
  link: [['accent'], (c) => c.accent],
  info: [['accent'], (c) => c.accent],
  accent2: [['accent'], (c) => c.accent],
  overlay0: [['surface2', 'subtext0'], (c) => mixColors(c.surface2, c.subtext0, 1 / 3)],
  overlay1: [['surface2', 'subtext0'], (c) => mixColors(c.surface2, c.subtext0, 2 / 3)],
  overlay: [['overlay1'], (c) => c.overlay1],
} satisfies Partial<Record<keyof ThemeColors, Rule>>;

/** mantle and crust darken base: a lot on a dark theme, a little on a light one. */
function shadeRules(dark: boolean) {
  return {
    mantle: [['base'], (c) => mixColors(c.base, '#000000', dark ? 0.2 : 0.04)],
    crust: [['base'], (c) => mixColors(c.base, '#000000', dark ? 0.4 : 0.08)],
  } satisfies Partial<Record<keyof ThemeColors, Rule>>;
}

// A second completion must not mistake a borrowed accent or a shade chosen
// for the gradient for a colour the author supplied. Remember just the two
// inputs on the completed palette, never by theme ID (packs can be replaced).
const SEED_ROLES = ['accent', 'link', 'accent2', 'info', 'success', 'warning', 'error', 'text', 'base'] as const;
interface EmphasisSource { role: typeof SEED_ROLES[number]; authored?: string }
interface ResolvedEmphasis extends EmphasisSource { resolved: string }
export interface SyncedEmphasis { emphasisSource?: ResolvedEmphasis }
const sources = new WeakMap<object, ResolvedEmphasis>();

/** Structured cloning loses object identity. Carry these inputs alongside
 * desktop IPC colours, outside the public palette and the phone payload. */
export function emphasisSourceForSync(colors: ThemeColors): SyncedEmphasis {
  const emphasisSource = sources.get(colors);
  return emphasisSource ? { emphasisSource: { ...emphasisSource } } : {};
}

function emphasisSource(theme: PaletteInput, { colors: c, fromTheme }: Source): EmphasisSource {
  const saved = (theme.colors && sources.get(theme.colors)) ?? theme.emphasisSource;
  if (saved && fromTheme('emphasis') && saved.resolved === c.emphasis && SEED_ROLES.includes(saved.role) && fromTheme(saved.role)) {
    return { role: saved.role, authored: asColor(saved.authored) };
  }
  const key = SEED_ROLES.find(fromTheme);
  return {
    role: key ?? 'text',
    authored: fromTheme('emphasis') || !key ? c.emphasis : undefined,
  };
}

function chatEmphasis(c: ThemeColors, source: EmphasisSource, dark: boolean, stops: string[]): string {
  const surfaces = inputBackdrops(c, stops);
  // Transparent diff cards show the page gradient or a solid Canvas zone.
  const diff = [c.base, c.mantle, ...stops].flatMap(bg => [c.success, c.error].map(tint => mixColors(bg, tint, 0.1)));
  const backgrounds = [...surfaces, ...surfaces.map(bg => mixColors(bg, c.warning, CALLOUT_FILL_ALPHA)), ...diff];
  // The same surfaces are checked for every candidate shade.
  const levels = backgrounds.map(relativeLuminance);
  const score = (color: string) => {
    const level = relativeLuminance(color);
    return levels.reduce((min, bg) => Math.min(min, luminanceRatio(level, bg)), 4.5);
  };
  const distinct = (color: string) => rgbDistance(color, c.text) >= 40;
  const supplied = source.authored;
  if (supplied && /^#[0-9a-f]{6}$/i.test(supplied) && distinct(supplied) && score(supplied) >= 4.5) return supplied;
  // The seed itself can win when there is no distinct shade with enough
  // contrast. Send opaque RGB to phones, just as the renderer paints it.
  const seed = c[source.role].slice(0, 7);
  const targets = dark ? ['#ffffff', '#000000'] : ['#000000', '#ffffff'];
  // Start one shade away from the accent so even a link using it looks different.
  // A gradient spanning light and dark may admit no AA foreground. In that
  // case keep the best minimum contrast rather than a previous theme's ink.
  let best = seed;
  let bestScore = score(best);
  for (let step = 4; step <= 32; step++) {
    for (const target of targets) {
      const candidate = mixColors(seed, target, step / 32);
      const ratio = score(candidate);
      if (ratio >= 4.5 && distinct(candidate)) return candidate;
      if (ratio > bestScore) {
        best = candidate;
        bestScore = ratio;
      }
    }
  }
  return best;
}

/** Terminal keys with a UI color counterpart. */
const TERMINAL_RULES = {
  background: [['base'], (c) => c.base],
  foreground: [['text'], (c) => c.text],
  cursor: [['accent'], (c) => c.accent],
  cursorAccent: [['base'], (c) => c.base],
  selectionBackground: [['surface2'], (c) => c.surface2],
  selectionForeground: [['text'], (c) => c.text],
  red: [['error'], (c) => c.error],
  green: [['success'], (c) => c.success],
  yellow: [['warning'], (c) => c.warning],
  blue: [['info'], (c) => c.info],
} satisfies Partial<Record<keyof TerminalColors, Rule>>;

/** Syntax roles with a UI color counterpart. */
const HLJS_RULES = {
  keyword: [['accent2'], (c) => c.accent2],
  string: [['success'], (c) => c.success],
  number: [['warning'], (c) => c.warning],
  comment: [['overlay0'], (c) => c.overlay0],
  function: [['link'], (c) => c.link],
  variable: [['text'], (c) => c.text],
  addition: [['success'], (c) => c.success],
  deletion: [['error'], (c) => c.error],
  punctuation: [['overlay1'], (c) => c.overlay1],
} satisfies Partial<Record<keyof HljsColors, Rule>>;

interface PaletteInput extends SyncedEmphasis {
  type?: string;
  colors?: ColorsInput;
  gradients?: object;
  terminal?: ColorsInput;
  hljs?: ColorsInput;
}

/**
 * A full palette for a theme. Missing or malformed values are derived from
 * related keys the theme supplies, else taken from Latte (light) or Mocha:
 * - mantle, crust ← base, darkened
 * - subtext1, subtext0 ← text, stepping toward base
 * - surface0 ← base toward text; surface1, surface2 ← surface0 toward text
 * - link, info, accent2 ← accent
 * - overlay0, overlay1 ← a third and two thirds from surface2 to subtext0; overlay ← overlay1
 * - emphasis ← the theme's own accent, adjusted for readable chat text
 * - terminal and syntax colors ← their UI counterparts (background ← base, red ← error, comment ← overlay0, …)
 * success, warning and error have no counterpart and come from the base. Each
 * part that was already complete is returned as is.
 */
export function completeThemePalette(theme: PaletteInput): ThemePalette {
  return resolvePalette(theme);
}

/** Use only the backgrounds being painted. A solid Canvas zone or a window
 * with gradients off must not compromise contrast for an invisible gradient. */
export function withCompletePalette(theme: ThemeDefinition, gradientsOn = true): ThemeDefinition {
  const active = gradientsOn || !theme.gradients ? theme : { ...theme, gradients: undefined };
  const { colors, hljs, terminal } = completeThemePalette(active);
  const gradients = checkedGradients(active.gradients, colors.base);
  const unchanged = colors === active.colors && hljs === active.hljs && terminal === active.terminal && gradients === active.gradients;
  return unchanged ? active : { ...active, colors, hljs, terminal, gradients };
}

function resolvePalette(theme: PaletteInput, builtinId?: string): ThemePalette {
  const dark = theme.type !== 'light';
  const base = dark ? catppuccinMocha : catppuccinLatte;
  const colors = complete(theme.colors, base.colors, { ...COLOR_RULES, ...shadeRules(dark) }, null);
  // A built-in may use derivation rules, but never a different palette's
  // defaults. Leave its actual choice visible to the contrast and hue tests.
  if (builtinId) {
    for (const key of Object.keys(base.colors) as (keyof ThemeColors)[]) {
      if (!colors.source.fromTheme(key)) throw new Error(`Theme ${builtinId}: colors.${key} is not a full hex color`);
    }
  } else {
    const background = (theme.gradients as { background?: unknown } | undefined)?.background;
    const source = emphasisSource(theme, colors.source);
    const emphasis = chatEmphasis(colors.value, source, dark, gradientBackdrops(background, colors.value.base));
    if (colors.value.emphasis !== emphasis) colors.value = { ...colors.value, emphasis };
    if (source.authored !== emphasis || source.role !== 'accent') {
      // A cloned IPC definition may reuse a caller's palette. Keep its hints
      // local to this result, so another theme using that object is unaffected.
      if (colors.value === theme.colors && !sources.has(colors.value)) colors.value = { ...colors.value };
      sources.set(colors.value, { ...source, resolved: emphasis });
    }
  }
  return {
    colors: colors.value,
    terminal: complete(theme.terminal, base.terminal, TERMINAL_RULES, colors.source).value,
    hljs: complete(theme.hljs, base.hljs, HLJS_RULES, colors.source).value,
  };
}

/**
 * The UI color the built-in themes usually give a syntax role. Not for plugin
 * themes, here or below: what those leave out still comes from the base.
 */
function builtinSyntax(dark: boolean, colors: ThemeColors) {
  return {
    keyword: dark ? colors.accent : colors.accent2,
    comment: dark ? colors.overlay1 : colors.overlay0,
    function: dark ? colors.link : colors.accent2,
    type: colors.warning,
  };
}

/** Syntax roles that usually share the color of another, read after the ones above. */
function sharedSyntax({ colors, hljs }: ThemePalette) {
  return {
    symbol: hljs.keyword,
    addition: hljs.string,
    tag: hljs.function,
    property: hljs.attribute,
    meta: hljs.regexp,
    punctuation: colors.subtext1,
  };
}

/** The same for the terminal, read after the syntax colors are complete. */
function sharedTerminal(dark: boolean, { colors, hljs, terminal }: ThemePalette) {
  return {
    selectionBackground: dark ? terminal.selectionBackground : colors.surface1,
    black: dark ? colors.surface0 : colors.text,
    white: dark ? colors.subtext1 : colors.crust,
    brightBlack: dark ? hljs.comment : colors.subtext0,
    brightWhite: dark ? colors.text : colors.base,
    red: hljs.deletion,
    green: hljs.addition,
    yellow: dark ? terminal.yellow : hljs.type,
    blue: dark ? terminal.blue : hljs.function,
    magenta: hljs.symbol,
    cyan: hljs.property,
  };
}

/** `T` with every key that `Rules` can derive left optional. */
type Derivable<T, Rules> = Omit<T, keyof Rules> & Partial<T>;

/** A built-in theme as it is written down. It must name each color that nothing derives, so nothing is taken from Latte or Mocha. */
export interface ThemeSource extends Omit<ThemeDefinition, 'colors' | 'hljs' | 'terminal'> {
  colors: Derivable<BuiltinTheme['colors'], typeof COLOR_RULES & ReturnType<typeof shadeRules>>;
  hljs: Derivable<HljsColors, typeof HLJS_RULES & ReturnType<typeof builtinSyntax> & ReturnType<typeof sharedSyntax>>;
  terminal: Derivable<TerminalColors, typeof TERMINAL_RULES & ReturnType<typeof sharedTerminal>>;
}

/** Throws for a value that isn't a full hex color: `completeThemePalette` would replace a typo without a word. */
export function completeTheme(theme: ThemeSource): BuiltinTheme {
  if (!/^#[0-9a-f]{6}$/i.test(theme.colors.emphasis)) throw new Error(`Theme ${theme.id}: missing or invalid colors.emphasis`);
  const palette = resolvePalette(theme, theme.id);
  for (const part of ['colors', 'hljs', 'terminal'] as const) {
    for (const [key, value] of Object.entries(theme[part])) {
      const resolved = (palette[part] as unknown as Record<string, unknown>)[key];
      if (resolved !== value || (part === 'colors' && !/^#[0-9a-f]{6}$/i.test(value))) {
        throw new Error(`Theme ${theme.id}: ${part}.${key} is not a full hex color: ${String(value)}`);
      }
    }
  }
  const dark = theme.type === 'dark';
  const syntax = { ...palette.hljs, ...builtinSyntax(dark, palette.colors), ...theme.hljs };
  const hljs = { ...syntax, ...sharedSyntax({ ...palette, hljs: syntax }), ...theme.hljs };
  const terminal = { ...palette.terminal, ...sharedTerminal(dark, { ...palette, hljs }), ...theme.terminal };
  return { ...theme, colors: palette.colors, hljs, terminal };
}

/** The themes of one collection. */
export function completeThemes(collection: string, themes: readonly ThemeSource[]): readonly BuiltinTheme[] {
  return themes.map((theme) => completeTheme({ ...theme, collection }));
}
