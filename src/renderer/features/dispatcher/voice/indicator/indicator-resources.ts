/**
 * Bounded memory for the indicator (#5173, contract §4.1 and the clarified
 * bounds): soft dust sprites of a fixed size per palette, held in a bounded
 * LRU that releases an entry's sprites when it is evicted and everything on
 * unmount; and a backing canvas capped in DPR and side length.
 */
import { LruCache, PALETTE_CACHE_MAX, rgbCss, type IndicatorPalette, type Rgb } from './indicator-palette';

/** A canvas as far as these sprites need one; tests give a fake. */
export interface SpriteCanvas {
  width: number;
  height: number;
  getContext(kind: '2d'): Pick<CanvasRenderingContext2D, 'createRadialGradient' | 'fillRect' | 'fillStyle'> | null;
}

export type CreateCanvas = (width: number, height: number) => SpriteCanvas;

/** Each sprite is this many pixels square: 3 per palette, at most PALETTE_CACHE_MAX palettes. */
export const SPRITE_PX = 32;
export const MAX_DPR = 2;
/** The backing canvas never exceeds this many pixels on a side. */
export const MAX_BACKING_PX = 1080;

export interface Sprites { deep: SpriteCanvas; primary: SpriteCanvas; flare: SpriteCanvas }

export interface PaletteEntry { palette: IndicatorPalette; sprites: Sprites | null }

function sprite(create: CreateCanvas, color: Rgb): SpriteCanvas {
  const c = create(SPRITE_PX, SPRITE_PX);
  const ctx = c.getContext('2d');
  if (ctx) {
    const mid = SPRITE_PX / 2;
    const g = ctx.createRadialGradient(mid, mid, 0, mid, mid, mid);
    g.addColorStop(0, rgbCss(color, 1));
    g.addColorStop(0.35, rgbCss(color, 0.45));
    // A soft disc that is fully clear at its rim: no square edge when stamped.
    g.addColorStop(1, rgbCss(color, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, SPRITE_PX, SPRITE_PX);
  }
  return c;
}

export function makeSprites(palette: IndicatorPalette, create: CreateCanvas): Sprites {
  return { deep: sprite(create, palette.deep), primary: sprite(create, palette.primary), flare: sprite(create, palette.flare) };
}

/** Give a sprite's pixels back: a zero-sized canvas holds no bitmap. */
export function releaseSprites(s: Sprites | null): void {
  if (!s) return;
  for (const c of [s.deep, s.primary, s.flare]) { c.width = 0; c.height = 0; }
}

/** A palette store for one indicator: bounded, releasing sprites on eviction and on clear (unmount). */
export function createPaletteStore(max = PALETTE_CACHE_MAX): LruCache<PaletteEntry> {
  return new LruCache<PaletteEntry>(max, (entry) => releaseSprites(entry.sprites));
}

/** The backing canvas for a box: DPR capped at 2, and no side above MAX_BACKING_PX. */
export function backingSize(width: number, height: number, devicePixelRatio: number): { width: number; height: number; scale: number } {
  const w = Number.isFinite(width) ? Math.max(0, width) : 0;
  const h = Number.isFinite(height) ? Math.max(0, height) : 0;
  let scale = Math.min(MAX_DPR, Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1);
  const longest = Math.max(w, h) * scale;
  if (longest > MAX_BACKING_PX) scale *= MAX_BACKING_PX / longest;
  return { width: Math.max(1, Math.floor(w * scale)), height: Math.max(1, Math.floor(h * scale)), scale };
}
