import { describe, it, expect } from 'vitest';
import { hexToRgb, identitySeed, isLocalPicture, paletteFromColor, paletteFromPixels, rgbToHsl, type Rgb } from './indicator-palette';

/** An RGBA buffer filled with colours in the given proportions. */
function pixels(parts: Array<[Rgb, number, number?]>): Uint8ClampedArray {
  const total = parts.reduce((n, [, count]) => n + count, 0);
  const out = new Uint8ClampedArray(total * 4);
  let i = 0;
  for (const [c, count, alpha = 255] of parts) {
    for (let k = 0; k < count; k++) { out[i++] = c.r; out[i++] = c.g; out[i++] = c.b; out[i++] = alpha; }
  }
  return out;
}

const hue = (c: Rgb) => rgbToHsl(c).h;
const hueGap = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };

describe('only local pictures', () => {
  it.each([
    ['data:image/png;base64,iVBORw0KGgo=', true],
    ['data:image/jpeg;base64,/9j/4AAQ', true],
    ['blob:file:///1234', true],
    ['https://example.com/a.png', false],
    ['http://localhost/a.png', false],
    ['file:///Users/x/a.png', false],
    ['data:text/html;base64,PGh0bWw+', false],
    ['data:image/svg+xml;base64,PHN2Zz4=', false],
    ['', false],
  ])('%s → %s', (url, ok) => {
    expect(isLocalPicture(url)).toBe(ok);
  });

  it('rejects nothing-values', () => {
    expect(isLocalPicture(null)).toBe(false);
    expect(isLocalPicture(undefined)).toBe(false);
  });
});

describe('palette from the agent colour', () => {
  it('reads an AGENT_COLORS id or a hex, and falls back for anything else', () => {
    expect(paletteFromColor('rose').source).toBe('color');
    expect(hueGap(hue(paletteFromColor('rose').primary), hue(hexToRgb('#f43f5e')!))).toBeLessThan(6);
    expect(hueGap(hue(paletteFromColor('#10b981').primary), hue(hexToRgb('#10b981')!))).toBeLessThan(6);
    expect(paletteFromColor('not-a-colour').primary).toEqual(paletteFromColor('indigo').primary);
  });

  it('keeps the void dark and the glow light', () => {
    const p = paletteFromColor('teal');
    expect(rgbToHsl(p.void).l).toBeLessThan(0.08);
    expect(rgbToHsl(p.glow).l).toBeGreaterThan(0.7);
  });
});

describe('palette from picture pixels', () => {
  const orange = { r: 240, g: 120, b: 30 };
  const blue = { r: 40, g: 90, b: 220 };

  it('takes the dominant vivid colour as primary and a different hue as accent', () => {
    const p = paletteFromPixels(pixels([[orange, 600], [blue, 200]]), 'indigo');
    expect(p.source).toBe('picture');
    expect(hueGap(hue(p.primary), hue(orange))).toBeLessThan(8);
    expect(hueGap(hue(p.accent), hue(blue))).toBeLessThan(8);
  });

  it('lets a vivid subject outweigh a grey, white, black or transparent background', () => {
    const p = paletteFromPixels(pixels([
      [{ r: 128, g: 128, b: 128 }, 500], [{ r: 255, g: 255, b: 255 }, 400], [{ r: 0, g: 0, b: 0 }, 400],
      [blue, 10, 0], [orange, 60],
    ]), 'indigo');
    expect(p.source).toBe('picture');
    expect(hueGap(hue(p.primary), hue(orange))).toBeLessThan(8);
  });

  it('falls back to the agent colour when the picture has too little colour', () => {
    const grey = paletteFromPixels(pixels([[{ r: 120, g: 120, b: 125 }, 1024]]), 'emerald');
    expect(grey).toEqual(paletteFromColor('emerald'));
    expect(paletteFromPixels(new Uint8ClampedArray(0), 'rose')).toEqual(paletteFromColor('rose'));
  });

  it('gives a one-colour picture an accent turned from its hue', () => {
    const p = paletteFromPixels(pixels([[orange, 400]]), 'indigo');
    expect(hueGap(hue(p.accent), hue(p.primary))).toBeGreaterThan(20);
  });

  it('is the same for the same pixels', () => {
    const data = pixels([[orange, 300], [blue, 300]]);
    expect(paletteFromPixels(data, 'indigo')).toEqual(paletteFromPixels(data, 'indigo'));
  });
});

describe('identity seed', () => {
  it('is stable and differs between identities', () => {
    expect(identitySeed('agent_1')).toBe(identitySeed('agent_1'));
    expect(identitySeed('agent_1')).not.toBe(identitySeed('agent_2'));
  });
});
