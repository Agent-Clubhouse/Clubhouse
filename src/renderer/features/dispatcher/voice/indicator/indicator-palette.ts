export interface Rgb { r: number; g: number; b: number }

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

/** A short, stable key for a picture's data URL (its length and an FNV-1a hash), so the cache never holds the URL. */
export function pictureCacheKey(picture: string | null): string | null {
  return picture ? `${picture.length}:${identitySeed(picture).toString(16)}` : null;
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
