/** How much `warning` tints the fill of chat's "Needs you" callout. index.css has the same number (`.chat-needs-you`): body text must keep 4.5:1 on it. */
export const CALLOUT_FILL_ALPHA = 0.04;

function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '').slice(0, 6);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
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
