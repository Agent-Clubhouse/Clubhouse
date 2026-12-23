/**
 * Render-level verification of Cosmic V3: records every Canvas2D operation emitted
 * by drawFrameV3 across desktop wide, square, pill, and tall viewports to assert:
 * - No black void disc, no black sanctuary, no waveform bars/rects, no stroked ripples.
 * - Strict two-bucket depth ordering around the opaque avatar disc (z < 0 before,
 *   z >= 0 after; never rear + inside-disc drawn after the avatar).
 * - Strict elliptical containment: zero operations light pixels beyond (rx, ry).
 * - Light and dark backdrop compositing and WCAG contrast compliance.
 * - Tilted rings: ring motes behind the face are drawn before (occluded by) the avatar
 *   disc, ring motes in front after it; defocused motes stamp the soft sprite; no rim glow.
 */
import { describe, expect, it } from 'vitest';
import { createRecorder } from '../../../../../../test/cosmic-indicator-canvas-recorder';
import { createClock, stepClock, type IndicatorClock, type IndicatorProps, type IndicatorState } from '../indicator/indicator-state';
import { CONTRAST_HIGH, CONTRAST_STD } from '../indicator/indicator-palette';
import { drawFrameV3, sceneForV3, type SceneV3 } from './CosmicIndicatorV3';
import {
  backdropFromRgb,
  contrastBetween,
  paletteV2FromColor,
} from '../indicator-v2/indicator-v2-palette';
import type { SpriteCanvas } from '../indicator/indicator-resources';
import { makeEntryV3, type PaletteEntryV3 } from './indicator-v3-sprites';
import { dustForV3 } from './indicator-v3-orbit';

function makeEntry(rec: ReturnType<typeof createRecorder>, light = false, highContrast = false): PaletteEntryV3 {
  let made = 0;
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
    // makeEntryV3 builds the 5 crisp sprites first, then the 5 defocus sprites.
    if (made++ >= 5) rec.softSprites.add(c);
    return c;
  };
  const bg = light ? backdropFromRgb({ r: 242, g: 240, b: 236 }) : backdropFromRgb({ r: 11, g: 26, b: 36 });
  const palette = paletteV2FromColor('cyan', highContrast, bg);
  return makeEntryV3(palette, create);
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

describe.each(VIEWPORTS)('drawFrameV3 in %i × %i at DPR %i', (w, h, dpr) => {
  const scene: SceneV3 = sceneForV3(w, h, dpr, 1208)!;

  it('draws no void, no sanctuary, no bars, no stroked ripples, and contains every pixel within (rx, ry)', () => {
    const rec = createRecorder(w * dpr, h * dpr);
    const entry = makeEntry(rec);
    const props: IndicatorProps = {
      state: 'think',
      muted: false,
      level: 0.9,
      reducedMotion: false,
      approvalPending: true,
      picture: null,
      fallbackColor: 'cyan',
      initials: 'NV',
    };
    const clock = advanceClock('think', props, 3);
    drawFrameV3(rec.ctx, scene, clock, props, entry, null);

    expect(rec.ops.filter((o) => o.kind === 'rect')).toHaveLength(0);

    const strokes = rec.ops.filter((o) => o.kind === 'stroke');
    expect(strokes).toHaveLength(1);
    expect(strokes[0].r).toBeCloseTo(scene.layout.pictureR + 0.5, 1);

    const blackFills = rec.ops.filter(
      (o) =>
        o.kind === 'fill' &&
        typeof o.style !== 'string' &&
        o.style.stops.some((s) => s.css.startsWith('rgba(0, 0, 0')),
    );
    expect(blackFills).toHaveLength(0);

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
    drawFrameV3(rec.ctx, scene, clock, props, entry, null);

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

    // A mote in the focus cross-fade band stamps twice (crisp + soft) at the same spot; never more.
    const key = (x: number, y: number, r: number) => `${x.toFixed(4)}|${y.toFixed(4)}|${r.toFixed(4)}`;
    const rearKeys = new Set(rearStamps.map((o) => key(o.x, o.y, o.r)));
    const frontKeys = new Set(frontStamps.map((o) => key(o.x, o.y, o.r)));
    expect(rearKeys.size).toBe(expectedRear.length);
    expect(frontKeys.size).toBe(expectedFront.length);
    for (const p of expectedRear) expect(rearKeys.has(key(p.x, p.y, p.r))).toBe(true);
    for (const p of expectedFront) expect(frontKeys.has(key(p.x, p.y, p.r))).toBe(true);
    expect(rearStamps.length).toBeLessThanOrEqual(expectedRear.length * 2);
    expect(frontStamps.length).toBeLessThanOrEqual(expectedFront.length * 2);
    expect(rearStamps.length).toBeGreaterThan(0);
    expect(frontStamps.length).toBeGreaterThan(0);

    const occluded = scene.poses.filter((p) => p.occluded && p.alpha > 0.002);
    for (const occ of occluded) {
      const matchedAfter = frontStamps.some(
        (s) => Math.abs(s.x - occ.x) < 1e-6 && Math.abs(s.y - occ.y) < 1e-6 && Math.abs(s.r - occ.r) < 1e-6,
      );
      expect(matchedAfter).toBe(false);
    }
  });
});

const LISTEN: IndicatorProps = {
  state: 'listen',
  muted: false,
  level: 0.1,
  reducedMotion: false,
  picture: null,
  fallbackColor: 'cyan',
  initials: 'NV',
};

describe.each(VIEWPORTS)('drawFrameV3 tilted-ring depth ordering in %i × %i at DPR %i', (w, h, dpr) => {
  const scene: SceneV3 = sceneForV3(w, h, dpr, 1208)!;
  const dust = dustForV3(scene.layout, 1208);

  it('occludes ring motes behind the face (drawn before the opaque disc) and draws ring motes in front over it', () => {
    let occludedRing = 0;
    let frontRingNearFace = 0;
    // Several listening frames so every ring has crossed behind the face at least once.
    for (const seconds of [4, 11, 19, 27]) {
      const rec = createRecorder(w * dpr, h * dpr);
      drawFrameV3(rec.ctx, scene, advanceClock('listen', LISTEN, seconds), LISTEN, makeEntry(rec), null);
      const L = scene.layout;
      const discIdx = rec.ops.findIndex(
        (o) => o.kind === 'fill' && typeof o.style === 'string' && o.alpha === 1 && Math.abs(o.r - L.pictureR) < 0.1,
      );
      expect(discIdx).toBeGreaterThan(0);
      const k3 = (x: number, y: number) => `${x.toFixed(3)}|${y.toFixed(3)}`;
      const before = new Set(rec.ops.slice(0, discIdx).filter((o) => o.kind === 'stamp').map((o) => k3(o.x, o.y)));
      const after = new Set(rec.ops.slice(discIdx + 1).filter((o) => o.kind === 'stamp').map((o) => k3(o.x, o.y)));
      for (let i = 0; i < dust.length; i++) {
        const p = scene.poses[i];
        if (dust[i].ring < 0 || p.alpha <= 0.002 || p.r <= 0.05) continue;
        const k = k3(p.x, p.y);
        if (p.occluded) {
          // Behind the face: painted under the avatar disc, never over it.
          occludedRing++;
          expect(before.has(k)).toBe(true);
          expect(after.has(k)).toBe(false);
        }
        if (p.z > 0 && Math.hypot(p.x - L.cx, p.y - L.cy) < L.pictureR * 2) {
          // In front: painted over the avatar disc, never under it.
          frontRingNearFace++;
          expect(after.has(k)).toBe(true);
          expect(before.has(k)).toBe(false);
        }
      }
    }
    expect(occludedRing).toBeGreaterThan(0);
    expect(frontRingNearFace).toBeGreaterThan(0);
  });

  it('draws no rim glow or other gradient fill around the picture, and stamps defocused motes with the soft sprite', () => {
    const rec = createRecorder(w * dpr, h * dpr);
    drawFrameV3(rec.ctx, scene, advanceClock('listen', LISTEN, 6), LISTEN, makeEntry(rec), null);
    // Without an approval pending the only fill is the opaque disc.
    const fills = rec.ops.filter((o) => o.kind === 'fill');
    expect(fills).toHaveLength(1);
    expect(typeof fills[0].style).toBe('string');
    const soft = rec.ops.filter((o) => o.kind === 'stamp' && o.soft);
    const crisp = rec.ops.filter((o) => o.kind === 'stamp' && !o.soft);
    expect(soft.length).toBeGreaterThan(0);
    expect(crisp.length).toBeGreaterThan(soft.length);
    // Frame cost stays bounded: at most one extra stamp per mote (the cross-fade band), in practice far fewer.
    const stamps = soft.length + crisp.length;
    expect(stamps).toBeLessThanOrEqual(scene.dust.length * 1.35);
  });
});

describe('drawFrameV3 light/dark backdrops and contrast', () => {
  it('uses lighter on dark backdrops, source-over on light backdrops, and meets WCAG contrast floors', () => {
    const scene = sceneForV3(900, 340, 2, 1208)!;
    const props: IndicatorProps = {
      state: 'think',
      muted: false,
      level: 0.2,
      reducedMotion: false,
      picture: null,
      fallbackColor: 'cyan',
      initials: 'NV',
    };
    const clock = advanceClock('think', props, 2);

    // Dark backdrop
    const recDark = createRecorder(1800, 680);
    const darkEntry = makeEntry(recDark, false, false);
    drawFrameV3(recDark.ctx, scene, clock, props, darkEntry, null);
    const darkStamps = recDark.ops.filter((o) => o.kind === 'stamp');
    expect(darkStamps.length).toBeGreaterThan(0);
    for (const s of darkStamps) expect(s.composite).toBe('lighter');
    expect(contrastBetween(darkEntry.palette.primary, { r: 11, g: 26, b: 36 })).toBeGreaterThanOrEqual(CONTRAST_STD);

    // Light backdrop + highContrast
    const recLight = createRecorder(1800, 680);
    const lightEntry = makeEntry(recLight, true, true);
    drawFrameV3(recLight.ctx, scene, clock, { ...props, highContrast: true }, lightEntry, null);
    const lightStamps = recLight.ops.filter((o) => o.kind === 'stamp');
    expect(lightStamps.length).toBeGreaterThan(0);
    for (const s of lightStamps) expect(s.composite).toBe('source-over');
    expect(contrastBetween(lightEntry.palette.primary, { r: 242, g: 240, b: 236 })).toBeGreaterThanOrEqual(CONTRAST_HIGH);
  });
});
