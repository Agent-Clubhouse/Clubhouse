/**
 * Parity between the shared desktop/phone spec (src/shared/voice/cosmic-orbital-spec.ts) and the desktop code:
 * every number the spec states that still lives in shared desktop modules is pinned here, and the comparison
 * fixtures' resolved palette, layout and sample particle poses are pinned in cosmic-orbital-fixtures.golden.json.
 *
 * Regenerate the golden file after an intentional visual change (and bump specVersion):
 *   COSMIC_UPDATE_GOLDEN=1 npx vitest run src/renderer/features/dispatcher/voice/indicator-v3/cosmic-orbital-spec.parity.test.ts
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COSMIC_FIXTURES,
  COSMIC_ORBITAL_SPEC,
  COSMIC_ORBITAL_SPEC_VERSION,
  fixtureStateAt,
  type CosmicFixture,
} from '../../../../../shared/voice/cosmic-orbital-spec';
import golden from '../../../../../shared/voice/cosmic-orbital-fixtures.golden.json';
import {
  ENV_FAST,
  ENV_SLOW,
  MODIFIER_TAU,
  REDUCED_MIN_INTERVAL_S,
  REDUCED_MOTION_AMP,
  STATE_WEIGHT_TAU,
  coronaAlpha,
  createClock,
  phaseRates,
  stepClock,
  type IndicatorProps,
  type StateWeights,
} from '../indicator/indicator-state';
import { CONTRAST_HIGH, CONTRAST_STD } from '../indicator/indicator-palette';
import { FAMILY_SHARE } from '../indicator-v2/indicator-v2-orbit';
import { backdropFromRgb, paletteV2FromColor, type IndicatorV2Palette } from '../indicator-v2/indicator-v2-palette';
import { MAX_WIDE_REACH } from '../indicator-v2/indicator-v2-state';
import {
  DEFAULT_SEED,
  FACE_COUNT_CAP,
  MAX_FACE_ALPHA,
  MAX_FACE_COVERAGE,
  MAX_FACE_RADIUS_PX,
  TIER_PARTICLES_V3,
  allocatePoses,
  dustForV3,
  evaluatePosesV3,
  ringFocalNdc,
} from './indicator-v3-orbit';
import { MORPH_TAU_S, createMorphState, layoutForV3, stepMorphState } from './indicator-v3-state';

const SPEC = COSMIC_ORBITAL_SPEC;
// Vitest runs from the repository root.
const GOLDEN_PATH = join(process.cwd(), 'src/shared/voice/cosmic-orbital-fixtures.golden.json');

describe('cosmic orbital spec parity (desktop code == shared spec)', () => {
  it('pins clock, envelopes, morph, mute and Reduce Motion to the spec', () => {
    expect(STATE_WEIGHT_TAU).toBe(SPEC.states.weightTauS);
    expect(MODIFIER_TAU).toBe(SPEC.states.modifierTauS);
    expect(MORPH_TAU_S).toBe(SPEC.states.morphTauS);
    expect(ENV_FAST).toEqual({ attack: SPEC.states.envelopes.fast.attackS, release: SPEC.states.envelopes.fast.releaseS });
    expect(ENV_SLOW).toEqual({ attack: SPEC.states.envelopes.slow.attackS, release: SPEC.states.envelopes.slow.releaseS });
    expect(REDUCED_MOTION_AMP).toBe(SPEC.variants.reduceMotion.speed);
    expect(REDUCED_MIN_INTERVAL_S).toBeCloseTo(1 / SPEC.variants.reduceMotion.maxFps, 9);
    const muted = { ...createClock('listen'), mutedWeight: 1 };
    expect(coronaAlpha(muted)).toBeCloseTo(1 - SPEC.states.muted.coronaDim, 9);

    const r = SPEC.states.rates;
    const cases: Array<[StateWeights, number, number]> = [
      [[1, 0, 0, 0], 0, 0],
      [[0, 1, 0, 0], 0.3, 0.6],
      [[0, 0, 1, 0], 0.5, 0.5],
      [[0, 0, 0, 1], 0.9, 0.4],
      [[0.1, 0.4, 0.2, 0.3], 0.7, 0.2],
    ];
    for (const [[wI, wL, wT, wS], envFast, envSlow] of cases) {
      const got = phaseRates([wI, wL, wT, wS], envFast, envSlow);
      expect(got.yaw).toBeCloseTo(r.yaw.base + wT * r.yaw.think + wS * r.yaw.speak, 9);
      expect(got.orbit).toBeCloseTo(wI * r.orbit.idle + wL * (r.orbit.listen + envSlow * r.orbit.listenEnvSlow) + wT * r.orbit.think + wS * (r.orbit.speak + envSlow * r.orbit.speakEnvSlow), 9);
      expect(got.fluid).toBeCloseTo(wI * r.fluid.idle + wL * (r.fluid.listen + envFast * r.fluid.listenEnvFast) + wT * r.fluid.think + wS * (r.fluid.speak + envFast * r.fluid.speakEnvFast), 9);
    }
  });

  it('pins stage, population, face safety and palette contrast to the spec', () => {
    expect(DEFAULT_SEED).toBe(SPEC.stage.seed);
    expect(MAX_WIDE_REACH).toBe(SPEC.stage.maxReachX);
    expect(TIER_PARTICLES_V3).toEqual({ S: SPEC.stage.tiers.S.particles, M: SPEC.stage.tiers.M.particles, L: SPEC.stage.tiers.L.particles });
    for (const k of Object.keys(FAMILY_SHARE) as Array<keyof typeof FAMILY_SHARE>) expect(FAMILY_SHARE[k]).toBe(SPEC.families[k]);
    expect(MAX_FACE_RADIUS_PX).toBe(SPEC.faceSafety.maxFaceRadiusPx);
    expect(MAX_FACE_ALPHA).toBe(SPEC.faceSafety.maxFaceAlpha);
    expect(MAX_FACE_COVERAGE).toBe(SPEC.faceSafety.maxCoverage);
    expect(FACE_COUNT_CAP).toEqual(SPEC.faceSafety.countCap);
    expect(CONTRAST_STD).toBe(SPEC.palette.contrast.standard);
    expect(CONTRAST_HIGH).toBe(SPEC.palette.contrast.high);

    // Containment and avatar sizing rules.
    for (const [w, h] of [[1160, 400], [320, 320], [56, 56], [240, 560]] as const) {
      const L = layoutForV3(w, h)!;
      expect(L.rx).toBeCloseTo(SPEC.stage.containmentRx * w, 9);
      expect(L.ry).toBeCloseTo(SPEC.stage.containmentRy * h, 9);
      const a = SPEC.stage.avatar;
      expect(L.pictureR).toBeCloseTo(Math.max(Math.min(a.desktopMaxPx, L.unit * a.desktopFrac), Math.min(a.compactFloorPx, L.unit * a.compactFrac)), 9);
      const minDim = Math.min(w, h);
      expect(L.tier).toBe(minDim <= SPEC.stage.tiers.S.maxMinDimPx ? 'S' : minDim <= SPEC.stage.tiers.M.maxMinDimPx ? 'M' : 'L');
    }
    expect(SPEC.specVersion).toBe(COSMIC_ORBITAL_SPEC_VERSION);
  });
});

const hex = (c: { r: number; g: number; b: number }) =>
  `#${[c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

interface GoldenFrame {
  t: number;
  state: string;
  sample: Array<{ i: number; ring: number; x: number; y: number; z: number; r: number; alpha: number; blur: number }>;
  counts: { drawn: number; rear: number; front: number; occluded: number; overFace: number };
}

/** Run one fixture exactly as both platforms should: 60 fps steps from t = 0, morph, ring phase, corona. */
function runFixture(f: CosmicFixture) {
  const L = layoutForV3(f.width, f.height)!;
  const dust = dustForV3(L, f.seed);
  const poses = allocatePoses(dust.length);
  const pal: IndicatorV2Palette = paletteV2FromColor(f.agentColor, f.highContrast, backdropFromRgb(f.backdrop));
  const first = fixtureStateAt(f, 0);
  let clock = createClock(first.state, f.reducedMotion);
  let morph = createMorphState(first.state);
  const frames: GoldenFrame[] = [];
  const wanted = new Set(f.captureAtS.map((t) => Math.round(t * 60)));
  const last = Math.max(...wanted);
  // 12 deterministic sample particles spread through the population.
  const picks = Array.from({ length: 12 }, (_, k) => Math.floor(((k + 0.5) / 12) * dust.length));
  for (let frame = 0; frame <= last; frame++) {
    const s = fixtureStateAt(f, frame / 60);
    const props: IndicatorProps = { state: s.state, level: s.level, muted: f.muted, reducedMotion: f.reducedMotion, highContrast: f.highContrast, picture: null, fallbackColor: f.agentColor };
    clock = stepClock(clock, (frame * 1000) / 60, props);
    morph = stepMorphState(morph, clock);
    if (!wanted.has(frame)) continue;
    evaluatePosesV3(dust, poses, L, clock, coronaAlpha(clock), morph.weights, morph.ringPhase);
    const drawn = poses.filter((p) => p.alpha > 0.002 && p.r > 0.05);
    frames.push({
      t: frame / 60,
      state: s.state,
      sample: picks.map((i) => ({ i, ring: dust[i].ring, x: r3(poses[i].x), y: r3(poses[i].y), z: r3(poses[i].z), r: r3(poses[i].r), alpha: r3(poses[i].alpha), blur: r3(poses[i].blur) })),
      counts: {
        drawn: drawn.length,
        rear: drawn.filter((p) => p.z < 0).length,
        front: drawn.filter((p) => p.z >= 0).length,
        occluded: drawn.filter((p) => p.occluded).length,
        overFace: drawn.filter((p) => p.overFace).length,
      },
    });
  }
  return {
    id: f.id,
    layout: { unit: r3(L.unit), cx: r3(L.cx), cy: r3(L.cy), rx: r3(L.rx), ry: r3(L.ry), pictureR: r3(L.pictureR), tier: L.tier, particles: dust.length, ringFocalNdc: r3(ringFocalNdc(L)) },
    palette: { mode: pal.mode, composite: pal.composite, primary: hex(pal.primary), secondary: hex(pal.secondary), analogous: hex(pal.analogous), flare: hex(pal.flare), spark: hex(pal.spark), discFill: hex(pal.discFill) },
    frames,
  };
}

describe('cosmic orbital comparison fixtures (golden)', () => {
  it('reproduces the golden palette, layout and particle poses for every fixture', () => {
    const actual = { specVersion: COSMIC_ORBITAL_SPEC_VERSION, fixtures: COSMIC_FIXTURES.map(runFixture) };
    if (process.env.COSMIC_UPDATE_GOLDEN) {
      // Regenerating: the imported golden is the previous one, so write and stop here.
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(actual, null, 1)}\n`);
      return;
    }
    expect(golden.specVersion).toBe(COSMIC_ORBITAL_SPEC_VERSION);
    expect(actual).toEqual(golden);
    // Every call fixture really shows the front/back passes the spec promises.
    for (const fx of actual.fixtures) {
      for (const fr of fx.frames) {
        if (fr.state === 'listen' || fr.state === 'speak') {
          expect(fr.counts.rear).toBeGreaterThan(0);
          expect(fr.counts.front).toBeGreaterThan(0);
          expect(fr.counts.occluded).toBeGreaterThan(0);
        }
      }
    }
  });
});
