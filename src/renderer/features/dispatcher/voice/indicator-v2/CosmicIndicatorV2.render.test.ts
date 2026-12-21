/**
 * Render-level verification of Cosmic V2: records every Canvas2D operation emitted
 * by drawFrameV2 across desktop wide, square, pill, and tall viewports to assert:
 * - No black void disc, no black sanctuary, no waveform bars/rects, no stroked ripples.
 * - Strict two-bucket depth ordering around the opaque avatar disc (z < 0 before,
 *   z >= 0 after; never rear + inside-disc drawn after the avatar).
 * - Strict elliptical containment: zero operations light pixels beyond (rx, ry).
 */
import { describe, expect, it } from 'vitest';
import { createRecorder } from '../../../../../../test/cosmic-indicator-canvas-recorder';
import { createClock, stepClock, type IndicatorClock, type IndicatorProps, type IndicatorState } from '../indicator/indicator-state';
import { drawFrameV2, sceneForV2, type SceneV2 } from './CosmicIndicatorV2';
import {
  backdropFromRgb,
  makeSpritesV2,
  paletteV2FromColor,
  type PaletteEntryV2,
  type SpriteCanvas,
} from './indicator-v2-palette';

function makeEntry(rec: ReturnType<typeof createRecorder>, light = false): PaletteEntryV2 {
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
    rec.sprites.add(c);
    return c;
  };
  const bg = light ? backdropFromRgb({ r: 242, g: 240, b: 236 }) : backdropFromRgb({ r: 11, g: 26, b: 36 });
  const palette = paletteV2FromColor('cyan', false, bg);
  return { palette, sprites: makeSpritesV2(palette, create) };
}

function advanceClock(state: IndicatorState, props: IndicatorProps, seconds: number): IndicatorClock {
  let clock = createClock(state, props.reducedMotion);
  for (let i = 0; i <= seconds * 30; i++) {
    clock = stepClock(clock, (i * 1000) / 30, props);
  }
  return clock;
}

const VIEWPORTS: Array<[number, number, number]> = [
  [1160, 400, 2],
  [900, 240, 1],
  [320, 320, 2],
  [56, 56, 2],
  [240, 560, 2],
];

describe.each(VIEWPORTS)('drawFrameV2 in %i × %i at DPR %i', (w, h, dpr) => {
  const scene: SceneV2 = sceneForV2(w, h, dpr, 1208)!;

  it('draws no void, no sanctuary, no bars, no stroked ripples, and contains every pixel within (rx, ry)', () => {
    const rec = createRecorder(w * dpr, h * dpr);
    const entry = makeEntry(rec);
    const props: IndicatorProps = {
      state: 'speak',
      muted: false,
      level: 0.9,
      reducedMotion: false,
      approvalPending: true,
      picture: null,
      fallbackColor: 'cyan',
      initials: 'NV',
    };
    const clock = advanceClock('speak', props, 3);
    drawFrameV2(rec.ctx, scene, clock, props, entry, null);

    // Zero bar/waveform rects anywhere.
    expect(rec.ops.filter((o) => o.kind === 'rect')).toHaveLength(0);

    // Only one stroke: the subtle 1px avatar rim at pictureR (no stroked ripple circles!).
    const strokes = rec.ops.filter((o) => o.kind === 'stroke');
    expect(strokes).toHaveLength(1);
    expect(strokes[0].r).toBeCloseTo(scene.layout.pictureR + 0.5, 1);

    // No black void or black sanctuary gradient fills.
    const blackFills = rec.ops.filter(
      (o) =>
        o.kind === 'fill' &&
        typeof o.style !== 'string' &&
        o.style.stops.some((s) => s.css.startsWith('rgba(0, 0, 0')),
    );
    expect(blackFills).toHaveLength(0);

    // Every painted operation stays strictly inside the elliptical containment boundary (rx, ry).
    const L = scene.layout;
    for (const op of rec.ops) {
      if (op.alpha <= 0) continue;
      if (op.kind === 'stamp') {
        expect(Math.abs(op.x - L.cx) + op.r).toBeLessThanOrEqual(L.rx + 1e-4);
        expect(Math.abs(op.y - L.cy) + op.r).toBeLessThanOrEqual(L.ry + 1e-4);
      } else if (op.kind === 'fill' && typeof op.style !== 'string') {
        expect(op.r).toBeLessThanOrEqual(Math.min(L.rx, L.ry) + 1e-4);
      }
    }
  });

  it('draws z < 0 rear motes strictly BEFORE the opaque avatar disc and z >= 0 front motes AFTER it', () => {
    const rec = createRecorder(w * dpr, h * dpr);
    const entry = makeEntry(rec);
    const props: IndicatorProps = {
      state: 'speak',
      muted: false,
      level: 0.75,
      reducedMotion: false,
      picture: null,
      fallbackColor: 'cyan',
      initials: 'NV',
    };
    const clock = advanceClock('speak', props, 5);
    drawFrameV2(rec.ctx, scene, clock, props, entry, null);

    // Locate the opaque avatar disc fill (solid rgb string, source-over, alpha 1, radius pictureR).
    const discIdx = rec.ops.findIndex(
      (o) =>
        o.kind === 'fill' &&
        typeof o.style === 'string' &&
        o.composite === 'source-over' &&
        o.alpha === 1 &&
        Math.abs(o.r - scene.layout.pictureR) < 0.1,
    );
    expect(discIdx).toBeGreaterThan(0);

    const rearStamps = rec.ops.slice(0, discIdx).filter((o) => o.kind === 'stamp');
    const frontStamps = rec.ops.slice(discIdx + 1).filter((o) => o.kind === 'stamp');

    const expectedRear = scene.poses.filter((p) => p.z < 0 && p.alpha > 0.002 && p.r > 0.05);
    const expectedFront = scene.poses.filter((p) => p.z >= 0 && p.alpha > 0.002 && p.r > 0.05);

    expect(rearStamps).toHaveLength(expectedRear.length);
    expect(frontStamps).toHaveLength(expectedFront.length);
    expect(rearStamps.length).toBeGreaterThan(0);
    expect(frontStamps.length).toBeGreaterThan(0);

    // Every rear + inside-disc (occluded) mote was emitted before the opaque avatar disc, NEVER after.
    const occluded = scene.poses.filter((p) => p.occluded && p.alpha > 0.002);
    for (const occ of occluded) {
      const matchedAfter = frontStamps.some(
        (s) => Math.abs(s.x - occ.x) < 1e-6 && Math.abs(s.y - occ.y) < 1e-6 && Math.abs(s.r - occ.r) < 1e-6,
      );
      expect(matchedAfter).toBe(false);
    }
  });
});

describe('drawFrameV2 on light backdrop', () => {
  it('switches dust compositing to source-over on light themes', () => {
    const scene = sceneForV2(900, 340, 2, 1208)!;
    const rec = createRecorder(1800, 680);
    const entry = makeEntry(rec, true);
    const props: IndicatorProps = {
      state: 'listen',
      muted: false,
      level: 0.2,
      reducedMotion: false,
      picture: null,
      fallbackColor: 'cyan',
      initials: 'NV',
    };
    drawFrameV2(rec.ctx, scene, advanceClock('listen', props, 2), props, entry, null);
    const stamps = rec.ops.filter((o) => o.kind === 'stamp');
    expect(stamps.length).toBeGreaterThan(0);
    for (const s of stamps) {
      expect(s.composite).toBe('source-over');
    }
  });
});
