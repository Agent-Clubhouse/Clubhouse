import { mixColors } from '../../shared/theme-colors';

/** How much `warning` tints the fill of chat's "Needs you" callout. index.css has the same number (`.chat-needs-you`): body text must keep 4.5:1 on it. */
export const CALLOUT_FILL_ALPHA = 0.04;

/** Minimum contrast ratio for derived placeholder text across all input backdrops (WCAG AA normal text). */
export const PLACEHOLDER_CONTRAST_FLOOR = 4.55;

/** Minimum contrast ratio for derived caret and focus-ring accents across all input backdrops (WCAG AA non-text UI). */
export const CARET_CONTRAST_FLOOR = 3.05;

/** Minimum contrast ratio for derived selection foreground over selection background (WCAG AA normal text). */
export const SELECTION_CONTRAST_FLOOR = 4.55;

/** Blend factor for the theme-tinted opaque selection background. */
const SELECTION_TINT_ALPHA = 0.30;

function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '').slice(0, 6);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Extract `#rrggbb` stops from a CSS gradient string. */
export function gradientStops(gradient: string | undefined): string[] {
  return gradient ? (gradient.match(/#[0-9a-fA-F]{6}\b/g) ?? []) : [];
}

/** WCAG 2 contrast ratio of two `#rrggbb` colors (any alpha is ignored). */
export function contrastRatio(a: string, b: string): number {
  const x = relativeLuminance(a);
  const y = relativeLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/**
 * The text color for something filled with the accent (#3086): whichever of
 * the theme's crust, its text color and white reads best on the accent. No
 * single one works everywhere: white fails on a light accent in a dark theme
 * (1.4:1 on Terminal), and crust is weaker than white on most light themes.
 */
export function onAccentColor(colors: { accent: string; crust: string; text: string }): string {
  const candidates = [colors.crust, colors.text, '#ffffff'];
  return candidates.reduce((best, c) => (contrastRatio(c, colors.accent) > contrastRatio(best, colors.accent) ? c : best));
}

function inputBackdrops(
  colors: { base: string; mantle?: string; crust?: string; surface0?: string },
  stops: readonly string[] = [],
): string[] {
  return [colors.base, colors.mantle, colors.crust, colors.surface0, ...stops].filter((c): c is string => !!c);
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
  const bgs = inputBackdrops(colors, stops);
  if (bgs.every((bg) => contrastRatio(start, bg) >= PLACEHOLDER_CONTRAST_FLOOR)) return start;
  for (let i = 1; i <= 255; i++) {
    const candidate = mixColors(start, colors.text, i / 255);
    if (bgs.every((bg) => contrastRatio(candidate, bg) >= PLACEHOLDER_CONTRAST_FLOOR)) return candidate;
  }
  return colors.text;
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

/**
 * Derive an opaque theme-tinted `::selection` background and a foreground color
 * guaranteed to read at >= 4.5:1 over it, regardless of which surface sits underneath.
 */
export function selectionColors(colors: { base: string; accent: string; text: string; emphasis?: string; crust?: string }): {
  bg: string;
  fg: string;
} {
  const bg = mixColors(colors.base, colors.accent, SELECTION_TINT_ALPHA);
  const candidates = [colors.text, colors.emphasis, colors.crust, '#ffffff', '#000000'].filter((c): c is string => !!c);
  for (const candidate of candidates) {
    if (contrastRatio(candidate, bg) >= SELECTION_CONTRAST_FLOOR) return { bg, fg: candidate };
  }
  const best = candidates.reduce((a, b) => (contrastRatio(b, bg) > contrastRatio(a, bg) ? b : a));
  return { bg, fg: best };
}
