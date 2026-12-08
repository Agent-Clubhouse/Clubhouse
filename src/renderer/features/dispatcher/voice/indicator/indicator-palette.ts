/**
 * The indicator's palette (#5173), per the shared contract §4: computed
 * locally from the cached profile picture, or from the agent's colour.
 * Nothing is fetched: only data: and blob: pictures are read at all, and
 * extraction is a pure function over an RGBA buffer. Results are kept in a
 * bounded LRU keyed by picture, fallback colour, contrast mode and contract
 * version; an evicted entry's sprites are released.
 */
import { getAgentColorHex } from '../../../../../shared/name-generator';
import { COSMIC_CONTRACT_VERSION } from './indicator-state';

export interface Rgb { r: number; g: number; b: number }

export interface IndicatorPalette {
  /** Waveform and near dust; meets WCAG 4.6:1 on black (7:1 with high contrast). */
  primary: Rgb;
  /** Second nebula colour: the picture's next cluster ≥45° away, or primary +30°. */
  secondary: Rgb;
  /** Deep volumetric shadow for the background dust (L 16–22%). */
  deep: Rgb;
  /** Incandescent highlight (L 88–92%, hue −6°). */
  flare: Rgb;
  /** The approval beacon's warm amber. */
  attention: Rgb;
  source: 'picture' | 'agent_color_fallback';
}

export const ATTENTION: Rgb = Object.freeze({ r: 0xf5, g: 0xb9, b: 0x42 });
/** The size the picture is sampled at. */
export const SAMPLE_SIZE = 48;
export const HUE_BINS = 24;
export const MIN_MEAN_CHROMA = 0.08;
export const CONTRAST_STD = 4.6;
export const CONTRAST_HIGH = 7.0;

/** Only pictures already in memory: a data: image URL from the icon cache, or a blob: URL. Never http(s), file or SVG. */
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
  const hue = (((h % 360) + 360) % 360) / 360;
  const sat = Math.min(1, Math.max(0, s)); const lig = Math.min(1, Math.max(0, l));
  if (sat === 0) { const v = Math.round(lig * 255); return { r: v, g: v, b: v }; }
  const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
  const p = 2 * lig - q;
  const f = (t: number) => {
    const tt = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return { r: Math.round(f(hue + 1 / 3) * 255), g: Math.round(f(hue) * 255), b: Math.round(f(hue - 1 / 3) * 255) };
}

/** WCAG relative luminance. */
export function luminance({ r, g, b }: Rgb): number {
  const ch = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

/** WCAG contrast ratio against black. */
export function contrastOnBlack(c: Rgb): number {
  return (luminance(c) + 0.05) / 0.05;
}

const hueDist = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };

/** The primary at this hue and saturation: blue/indigo lifted, then lightened until it meets the contrast floor. */
function primaryAt(h: number, s: number, l: number, highContrast: boolean): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0.45, Math.min(1, s));
  // Blue and indigo read darker than their lightness says: lift them.
  let lig = Math.max(0.5, Math.min(0.72, l)) + (hue >= 210 && hue <= 285 ? 0.08 : 0);
  const floor = highContrast ? CONTRAST_HIGH : CONTRAST_STD;
  let c = hslToRgb(hue, sat, lig);
  while (contrastOnBlack(c) < floor && lig < 0.98) { lig += 0.02; c = hslToRgb(hue, sat, lig); }
  return c;
}

function tokens(h: number, s: number, l: number, secondaryHue: number, highContrast: boolean, source: IndicatorPalette['source']): IndicatorPalette {
  const primary = primaryAt(h, s, l, highContrast);
  const ps = rgbToHsl(primary);
  return {
    primary,
    secondary: hslToRgb(secondaryHue, Math.max(0.4, ps.s * 0.9), Math.max(0.5, Math.min(0.7, ps.l))),
    deep: hslToRgb(h, Math.max(0.6, s), 0.19),
    flare: hslToRgb(h - 6, Math.max(0.5, s), 0.9),
    attention: { ...ATTENTION },
    source,
  };
}

/** From the agent's colour (an AGENT_COLORS id or a hex). Secondary is the analogous +30°. */
export function paletteFromColor(color: string, highContrast = false): IndicatorPalette {
  const base = hexToRgb(color) ?? hexToRgb(getAgentColorHex(color)) ?? { r: 99, g: 102, b: 241 };
  const { h, s, l } = rgbToHsl(base);
  return tokens(h, s, l, h + 30, highContrast, 'agent_color_fallback');
}

interface Bin { w: number; x: number; y: number; s: number; l: number }

/**
 * §4.2 From a picture's RGBA pixels, SAMPLE_SIZE × SAMPLE_SIZE (a smaller or
 * larger buffer is read as square if it is). Transparent pixels are skipped;
 * the rest vote into 24 hue bins of 15°, weighted toward the centre, away
 * from near-black and near-white, and toward vivid colour. §4.3 A picture
 * with too little colour (mean chroma < 0.08) uses the agent colour.
 */
export function paletteFromPixels(data: ArrayLike<number>, fallbackColor: string, highContrast = false): IndicatorPalette {
  const count = Math.floor(data.length / 4);
  const side = Math.round(Math.sqrt(count));
  if (side < 2 || side * side !== count) return paletteFromColor(fallbackColor, highContrast);
  const c0 = (side - 1) / 2;
  const bins: Bin[] = Array.from({ length: HUE_BINS }, () => ({ w: 0, x: 0, y: 0, s: 0, l: 0 }));
  let chromaSum = 0; let voters = 0;
  for (let i = 0; i < count; i++) {
    const a = data[i * 4 + 3];
    if (a < 128) continue;
    const c: Rgb = { r: data[i * 4], g: data[i * 4 + 1], b: data[i * 4 + 2] };
    const chroma = (Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)) / 255;
    const { h, s, l } = rgbToHsl(c);
    voters++; chromaSum += chroma;
    const px = i % side; const py = Math.floor(i / side);
    const rad = Math.hypot(px - c0, py - c0) / (side / 2);
    const maskW = rad <= 0.75 ? 1 : 0.35;
    const midW = l < 0.08 || l > 0.92 ? 0.18 : 1;
    const w = maskW * midW * (0.12 + 0.88 * Math.pow(chroma, 1.35));
    const bin = bins[Math.min(HUE_BINS - 1, Math.floor((((h % 360) + 360) % 360) / (360 / HUE_BINS)))];
    const rad2 = (h * Math.PI) / 180;
    bin.w += w; bin.x += Math.cos(rad2) * w; bin.y += Math.sin(rad2) * w; bin.s += s * w; bin.l += l * w;
  }
  if (voters === 0 || chromaSum / voters < MIN_MEAN_CHROMA) return paletteFromColor(fallbackColor, highContrast);

  const cluster = (i: number) => [i - 1, i, i + 1].map((k) => bins[(k + HUE_BINS) % HUE_BINS]);
  const clusterW = (i: number) => cluster(i).reduce((n, b) => n + b.w, 0);
  const mean = (i: number) => {
    const bs = cluster(i); const w = clusterW(i) || 1;
    const x = bs.reduce((n, b) => n + b.x, 0); const y = bs.reduce((n, b) => n + b.y, 0);
    return { h: ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360, s: bs.reduce((n, b) => n + b.s, 0) / w, l: bs.reduce((n, b) => n + b.l, 0) / w, w: clusterW(i) };
  };
  const total = bins.reduce((n, b) => n + b.w, 0) || 1;
  let peak = 0;
  for (let i = 1; i < HUE_BINS; i++) if (clusterW(i) > clusterW(peak)) peak = i;
  const primary = mean(peak);
  // §4.4 secondary: the next cluster at least 45° away holding at least 22% of the weight; else analogous +30°.
  let secondaryHue = primary.h + 30;
  let best = 0;
  for (let i = 0; i < HUE_BINS; i++) {
    const m = mean(i);
    if (m.w > best && m.w / total >= 0.22 && hueDist(m.h, primary.h) >= 45) { best = m.w; secondaryHue = m.h; }
  }
  return tokens(primary.h, primary.s, primary.l, secondaryHue, highContrast, 'picture');
}

/** A short, stable key for a picture's data URL (its length and an FNV-1a hash), so the cache never holds the URL. */
export function pictureCacheKey(picture: string | null): string | null {
  return picture ? `${picture.length}:${identitySeed(picture).toString(16)}` : null;
}

/** §4.1 All four dimensions and the contract version. */
export function paletteCacheKey(pictureKey: string | null, fallbackColor: string, highContrast: boolean): string {
  return `${pictureKey ?? 'none'}|${fallbackColor}|${highContrast ? 'hc' : 'std'}|${COSMIC_CONTRACT_VERSION}`;
}

/** The LRU's capacity. */
export const PALETTE_CACHE_MAX = 24;

/**
 * A bounded LRU: at most `max` entries, the least recently used evicted
 * first, and every entry that leaves (evicted, replaced or cleared) handed
 * to `dispose` so its sprites can be released.
 */
export class LruCache<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly max: number, private readonly dispose: (value: V, key: string) => void = () => undefined) {}

  get size(): number { return this.map.size; }

  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }

  set(key: string, value: V): void {
    const old = this.map.get(key);
    if (old !== undefined) { this.map.delete(key); if (old !== value) this.dispose(old, key); }
    this.map.set(key, value);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as string;
      const v = this.map.get(oldest) as V;
      this.map.delete(oldest);
      this.dispose(v, oldest);
    }
  }

  keys(): string[] { return [...this.map.keys()]; }

  /** Release everything (unmount). */
  clear(): void {
    const all = [...this.map.entries()];
    this.map.clear();
    for (const [k, v] of all) this.dispose(v, k);
  }
}

/** FNV-1a: a small, stable number from text (the cache key and the default identity). */
export function identitySeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
