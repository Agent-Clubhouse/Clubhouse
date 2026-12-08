/**
 * The indicator's palette, computed locally (#5173): from the cached profile
 * picture's pixels when there is one, otherwise from the agent's colour.
 * Nothing is fetched: only data: and blob: pictures are read at all, and the
 * pixel work is a pure function over an RGBA buffer.
 */
import { getAgentColorHex } from '../../../../../shared/name-generator';

export interface Rgb { r: number; g: number; b: number }

export interface IndicatorPalette {
  /** The dominant colour: the waveform and the nearest dust. */
  primary: Rgb;
  /** A second colour, apart in hue from the primary where the picture has one: far dust and ripples. */
  accent: Rgb;
  /** The glow around the picture: the primary, lifted. */
  glow: Rgb;
  /** The void behind: a very dark tint of the primary. */
  void: Rgb;
  /** Where it came from. */
  source: 'picture' | 'color';
}

/** Only pictures already in memory: a data: URL from the icon cache, or a blob: URL. Never http(s) or file. */
export function isLocalPicture(url: string | null | undefined): url is string {
  return typeof url === 'string' && /^(data:image\/(png|jpeg|jpg|webp|gif);base64,|blob:)/i.test(url);
}

export function hexToRgb(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function rgbCss({ r, g, b }: Rgb, alpha = 1): string {
  return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Math.max(0, alpha).toFixed(3)})`;
}

export function rgbToHsl({ r, g, b }: Rgb): { h: number; s: number; l: number } {
  const rn = r / 255; const gn = g / 255; const bn = b / 255;
  const max = Math.max(rn, gn, bn); const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s, l };
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const hue = ((h % 360) + 360) % 360 / 360;
  if (s === 0) { const v = Math.round(l * 255); return { r: v, g: v, b: v }; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t: number) => {
    const tt = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return { r: Math.round(f(hue + 1 / 3) * 255), g: Math.round(f(hue) * 255), b: Math.round(f(hue - 1 / 3) * 255) };
}

/** Keep a colour readable on the dark void: enough saturation and a mid-to-light lightness. */
function tune(c: Rgb, minL = 0.55, maxL = 0.75, minS = 0.45): Rgb {
  const { h, s, l } = rgbToHsl(c);
  return hslToRgb(h, s < 0.08 ? s : Math.max(minS, s), Math.min(maxL, Math.max(minL, l)));
}

function derive(primary: Rgb, accent: Rgb, source: IndicatorPalette['source']): IndicatorPalette {
  const p = tune(primary);
  const a = tune(accent, 0.5, 0.72, 0.35);
  const { h, s } = rgbToHsl(p);
  return {
    primary: p,
    accent: a,
    glow: hslToRgb(h, Math.min(1, s), 0.78),
    void: hslToRgb(h, Math.min(0.5, s * 0.6), 0.045),
    source,
  };
}

/** From the agent's colour (an AGENT_COLORS id or a hex): the accent is its hue turned a little. */
export function paletteFromColor(color: string): IndicatorPalette {
  const base = hexToRgb(color) ?? hexToRgb(getAgentColorHex(color)) ?? { r: 99, g: 102, b: 241 };
  const { h, s, l } = rgbToHsl(base);
  return derive(base, hslToRgb(h + 40, s, l), 'color');
}

/** The fewest usable pixels for a picture to set the palette. */
const MIN_PIXELS = 16;
const MIN_HUE_GAP = 35;

/**
 * The palette from a picture's RGBA pixels (any size; the component samples
 * it down to 32×32 first). Colours are bucketed and weighted by how vivid
 * they are, so a picture's subject outweighs a flat background. Transparent,
 * near-black, near-white and grey pixels don't vote. Too few votes: the agent
 * colour's palette.
 */
export function paletteFromPixels(data: ArrayLike<number>, fallbackColor: string): IndicatorPalette {
  const buckets = new Map<number, { w: number; r: number; g: number; b: number }>();
  let voters = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    const r = data[i]; const g = data[i + 1]; const b = data[i + 2]; const a = data[i + 3];
    if (a < 128) continue;
    const { s, l } = rgbToHsl({ r, g, b });
    if (l < 0.08 || l > 0.94 || s < 0.15) continue;
    voters++;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const w = s * (1 - Math.abs(l - 0.5));
    const slot = buckets.get(key) ?? { w: 0, r: 0, g: 0, b: 0 };
    slot.w += w; slot.r += r * w; slot.g += g * w; slot.b += b * w;
    buckets.set(key, slot);
  }
  if (voters < MIN_PIXELS) return paletteFromColor(fallbackColor);
  const ranked = [...buckets.values()]
    .filter((s) => s.w > 0)
    .sort((x, y) => y.w - x.w)
    .map((s) => ({ r: Math.round(s.r / s.w), g: Math.round(s.g / s.w), b: Math.round(s.b / s.w) }));
  const primary = ranked[0];
  const ph = rgbToHsl(primary).h;
  const accent = ranked.find((c) => {
    const gap = Math.abs(rgbToHsl(c).h - ph);
    return Math.min(gap, 360 - gap) >= MIN_HUE_GAP;
  });
  if (accent) return derive(primary, accent, 'picture');
  const { h, s, l } = rgbToHsl(primary);
  return derive(primary, hslToRgb(h + 40, s, l), 'picture');
}

/**
 * A small, stable number for the identity waveform, from what identifies the
 * agent on this screen. Same input, same shape, on every call.
 */
export function identitySeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
