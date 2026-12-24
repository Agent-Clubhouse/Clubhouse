import { describe, expect, it } from 'vitest';
import {
  REDUCED_MIN_INTERVAL_S,
  REDUCED_MOTION_AMP,
  coronaAlpha,
  createClock,
  stepClock,
  type IndicatorProps,
  type IndicatorState,
  type StateWeights,
} from '../indicator/indicator-state';
import { MIDDLE_THIRD_FRAC, faceMetrics } from '../../../../../../test/cosmic-indicator-face-metrics';
import { COSMIC_ORBITAL_SPEC } from '../../../../../shared/voice/cosmic-orbital-spec';
import { DEFAULT_SEED } from '../indicator/indicator-field';
import { MAX_FACE_ALPHA, MAX_FACE_RADIUS_PX, TIER_PARTICLES_V2, familyCounts } from '../indicator-v2/indicator-v2-orbit';
import {
  allocatePoses,
  blendedTarget,
  dustForV3,
  evaluatePosesV3,
  motePoseV3,
  saturnRingBounds,
} from './indicator-v3-orbit';
import { createMorphState, layoutForV3, stepMorphState } from './indicator-v3-state';

const { countCap: FACE_COUNT_CAP, maxCoverage: MAX_FACE_COVERAGE } = COSMIC_ORBITAL_SPEC.faceSafety;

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

function stdDev(values: number[]): number {
  const mean = values.reduce((a, b) => a + b, 0) / (values.length || 1);
  const variance = values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (values.length || 1);
  return Math.sqrt(variance);
}

describe('Cosmic V3 3D orbital geometry, state morphs, and quality bars', () => {
  it('generates deterministic, stratified populations at every tier including crossing lanes at tier S', () => {
    const cases: Array<[number, number, 'S' | 'M' | 'L']> = [
      [56, 56, 'S'],
      [260, 260, 'M'],
      [1160, 400, 'L'],
    ];
    for (const [w, h, tier] of cases) {
      const L = layoutForV3(w, h)!;
      expect(L.tier).toBe(tier);
      const a = dustForV3(L, DEFAULT_SEED);
      const b = dustForV3(L, DEFAULT_SEED);
      expect(a).toEqual(b);
      expect(a).toHaveLength(TIER_PARTICLES_V2[tier]);

      const counts = familyCounts(tier);
      const crossing = a.filter((m) => m.crossing);
      expect(crossing).toHaveLength(counts.crossingA + counts.crossingB);
      expect(crossing.length / a.length).toBeGreaterThanOrEqual(0.07);
      expect(crossing.length / a.length).toBeLessThanOrEqual(0.09);

      for (const m of a) {
        for (const t of m.targets) {
          expect(t.a).toBeGreaterThanOrEqual(L.minOrbitNdc);
        }
      }
    }
  });

  it('gives each state a distinct orbital geometry: loose idle swirl, tilted listening rings, crisp Saturn rings with Cassini gap, and voice-flexing speaking rings', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const nonCrossing = dust.filter((m) => !m.crossing);
    const bounds = saturnRingBounds(L);

    // 1) idle: loose swirl with high scatter and wide inclination spread.
    const idleMeanScatter = nonCrossing.reduce((s, m) => s + m.targets[0].scatter, 0) / nonCrossing.length;
    const idleIncSpread = stdDev(nonCrossing.map((m) => m.targets[0].inc));
    expect(idleMeanScatter).toBeGreaterThan(0.8);
    expect(idleIncSpread).toBeGreaterThan(0.25);

    // 2) listen: the dust organises into coherent tilted rings (each ring one plane: tight node and
    //    inclination spread, far calmer than idle) plus a loose fluid halo near the rim.
    for (const r of [0, 1, 2]) {
      const ring = nonCrossing.filter((m) => m.ring === r);
      expect(ring.length).toBeGreaterThan(300);
      expect(stdDev(ring.map((m) => m.targets[1].omega))).toBeLessThan(0.05);
      expect(stdDev(ring.map((m) => m.targets[1].inc))).toBeLessThan(0.12);
      expect(ring.reduce((s, m) => s + m.targets[1].scatter, 0) / ring.length).toBeLessThan(idleMeanScatter);
    }
    const fluid = nonCrossing.filter((m) => m.ring < 0);
    expect(fluid.length).toBeGreaterThan(nonCrossing.length * 0.08);
    expect(fluid.every((m) => m.family === 'halo')).toBe(true);

    // 3) think: crisp coaxial Saturn rings with clear Cassini gap and very low scatter.
    const innerRing = nonCrossing.filter((m) => m.saturnBand === 'inner');
    const outerRing = nonCrossing.filter((m) => m.saturnBand === 'outer');
    expect(innerRing.length).toBeGreaterThan(800);
    expect(outerRing.length).toBeGreaterThan(600);
    // Strictly zero non-crossing motes inside the Cassini gap.
    const inGap = nonCrossing.filter((m) => m.targets[2].a > bounds.gapLo && m.targets[2].a < bounds.gapHi);
    expect(inGap).toHaveLength(0);
    expect(bounds.gapHi - bounds.gapLo).toBeGreaterThan(0.15);
    // Crisp edges: tiny scatter and tight inclination coherence.
    const thinkMeanScatter = nonCrossing.reduce((s, m) => s + m.targets[2].scatter, 0) / nonCrossing.length;
    const thinkIncSpread = stdDev(nonCrossing.map((m) => m.targets[2].inc));
    expect(thinkMeanScatter).toBeLessThan(0.1);
    expect(thinkIncSpread).toBeLessThan(0.06);

    // 4) speak: multi-plane 3D orbitals that measurably flex with voice level.
    const planes = new Set(nonCrossing.map((m) => m.orbitalPlane));
    expect(planes.size).toBe(3);

    const posesQuiet = allocatePoses(dust.length);
    const posesLoud = allocatePoses(dust.length);
    let clockQuiet = createClock('speak', false);
    let clockLoud = createClock('speak', false);
    for (let f = 0; f <= 45; f++) {
      const ms = (f * 1000) / 30;
      clockQuiet = stepClock(clockQuiet, ms, makeProps('speak', { level: 0.05 }));
      clockLoud = stepClock(clockLoud, ms, makeProps('speak', { level: 0.95 }));
    }
    evaluatePosesV3(dust, posesQuiet, L, clockQuiet, 1, [0, 0, 0, 1]);
    evaluatePosesV3(dust, posesLoud, L, clockLoud, 1, [0, 0, 0, 1]);

    let meanDisp = 0;
    for (let i = 0; i < dust.length; i++) {
      meanDisp += Math.hypot(posesLoud[i].x - posesQuiet[i].x, posesLoud[i].y - posesQuiet[i].y);
    }
    meanDisp /= dust.length;
    expect(meanDisp).toBeGreaterThan(4.0);
  });

  it('interpolates every mote orbital parameter smoothly at partway blends (not a cross-fade or speed-up)', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);

    const pairs: Array<[number, number, StateWeights]> = [
      [0, 1, [0.5, 0.5, 0, 0]],
      [1, 2, [0, 0.5, 0.5, 0]],
      [2, 3, [0, 0, 0.5, 0.5]],
      [0, 2, [0.5, 0, 0.5, 0]],
    ];

    for (const [iA, iB, weights] of pairs) {
      let movedRadius = 0;
      let movedInc = 0;
      let movedScatter = 0;
      let movedPhase = 0;
      for (const m of dust) {
        const tA = m.targets[iA];
        const tB = m.targets[iB];
        const mid = blendedTarget(m, weights);
        expect(mid.a).toBeCloseTo((tA.a + tB.a) / 2, 6);
        expect(mid.inc).toBeCloseTo((tA.inc + tB.inc) / 2, 6);
        expect(mid.ecc).toBeCloseTo((tA.ecc + tB.ecc) / 2, 6);
        expect(mid.phaseOffset).toBeCloseTo((tA.phaseOffset + tB.phaseOffset) / 2, 6);
        expect(mid.scatter).toBeCloseTo((tA.scatter + tB.scatter) / 2, 6);
        if (Math.abs(tA.a - tB.a) > 0.05) movedRadius++;
        if (Math.abs(tA.inc - tB.inc) > 0.05) movedInc++;
        if (Math.abs(tA.scatter - tB.scatter) > 0.05) movedScatter++;
        if (Math.abs(tA.phaseOffset - tB.phaseOffset) > 0.05) movedPhase++;
      }
      expect(movedRadius).toBeGreaterThan(dust.length * 0.5);
      expect(movedInc).toBeGreaterThan(dust.length * 0.5);
      expect(movedScatter).toBeGreaterThan(dust.length * 0.5);
      expect(movedPhase).toBeGreaterThan(dust.length * 0.5);
    }
  });

  it('tracks one seeded crossing mote continuously through rear -> occluded -> exit -> front over the face', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const crossing = dust.filter((m) => m.crossing);
    expect(crossing.length).toBeGreaterThan(200);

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

    for (let step = 0; step <= 45 * 30; step++) {
      clock = stepClock(clock, (step * 1000) / 30, props);
      const pose = motePoseV3(tracked, L, clock, coronaAlpha(clock));
      minZ = Math.min(minZ, pose.z);
      maxZ = Math.max(maxZ, pose.z);

      if (pose.z < 0 && pose.occluded) sawRearOccluded = true;
      if (pose.z < 0 && !pose.insideDisc) sawRearOutside = true;
      if (pose.z >= 0 && pose.overFace) sawFrontOverFace = true;
      if (pose.z >= 0 && !pose.insideDisc) sawFrontOutside = true;

      if (prevX !== null && prevY !== null && prevZ !== null && prevR !== null) {
        const jump = Math.hypot(pose.x - prevX, pose.y - prevY);
        maxStepPx = Math.max(maxStepPx, jump);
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
    expect(maxStepPx).toBeLessThan(8);
  });

  it('guarantees every mote crossing |z| ≈ 0 lies strictly outside the avatar silhouette across all states and viewports', () => {
    const viewports: Array<[number, number]> = [
      [1160, 400],
      [900, 260],
      [300, 300],
      [56, 56],
    ];
    for (const [w, h] of viewports) {
      const L = layoutForV3(w, h)!;
      const dust = dustForV3(L, DEFAULT_SEED);
      const poses = allocatePoses(dust.length);
      for (const state of ['idle', 'listen', 'think', 'speak'] as const) {
        let clock = createClock(state, false);
        const props = makeProps(state, { level: 1 });
        for (let f = 0; f <= 200; f += 5) {
          clock = stepClock(clock, (f * 1000) / 30, props);
          evaluatePosesV3(dust, poses, L, clock, coronaAlpha(clock));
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

  // One case per viewport, so no single case carries all three under the 15 s budget: the
  // nightly coverage run timed the combined case out (#4529). Each still checks every state
  // and step, with its own locals and bounds.
  it.each([
    { w: 1160, h: 400 },
    { w: 280, h: 260 },
    { w: 56, h: 56 },
  ])('enforces face density, alpha-weighted coverage <= 2.5%, radius <= 1.5px, alpha <= 0.5, and middle-third exclusion across all states at the $w x $h viewport', ({ w, h }) => {
    const L = layoutForV3(w, h)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const poses = allocatePoses(dust.length);
    let maxFrontCount = 0;
    let maxCoverage = 0;
    let maxRadius = 0;
    let maxAlpha = 0;
    let minDistFrac = Infinity;
    let sawOccluded = false;
    let sawFront = false;

    for (const state of ['idle', 'listen', 'think', 'speak'] as const) {
      let clock = createClock(state, false);
      const props = makeProps(state, { level: state === 'speak' ? 1 : 0 });
      for (let step = 0; step <= 240; step++) {
        clock = stepClock(clock, (step * 1000) / 20, props);
        evaluatePosesV3(dust, poses, L, clock, coronaAlpha(clock));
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
    expect(minDistFrac).toBeGreaterThan(MIDDLE_THIRD_FRAC);
  });

  it('fades every mote to alpha 0 before elliptical containment (rx, ry) across all states', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const poses = allocatePoses(dust.length);
    for (const state of ['idle', 'listen', 'think', 'speak'] as const) {
      let clock = createClock(state, false);
      const props = makeProps(state, { level: 1 });
      for (let step = 0; step <= 180; step += 6) {
        clock = stepClock(clock, (step * 1000) / 30, props);
        evaluatePosesV3(dust, poses, L, clock, coronaAlpha(clock));
        for (const p of poses) {
          if (p.alpha > 0) {
            expect(Math.abs(p.x - L.cx) + p.r).toBeLessThanOrEqual(L.rx + 1e-6);
            expect(Math.abs(p.y - L.cy) + p.r).toBeLessThanOrEqual(L.ry + 1e-6);
          }
        }
      }
    }
  });

  it('Reduce Motion throttles to <= 12 fps at 0.22x visual speed while keeping smooth continuous orbits', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);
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
        const p = motePoseV3(tracked, L, clock, coronaAlpha(clock));
        positions.push({ x: p.x, y: p.y });
      }
    }

    expect(drawn).toBeLessThanOrEqual(25);
    expect(drawn).toBeGreaterThanOrEqual(20);
    expect(clock.visualTime / clock.realClock).toBeCloseTo(REDUCED_MOTION_AMP, 2);
    expect(REDUCED_MIN_INTERVAL_S).toBeCloseTo(1 / 12, 4);
    const start = positions[0];
    const end = positions[positions.length - 1];
    expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeGreaterThan(0.2);
  });

  it('has zero teleportation when yawPhase wraps from 2pi to 0 even during mid-blend', () => {
    for (const [w, h] of [
      [1160, 400],
      [56, 56],
    ] as const) {
      const L = layoutForV3(w, h)!;
      const dust = dustForV3(L, DEFAULT_SEED);
      const prev = allocatePoses(dust.length);
      const curr = allocatePoses(dust.length);

      const props = makeProps('think', { level: 0 });
      const midWeights: StateWeights = [0.25, 0.25, 0.25, 0.25];
      let clock = { ...createClock('think', false), lastMs: 0, yawPhase: Math.PI * 2 - 0.002 };
      evaluatePosesV3(dust, prev, L, clock, coronaAlpha(clock), midWeights);

      let sawWrap = false;
      let maxJumpPx = 0;
      for (let f = 1; f <= 12; f++) {
        const beforeYaw = clock.yawPhase;
        clock = stepClock(clock, (f * 1000) / 60, props);
        if (clock.yawPhase < beforeYaw) sawWrap = true;
        evaluatePosesV3(dust, curr, L, clock, coronaAlpha(clock), midWeights);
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

  it('keeps idle -> listen -> think -> speak -> muted transitions smooth in both normal motion and Reduce Motion', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);

    const sequence = (ms: number, reducedMotion: boolean): IndicatorProps => {
      if (ms < 500) return makeProps('idle', { level: 0, reducedMotion });
      if (ms < 1500) return makeProps('listen', { level: 0, reducedMotion });
      if (ms < 2500) return makeProps('think', { level: 0, reducedMotion });
      if (ms < 3500) return makeProps('speak', { level: 1, reducedMotion });
      return makeProps('listen', { level: 0, muted: true, reducedMotion });
    };

    for (const reducedMotion of [false, true]) {
      const prev = allocatePoses(dust.length);
      const curr = allocatePoses(dust.length);
      let clock = createClock('idle', reducedMotion);
      let morph = createMorphState('idle');
      clock = stepClock(clock, 0, sequence(0, reducedMotion));
      morph = stepMorphState(morph, clock);
      evaluatePosesV3(dust, prev, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);

      let maxStepPx = 0;
      let maxAlphaDelta = 0;
      for (let f = 1; f <= 4.5 * 60; f++) {
        const ms = (f * 1000) / 60;
        const next = stepClock(clock, ms, sequence(ms, reducedMotion));
        if (next === clock) continue;
        clock = next;
        morph = stepMorphState(morph, clock);
        evaluatePosesV3(dust, curr, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);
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

      // Morph transitions spiral smoothly across full 3D geometry changes without jarring leaps.
      expect(maxStepPx).toBeLessThanOrEqual(6.0);
      expect(maxAlphaDelta).toBeLessThanOrEqual(reducedMotion ? 0.105 : 0.15);
    }
  });

  it('keeps steady speak continuous across full pulsePhase wraps (no wrap jump in position or alpha)', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);
    const prev = allocatePoses(dust.length);
    const curr = allocatePoses(dust.length);

    const props = makeProps('speak', { level: 1 });
    let clock = stepClock(createClock('speak', false), 0, props);
    let morph = stepMorphState(createMorphState('speak'), clock);
    // Settle the voice envelope (envFast/envSlow) so we measure true steady speaking across pulsePhase wraps.
    for (let f = 1; f <= 60; f++) {
      clock = stepClock(clock, (f * 1000) / 60, props);
      morph = stepMorphState(morph, clock);
    }
    evaluatePosesV3(dust, prev, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);

    let wraps = 0;
    let maxStepPx = 0;
    let maxAlphaDelta = 0;
    // 6 s at 60 fps spans multiple ~1.54 s pulsePhase wraps while speaking at full level.
    for (let f = 61; f <= 7 * 60; f++) {
      const beforePulse = clock.pulsePhase;
      clock = stepClock(clock, (f * 1000) / 60, props);
      if (clock.pulsePhase < beforePulse) wraps++;
      morph = stepMorphState(morph, clock);
      evaluatePosesV3(dust, curr, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);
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

    expect(wraps).toBeGreaterThanOrEqual(2);
    expect(maxStepPx).toBeLessThanOrEqual(6.0);
    expect(maxAlphaDelta).toBeLessThanOrEqual(0.15);
  });

  it('keeps connecting -> listen hand-off and subsequent state transitions smooth in normal motion and Reduce Motion', () => {
    const L = layoutForV3(1160, 400)!;
    const dust = dustForV3(L, DEFAULT_SEED);

    const sequence = (ms: number, reducedMotion: boolean): IndicatorProps => {
      if (ms < 1200) return makeProps('connecting', { level: 0, reducedMotion });
      if (ms < 2400) return makeProps('listen', { level: 0, reducedMotion });
      if (ms < 3600) return makeProps('speak', { level: 0.9, reducedMotion });
      return makeProps('think', { level: 0, reducedMotion });
    };

    for (const reducedMotion of [false, true]) {
      const prev = allocatePoses(dust.length);
      const curr = allocatePoses(dust.length);
      let clock = createClock('connecting', reducedMotion);
      let morph = createMorphState('connecting');
      clock = stepClock(clock, 0, sequence(0, reducedMotion));
      morph = stepMorphState(morph, clock);
      evaluatePosesV3(dust, prev, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);

      let maxStepPx = 0;
      let maxAlphaDelta = 0;
      for (let f = 1; f <= 4.5 * 60; f++) {
        const ms = (f * 1000) / 60;
        const next = stepClock(clock, ms, sequence(ms, reducedMotion));
        if (next === clock) continue;
        clock = next;
        morph = stepMorphState(morph, clock);
        evaluatePosesV3(dust, curr, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);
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

      expect(maxStepPx).toBeLessThanOrEqual(6.0);
      expect(maxAlphaDelta).toBeLessThanOrEqual(reducedMotion ? 0.105 : 0.15);
    }
  });

  // Split the full 140s yaw-period z-swap check into four contiguous quarters (per #5244)
  // so no single test exceeds ~3 s on a Mac while still checking every frame pair once.
  const YAW_FRAMES = 140 * 20;
  const YAW_QUARTERS = [0, 1, 2, 3].map((q) => ({
    q: q + 1,
    first: q * (YAW_FRAMES / 4) + 1,
    last: (q + 1) * (YAW_FRAMES / 4),
  }));

  it('splits the 140s yaw period into contiguous quarters covering every frame once', () => {
    expect(YAW_QUARTERS[0].first).toBe(1);
    expect(YAW_QUARTERS[YAW_QUARTERS.length - 1].last).toBe(YAW_FRAMES);
    for (let i = 1; i < YAW_QUARTERS.length; i++) {
      expect(YAW_QUARTERS[i].first).toBe(YAW_QUARTERS[i - 1].last + 1);
    }
  });

  it.each(YAW_QUARTERS)(
    'has zero opacity or radius pop across every z = 0 bucket swap and holds FACE_COUNT_CAP over quarter $q of a full 140s yaw period',
    ({ first, last }) => {
      const L = layoutForV3(1160, 400)!;
      const dust = dustForV3(L, DEFAULT_SEED);
      const prev = allocatePoses(dust.length);
      const curr = allocatePoses(dust.length);

      const props = makeProps('think', { level: 0 });
      let clock = stepClock(createClock('think', false), 0, props);
      for (let f = 1; f < first; f++) clock = stepClock(clock, (f * 1000) / 20, props);
      evaluatePosesV3(dust, prev, L, clock, coronaAlpha(clock));

      let swapCount = 0;
      let maxSwapAlphaStep = 0;
      let maxSwapRadiusRelStep = 0;
      let maxFrontCount = 0;
      let maxCoverage = 0;

      for (let f = first; f <= last; f++) {
        clock = stepClock(clock, (f * 1000) / 20, props);
        evaluatePosesV3(dust, curr, L, clock, coronaAlpha(clock));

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

      expect(swapCount).toBeGreaterThan(5000 / 4);
      expect(maxSwapAlphaStep).toBeLessThanOrEqual(0.03);
      expect(maxSwapRadiusRelStep).toBeLessThanOrEqual(0.03);
      expect(maxFrontCount).toBeLessThanOrEqual(FACE_COUNT_CAP.L);
      expect(maxCoverage).toBeLessThanOrEqual(MAX_FACE_COVERAGE);
    },
  );
});
