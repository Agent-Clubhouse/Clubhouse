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

