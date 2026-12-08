import { describe, it, expect, vi } from 'vitest';
import { PALETTE_CACHE_MAX, paletteFromColor } from './indicator-palette';
import { MAX_BACKING_PX, MAX_DPR, SPRITE_PX, backingSize, createPaletteStore, makeSprites, releaseSprites, type SpriteCanvas } from './indicator-resources';

function fakeCanvases() {
  const made: SpriteCanvas[] = [];
  const create = (width: number, height: number): SpriteCanvas => {
    const c: SpriteCanvas = {
      width, height,
      getContext: () => ({ createRadialGradient: () => ({ addColorStop: vi.fn() }) as unknown as CanvasGradient, fillRect: vi.fn(), fillStyle: '' }),
    };
    made.push(c);
    return c;
  };
  const live = () => made.filter((c) => c.width > 0 && c.height > 0);
  return { create, made, live };
}

describe('sprites (clarification 4: bounded)', () => {
  it('makes three fixed-size sprites per palette', () => {
    const f = fakeCanvases();
    makeSprites(paletteFromColor('rose'), f.create);
    expect(f.made).toHaveLength(3);
    for (const c of f.made) expect([c.width, c.height]).toEqual([SPRITE_PX, SPRITE_PX]);
  });

  it('releases sprites when their palette is evicted', () => {
    const f = fakeCanvases();
    const store = createPaletteStore();
    for (let i = 0; i < PALETTE_CACHE_MAX + 5; i++) {
      store.set(`k${i}`, { palette: paletteFromColor('rose'), sprites: makeSprites(paletteFromColor('rose'), f.create) });
    }
    expect(store.size).toBe(PALETTE_CACHE_MAX);
    // Only the entries still cached hold pixels: never more than 3 × the cap.
    expect(f.live()).toHaveLength(PALETTE_CACHE_MAX * 3);
    expect(f.made.length - f.live().length).toBe(5 * 3);
  });

  it('releases every sprite on unmount (clear)', () => {
    const f = fakeCanvases();
    const store = createPaletteStore();
    for (let i = 0; i < 4; i++) store.set(`k${i}`, { palette: paletteFromColor('teal'), sprites: makeSprites(paletteFromColor('teal'), f.create) });
    store.clear();
    expect(f.live()).toHaveLength(0);
    expect(store.size).toBe(0);
  });

  it('tolerates an entry without sprites', () => {
    expect(() => releaseSprites(null)).not.toThrow();
  });
});

describe('backing canvas (framebuffer bound)', () => {
  it('caps DPR at 2', () => {
    expect(backingSize(300, 300, 3)).toEqual({ width: 600, height: 600, scale: MAX_DPR });
    expect(backingSize(300, 200, 1)).toEqual({ width: 300, height: 200, scale: 1 });
  });

  it('never exceeds MAX_BACKING_PX on a side, however large the box', () => {
    const b = backingSize(4000, 2500, 2);
    expect(Math.max(b.width, b.height)).toBeLessThanOrEqual(MAX_BACKING_PX);
    expect(b.width / b.height).toBeCloseTo(4000 / 2500, 2);
  });

  it('is at least 1×1 for an unmeasured box', () => {
    expect(backingSize(0, Number.NaN, Number.NaN)).toEqual({ width: 1, height: 1, scale: 1 });
  });
});
