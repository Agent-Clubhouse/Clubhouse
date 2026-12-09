/**
 * Cosmic V3 3D orbital geometry, per-mote state-target interpolation,
 * perspective projection, depth ordering, occlusion, and face-density budget.
 *
 * Pure module (zero DOM, zero per-frame allocations, zero Math.random):
 * - Reuses V2's layout, particle tier budgets, face-safety constants, and
 *   connecting arrival helper read-only without modifying `indicator-v2/`.
 * - Every mote carries four deterministic 3D orbital targets:
 *   1) idle (and connecting): loose multi-belt swirl matching V2's organic cloud;
 *   2) listen: the dust settles into 3 tilted orbital ring volumes (2 in the pill)
 *      on different planes; each ring's rear arc rises above and passes BEHIND
 *      the face, its front arc sweeps beneath it, and the same motes travel both;
 *      the innermost halo stays loose fluid dust near the rim;
 *   3) think: motes spiral into clean, crisp coaxial Saturn rings (inner B-ring
 *      + outer A-ring separated by a clear Cassini gap, very low scatter);
 *   4) speak: the same rings, a little wider and brighter, flexing with the voice.
 * - Depth cues on every mote: perspective size and parallax (a shorter ring focal
 *   in the call states), depth-of-field focus on the face plane, and light (near
 *   motes brighter, rear motes dimmer and shadowed as they slip behind the face).
 * - Transitions interpolate each mote's own orbital parameters (radius,
 *   inclination, ascending node, eccentricity, phase offset, scatter, alpha,
 *   and sprite scale) smoothly between state targets so partway blends form
 *   intentional intermediate 3D geometries — never a cross-fade or speed-up.
 */
import { cloudScale, type IndicatorClock, type StateWeights } from '../indicator/indicator-state';
import { DEFAULT_SEED, curl, radialFade, seededRandom, type Flow } from '../indicator/indicator-field';
import type { MoteTintV2 } from '../indicator-v2/indicator-v2-palette';
import {
  FACE_COUNT_CAP,
  MAX_FACE_ALPHA,
  MAX_FACE_COVERAGE,
  MAX_FACE_RADIUS_PX,
  MIDDLE_THIRD_FRAC,
  ORBIT_FAMILIES,
  TIER_PARTICLES_V2,
  connectingGather,
  faceMetrics,
  familyCounts,
  type FaceMetrics,
  type MotePose as MotePoseV2,
  type OrbitFamily,
} from '../indicator-v2/indicator-v2-orbit';
import { MAX_PLANE_PUSH_NDC, steadyRingPhase, type IndicatorV3Layout } from './indicator-v3-state';

export {
  DEFAULT_SEED,
  FACE_COUNT_CAP,
  MAX_FACE_ALPHA,
  MAX_FACE_COVERAGE,
  MAX_FACE_RADIUS_PX,
  MIDDLE_THIRD_FRAC,
  ORBIT_FAMILIES,
  TIER_PARTICLES_V2 as TIER_PARTICLES_V3,
  faceMetrics,
  familyCounts,
  radialFade,
  type FaceMetrics,
  type OrbitFamily,
};

export type SaturnBand = 'inner' | 'outer' | 'crossing';

/** V3 pose: V2's pose plus a depth-of-field focus cue (0 = in focus at the face plane, 1 = fully defocused). */
export interface MotePose extends MotePoseV2 {
  blur: number;
}

export function createEmptyPose(): MotePose {
  return { x: 0, y: 0, z: 0, persp: 1, r: 0, alpha: 0, insideDisc: false, occluded: false, overFace: false, blur: 0 };
}

/** Pre-allocate one reusable pose object per mote (zero per-frame allocations). */
export function allocatePoses(count: number): MotePose[] {
  return Array.from({ length: count }, createEmptyPose);
}

/**
 * One tilted orbital ring volume used by the call states (listen and speak).
 *
 * Every ring is a genuinely inclined 3D orbit centred on the avatar. Its rear arc
 * (z < 0) rises above the face and passes BEHIND it (occluded by the opaque disc);
 * its front arc (z > 0) sweeps beneath the face, clear of it. The same motes travel
 * both arcs every orbit. Values here are the hand-off table for the phone port.
 */
export interface OrbitalRingSpec {
  id: 'A' | 'B' | 'C';
  /** Ring centre radius as a fraction of the ring span [1.12 × minOrbit, 0.86 × maxReachX]. */
  radiusFrac: number;
  /** Radial half-thickness of the dust volume, as a fraction of the span. */
  thicknessFrac: number;
  /** Screen-plane tilt of the line of nodes in degrees (+ = clockwise); capped so node tips stay in the stage. */
  nodeDeg: number;
  /** Rear-arc projected minor half-axis target as a fraction of pictureR (< 1 = passes behind the face). */
  rearFrac: number;
  /** +1 prograde, −1 retrograde. */
  dir: 1 | -1;
  /** Angular speed in rad per orbitPhase unit (listen ≈ 0.72 orbitPhase/s, speak ≈ 0.95–1.6). */
  speed: number;
  /** Curl/turbulence coupling in listen (speak adds a little). */
  scatter: number;
  /** Luminance multiplier in listen (speak × 1.08), before density normalisation. */
  alpha: number;
  /** Front-arc clearance multiplier on the face clearance, so the rings' front arcs pass at different heights. */
  frontLift: number;
}

export const ORBITAL_RINGS: readonly OrbitalRingSpec[] = Object.freeze([
  { id: 'A', radiusFrac: 0.26, thicknessFrac: 0.07, nodeDeg: -24, rearFrac: 0.62, dir: 1, speed: 0.3, scatter: 0.42, alpha: 1.0, frontLift: 1.0 },
  { id: 'B', radiusFrac: 0.52, thicknessFrac: 0.08, nodeDeg: 16, rearFrac: 0.5, dir: -1, speed: 0.22, scatter: 0.48, alpha: 0.95, frontLift: 1.18 },
  { id: 'C', radiusFrac: 0.86, thicknessFrac: 0.12, nodeDeg: -7, rearFrac: 0.4, dir: 1, speed: 0.13, scatter: 0.72, alpha: 0.85, frontLift: 1.36 },
] as const);

/** Rings per tier: the 56 px pill keeps two (A and C) so each still reads as an arc. */
export function ringsForTier(tier: IndicatorV3Layout['tier']): readonly OrbitalRingSpec[] {
  return tier === 'S' ? [ORBITAL_RINGS[0], ORBITAL_RINGS[2]] : ORBITAL_RINGS;
}

/** Radius growth of a fully defocused mote (bokeh), 1 + DEFOCUS_GROW at blur 1. */
export const DEFOCUS_GROW = 0.7;
/** Maximum dimming of a rear mote right at the avatar silhouette (its shadow). */
export const REAR_SHADOW = 0.35;

/**
 * Reference linear density (motes per CSS px of ring circumference) at which a ring draws at full
 * luminance. Denser rings (small or narrow stages) dim in proportion so overlapping arcs never add
 * up to an opaque hoop under 'lighter' compositing.
 */
export const RING_REF_DENSITY = 0.45;

/** Arc length (NDC) each ring mote sweeps along its orbit while the swirl settles into the rings. */
export const RING_SWEEP_NDC = 0.5;

/** Share of the near-rim halo that stays loose fluid dust (not ring-bound) in the call states. */
export const FLUID_HALO_SHARE = 0.35;
/** Front arcs clear the face by this multiple of pictureR plus one sprite radius (the face-safety zone ends at 1.24×). */
export const RING_FRONT_CLEAR = 1.3;
/** Front arcs stay inside this NDC height so they never reach the containment fade. */
export const RING_FRONT_MAX_NDC = 0.6;

/** Ring radial span in isotropic NDC for a layout. */
export function ringSpan(layout: IndicatorV3Layout): { lo: number; hi: number } {
  const lo = layout.minOrbitNdc * 1.12;
  const hi = Math.max(lo + 0.18, layout.maxReachX * 0.86);
  return { lo, hi };
}

/**
 * Perspective focal distance (NDC) for the call-state rings. Shorter than V2's
 * layout focal so the rear arc shrinks and the front arc swells (parallax): that
 * is what lets one ring pass behind the face yet sweep clear beneath it.
 */
export function ringFocalNdc(layout: IndicatorV3Layout): number {
  const { hi } = ringSpan(layout);
  const aMax = hi * (1 + ORBITAL_RINGS[2].thicknessFrac);
  return Math.max(aMax * 1.7, aMax + 0.9);
}

const perspAt = (F: number, z: number) => F / Math.max(0.5, F - z);

/** Projected rear (z < 0) and front (z > 0) minor half-axes of a circular orbit of radius `a` at inclination `inc`. */
export function ringMinorAxes(a: number, inc: number, F: number): { rear: number; front: number } {
  const b = a * Math.cos(inc);
  const zc = a * Math.sin(inc);
  return { rear: b * perspAt(F, -zc), front: b * perspAt(F, zc) };
}

function bisectInc(f: (inc: number) => number, lo: number, hi: number): number {
  // f is decreasing on [lo, hi]; find f(inc) = 0.
  let a = lo;
  let b = hi;
  for (let i = 0; i < 28; i++) {
    const mid = (a + b) / 2;
    if (f(mid) > 0) a = mid;
    else b = mid;
  }
  return (a + b) / 2;
}

/**
 * Solve a ring mote's inclination so its rear arc's minor half-axis is `rearNdc`
 * (passing behind the face when < pictureNdc) while its front arc stays between
 * `frontMin` (clear of the face) and `frontMax` (clear of the containment fade).
 */
export function solveRingInc(a: number, F: number, rearNdc: number, frontMin: number, frontMax: number): number {
  const hiInc = 88 * DEG;
  // The front axis is decreasing for sin(inc) > a / F; search only there.
  const loInc = Math.max(8 * DEG, Math.asin(clamp(a / F, 0, 0.99)));
  let inc = bisectInc((i) => ringMinorAxes(a, i, F).rear - rearNdc, 8 * DEG, hiInc);
  inc = clamp(inc, loInc, hiInc);
  if (ringMinorAxes(a, inc, F).front > frontMax) {
    inc = bisectInc((i) => ringMinorAxes(a, i, F).front - frontMax, loInc, hiInc);
  }
  // Face clearance wins over stage height when both cannot hold.
  if (ringMinorAxes(a, inc, F).front < frontMin) {
    inc = bisectInc((i) => ringMinorAxes(a, i, F).front - frontMin, loInc, hiInc);
  }
  return inc;
}

/** Per-state 3D orbital parameters for a single mote. */
export interface OrbitalTarget {
  /** Semi-major axis in isotropic NDC. */
  a: number;
  /** Orbital inclination in radians (0 = face-on, pi/2 = edge-on). */
  inc: number;
  /** Base ascending node angle in screen plane (radians, shortest-arc unwrapped). */
  omega: number;
  /** Orbital eccentricity (0 = circular, > 0 = elliptical). */
  ecc: number;
  /** Argument of periapsis in the orbit plane (radians). */
  argPeri: number;
  /** Per-state orbital phase offset (radians) driving spiral transitions. */
  phaseOffset: number;
  /** Curl / turbulence scatter coupling (0 = razor crisp, 1 = loose swirl). */
  scatter: number;
  /** Per-state luminance multiplier (e.g. faint disc in listen, crisp rings in think). */
  alphaScale: number;
  /** Per-state sprite radius multiplier. */
  sizeScale: number;
  /** Libration half-amplitude in radians (integer-harmonic on yawPhase). */
  librationAmp: number;
}

export interface OrbitalMoteV3 {
  readonly index: number;
  readonly family: OrbitFamily;
  readonly crossing: boolean;
  /** Which Saturn ring band this mote belongs to in `think`. */
  readonly saturnBand: SaturnBand;
  /** Which 3D orbital plane (0, 1, or 2) this mote belongs to in `speak`. */
  readonly orbitalPlane: 0 | 1 | 2;
  /** Index into `ringsForTier(tier)` this mote travels in listen/speak, or −1 for loose fluid halo dust. */
  readonly ring: number;
  /** Initial orbital angle in radians. */
  readonly theta0: number;
  /** Keplerian angular rate, integrated with orbitPhase (idle/think). */
  readonly kepler: number;
  /** Angular rate on its ring in the call states, integrated with the morph ring phase (= kepler off-ring). */
  readonly ringKepler: number;
  /** Orbit direction (+1 prograde, -1 retrograde). */
  readonly dir: 1 | -1;
  /** Integer libration frequency multiplier on yawPhase (keeps 2pi wrap continuous). */
  readonly librationFreq: 1 | 2;
  /** Libration phase offset in radians. */
  readonly librationPhase: number;
  /** Base sprite radius in CSS px at z = 0 before perspective & state scaling. */
  readonly baseRadiusPx: number;
  /** Per-mote base opacity multiplier. */
  readonly brightness: number;
  /** Palette tint sprite to stamp. */
  readonly tint: MoteTintV2;
  /** Per-state orbital targets: [idle, listen, think, speak]. */
  readonly targets: readonly [OrbitalTarget, OrbitalTarget, OrbitalTarget, OrbitalTarget];
}

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Unwrap `angle` so it lies within [-pi, pi] of `ref` (shortest-arc interpolation). */
function unwrapNear(angle: number, ref: number): number {
  let d = (angle - ref) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return ref + d;
}

function pickTint(t: number): MoteTintV2 {
  if (t < 0.55) return 'primary';
  if (t < 0.75) return 'secondary';
  if (t < 0.87) return 'analogous';
  if (t < 0.95) return 'flare';
  return 'spark';
}

/** Spread families evenly through the array (largest remainder first). */
function interleaveFamilies(counts: Record<OrbitFamily, number>): OrbitFamily[] {
  let total = 0;
  for (const f of ORBIT_FAMILIES) total += counts[f];
  const placed: Record<OrbitFamily, number> = {
    halo: 0,
    beltA: 0,
    beltB: 0,
    outer: 0,
    crossingA: 0,
    crossingB: 0,
  };
  const out: OrbitFamily[] = [];
  for (let i = 1; i <= total; i++) {
    let pick: OrbitFamily = 'halo';
    let lag = -Infinity;
    for (const f of ORBIT_FAMILIES) {
      const d = (counts[f] * i) / total - placed[f];
      if (placed[f] < counts[f] && d > lag) {
        lag = d;
        pick = f;
      }
    }
    placed[pick]++;
    out.push(pick);
  }
  return out;
}

/**
 * Compute Saturn ring radial bounds (inner B-ring, Cassini gap, outer A-ring)
 * in isotropic NDC for a given layout. Exported so tests can verify the gap.
 */
export function saturnRingBounds(layout: IndicatorV3Layout): {
  innerLo: number;
  innerHi: number;
  outerLo: number;
  outerHi: number;
  gapLo: number;
  gapHi: number;
  ringIncRad: number;
  ringOmegaRad: number;
} {
  const wide = layout.maxReachX > 1.18;
  const minA = layout.minOrbitNdc;
  const maxX = Math.max(minA + 0.24, layout.maxReachX * 0.94);
  const clearDiscNdc = layout.pictureNdc * 1.08 + MAX_PLANE_PUSH_NDC * 1.25;

  const ringIncRad = (wide ? 70 : 52) * DEG;
  const ringOmegaRad = -14 * DEG;
  // Inner B-ring clears the avatar disc on its minor axis even at Saturn tilt.
  const minForClear = clearDiscNdc / Math.max(0.25, Math.cos(ringIncRad) * 0.92);
  const innerLo = wide
    ? Math.min(maxX * 0.52, Math.max(minA * 1.16, minForClear))
    : Math.max(minA * 1.06, minA + 0.02);
  const outerHi = Math.max(innerLo + 0.28, maxX * 0.95);
  const span = outerHi - innerLo;

  // Inner B-ring: 42% of radial span; Cassini gap: 18% empty; Outer A-ring: 40% of span.
  const innerHi = innerLo + span * 0.42;
  const outerLo = innerLo + span * 0.60;

  return {
    innerLo,
    innerHi,
    outerLo,
    outerHi,
    gapLo: innerHi,
    gapHi: outerLo,
    ringIncRad,
    ringOmegaRad,
  };
}

/** Solve crossing inclination so front-pass closest approach lands in [0.55, 0.85] * pictureNdc. */
function solveCrossingInc(a: number, targetFrac: number, layout: IndicatorV3Layout): number {
  const targetFrontY = clamp(targetFrac, 0.55, 0.85) * layout.pictureNdc;
  const c0 = clamp(targetFrontY / a, 0.08, 0.55);
  const s0 = Math.sqrt(Math.max(0.01, 1 - c0 * c0));
  const perspEst = layout.focalNdc / Math.max(0.5, layout.focalNdc - a * s0);
  const cosInc = clamp(targetFrontY / (a * perspEst), 0.08, 0.52);
  return Math.acos(cosInc);
}

/** Clamp a non-crossing inclination so the orbit clears the avatar disc and fits within ry. */
function clampNonCrossingInc(
  rawInc: number,
  a: number,
  ecc: number,
  clearDiscNdc: number,
  ryLimit = 0.94,
): number {
  const rMin = Math.max(0.05, a * (1 - ecc) * 0.94);
  const rMax = Math.max(0.05, a * (1 + ecc));
  const minCosForClear = clamp(clearDiscNdc / rMin, 0.16, 0.97);
  const maxInc = Math.acos(minCosForClear);
  const maxCosForRy = clamp(ryLimit / rMax, 0.16, 0.98);
  const minInc = Math.acos(maxCosForRy);
  if (minInc <= maxInc) {
    return clamp(rawInc, minInc, maxInc);
  }
  return maxInc;
}

/**
 * Generate the deterministic 3D orbital mote population for a Cosmic V3 layout and seed.
 * Every mote's four state targets satisfy safe z = 0 swap clearance and face protection.
 */
export function dustForV3(layout: IndicatorV3Layout, seed: number = DEFAULT_SEED): OrbitalMoteV3[] {
  const rand = seededRandom(seed);
  const counts = familyCounts(layout.tier);
  const order = interleaveFamilies(counts);
  const wide = layout.maxReachX > 1.18;
  const minA = layout.minOrbitNdc;
  const maxX = Math.max(minA + 0.24, layout.maxReachX * 0.94);
  const maxCircle = Math.max(minA + 0.14, 0.94);
  const sizeScale = clamp(layout.unit / 95, 0.56, 1.0);
  const clearDiscNdc = layout.pictureNdc * 1.08 + MAX_PLANE_PUSH_NDC * 1.25;
  const saturn = saturnRingBounds(layout);
  const rings = ringsForTier(layout.tier);
  const span = ringSpan(layout);
  const ringF = ringFocalNdc(layout);
  const frontMin = layout.pictureNdc * RING_FRONT_CLEAR + layout.maxInnerSpriteNdc;
  // Expected ring populations (for density normalisation).
  const ringCount = rings.map(() => 0);
  ringCount[0] += Math.round(counts.halo * (1 - FLUID_HALO_SHARE));
  ringCount[rings.length === 3 ? 1 : 0] += counts.beltA;
  ringCount[rings.length - 1] += counts.beltB + counts.outer;
  const ringGain = rings.map((r, i) => {
    const circumferencePx = TAU * (ringSpan(layout).lo + r.radiusFrac * (span.hi - span.lo)) * layout.unit;
    return clamp(RING_REF_DENSITY / Math.max(1e-6, ringCount[i] / circumferencePx), 0.32, 1);
  });

  const motes: OrbitalMoteV3[] = [];

  for (let idx = 0; idx < order.length; idx++) {
    const family = order[idx];
    const theta0 = rand() * TAU;
    const u1 = rand();
    const u2 = rand();
    const u3 = rand();
    const u4 = rand();
    const tint = pickTint(rand());
    const emitter = tint === 'flare' || tint === 'spark' ? rand() < 0.28 : rand() < 0.06;
    const orbitalPlane = (idx % 3) as 0 | 1 | 2;
    const crossing = family === 'crossingA' || family === 'crossingB';

    let baseRadiusPx: number;
    let brightness: number;
    let dir: 1 | -1 = 1;
    let librationFreq: 1 | 2 = 2;
    let librationPhase = 0;

    // --- 1) IDLE TARGET (loose V2 swirl) ---
    let idleA: number;
    let idleInc: number;
    let idleOmega: number;
    let idleScatter = 0.88;
    let idleLibAmp = 13 * DEG;

    if (family === 'halo') {
      idleA = minA * 1.04 + Math.pow(u1, 1.75) * Math.max(0.08, maxCircle - minA * 1.04);
      idleInc = clampNonCrossingInc((26 + (u2 - 0.5) * 18) * DEG, idleA, 0.02, clearDiscNdc, 0.96);
      // Halo is low-inclination with uniform theta0 in [0, 2pi], so keeping omega0 within +-42 deg
      // preserves the full isotropic nebula look while preventing large node swings on ring transitions.
      idleOmega = ((u3 - 0.5) * 84) * DEG;
      idleScatter = 1.0;
      idleLibAmp = 16 * DEG;
      librationFreq = 1;
      librationPhase = u4 * TAU;
      baseRadiusPx = (emitter ? 2.3 + u4 * 1.1 : 1.0 + u4 * 1.05) * sizeScale;
      brightness = emitter ? 0.88 + u4 * 0.12 : 0.58 + u4 * 0.32;
    } else if (family === 'beltA' || family === 'beltB') {
      const isA = family === 'beltA';
      const lo = Math.max(minA * 1.04, Math.min(maxX * 0.65, minA * (isA ? 1.15 : 1.28)));
      const hi = Math.max(lo + 0.06, maxX * (isA ? 0.92 : 0.95));
      const bandT = 0.55 * Math.pow(u1, 1.35) + 0.45 * (isA ? 0.42 + (u1 - 0.5) * 0.34 : 0.62 + (u1 - 0.5) * 0.36);
      idleA = lo + clamp(bandT, 0, 1) * Math.max(0.08, hi - lo);
      const baseIncDeg = wide ? (isA ? 70 : 73) : (isA ? 48 : 54);
      idleInc = clampNonCrossingInc((baseIncDeg + (u2 - 0.5) * 7.5) * DEG, idleA, 0.03, clearDiscNdc, 0.93);
      idleOmega = ((isA ? -12 : 15) + (u3 - 0.5) * 7.5) * DEG;
      dir = isA ? 1 : -1;
      idleScatter = 0.85;
      idleLibAmp = (isA ? 13 : 14) * DEG;
      librationFreq = 2;
      librationPhase = isA ? 0 : 1.95;
      baseRadiusPx = (emitter ? 2.4 + u4 * 1.1 : 1.0 + u4 * 1.1) * sizeScale;
      brightness = emitter ? 0.9 + u4 * 0.1 : 0.62 + u4 * 0.34;
    } else if (family === 'outer') {
      const lo = Math.max(minA * 1.08, Math.min(maxX * 0.72, Math.max(minA * 1.35, 0.78)));
      const hi = Math.max(lo + 0.06, maxX * 0.96);
      idleA = lo + Math.pow(u1, 0.85) * Math.max(0.08, hi - lo);
      const rawInc = (wide ? 64 + (u2 - 0.5) * 18 : 34 + (u2 - 0.5) * 20) * DEG;
      idleInc = clampNonCrossingInc(rawInc, idleA, 0.03, clearDiscNdc, 0.95);
      idleOmega = ((u3 - 0.5) * (wide ? 28 : 76)) * DEG;
      idleScatter = 0.95;
      idleLibAmp = 11 * DEG;
      librationFreq = 1;
      librationPhase = 3.1;
      baseRadiusPx = (emitter ? 2.2 + u4 * 1.0 : 0.85 + u4 * 0.9) * sizeScale;
      brightness = emitter ? 0.78 + u4 * 0.14 : 0.44 + u4 * 0.3;
    } else {
      const isA = family === 'crossingA';
      const lo = minA * 1.16;
      const hi = Math.min(maxX * 0.68, Math.max(lo + 0.18, wide ? minA * 2.85 : maxCircle));
      idleA = lo + Math.pow(u1, 1.05) * Math.max(0.06, hi - lo);
      const targetFrac = (isA ? 0.62 : 0.72) + (u2 - 0.5) * 0.16;
      idleInc = solveCrossingInc(idleA, targetFrac, layout);
      idleOmega = ((isA ? -18 : 22) + (u3 - 0.5) * 6.5) * DEG;
      dir = isA ? 1 : -1;
      idleScatter = 0.36;
      idleLibAmp = 12 * DEG;
      librationFreq = isA ? 2 : 1;
      librationPhase = isA ? 0.7 : 2.6;
      baseRadiusPx = (emitter ? 1.85 + u4 * 0.45 : 1.05 + u4 * 0.65) * sizeScale;
      brightness = emitter ? 0.92 + u4 * 0.08 : 0.74 + u4 * 0.24;
    }

    const idleTarget: OrbitalTarget = {
      a: idleA,
      inc: idleInc,
      omega: idleOmega,
      ecc: crossing ? 0.015 : 0.02 + u2 * 0.02,
      argPeri: u3 * TAU,
      phaseOffset: 0,
      scatter: idleScatter,
      alphaScale: 1.0,
      sizeScale: 1.0,
      librationAmp: idleLibAmp,
    };

    // Normalized order-preserving rank from idle radius so transitions travel short spiral arcs.
    const radialRank = clamp((idleA - minA) / Math.max(0.2, maxX - minA), 0, 1);

    // Ring membership for the call states: the innermost share of the halo stays loose fluid dust,
    // every other non-crossing mote travels one tilted ring volume.
    let ringIdx = -1;
    if (!crossing && !(family === 'halo' && u1 < FLUID_HALO_SHARE)) {
      if (family === 'halo') ringIdx = 0;
      else if (family === 'beltA') ringIdx = rings.length === 3 ? 1 : 0;
      else ringIdx = rings.length - 1;
    }
    const ringSpec = ringIdx >= 0 ? rings[ringIdx] : null;
    const ur1 = rand();
    const ur2 = rand();
    const ur3 = rand();
    if (ringSpec) dir = ringSpec.dir;

    // --- 2) LISTEN TARGET (tilted orbital ring volumes; the fluid halo stays loose near the rim) ---
    let listenTarget: OrbitalTarget;
    let speakRingTarget: OrbitalTarget | null = null;
    if (ringSpec) {
      const width = span.hi - span.lo;
      const aRing = span.lo + ringSpec.radiusFrac * width + (ur1 + ur2 - 1) * ringSpec.thicknessFrac * width;
      const rearNdc = ringSpec.rearFrac * layout.pictureNdc * (0.8 + 0.4 * ur3);
      const ringFrontMin = Math.min(frontMin * ringSpec.frontLift, Math.max(frontMin, RING_FRONT_MAX_NDC)) * (0.97 + 0.06 * ur2);
      const gain = ringGain[ringIdx];
      const nodeCap = Math.asin(clamp(0.5 / Math.max(0.05, aRing), 0, 1)) / DEG;
      const nodeDeg = Math.sign(ringSpec.nodeDeg) * Math.min(Math.abs(ringSpec.nodeDeg), nodeCap) + (u3 - 0.5) * 4;
      const omega = unwrapNear(nodeDeg * DEG, idleOmega);
      const listenA = Math.max(minA * 1.06, aRing * 0.97);
      const speakA = Math.max(minA * 1.06, aRing * 1.05);
      // Spiral sweep into the ring at call start: a constant arc length (not angle), so outer rings don't whip.
      const sweep = ringSpec.dir * clamp((RING_SWEEP_NDC * (0.85 + 0.3 * ur3)) / Math.max(0.3, aRing), 0.15, 0.9);
      listenTarget = {
        a: listenA,
        inc: solveRingInc(listenA, ringF, rearNdc, Math.max(frontMin, ringFrontMin), RING_FRONT_MAX_NDC),
        omega,
        ecc: 0.015,
        argPeri: u4 * Math.PI,
        phaseOffset: sweep,
        scatter: ringSpec.scatter,
        alphaScale: ringSpec.alpha * gain,
        sizeScale: 1.0,
        librationAmp: 3 * DEG,
      };
      speakRingTarget = {
        a: speakA,
        inc: solveRingInc(speakA, ringF, rearNdc, Math.max(frontMin * 1.08, ringFrontMin), RING_FRONT_MAX_NDC),
        omega,
        ecc: 0.03,
        argPeri: u4 * Math.PI,
        phaseOffset: sweep + ringSpec.dir * 0.1,
        scatter: Math.min(1, ringSpec.scatter + 0.06),
        alphaScale: ringSpec.alpha * gain * 1.08,
        sizeScale: 1.04,
        librationAmp: 5 * DEG,
      };
    } else if (crossing) {
      // Keep crossing semi-major axis generous so simultaneous over-face count stays well below FACE_COUNT_CAP.
      const listenA = Math.max(minA * 1.16, idleA * 0.96);
      const targetFrac = 0.64 + (u2 - 0.5) * 0.16;
      listenTarget = {
        a: listenA,
        inc: solveCrossingInc(listenA, targetFrac, layout),
        omega: unwrapNear((-6 + (u3 - 0.5) * 8) * DEG, idleOmega),
        ecc: 0.02,
        argPeri: 0,
        phaseOffset: clamp((idleA - listenA) * 0.45 / Math.max(0.6, listenA), -0.35, 0.35),
        scatter: 0.24,
        alphaScale: 0.64,
        sizeScale: 0.9,
        librationAmp: 5 * DEG,
      };
    } else {
      const discLo = minA * 1.05;
      const discHi = Math.max(discLo + 0.18, Math.min(maxX * 0.76, wide ? 1.65 : maxCircle * 0.92));
      const listenA = discLo + Math.pow(radialRank, 1.15) * (discHi - discLo);
      const listenEcc = 0.025 + u2 * 0.02;
      const rawListenInc = (wide ? 48 + (u2 - 0.5) * 7 : 34 + (u2 - 0.5) * 7) * DEG;
      listenTarget = {
        a: listenA,
        inc: clampNonCrossingInc(rawListenInc, listenA, listenEcc, clearDiscNdc, 0.92),
        omega: unwrapNear((-5 + (u3 - 0.5) * 6) * DEG, idleOmega),
        ecc: listenEcc,
        argPeri: u4 * Math.PI,
        phaseOffset: clamp((idleA - listenA) * 0.45 / Math.max(0.6, listenA), -0.35, 0.35),
        scatter: 0.9,
        alphaScale: 0.6,
        sizeScale: 0.90,
        librationAmp: 6 * DEG,
      };
    }

    // --- 3) THINK TARGET (clean, crisp coaxial Saturn rings with Cassini gap & very low scatter) ---
    let saturnBand: SaturnBand;
    let thinkTarget: OrbitalTarget;
    if (crossing) {
      saturnBand = 'crossing';
      // Keep crossing semi-major axis wide enough to preserve FACE_COUNT_CAP while matching Saturn's coaxial plane.
      const thinkA = Math.max(minA * 1.18, idleA * 1.02);
      const targetFrac = 0.66 + (u2 - 0.5) * 0.14;
      thinkTarget = {
        a: thinkA,
        inc: solveCrossingInc(thinkA, targetFrac, layout),
        omega: unwrapNear(saturn.ringOmegaRad + (u3 - 0.5) * 2.4 * DEG, idleOmega),
        ecc: 0.035,
        argPeri: 0,
        phaseOffset: clamp(((idleA - thinkA) * 0.5 + 0.25) / Math.max(0.7, thinkA), -0.4, 0.4),
        scatter: 0.06,
        alphaScale: 0.90,
        sizeScale: 0.84,
        librationAmp: 3.5 * DEG,
      };
    } else {
      // Order-preserving split into inner B-ring and outer A-ring with zero motes in the Cassini gap.
      const isInner = radialRank < 0.54;
      saturnBand = isInner ? 'inner' : 'outer';
      const localT = isInner ? radialRank / 0.54 : (radialRank - 0.54) / 0.46;
      const crispT = clamp(0.15 * localT + 0.85 * smoothstep(0, 1, localT), 0.01, 0.99);
      const thinkA = isInner
        ? saturn.innerLo + crispT * (saturn.innerHi - saturn.innerLo)
        : saturn.outerLo + crispT * (saturn.outerHi - saturn.outerLo);
      const thinkEcc = 0.045;
      const rawThinkInc = saturn.ringIncRad + (u2 - 0.5) * 2.0 * DEG;
      thinkTarget = {
        a: thinkA,
        inc: clampNonCrossingInc(rawThinkInc, thinkA, thinkEcc, clearDiscNdc, 0.93),
        omega: unwrapNear(saturn.ringOmegaRad + (u3 - 0.5) * 2.6 * DEG, idleOmega),
        ecc: thinkEcc,
        argPeri: 0,
        phaseOffset: clamp(((idleA - thinkA) * 0.55 + (isInner ? 0.32 : -0.28)) / Math.max(0.7, thinkA), -0.42, 0.42),
        scatter: 0.06,
        alphaScale: isInner ? 1.08 : 0.98,
        sizeScale: 0.84,
        librationAmp: 4.0 * DEG,
      };
    }

    // --- 4) SPEAK TARGET (the same tilted rings, expanded, flexing with the voice level) ---
    let speakTarget: OrbitalTarget;
    if (speakRingTarget) {
      speakTarget = speakRingTarget;
    } else if (!crossing) {
      // Fluid halo dust: stays loose near the rim, a little wider and brighter while the agent speaks.
      speakTarget = {
        ...listenTarget,
        a: listenTarget.a * 1.04,
        phaseOffset: listenTarget.phaseOffset + 0.12,
        scatter: 1.0,
        alphaScale: 0.8,
        sizeScale: 1.0,
        librationAmp: 8 * DEG,
      };
    } else {
      const isA = family === 'crossingA';
      const speakA = Math.max(minA * 1.18, idleA);
      const targetFrac = (isA ? 0.63 : 0.73) + (u2 - 0.5) * 0.14;
      speakTarget = {
        a: speakA,
        inc: solveCrossingInc(speakA, targetFrac, layout),
        omega: unwrapNear(((isA ? -26 : 26) + (u3 - 0.5) * 4) * DEG, idleOmega),
        ecc: 0.05,
        argPeri: isA ? 0 : Math.PI * 0.5,
        phaseOffset: clamp(((idleA - speakA) * 0.45 + (isA ? 0.24 : -0.24)) / Math.max(0.7, speakA), -0.38, 0.38),
        scatter: 0.20,
        alphaScale: 1.0,
        sizeScale: 0.96,
        librationAmp: 8 * DEG,
      };
    }

    const kr = rand();
    const kepler = (0.14 / Math.pow(Math.max(0.35, idleA), 1.5)) * (0.85 + 0.3 * kr);
    const ringKepler = ringSpec ? ringSpec.speed * (0.92 + 0.16 * kr) : kepler;

    motes.push({
      index: idx,
      family,
      crossing,
      saturnBand,
      orbitalPlane: ringIdx >= 0 ? (Math.min(2, ringIdx) as 0 | 1 | 2) : orbitalPlane,
      ring: ringIdx,
      theta0,
      kepler,
      ringKepler,
      dir,
      librationFreq,
      librationPhase,
      baseRadiusPx,
      brightness,
      tint,
      targets: [idleTarget, listenTarget, thinkTarget, speakTarget],
    });
  }

  return motes;
}

const flowScratch: Flow = { vx: 0, vy: 0 };
const blendScratch: OrbitalTarget = {
  a: 1,
  inc: 0,
  omega: 0,
  ecc: 0,
  argPeri: 0,
  phaseOffset: 0,
  scatter: 1,
  alphaScale: 1,
  sizeScale: 1,
  librationAmp: 0,
};

/**
 * Pure zero-allocation interpolation of a mote's orbital parameters across
 * normalized state weights `[idle, listen, think, speak]`.
 */
export function blendedTarget(
  m: OrbitalMoteV3,
  weights: StateWeights,
  out: OrbitalTarget = { ...blendScratch },
): OrbitalTarget {
  const [wI, wL, wT, wS] = weights;
  const [tI, tL, tT, tS] = m.targets;

  out.a = wI * tI.a + wL * tL.a + wT * tT.a + wS * tS.a;
  out.inc = wI * tI.inc + wL * tL.inc + wT * tT.inc + wS * tS.inc;
  out.omega = wI * tI.omega + wL * tL.omega + wT * tT.omega + wS * tS.omega;
  out.ecc = wI * tI.ecc + wL * tL.ecc + wT * tT.ecc + wS * tS.ecc;
  out.argPeri = wI * tI.argPeri + wL * tL.argPeri + wT * tT.argPeri + wS * tS.argPeri;
  out.phaseOffset = wI * tI.phaseOffset + wL * tL.phaseOffset + wT * tT.phaseOffset + wS * tS.phaseOffset;
  out.scatter = wI * tI.scatter + wL * tL.scatter + wT * tT.scatter + wS * tS.scatter;
  out.alphaScale = wI * tI.alphaScale + wL * tL.alphaScale + wT * tT.alphaScale + wS * tS.alphaScale;
  out.sizeScale = wI * tI.sizeScale + wL * tL.sizeScale + wT * tT.sizeScale + wS * tS.sizeScale;
  out.librationAmp = wI * tI.librationAmp + wL * tL.librationAmp + wT * tT.librationAmp + wS * tS.librationAmp;
  return out;
}

/**
 * Compute a single Cosmic V3 mote's exact 3D pose and screen projection for this frame.
 * Pure and zero-allocation when `out` is provided.
 */
export function motePoseV3(
  m: OrbitalMoteV3,
  L: IndicatorV3Layout,
  clock: IndicatorClock,
  corona = 1,
  morphWeights: StateWeights = clock.weights,
  out: MotePose = createEmptyPose(),
  ringPhase: number = steadyRingPhase(clock, morphWeights),
): MotePose {
  const [wI, wL, wT, wS] = morphWeights;
  const amp = clock.motionAmp;
  const reduced = amp < 0.3;
  const gather = connectingGather(m.index, clock.connectingTime);
  const gatherWeight = clock.connectingWeight;

  // Interpolate this mote's own orbital parameters across the active state weights.
  const b = blendedTarget(m, morphWeights, blendScratch);
  // Muted: ring dust calms (less turbulence) on top of the corona dimming, so mute reads as "still", not just "dim".
  if (m.ring >= 0) b.scatter *= 1 - 0.6 * clock.mutedWeight;

  // Integrated orbital angle + interpolated per-state spiral phase offset.
  // Keplerian everywhere, plus the ring-speed difference over the phase spent in the call states.
  const theta = m.theta0 + b.phaseOffset + m.dir * (m.kepler * clock.orbitPhase + (m.ringKepler - m.kepler) * ringPhase);

  // Elliptical orbital radius with subtle voice-driven eccentricity flex in `speak`.
  const eccEff = clamp(b.ecc + wS * (m.crossing ? 0.015 : 0.048) * clock.envFast * amp, 0, 0.22);
  const rEllip = b.a * (1 - eccEff * Math.cos(theta - b.argPeri));

  // Travelling harmonic waves:
  // - speak: orbital loops flex harmonically with voice envelope (envFast + envSlow)
  // - listen: calm gentle inward breath
  // - think: subtle azimuthal shimmer along the crisp Saturn rings
  const speakHarmonic = Math.sin(2 * theta - clock.pulsePhase + m.orbitalPlane * 2.0943951);
  const listenWave = Math.sin(7.2 * b.a + clock.pulsePhase);
  const thinkShimmer = Math.sin(2 * theta - 3.6 * b.a + clock.thinkPhase);

  const flexScale = m.crossing ? 0.28 : 1.0;
  const voiceFlex =
    wS * (0.012 + 0.046 * clock.envFast + 0.052 * clock.envSlow) * speakHarmonic * amp * flexScale;
  const voiceExpand = wS * (0.015 + 0.048 * clock.envSlow) * amp * flexScale;
  const listenPulse = -wL * 0.008 * listenWave * amp * b.scatter;
  const thinkPulse = wT * 0.004 * thinkShimmer * amp * b.scatter;

  // Bounded radial breath + connecting gather offset, floored at minSafeR for zero-pop z = 0 swaps.
  const breathOffset = (cloudScale(clock) - 1) * Math.min(b.a, 0.32) * amp * (1 - 0.7 * wT);
  const minSafeR = L.pictureNdc + L.maxInnerSpriteNdc + MAX_PLANE_PUSH_NDC * 1.25 + 0.015;
  const gatherOffset = reduced || m.crossing ? 0 : gatherWeight * gather.offset * 0.65;
  const rEff = Math.max(minSafeR, rEllip + breathOffset + voiceFlex + voiceExpand + listenPulse + thinkPulse + gatherOffset);

  // Orbit-plane coordinates before divergence-free curl scatter.
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  const u0 = rEff * cosT;
  const v0 = rEff * sinT;

  // Smooth divergence-free curl flow scaled by interpolated `scatter` (near-zero in `think`).
  const flow = curl(u0, v0, clock.fluidPhase, 1e-3, flowScratch);
  const tangSwirl = (wT * 0.005 * thinkShimmer + (wS + wL) * 0.008 * clock.envSlow) * amp * b.scatter;
  const curlPush = MAX_PLANE_PUSH_NDC * amp * b.scatter;
  let du = flow.vx * curlPush - sinT * tangSwirl;
  let dv = flow.vy * curlPush + cosT * tangSwirl;
  const pushMag = Math.hypot(du, dv);
  const maxPush = m.crossing ? MAX_PLANE_PUSH_NDC * 0.45 : MAX_PLANE_PUSH_NDC;
  if (pushMag > maxPush && pushMag > 0) {
    const k = maxPush / pushMag;
    du *= k;
    dv *= k;
  }

  const u = u0 + du;
  const v = v0 + dv;

  // 1) Tilt around X-axis by interpolated inclination (with subtle voice-flex tilt in `speak`, continuous across pulsePhase 2pi wrap).
  let inc = b.inc + wS * (m.crossing ? 0 : 0.012 * clock.envSlow * amp * Math.sin(clock.pulsePhase + m.orbitalPlane));
  if (!m.crossing) {
    // Idle/think orbits (and the fluid halo) keep V3's rule: their whole projected orbit encircles the disc.
    // Ring motes in listen/speak are released from it in proportion to the ring weight, because their
    // solved targets already keep the FRONT arc clear of the face while the rear arc passes behind it.
    // (This unconditional clamp was what pinned every ring flat around the picture: see PR notes.)
    const clearDiscNdc = L.pictureNdc * 1.06 + MAX_PLANE_PUSH_NDC * 1.25;
    const safeCos = clamp(clearDiscNdc / Math.max(0.05, rEff * 0.94), 0.14, 0.98);
    const release = m.ring >= 0 ? wL + wS : 0;
    const maxSafeInc = Math.acos(safeCos) + (Math.PI / 2 - Math.acos(safeCos)) * release;
    if (inc > maxSafeInc) inc = maxSafeInc;
  }
  const cosI = Math.cos(inc);
  const sinI = Math.sin(inc);
  const x1 = u;
  const y1 = v * cosI;
  const z = v * sinI;

  // 2) Rotate in the screen plane by ascending node Omega (integer-harmonic libration on yawPhase -> zero 2pi wrap jump).
  const omega = b.omega + b.librationAmp * Math.sin(clock.yawPhase * m.librationFreq + m.librationPhase);
  const cosO = Math.cos(omega);
  const sinO = Math.sin(omega);
  const x2 = x1 * cosO - y1 * sinO;
  const y2 = x1 * sinO + y1 * cosO;

  // 3) True isotropic perspective projection: s = F / (F - z). The call states (listen/speak) use the
  // shorter ring focal for stronger parallax; the blend follows the morph weights, so it is continuous.
  const focal = (wI + wT) * L.focalNdc + (wL + wS) * ringFocalNdc(L);
  const persp = focal / Math.max(0.5, focal - z);
  const sx = L.cx + x2 * persp * L.unit;
  const sy = L.cy + y2 * persp * L.unit;

  // 4) Continuous depth cues (all equal to their neutral value at z = 0, so bucket swaps never pop):
  //    size  - sprites scale with perspective (near motes larger, far motes smaller);
  //    focus - depth of field focused on the face plane: blur grows with |z| (front faster than rear);
  //    light - near motes catch more light, far motes are dimmer but stay legible (rear floor ~0.6).
  const zRef = Math.max(0.65, 0.55 * L.maxReachX);
  const zCue = Math.tanh(z / zRef);
  const sizeDepth = clamp(Math.pow(persp, 0.6), 0.62, 1.55) * (1 + 0.05 * zCue);
  const alphaDepth = 0.84 + 0.16 * zCue;
  const frontEmit = zCue > 0 ? 0.16 * Math.pow(zCue, 1.5) : 0;
  const blur = z >= 0 ? clamp(Math.pow(zCue, 1.4) * 0.95, 0, 1) : clamp(Math.pow(-zCue, 1.6) * 0.3, 0, 1);
  const defocusGrow = 1 + DEFOCUS_GROW * blur;
  // Spread the same light over the larger disc (partial energy conservation keeps bokeh readable).
  const defocusDim = 1 / Math.pow(defocusGrow, 1.4);

  let drawR = m.baseRadiusPx * b.sizeScale * sizeDepth * defocusGrow;

  // 5) Elliptical containment fade: strictly 0 before (rx - drawR, ry - drawR).
  const availRx = L.rx - drawR;
  const availRy = L.ry - drawR;
  let edgeFade = 0;
  if (availRx > 1 && availRy > 1) {
    const ellipD = Math.hypot((sx - L.cx) / availRx, (sy - L.cy) / availRy);
    edgeFade = radialFade(ellipD, 1.0, 0.24);
  }

  // 6) State-specific brightness modulation + mute corona + connecting arrival.
  const speakGlow = wS * (0.10 + 0.32 * clock.envFast) * (0.5 + 0.5 * speakHarmonic - 0.32);
  const listenGlow = wL * 0.08 * (0.5 + 0.5 * listenWave - 0.45);
  const thinkGlow = wT * 0.09 * thinkShimmer;
  const idleBreath = wI * (1 - gatherWeight) * 0.07 * Math.sin(clock.thinkPhase);
  const waveGain = Math.max(0.45, 1 + (speakGlow + listenGlow + thinkGlow + idleBreath) * amp);

  const effectiveCorona = 1 - (1 - corona) * (0.3 + 0.7 * amp);
  const coronaBlend = smoothstep(L.minOrbitNdc * 1.08, L.minOrbitNdc * 1.32, b.a);
  const outerCorona = 1 - (1 - effectiveCorona) * coronaBlend;
  const arrivalAlpha = reduced ? clock.connectingFade : gather.alpha;
  const arrivalGain = 1 + gatherWeight * (arrivalAlpha - 1);
  let alpha = arrivalGain * b.alphaScale * m.brightness * (alphaDepth + frontEmit) * defocusDim * waveGain * edgeFade * outerCorona;

  // 7) Avatar disc relationship & continuous face-readability attenuation (no threshold pop).
  const dist = Math.hypot(sx - L.cx, sy - L.cy);
  const insideDisc = dist < L.pictureR;
  const occluded = z < 0 && insideDisc;
  const overFace = z >= 0 && insideDisc;

  // Light cue: rear motes dim as they slip into the avatar's shadow just before it occludes them.
  if (z < 0) {
    const shade = (1 - smoothstep(L.pictureR, L.pictureR * 1.35, dist)) * smoothstep(0, 0.12, -z);
    alpha *= 1 - REAR_SHADOW * shade;
  }

  if (z > 0) {
    const outsideBlend = smoothstep(L.pictureR, L.pictureR * 1.24, dist);
    if (outsideBlend < 1) {
      const strength = (1 - outsideBlend) * smoothstep(0, 0.08, z);
      const radialFaceFade = smoothstep(L.pictureR * 0.34, L.pictureR * 0.94, dist);
      const faceAlpha = Math.min(MAX_FACE_ALPHA, alpha * (0.42 + 0.52 * radialFaceFade));
      alpha += (faceAlpha - alpha) * strength;
      const cappedR = Math.min(drawR, MAX_FACE_RADIUS_PX, L.pictureR * 0.072);
      drawR += (cappedR - drawR) * strength;
    }
  }

  out.x = sx;
  out.y = sy;
  out.z = z;
  out.persp = persp;
  out.r = drawR;
  out.alpha = clamp(alpha, 0, 1);
  out.insideDisc = insideDisc;
  out.occluded = occluded;
  out.overFace = overFace;
  out.blur = blur;
  return out;
}

/** Populate the pre-allocated pose buffer for all V3 motes in one pass (zero allocations). */
export function evaluatePosesV3(
  dust: readonly OrbitalMoteV3[],
  poses: MotePose[],
  layout: IndicatorV3Layout,
  clock: IndicatorClock,
  corona: number,
  morphWeights: StateWeights = clock.weights,
  ringPhase: number = steadyRingPhase(clock, morphWeights),
): void {
  for (let i = 0; i < dust.length; i++) {
    motePoseV3(dust[i], layout, clock, corona, morphWeights, poses[i], ringPhase);
  }
}
