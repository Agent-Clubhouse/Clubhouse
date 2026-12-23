/**
 * Cosmic V3 defocus (bokeh) sprites and palette store.
 *
 * V2's dust sprites are crisp star-dust (bright core, whisper halo). Depth of
 * field needs a second, flat-topped soft disc per tint: motes far from the face
 * plane cross-fade from the crisp sprite to this one while growing and dimming,
 * which reads as focus falling off with depth. V2's sprite code is reused as is.
 */
import { LruCache, PALETTE_CACHE_MAX } from '../indicator/indicator-palette';
import {
  MOTE_TINTS_V2,
  makeRadialSprite,
  makeSpritesV2,
  releaseSpritesV2,
  type IndicatorV2Palette,
  type PaletteEntryV2,
  type SpritesV2,
} from '../indicator-v2/indicator-v2-palette';
import type { CreateCanvas } from '../indicator/indicator-resources';
import { COSMIC_ORBITAL_SPEC } from '../../../../../shared/voice/cosmic-orbital-spec';

/** A V2 palette entry plus its defocus sprites (null when offscreen canvases are unavailable). */
export interface PaletteEntryV3 extends PaletteEntryV2 {
  soft?: SpritesV2 | null;
}

/** Blur at which a mote starts cross-fading to its defocus sprite, and where it is fully soft. */
export const SOFT_FROM = COSMIC_ORBITAL_SPEC.depthCues.focus.softFrom;
export const SOFT_TO = COSMIC_ORBITAL_SPEC.depthCues.focus.softTo;

export function makeDefocusSpritesV3(palette: IndicatorV2Palette, create: CreateCanvas): SpritesV2 {
  // Flat-topped disc with a soft shoulder: no bright core, so it reads as out of focus, not as a glow.
  const peak = palette.mode === 'dark' ? 0.62 : 0.58;
  const out = {} as SpritesV2;
  for (const tint of MOTE_TINTS_V2) out[tint] = makeRadialSprite(create, palette[tint], [[0, peak], [0.5, peak * 0.86], [0.78, peak * 0.34], [1, 0]]);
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
