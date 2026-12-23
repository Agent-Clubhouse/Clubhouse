import { describe, expect, it } from 'vitest';
import {
  MOTE_TINTS_V2,
  backdropFromRgb,
  contrastBetween,
  makeSpritesV2,
  paletteV2CacheKey,
  paletteV2FromColor,
  paletteV2FromPixels,
  parseCssColor,
} from './indicator-v2-palette';
import type { SpriteCanvas } from '../indicator/indicator-resources';
import { rgbToHsl } from '../indicator/indicator-palette';
import { createPaletteStoreV3 } from '../indicator-v3/indicator-v3-sprites';
import {
  MAX_BACKING_PIXELS_V2,
  MAX_BACKING_PX_V2,
  backingSizeV2,
  layoutForV2,
} from './indicator-v2-state';

function fakeCreateCanvas() {
  const made: SpriteCanvas[] = [];
  const create = (w: number, h: number): SpriteCanvas => {
    const c: SpriteCanvas = {
      width: w,
      height: h,
      getContext: () => ({
        createRadialGradient: () => ({ addColorStop() {} }) as unknown as CanvasGradient,
        fillRect() {},
        fillStyle: '',
      }),
    };
    made.push(c);
    return c;
  };
  return { create, made };
}

function hueDist(a: number, b: number): number {
  const d = Math.abs(((a % 360) + 360) % 360 - (((b % 360) + 360) % 360));
  return Math.min(d, 360 - d);
}

describe('Cosmic V2 backdrop-aware palette and backing bounds', () => {
  it('parses rgb(), rgba(), hex, and Clubhouse space-separated RGB CSS variables while rejecting transparent', () => {
    expect(parseCssColor('rgb(11, 26, 36)')).toEqual({ r: 11, g: 26, b: 36 });
    expect(parseCssColor('rgba(12, 53, 48, 0.9)')).toEqual({ r: 12, g: 53, b: 48 });
    expect(parseCssColor('rgba(0, 0, 0, 0)')).toBeNull();
    expect(parseCssColor('transparent')).toBeNull();
    expect(parseCssColor('30 30 46')).toEqual({ r: 30, g: 30, b: 46 });
    expect(parseCssColor('#0b1a24')).toEqual({ r: 11, g: 26, b: 36 });
  });

  it('meets WCAG contrast against the actual dark navy, Aurora teal, and light backdrops', () => {
    const auroraNavy = backdropFromRgb({ r: 0x0b, g: 0x1a, b: 0x24 });
    const auroraTeal = backdropFromRgb({ r: 0x0c, g: 0x35, b: 0x30 });
    const lightLatte = backdropFromRgb({ r: 0xef, g: 0xf1, b: 0xf5 });

    for (const bg of [auroraNavy, auroraTeal, lightLatte]) {
      const std = paletteV2FromColor('cyan', false, bg);
      const hc = paletteV2FromColor('cyan', true, bg);
      expect(contrastBetween(std.primary, bg.rgb)).toBeGreaterThanOrEqual(4.6);
      expect(contrastBetween(hc.primary, bg.rgb)).toBeGreaterThanOrEqual(7.0);
    }

    // Light backdrop switches compositing to source-over with darker saturated tints.
    const onLight = paletteV2FromColor('sky', false, lightLatte);
    expect(onLight.mode).toBe('light');
    expect(onLight.composite).toBe('source-over');
    expect(rgbToHsl(onLight.primary).l).toBeLessThan(0.5);

    // Dark backdrop uses additive compositing with no muddy L < 25% tints.
    const onDark = paletteV2FromColor('cyan', false, auroraNavy);
    expect(onDark.mode).toBe('dark');
    expect(onDark.composite).toBe('lighter');
    for (const tint of MOTE_TINTS_V2) {
      expect(rgbToHsl(onDark[tint]).l).toBeGreaterThan(0.45);
    }
  });

  it('shifts hue away from a chromatic teal backdrop when avatar hue collides with it', () => {
    const auroraTeal = backdropFromRgb({ r: 0x0c, g: 0x35, b: 0x30 }); // hue ~173 deg
    const pal = paletteV2FromColor('#14b8a6', false, auroraTeal); // teal ~173 deg
    expect(hueDist(rgbToHsl(pal.primary).h, auroraTeal.hue)).toBeGreaterThanOrEqual(20);
    expect(contrastBetween(pal.primary, auroraTeal.rgb)).toBeGreaterThanOrEqual(4.6);
  });

  it('extracts multi-colour tokens from local RGBA picture pixels and keys the LRU by backdrop', () => {
    const side = 16;
    const rgba = new Uint8ClampedArray(side * side * 4);
    for (let i = 0; i < side * side; i++) {
      // Half vivid cyan, quarter warm violet, quarter golden highlight.
      const r = i % 4 === 0 ? 255 : i % 4 === 1 ? 180 : 40;
      const g = i % 4 === 0 ? 200 : i % 4 === 1 ? 90 : 210;
      const b = i % 4 === 0 ? 60 : 245;
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = 255;
    }
    const bgDark = backdropFromRgb({ r: 11, g: 26, b: 36 });
    const bgLight = backdropFromRgb({ r: 245, g: 240, b: 232 });
    const pal = paletteV2FromPixels(rgba, 'indigo', false, bgDark);
    expect(pal.source).toBe('picture');
    expect(paletteV2CacheKey('k:1', 'indigo', false, bgDark.key)).not.toBe(
      paletteV2CacheKey('k:1', 'indigo', false, bgLight.key),
    );
  });

  it('releases all 5 sprite canvases on LRU eviction and clear', () => {
    const { create, made } = fakeCreateCanvas();
    const store = createPaletteStoreV3(2);
    const palA = paletteV2FromColor('cyan');
    const palB = paletteV2FromColor('violet');
    const palC = paletteV2FromColor('emerald');
    store.set('a', { palette: palA, sprites: makeSpritesV2(palA, create) });
    store.set('b', { palette: palB, sprites: makeSpritesV2(palB, create) });
    expect(made).toHaveLength(10);
    // Evicts 'a'
    store.set('c', { palette: palC, sprites: makeSpritesV2(palC, create) });
    for (let i = 0; i < 5; i++) {
      expect(made[i].width).toBe(0);
      expect(made[i].height).toBe(0);
    }
    for (let i = 5; i < 15; i++) {
      expect(made[i].width).toBeGreaterThan(0);
    }
    store.clear();
    for (const c of made) {
      expect(c.width).toBe(0);
      expect(c.height).toBe(0);
    }
  });

  it('caps backingSizeV2 by DPR <= 2, longest side <= 2400, and total pixel count <= 2.4M', () => {
    // 1200x400 desktop stage at DPR 2 fits crisp at full 2400x800 (1.92M px).
    const stage = backingSizeV2(1200, 400, 2);
    expect(stage.width).toBe(2400);
    expect(stage.height).toBe(800);
    expect(stage.scale).toBe(2);

    // Oversized square (1600x1600 @ DPR 2 -> 10.24M raw px) is capped cleanly by MAX_BACKING_PIXELS_V2.
    const huge = backingSizeV2(1600, 1600, 2);
    expect(huge.width).toBeLessThanOrEqual(MAX_BACKING_PX_V2);
    expect(huge.height).toBeLessThanOrEqual(MAX_BACKING_PX_V2);
    expect(huge.width * huge.height).toBeLessThanOrEqual(MAX_BACKING_PIXELS_V2);

    // Wide ultrawide (2000x500 @ DPR 3 -> DPR clamped to 2, longest side clamped to 2400).
    const ultra = backingSizeV2(2000, 500, 3);
    expect(ultra.width).toBeLessThanOrEqual(MAX_BACKING_PX_V2);
    expect(ultra.width * ultra.height).toBeLessThanOrEqual(MAX_BACKING_PIXELS_V2);

    // Below minimum indicator size returns null layout.
    expect(layoutForV2(47, 47)).toBeNull();
    const L = layoutForV2(1160, 400)!;
    // Avatar centred strictly on field centre (no v1 -0.1 vertical offset).
    expect(L.cx).toBe(580);
    expect(L.cy).toBe(200);
    expect(L.pictureR * 2).toBeGreaterThanOrEqual(104);
    expect(L.pictureR * 2).toBeLessThanOrEqual(128);
  });
});
