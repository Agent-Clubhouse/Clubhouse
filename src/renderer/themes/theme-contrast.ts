import { contrastRatio, inputBackdrops, mixColors, rgbDistance } from '../../shared/theme-colors';

/** Minimum contrast ratio for derived placeholder text across all input backdrops (WCAG AA normal text). */
export const PLACEHOLDER_CONTRAST_FLOOR = 4.55;

/** Minimum contrast ratio for derived caret and focus-ring accents across all input backdrops (WCAG AA non-text UI). */
export const CARET_CONTRAST_FLOOR = 3.05;

/** Minimum contrast ratio for derived selection foreground over selection background (WCAG AA normal text). */
export const SELECTION_CONTRAST_FLOOR = 4.55;

/** Blend factor for the theme-tinted opaque selection background. */
const SELECTION_TINT_ALPHA = 0.30;

/**
 * The text color for something filled with the accent (#3086): whichever of
 * the theme's crust, its text color and white reads best on the accent — and
 * falls back to pure black when none of those three clears WCAG AA (4.5:1),
 * guaranteeing >= 4.5:1 on every possible accent color (since max(white, black) >= sqrt(21) ≈ 4.58).
 */
export function onAccentColor(colors: { accent: string; crust: string; text: string }): string {
  const preferred = [colors.crust, colors.text, '#ffffff'];
  const best = preferred.reduce((winner, c) => (contrastRatio(c, colors.accent) > contrastRatio(winner, colors.accent) ? c : winner));
  if (contrastRatio(best, colors.accent) >= 4.5) return best;
  return contrastRatio('#000000', colors.accent) > contrastRatio(best, colors.accent) ? '#000000' : best;
}

/**
 * Derive a subdued placeholder color that stays >= 4.5:1 on every input backdrop
 * (`base`, `mantle`, `crust`, `surface0`, and background gradient stops) by
 * stepping from the theme's `overlay1` toward `text` just far enough to clear the floor.
 */
export function placeholderColor(
  colors: { base: string; mantle?: string; crust?: string; surface0?: string; overlay1?: string; subtext0?: string; text: string },
  stops: readonly string[] = [],
): string {
  const start = colors.overlay1 ?? colors.subtext0 ?? colors.text;
  return readableShade(start, colors.text, inputBackdrops(colors, stops), PLACEHOLDER_CONTRAST_FLOOR);
}

/** Command and tool output can have a darker background than a reply. */
export function toolLinkColor(colors: { link: string; text: string; crust: string; base: string }, stops: readonly string[]): string {
  return readableShade(colors.link, colors.text, [colors.crust, colors.base, ...stops], 4.5);
}

/** Minimum contrast ratio for the chat turn footer's small text on a paired side. */
export const TURN_FOOTER_CONTRAST_FLOOR = 4.55;

/**
 * A replacement for a chat turn footer text's `current` color, or undefined
 * when that already reads on what sits behind the footer: `base`, or `mantle`,
 * `crust` and the background stops a gradient window shows through. Steps from
 * `start` toward `text` just far enough; `text` itself is the limit. A stop or
 * error label starts at its current color, to keep its hue.
 */
export function turnFooterColor(
  colors: { base: string; mantle: string; crust: string; subtext1: string; text: string },
  current: string,
  stops: readonly string[] = [],
  start: string = colors.subtext1,
): string | undefined {
  const bgs = [colors.base, colors.mantle, colors.crust, ...stops];
  if (bgs.every((bg) => contrastRatio(current, bg) >= TURN_FOOTER_CONTRAST_FLOOR)) return undefined;
  return readableShade(start, colors.text, bgs, TURN_FOOTER_CONTRAST_FLOOR);
}

function readableShade(start: string, text: string, bgs: readonly string[], floor: number): string {
  if (bgs.every((bg) => contrastRatio(start, bg) >= floor)) return start;
  for (let i = 1; i <= 255; i++) {
    const candidate = mixColors(start, text, i / 255);
    if (bgs.every((bg) => contrastRatio(candidate, bg) >= floor)) return candidate;
  }
  return text;
}

/**
 * Derive a caret / focus-ring accent color that stays >= 3:1 on every input
 * backdrop (`base`, `mantle`, `crust`, `surface0`, and background gradient stops).
 * Returns `accent` unchanged whenever it already clears the floor, otherwise
 * shifts lightness along the same hue toward black (light theme) or white (dark theme).
 */
export function caretColor(
  colors: { base: string; mantle?: string; crust?: string; surface0?: string; accent: string; text: string },
  type: 'dark' | 'light' = 'dark',
  stops: readonly string[] = [],
): string {
  const bgs = inputBackdrops(colors, stops);
  if (bgs.every((bg) => contrastRatio(colors.accent, bg) >= CARET_CONTRAST_FLOOR)) return colors.accent;
  const target = type === 'light' ? '#000000' : '#ffffff';
  for (let i = 1; i <= 255; i++) {
    const candidate = mixColors(colors.accent, target, i / 255);
    if (bgs.every((bg) => contrastRatio(candidate, bg) >= CARET_CONTRAST_FLOOR)) return candidate;
  }
  return colors.text;
}

/** Minimum RGB Euclidean separation between selection background and input surfaces (`base`, `mantle`, `crust`, `surface0`). */
export const SELECTION_SURFACE_MIN_DISTANCE = 32;

const SELECTION_TINT_STEPS = [SELECTION_TINT_ALPHA, 0.38, 0.46, 0.54, 0.62] as const;

/**
 * Derive an opaque theme-tinted `::selection` background that stays visually
 * distinct from every input surface (`base`, `mantle`, `crust`, `surface0`),
 * paired with a foreground color guaranteed to read at >= 4.5:1 over it.
 */
export function selectionColors(colors: {
  base: string;
  mantle?: string;
  crust?: string;
  surface0?: string;
  accent: string;
  text: string;
  emphasis?: string;
}): {
  bg: string;
  fg: string;
} {
  const surfaces = [colors.base, colors.mantle, colors.crust, colors.surface0].filter((c): c is string => !!c);
  let bg = mixColors(colors.base, colors.accent, SELECTION_TINT_ALPHA);
  for (const alpha of SELECTION_TINT_STEPS) {
    const candidate = mixColors(colors.base, colors.accent, alpha);
    bg = candidate;
    if (surfaces.every((surface) => rgbDistance(candidate, surface) >= SELECTION_SURFACE_MIN_DISTANCE)) break;
  }
  const candidates = [colors.text, colors.emphasis, colors.crust, '#ffffff', '#000000'].filter((c): c is string => !!c);
  for (const candidate of candidates) {
    if (contrastRatio(candidate, bg) >= SELECTION_CONTRAST_FLOOR) return { bg, fg: candidate };
  }
  const best = candidates.reduce((a, b) => (contrastRatio(b, bg) > contrastRatio(a, bg) ? b : a));
  return { bg, fg: best };
}
