/**
 * Cosmic V3 defocus (bokeh) sprites and palette store.
 *
 * V2's dust sprites are crisp star-dust (bright core, whisper halo). Depth of
 * field needs a second, flat-topped soft disc per tint: motes far from the face
 * plane cross-fade from the crisp sprite to this one while growing and dimming,
 * which reads as focus falling off with depth. V2's sprite code is reused as is.
 */
import { LruCache } from '../indicator/indicator-palette';
import {
  MOTE_TINTS_V2,
  PALETTE_CACHE_MAX,
  SPRITE_PX,
  makeSpritesV2,
  releaseSpritesV2,
  rgbCss,
  type BackdropMode,
  type IndicatorV2Palette,
  type PaletteEntryV2,
  type SpritesV2,
} from '../indicator-v2/indicator-v2-palette';
import type { CreateCanvas, SpriteCanvas } from '../indicator/indicator-resources';
import { COSMIC_ORBITAL_SPEC } from '../../../../../shared/voice/cosmic-orbital-spec';

/** A V2 palette entry plus its defocus sprites (null when offscreen canvases are unavailable). */
export interface PaletteEntryV3 extends PaletteEntryV2 {
  soft?: SpritesV2 | null;
}

/** Blur at which a mote starts cross-fading to its defocus sprite, and where it is fully soft. */
export const SOFT_FROM = COSMIC_ORBITAL_SPEC.depthCues.focus.softFrom;
export const SOFT_TO = COSMIC_ORBITAL_SPEC.depthCues.focus.softTo;

function makeSoftSprite(create: CreateCanvas, color: IndicatorV2Palette['primary'], mode: BackdropMode): SpriteCanvas {
  const c = create(SPRITE_PX, SPRITE_PX);
  const ctx = c.getContext('2d');
  if (ctx) {
    const mid = SPRITE_PX / 2;
    const g = ctx.createRadialGradient(mid, mid, 0, mid, mid, mid);
    // Flat-topped disc with a soft shoulder: no bright core, so it reads as out of focus, not as a glow.
    const peak = mode === 'dark' ? 0.62 : 0.58;
    g.addColorStop(0, rgbCss(color, peak));
    g.addColorStop(0.5, rgbCss(color, peak * 0.86));
    g.addColorStop(0.78, rgbCss(color, peak * 0.34));
    g.addColorStop(1, rgbCss(color, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, SPRITE_PX, SPRITE_PX);
  }
  return c;
}

export function makeDefocusSpritesV3(palette: IndicatorV2Palette, create: CreateCanvas): SpritesV2 {
  const out = {} as SpritesV2;
  for (const tint of MOTE_TINTS_V2) out[tint] = makeSoftSprite(create, palette[tint], palette.mode);
  return out;
}

/** Build both sprite sets for a palette. */
export function makeEntryV3(palette: IndicatorV2Palette, create: CreateCanvas): PaletteEntryV3 {
  return { palette, sprites: makeSpritesV2(palette, create), soft: makeDefocusSpritesV3(palette, create) };
}

/** Bounded LRU of palette entries that releases BOTH sprite sets on eviction or clear. */
export function createPaletteStoreV3(max = PALETTE_CACHE_MAX): LruCache<PaletteEntryV3> {
  return new LruCache<PaletteEntryV3>(max, (entry) => {
    releaseSpritesV2(entry.sprites);
    releaseSpritesV2(entry.soft ?? null);
  });
}
