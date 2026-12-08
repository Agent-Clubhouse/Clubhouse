import { describe, it, expect } from 'vitest';
import {
  ATTENTION, CONTRAST_HIGH, CONTRAST_STD, LruCache, PALETTE_CACHE_MAX, SAMPLE_SIZE, contrastOnBlack, hexToRgb, identitySeed, isLocalPicture,
  paletteCacheKey, paletteFromColor, paletteFromPixels, pictureCacheKey, rgbToHsl, type Rgb,
} from './indicator-palette';

/** A SAMPLE_SIZE² RGBA buffer: `centre` inside radius `r` (fraction of half), `edge` outside. */
function picture(centre: Rgb, edge: Rgb, r = 0.6, alpha = 255): Uint8ClampedArray {
  const n = SAMPLE_SIZE; const out = new Uint8ClampedArray(n * n * 4); const c0 = (n - 1) / 2;
  for (let i = 0; i < n * n; i++) {
    const d = Math.hypot((i % n) - c0, Math.floor(i / n) - c0) / (n / 2);
    const c = d <= r ? centre : edge;
    out.set([c.r, c.g, c.b, alpha], i * 4);
  }
  return out;
}

const hue = (c: Rgb) => rgbToHsl(c).h;
const gap = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
const orange = { r: 240, g: 120, b: 30 };
const blue = { r: 40, g: 90, b: 220 };
const grey = { r: 120, g: 120, b: 122 };

describe('local pictures only', () => {
  it.each([
    ['data:image/png;base64,iVBORw0KGgo=', true], ['blob:file:///1234', true],
    ['https://example.com/a.png', false], ['http://localhost/a.png', false], ['file:///Users/x/a.png', false],
    ['data:image/svg+xml;base64,PHN2Zz4=', false], ['data:text/html;base64,PGh0bWw+', false], ['', false],
  ])('%s → %s', (url, ok) => expect(isLocalPicture(url)).toBe(ok));
});

describe('§4.2 extraction', () => {
  it('takes the centre-weighted dominant hue as primary', () => {
    // Orange in the middle (39% of the pixels), blue around it (61%): the centre mask makes orange win.
    const p = paletteFromPixels(picture(orange, blue, 0.7), 'indigo');
    expect(p.source).toBe('picture');
    expect(gap(hue(p.primary), hue(orange))).toBeLessThan(12);
  });

  it('takes a second cluster ≥45° away with ≥22% of the weight as secondary, else primary +30°', () => {
    const two = paletteFromPixels(picture(orange, blue, 0.75), 'indigo');
    expect(gap(hue(two.secondary), hue(blue))).toBeLessThan(15);
    const one = paletteFromPixels(picture(orange, orange), 'indigo');
    expect(gap(hue(one.secondary), (hue(one.primary) + 30) % 360)).toBeLessThan(6);
  });

  it('meets WCAG on black: 4.6:1, or 7:1 in high contrast', () => {
    const dark = { r: 30, g: 20, b: 90 };
    expect(contrastOnBlack(paletteFromPixels(picture(dark, dark), 'indigo').primary)).toBeGreaterThanOrEqual(CONTRAST_STD);
    expect(contrastOnBlack(paletteFromPixels(picture(dark, dark), 'indigo', true).primary)).toBeGreaterThanOrEqual(CONTRAST_HIGH);
    expect(contrastOnBlack(paletteFromColor('violet', true).primary)).toBeGreaterThanOrEqual(CONTRAST_HIGH);
  });

  it('derives deep (L 16–22%), flare (L 88–92%, hue −6°) and the amber attention colour', () => {
    const p = paletteFromPixels(picture(orange, orange), 'indigo');
    expect(rgbToHsl(p.deep).l).toBeGreaterThanOrEqual(0.16);
    expect(rgbToHsl(p.deep).l).toBeLessThanOrEqual(0.22);
    expect(rgbToHsl(p.flare).l).toBeGreaterThanOrEqual(0.875);
    expect(rgbToHsl(p.flare).l).toBeLessThanOrEqual(0.925);
    expect(p.attention).toEqual(ATTENTION);
    expect(hexToRgb('#f5b942')).toEqual(ATTENTION);
  });

  it('§4.3 uses the agent colour for an achromatic, transparent or wrongly sized picture', () => {
    expect(paletteFromPixels(picture(grey, grey), 'emerald')).toEqual(paletteFromColor('emerald'));
    expect(paletteFromPixels(picture(orange, orange, 1, 0), 'rose')).toEqual(paletteFromColor('rose'));
    expect(paletteFromPixels(new Uint8ClampedArray(12), 'rose')).toEqual(paletteFromColor('rose'));
    expect(paletteFromColor('rose').source).toBe('agent_color_fallback');
  });

  it('reads an AGENT_COLORS id or a hex, and falls back to indigo', () => {
    expect(gap(hue(paletteFromColor('rose').primary), hue(hexToRgb('#f43f5e')!))).toBeLessThan(6);
    expect(paletteFromColor('nonsense')).toEqual(paletteFromColor('indigo'));
  });
});

describe('§4.1 cache key and bounded LRU (clarification 4)', () => {
  it('keys on all four dimensions and the version', () => {
    expect(paletteCacheKey(null, '#10b981', false)).toBe('none|#10b981|std|cosmic-v1-1208');
    expect(paletteCacheKey('12:ab', 'rose', true)).toBe('12:ab|rose|hc|cosmic-v1-1208');
  });

  it('the same picture with a new fallback colour gets a new key, so an achromatic picture shows the new colour', () => {
    const pic = 'data:image/png;base64,iVBORw0KGgo=';
    const k = pictureCacheKey(pic);
    expect(paletteCacheKey(k, 'rose', false)).not.toBe(paletteCacheKey(k, 'teal', false));
    const cache = new LruCache<ReturnType<typeof paletteFromColor>>(PALETTE_CACHE_MAX);
    const achromatic = picture(grey, grey);
    for (const color of ['rose', 'teal']) {
      const key = paletteCacheKey(k, color, false);
      if (!cache.get(key)) cache.set(key, paletteFromPixels(achromatic, color));
    }
    expect(cache.get(paletteCacheKey(k, 'teal', false))).toEqual(paletteFromColor('teal'));
    expect(cache.get(paletteCacheKey(k, 'rose', false))).toEqual(paletteFromColor('rose'));
  });

  it('never holds the picture itself in its key', () => {
    const pic = `data:image/png;base64,${'A'.repeat(5000)}`;
    expect(pictureCacheKey(pic)!.length).toBeLessThan(20);
  });

  it('holds at most its capacity, evicting the least recently used and disposing it', () => {
    const disposed: string[] = [];
    const cache = new LruCache<number>(PALETTE_CACHE_MAX, (_v, k) => disposed.push(k));
    for (let i = 0; i < PALETTE_CACHE_MAX; i++) cache.set(`k${i}`, i);
    cache.get('k0');
    cache.set('new', 99);
    expect(cache.size).toBe(PALETTE_CACHE_MAX);
    expect(disposed).toEqual(['k1']);
    for (let i = 0; i < 100; i++) cache.set(`x${i}`, i);
    expect(cache.size).toBe(PALETTE_CACHE_MAX);
    expect(disposed).toHaveLength(101);
  });

  it('disposes a replaced entry and everything on clear', () => {
    const disposed: number[] = [];
    const cache = new LruCache<number>(4, (v) => disposed.push(v));
    cache.set('a', 1); cache.set('a', 2);
    expect(disposed).toEqual([1]);
    cache.set('b', 3);
    cache.clear();
    expect(disposed.sort()).toEqual([1, 2, 3]);
    expect(cache.size).toBe(0);
  });
});

describe('identity seed', () => {
  it('is stable and distinct', () => {
    expect(identitySeed('a')).toBe(identitySeed('a'));
    expect(identitySeed('a')).not.toBe(identitySeed('b'));
  });
});
