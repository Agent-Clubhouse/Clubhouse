import { describe, expect, it } from 'vitest';
import {
  REDUCED_MIN_INTERVAL_S,
  REDUCED_MOTION_AMP,
  coronaAlpha,
  createClock,
  stepClock,
  type IndicatorProps,
  type IndicatorState,
} from '../indicator/indicator-state';
import {
  DEFAULT_SEED,
  FACE_COUNT_CAP,
  MAX_FACE_ALPHA,
  MAX_FACE_COVERAGE,
  MAX_FACE_RADIUS_PX,
  MIDDLE_THIRD_FRAC,
  TIER_PARTICLES_V2,
  allocatePoses,
  dustForV2,
  evaluatePoses,
  faceMetrics,
  familyCounts,
  motePose,
} from './indicator-v2-orbit';
import { layoutForV2 } from './indicator-v2-state';

function makeProps(state: IndicatorState, extra: Partial<IndicatorProps> = {}): IndicatorProps {
  return {
    state,
    muted: false,
    level: state === 'speak' ? 0.85 : 0.2,
    reducedMotion: false,
    picture: null,
    fallbackColor: 'cyan',
    ...extra,
  };
}

describe('Cosmic V2 3D orbit and projection math', () => {
  it('generates deterministic, stratified populations at every tier including crossing lanes at tier S', () => {
    const cases: Array<[number, number, 'S' | 'M' | 'L']> = [
      [56, 56, 'S'],
      [260, 260, 'M'],
      [1160, 400, 'L'],
    ];
    for (const [w, h, tier] of cases) {
      const L = layoutForV2(w, h)!;
      expect(L.tier).toBe(tier);
      const a = dustForV2(L, DEFAULT_SEED);
      const b = dustForV2(L, DEFAULT_SEED);
      expect(a).toEqual(b);
      expect(a).toHaveLength(TIER_PARTICLES_V2[tier]);

      const counts = familyCounts(tier);
      const crossing = a.filter((m) => m.crossing);
      expect(crossing).toHaveLength(counts.crossingA + counts.crossingB);
      // Crossing share is ~7.6% across all tiers, including the 56px pill.
      expect(crossing.length / a.length).toBeGreaterThanOrEqual(0.07);
      expect(crossing.length / a.length).toBeLessThanOrEqual(0.09);

      // Every mote satisfies the z = 0 safe-swap radius floor.
      for (const m of a) {
        expect(m.a).toBeGreaterThanOrEqual(L.minOrbitNdc);
      }
    }
  });

  it('tracks one seeded crossing mote continuously through rear -> occluded -> exit -> front over the face', () => {
    const L = layoutForV2(1160, 400)!;
    const dust = dustForV2(L, DEFAULT_SEED);
    const crossing = dust.filter((m) => m.crossing);
    expect(crossing.length).toBeGreaterThan(200);

    // Pick a deterministic crossing mote and step a full orbital period at 60 fps.
    const tracked = crossing[10];
    let clock = createClock('speak', false);
    const props = makeProps('speak', { level: 0.7 });

    let sawRearOutside = false;
    let sawRearOccluded = false;
    let sawFrontOutside = false;
    let sawFrontOverFace = false;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let prevX: number | null = null;
    let prevY: number | null = null;
    let prevZ: number | null = null;
    let prevR: number | null = null;
    let maxStepPx = 0;

    // One full orbit takes 2*pi / (kepler * ~1.4) seconds (~25-40s); sample 45s at 30 Hz.
    for (let step = 0; step <= 45 * 30; step++) {
      clock = stepClock(clock, (step * 1000) / 30, props);
      const pose = motePose(tracked, L, clock, coronaAlpha(clock));
      minZ = Math.min(minZ, pose.z);
      maxZ = Math.max(maxZ, pose.z);

      if (pose.z < 0 && pose.occluded) sawRearOccluded = true;
      if (pose.z < 0 && !pose.insideDisc) sawRearOutside = true;
      if (pose.z >= 0 && pose.overFace) sawFrontOverFace = true;
      if (pose.z >= 0 && !pose.insideDisc) sawFrontOutside = true;

      if (prevX !== null && prevY !== null && prevZ !== null && prevR !== null) {
        const jump = Math.hypot(pose.x - prevX, pose.y - prevY);
        maxStepPx = Math.max(maxStepPx, jump);
        // Crossing z = 0 must not cause any discontinuity in screen position or size.
        if ((prevZ < 0 && pose.z >= 0) || (prevZ >= 0 && pose.z < 0)) {
          const distAtSwap = Math.hypot(pose.x - L.cx, pose.y - L.cy);
          expect(distAtSwap - pose.r).toBeGreaterThan(L.pictureR);
          expect(Math.abs(pose.r - prevR)).toBeLessThan(0.15);
        }
      }
      prevX = pose.x;
      prevY = pose.y;
      prevZ = pose.z;
      prevR = pose.r;
    }

    expect(minZ).toBeLessThan(-0.3);
    expect(maxZ).toBeGreaterThan(0.3);
    expect(sawRearOutside).toBe(true);
    expect(sawRearOccluded).toBe(true);
    expect(sawFrontOutside).toBe(true);
    expect(sawFrontOverFace).toBe(true);
    // Smooth continuous trajectory with no jumps.
    expect(maxStepPx).toBeLessThan(8);
  });

  it('guarantees every mote crossing |z| ≈ 0 lies strictly outside the avatar silhouette (zero pop)', () => {
    const viewports: Array<[number, number]> = [
      [1160, 400],
      [900, 260],
      [300, 300],
      [56, 56],
    ];
    for (const [w, h] of viewports) {
      const L = layoutForV2(w, h)!;
      const dust = dustForV2(L, DEFAULT_SEED);
      const poses = allocatePoses(dust.length);
      for (const state of ['listen', 'speak', 'think'] as const) {
        let clock = createClock(state, false);
        const props = makeProps(state, { level: 1 });
        for (let f = 0; f <= 300; f += 5) {
          clock = stepClock(clock, (f * 1000) / 30, props);
          evaluatePoses(dust, poses, L, clock, coronaAlpha(clock));
          for (let i = 0; i < poses.length; i++) {
            const p = poses[i];
            if (Math.abs(p.z) < 0.035) {
              const dist = Math.hypot(p.x - L.cx, p.y - L.cy);
              expect(dist - p.r).toBeGreaterThan(L.pictureR);
            }
          }
        }
      }
    }
  });

  it('enforces face density, alpha-weighted coverage <= 2.5%, radius <= 1.5px, alpha <= 0.5, and middle-third exclusion on actual pixel poses', () => {
    const cases: Array<[number, number]> = [
      [1160, 400],
      [280, 260],
      [56, 56],
    ];
    for (const [w, h] of cases) {
      const L = layoutForV2(w, h)!;
      const dust = dustForV2(L, DEFAULT_SEED);
      const poses = allocatePoses(dust.length);
      let maxFrontCount = 0;
      let maxCoverage = 0;
      let maxRadius = 0;
      let maxAlpha = 0;
      let minDistFrac = Infinity;
      let sawOccluded = false;
      let sawFront = false;

      for (const state of ['listen', 'speak'] as const) {
        let clock = createClock(state, false);
        const props = makeProps(state, { level: state === 'speak' ? 1 : 0 });
        for (let step = 0; step <= 600; step++) {
          clock = stepClock(clock, (step * 1000) / 20, props);
          evaluatePoses(dust, poses, L, clock, coronaAlpha(clock));
          const m = faceMetrics(poses, L);
          if (m.occludedCount > 0) sawOccluded = true;
          if (m.frontCount > 0) sawFront = true;
          maxFrontCount = Math.max(maxFrontCount, m.frontCount);
          maxCoverage = Math.max(maxCoverage, m.alphaWeightedCoverage);
          maxRadius = Math.max(maxRadius, m.maxFaceRadiusPx);
          maxAlpha = Math.max(maxAlpha, m.maxFaceAlpha);
          minDistFrac = Math.min(minDistFrac, m.minFrontDistFrac);
        }
      }

      expect(sawOccluded).toBe(true);
      expect(sawFront).toBe(true);
      expect(maxFrontCount).toBeLessThanOrEqual(FACE_COUNT_CAP[L.tier]);
      expect(maxCoverage).toBeLessThanOrEqual(MAX_FACE_COVERAGE);
      expect(maxRadius).toBeLessThanOrEqual(MAX_FACE_RADIUS_PX + 1e-6);
      expect(maxAlpha).toBeLessThanOrEqual(MAX_FACE_ALPHA + 1e-6);
      // Strictly outside the middle third of the face.
      expect(minDistFrac).toBeGreaterThan(MIDDLE_THIRD_FRAC);
    }
  });

  it('keeps wide inclined belts librating around horizontal and fades every mote to alpha 0 before (rx, ry)', () => {
    const L = layoutForV2(1160, 400)!;
    const dust = dustForV2(L, DEFAULT_SEED);
    const wideBelts = dust.filter((m) => m.a > 0.98);
    expect(wideBelts.length).toBeGreaterThan(500);
    // Wide belts use libration (precessRate === 0, librationAmp > 0) so they never rotate vertical and blink out.
    for (const m of wideBelts) {
      expect(m.librationAmp).toBeGreaterThan(0);
      expect(m.precessRate).toBe(0);
    }

    const poses = allocatePoses(dust.length);
    let clock = createClock('speak', false);
    const props = makeProps('speak', { level: 1 });
    for (let step = 0; step <= 240; step += 4) {
      clock = stepClock(clock, (step * 1000) / 30, props);
      evaluatePoses(dust, poses, L, clock, coronaAlpha(clock));
      for (const p of poses) {
        if (p.alpha > 0) {
          expect(Math.abs(p.x - L.cx) + p.r).toBeLessThanOrEqual(L.rx + 1e-6);
          expect(Math.abs(p.y - L.cy) + p.r).toBeLessThanOrEqual(L.ry + 1e-6);
        }
      }
    }
  });

  it('Reduce Motion throttles to <= 12 fps at 0.22x visual speed while keeping smooth continuous orbits', () => {
    const L = layoutForV2(1160, 400)!;
    const dust = dustForV2(L, DEFAULT_SEED);
    const tracked = dust.find((m) => m.crossing)!;
    const props = makeProps('speak', { level: 0.9, reducedMotion: true });

    let clock = createClock('speak', true);
    clock = stepClock(clock, 0, props);
    let drawn = 0;
    const positions: Array<{ x: number; y: number }> = [];

    for (let ms = 16; ms <= 2000; ms += 16) {
      const next = stepClock(clock, ms, props);
      if (next !== clock) {
        drawn++;
        clock = next;
        const p = motePose(tracked, L, clock, coronaAlpha(clock));
        positions.push({ x: p.x, y: p.y });
      }
    }

    // <= 12 fps over 2 seconds (+ initial anchor margin).
    expect(drawn).toBeLessThanOrEqual(25);
    expect(drawn).toBeGreaterThanOrEqual(20);
    expect(clock.visualTime / clock.realClock).toBeCloseTo(REDUCED_MOTION_AMP, 2);
    expect(REDUCED_MIN_INTERVAL_S).toBeCloseTo(1 / 12, 4);
    // Orbits still move gently and smoothly (not frozen dead, not jittering).
    const start = positions[0];
    const end = positions[positions.length - 1];
    expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeGreaterThan(0.2);
  });

  it('has zero teleportation when yawPhase wraps from 2pi to 0 (wide stage and 56px pill)', () => {
    for (const [w, h] of [
      [1160, 400],
      [56, 56],
    ] as const) {
      const L = layoutForV2(w, h)!;
      const dust = dustForV2(L, DEFAULT_SEED);
      const prev = allocatePoses(dust.length);
      const curr = allocatePoses(dust.length);

      // Start clock just below 2pi so the next few 60fps steps cross the modulo-2pi wrap.
      const props = makeProps('listen', { level: 0 });
      let clock = { ...createClock('listen', false), lastMs: 0, yawPhase: Math.PI * 2 - 0.002 };
      evaluatePoses(dust, prev, L, clock, coronaAlpha(clock));

      let sawWrap = false;
      let maxJumpPx = 0;
      for (let f = 1; f <= 12; f++) {
        const beforeYaw = clock.yawPhase;
        clock = stepClock(clock, (f * 1000) / 60, props);
        if (clock.yawPhase < beforeYaw) sawWrap = true;
        evaluatePoses(dust, curr, L, clock, coronaAlpha(clock));
        for (let i = 0; i < dust.length; i++) {
          const step = Math.hypot(curr[i].x - prev[i].x, curr[i].y - prev[i].y);
          if (step > maxJumpPx) maxJumpPx = step;
          prev[i].x = curr[i].x;
          prev[i].y = curr[i].y;
        }
      }

      expect(sawWrap).toBe(true);
      expect(maxJumpPx).toBeLessThanOrEqual(2.0);
    }
  });

  it('keeps speak <-> listen <-> muted transitions smooth in both normal motion (<= 3.5px/frame) and Reduce Motion (<= 3.5px & <= 0.10 alpha/frame)', () => {
    const L = layoutForV2(1160, 400)!;
    const dust = dustForV2(L, DEFAULT_SEED);

    const sequence = (ms: number, reducedMotion: boolean): IndicatorProps => {
      if (ms < 500) return makeProps('listen', { level: 0, reducedMotion });
      if (ms < 1500) return makeProps('speak', { level: 1, reducedMotion });
      if (ms < 2500) return makeProps('listen', { level: 0, reducedMotion });
      if (ms < 3500) return makeProps('listen', { level: 0, muted: true, reducedMotion });
      return makeProps('speak', { level: 1, reducedMotion });
    };

    for (const reducedMotion of [false, true]) {
      const prev = allocatePoses(dust.length);
      const curr = allocatePoses(dust.length);
      let clock = createClock('listen', reducedMotion);
      clock = stepClock(clock, 0, sequence(0, reducedMotion));
      evaluatePoses(dust, prev, L, clock, coronaAlpha(clock));

      let maxStepPx = 0;
      let maxAlphaDelta = 0;
      for (let f = 1; f <= 4.5 * 60; f++) {
        const ms = (f * 1000) / 60;
        const next = stepClock(clock, ms, sequence(ms, reducedMotion));
        if (next === clock) continue;
        clock = next;
        evaluatePoses(dust, curr, L, clock, coronaAlpha(clock));
        for (let i = 0; i < dust.length; i++) {
          const step = Math.hypot(curr[i].x - prev[i].x, curr[i].y - prev[i].y);
          const dAlpha = Math.abs(curr[i].alpha - prev[i].alpha);
          if (step > maxStepPx) maxStepPx = step;
          if (dAlpha > maxAlphaDelta) maxAlphaDelta = dAlpha;
          prev[i].x = curr[i].x;
          prev[i].y = curr[i].y;
          prev[i].alpha = curr[i].alpha;
        }
      }

      expect(maxStepPx).toBeLessThanOrEqual(3.5);
      if (reducedMotion) {
        expect(maxAlphaDelta).toBeLessThanOrEqual(0.105);
      }
    }
  });

  it('hugs the avatar rim closely without an empty dark annulus while preserving safe z = 0 swaps', () => {
    const L = layoutForV2(1160, 400)!;
    expect(L.minOrbitNdc / L.pictureNdc).toBeLessThanOrEqual(1.38);

    const dust = dustForV2(L, DEFAULT_SEED);
    const poses = allocatePoses(dust.length);
    const clock = stepClock(createClock('listen', false), 100, makeProps('listen', { level: 0 }));
    evaluatePoses(dust, poses, L, clock, coronaAlpha(clock));

    // Halo dust feathers close to the avatar rim (within 1.32x pictureR).
    const nearRim = poses.filter((p) => {
      const d = Math.hypot(p.x - L.cx, p.y - L.cy);
      return p.alpha > 0.2 && d >= L.pictureR * 1.02 && d <= L.pictureR * 1.32;
    });
    expect(nearRim.length).toBeGreaterThan(20);
  });

  // A full 140s listening yaw period at 20 Hz is 2800 frames of every mote (about 7.8M pose evaluations). It runs as
  // four contiguous quarters so no single test carries the whole period; together they check every frame pair once.
  const YAW_FRAMES = 140 * 20;
  const YAW_QUARTERS = [0, 1, 2, 3].map((q) => ({ q: q + 1, first: q * (YAW_FRAMES / 4) + 1, last: (q + 1) * (YAW_FRAMES / 4) }));

  it('splits the 140s yaw period into contiguous quarters covering every frame once', () => {
    expect(YAW_QUARTERS[0].first).toBe(1);
    expect(YAW_QUARTERS[YAW_QUARTERS.length - 1].last).toBe(YAW_FRAMES);
    for (let i = 1; i < YAW_QUARTERS.length; i++) expect(YAW_QUARTERS[i].first).toBe(YAW_QUARTERS[i - 1].last + 1);
  });

  it.each(YAW_QUARTERS)('has zero opacity or radius pop across every z = 0 bucket swap and holds FACE_COUNT_CAP over quarter $q of a full 140s yaw period', ({ first, last }) => {
    const L = layoutForV2(1160, 400)!;
    const dust = dustForV2(L, DEFAULT_SEED);
    const prev = allocatePoses(dust.length);
    const curr = allocatePoses(dust.length);

    const props = makeProps('listen', { level: 0 });
    // Advance the clock exactly as the full run would (cheap), then pose the frame before this quarter.
    let clock = stepClock(createClock('listen', false), 0, props);
    for (let f = 1; f < first; f++) clock = stepClock(clock, (f * 1000) / 20, props);
    evaluatePoses(dust, prev, L, clock, coronaAlpha(clock));

    let swapCount = 0;
    let maxSwapAlphaStep = 0;
    let maxSwapRadiusRelStep = 0;
    let maxFrontCount = 0;
    let maxCoverage = 0;

    for (let f = first; f <= last; f++) {
      clock = stepClock(clock, (f * 1000) / 20, props);
      evaluatePoses(dust, curr, L, clock, coronaAlpha(clock));

      const m = faceMetrics(curr, L);
      if (m.frontCount > maxFrontCount) maxFrontCount = m.frontCount;
      if (m.alphaWeightedCoverage > maxCoverage) maxCoverage = m.alphaWeightedCoverage;

      for (let i = 0; i < dust.length; i++) {
        const a = prev[i];
        const b = curr[i];
        if ((a.z < 0 && b.z >= 0) || (a.z >= 0 && b.z < 0)) {
          swapCount++;
          const dAlpha = Math.abs(b.alpha - a.alpha);
          const relR = a.r > 0 ? Math.abs(b.r - a.r) / a.r : 0;
          if (dAlpha > maxSwapAlphaStep) maxSwapAlphaStep = dAlpha;
          if (relR > maxSwapRadiusRelStep) maxSwapRadiusRelStep = relR;
        }
        a.z = b.z;
        a.alpha = b.alpha;
        a.r = b.r;
      }
    }

    // A quarter of the original "more than 5000 swaps over the period" floor, so the four together keep it.
    expect(swapCount).toBeGreaterThan(5000 / 4);
    expect(maxSwapAlphaStep).toBeLessThanOrEqual(0.03);
    expect(maxSwapRadiusRelStep).toBeLessThanOrEqual(0.03);
    expect(maxFrontCount).toBeLessThanOrEqual(FACE_COUNT_CAP.L);
    expect(maxCoverage).toBeLessThanOrEqual(MAX_FACE_COVERAGE);
  });
});
