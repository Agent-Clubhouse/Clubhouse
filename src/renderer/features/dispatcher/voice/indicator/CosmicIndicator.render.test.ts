/**
 * Containment and the edge fade, measured on what drawFrame actually sends
 * to the canvas (caution 3): a recording 2D context keeps every stamp,
 * fill, stroke, rect and text with its geometry, clip and effective alpha
 * (globalAlpha × the style's alpha, with gradients resolved to where they
 * reach 0). Nothing here reads a label or a constant the drawing ignores.
 */
import { describe, it, expect } from 'vitest';
import { drawFrame, sceneFor, type Scene } from './CosmicIndicator';
import { createClock, stepClock, waveAmplitude, type IndicatorClock, type IndicatorProps, type IndicatorState } from './indicator-state';
import { barTargets, emptyBars, stepBars, type Bars } from './indicator-field';
import { paletteFromColor } from './indicator-palette';
import { makeSprites, type PaletteEntry, type SpriteCanvas } from './indicator-resources';

interface Grad { kind: 'grad'; x: number; y: number; r1: number; stops: Array<{ at: number; alpha: number }> }
interface Pt { x: number; y: number; r: number }
interface Op { kind: string; x: number; y: number; r?: number; alpha: number; sprite: boolean }

const alphaOf = (style: string | Grad): number => {
  if (typeof style !== 'string') return Math.max(...style.stops.map((s) => s.alpha));
  const m = /rgba\(([^)]+)\)/.exec(style);
  return m ? Number(m[1].split(',')[3]) : 1;
};

/** A minimal recording CanvasRenderingContext2D, in CSS pixels (the transform's scale is checked separately). */
function recorder(width: number, height: number) {
  const ops: Op[] = [];
  let path: Pt[] = [];
  const clips: Array<Pt | null> = [];
  let clip: Pt | null = null;
  let scale = 1;
  // The whole transform, so a translation (or skew) that moves the drawing is seen, not just the scale (review LOW-3).
  let transform = [1, 0, 0, 1, 0, 0];
  const sprites = new Set<unknown>();
  const ctx = {
    canvas: { width, height },
    globalAlpha: 1, globalCompositeOperation: 'source-over', lineWidth: 1, font: '', textAlign: 'left', textBaseline: 'alphabetic',
    fillStyle: '#000' as string | Grad, strokeStyle: '#000' as string | Grad,
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) { scale = a; transform = [a, b, c, d, e, f]; },
    clearRect() {}, setLineDash() {}, beginPath() { path = []; }, closePath() {},
    moveTo(x: number, y: number) { path.push({ x, y, r: 0 }); },
    lineTo(x: number, y: number) { path.push({ x, y, r: 0 }); },
    arcTo(x1: number, y1: number, x2: number, y2: number) { path.push({ x: x1, y: y1, r: 0 }, { x: x2, y: y2, r: 0 }); },
    arc(x: number, y: number, r: number) { path.push({ x, y, r }); },
    createRadialGradient(_x0: number, _y0: number, _r0: number, x: number, y: number, r1: number): Grad {
      const g: Grad & { addColorStop: (at: number, c: string) => void } = {
        kind: 'grad', x, y, r1, stops: [], addColorStop: (at, c) => { g.stops.push({ at, alpha: alphaOf(c) }); },
      };
      return g;
    },
    save() { clips.push(clip); },
    restore() { clip = clips.pop() ?? null; },
    clip() { clip = hull(path); },
    fill() { emit('fill', hull(path), ctx.fillStyle, 0); },
    stroke() { emit('stroke', hull(path), ctx.strokeStyle, ctx.lineWidth / 2); },
    fillRect(x: number, y: number, w: number, h: number) {
      emit('rect', hull([{ x, y, r: 0 }, { x: x + w, y: y + h, r: 0 }, { x, y: y + h, r: 0 }, { x: x + w, y, r: 0 }]), ctx.fillStyle, 0);
    },
    fillText(_t: string, x: number, y: number) { const size = Number(/(\d+)px/.exec(ctx.font)?.[1] ?? 10); emit('text', hull([{ x, y, r: size }]), ctx.fillStyle, 0); },
    drawImage(img: unknown, x: number, y: number, w: number, h: number) {
      const isSprite = sprites.has(img);
      push({ kind: isSprite ? 'stamp' : 'image', ...bounded({ x: x + w / 2, y: y + h / 2, r: Math.hypot(w, h) / 2 * (isSprite ? Math.SQRT1_2 : 1) }), alpha: ctx.globalAlpha, sprite: isSprite });
    },
  };
  /** A path's bounding circle about the indicator centre is computed later; keep its farthest points. */
  function hull(pts: Pt[]): Pt { return { x: NaN, y: NaN, r: 0, ...{ pts } } as unknown as Pt; }
  function bounded(p: Pt): Pt { return clip ? { ...p, clip } as Pt : p; }
  function emit(kind: string, h: Pt, style: string | Grad, pad: number) {
    const pts = (h as unknown as { pts: Pt[] }).pts;
    let alpha = ctx.globalAlpha * alphaOf(style);
    // A gradient that ends at alpha 0 paints nothing past its end radius.
    const gradLimit = typeof style !== 'string' && style.stops.at(-1)?.alpha === 0 ? { x: style.x, y: style.y, r: style.r1 } : null;
    if (alpha <= 0) alpha = 0;
    push({ kind, x: NaN, y: NaN, alpha, sprite: false, pts: pts.map((p) => ({ ...p, r: p.r + pad })), gradLimit, clip } as unknown as Op);
  }
  function push(op: Op) { ops.push(op); }
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops, sprites, scale: () => scale, transform: () => transform };
}

/** How far from the centre (cx, cy) an op can light pixels. */
function reach(op: Op, cx: number, cy: number): number {
  const o = op as unknown as { pts?: Pt[]; gradLimit?: Pt | null; clip?: { pts: Pt[] } | null };
  const far = (pts: Pt[]) => Math.max(...pts.map((p) => Math.hypot(p.x - cx, p.y - cy) + p.r));
  let d = o.pts ? far(o.pts) : Math.hypot(op.x - cx, op.y - cy) + (op as unknown as Pt).r;
  if (o.gradLimit) d = Math.min(d, Math.hypot(o.gradLimit.x - cx, o.gradLimit.y - cy) + o.gradLimit.r);
  if (o.clip) d = Math.min(d, far(o.clip.pts));
  return d;
}

function settle(state: IndicatorState, extra: Partial<IndicatorProps>, scene: Scene, seconds: number) {
  const p: IndicatorProps = { state, muted: false, level: 1, reducedMotion: false, picture: null, fallbackColor: 'violet', initials: 'MA', ...extra };
  let clock: IndicatorClock = createClock(state);
  let bars: Bars = emptyBars(scene.layout.bars);
  const frames: Array<{ clock: IndicatorClock; bars: Bars }> = [];
  for (let i = 0; i <= seconds * 60; i++) {
    const next = stepClock(clock, (i * 1000) / 60, p);
    bars = stepBars(bars, barTargets(state, waveAmplitude(next, p), scene.profile, next), next.realClock - clock.realClock, state === 'listen' && p.muted);
    clock = next;
    if (i % 20 === 0) frames.push({ clock, bars });
  }
  return { p, frames };
}

function spriteEntry(rec: ReturnType<typeof recorder>): PaletteEntry {
  const create = (w: number, h: number): SpriteCanvas => {
    const c: SpriteCanvas = { width: w, height: h, getContext: () => ({ createRadialGradient: () => ({ addColorStop() {} }) as unknown as CanvasGradient, fillRect() {}, fillStyle: '' }) };
    rec.sprites.add(c);
    return c;
  };
  const palette = paletteFromColor('violet');
  return { palette, sprites: makeSprites(palette, create) };
}

const VIEWPORTS: Array<[number, number, number]> = [[48, 48, 1], [96, 96, 2], [140, 140, 2], [260, 260, 1], [320, 320, 2], [390, 390, 3], [430, 430, 2], [900, 240, 1], [240, 900, 2]];
const CASES: Array<[IndicatorState, Partial<IndicatorProps>]> = [
  ['speak', { level: 1 }], ['listen', { level: 1 }], ['think', { approvalPending: true }], ['listen', { muted: true }], ['idle', {}],
];

describe.each(VIEWPORTS)('rendered frame in a %i × %i box at DPR %i', (w, h, dpr) => {
  const scene = sceneFor(w, h, dpr, 1208, 7)!;
  const L = scene.layout;

  it.each(CASES)('%s %o: nothing visible reaches r = 0.88, and nothing leaves the backing canvas', (state, extra) => {
    const { p, frames } = settle(state, extra, scene, 4);
    for (const withSprites of [true, false]) {
      for (const f of frames) {
        const rec = recorder(Math.round(w * scene.scale), Math.round(h * scene.scale));
        drawFrame(rec.ctx, scene, f.clock, f.bars, p, withSprites ? spriteEntry(rec) : null, null);
        expect(rec.scale()).toBe(scene.scale);
        // A uniform scale with no skew, so device position = scale × CSS position + translation.
        const [a, b, c, dd, tx, ty] = rec.transform();
        expect([a, b, c, dd]).toEqual([scene.scale, 0, 0, scene.scale]);
        const visible = rec.ops.filter((o) => o.alpha > 0);
        expect(visible.length).toBeGreaterThan(10);
        for (const o of visible) {
          const d = reach(o, L.cx, L.cy);
          expect(d, `${o.kind} reaches ${d.toFixed(2)} > ${L.outerR.toFixed(2)}`).toBeLessThanOrEqual(L.outerR + 1e-6);
          // In device pixels, translation included, inside the canvas (B3: no overflow).
          expect((L.cx - d) * scene.scale + tx).toBeGreaterThanOrEqual(-1e-6);
          expect((L.cy - d) * scene.scale + ty).toBeGreaterThanOrEqual(-1e-6);
          expect((L.cx + d) * scene.scale + tx).toBeLessThanOrEqual(rec.ctx.canvas.width + 1e-6);
          expect((L.cy + d) * scene.scale + ty).toBeLessThanOrEqual(rec.ctx.canvas.height + 1e-6);
        }
      }
    }
  });

  it('fades the dust radially: dust does reach the rim band, but only faintly', () => {
    const { p, frames } = settle('speak', { level: 1 }, scene, 4);
    let rim = 0; let rimMax = 0; let innerMax = 0;
    for (const f of frames) {
      const rec = recorder(w, h);
      drawFrame(rec.ctx, scene, f.clock, f.bars, p, spriteEntry(rec), null);
      for (const o of rec.ops.filter((x) => x.sprite)) {
        const u = reach(o, L.cx, L.cy) / L.outerR;
        if (u > 0.95) { if (o.alpha > 0) rim++; rimMax = Math.max(rimMax, o.alpha); }
        if (u < 0.75) innerMax = Math.max(innerMax, o.alpha);
      }
    }
    expect(rim).toBeGreaterThan(0);
    expect(innerMax).toBeGreaterThan(0.5);
    expect(rimMax).toBeLessThan(innerMax * 0.35);
  });
});

describe('the void and sanctuary gradients', () => {
  it('end at alpha 0 within r = 0.88', () => {
    const scene = sceneFor(320, 320, 1, 1208, 7)!;
    const { p, frames } = settle('idle', {}, scene, 1);
    const rec = recorder(320, 320);
    drawFrame(rec.ctx, scene, frames.at(-1)!.clock, frames.at(-1)!.bars, p, null, null);
    const grads = rec.ops.map((o) => (o as unknown as { gradLimit: Pt | null }).gradLimit).filter(Boolean) as Pt[];
    expect(grads.length).toBeGreaterThanOrEqual(3);
    for (const g of grads) expect(Math.hypot(g.x - scene.layout.cx, g.y - scene.layout.cy) + g.r).toBeLessThanOrEqual(scene.layout.outerR + 1e-6);
  });
});
