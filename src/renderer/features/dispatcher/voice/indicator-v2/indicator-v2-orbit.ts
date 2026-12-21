/**
 * Cosmic V2 3D orbital geometry, perspective projection, depth ordering,
 * occlusion against the avatar disc, and face-density budget.
 *
 * Pure module (zero DOM, zero per-frame allocations, zero Math.random):
 * - Every particle belongs to ONE seeded 3D circular orbit (a, theta0, kepler,
 *   inc, omega0) in isotropic NDC (1.0 NDC = layout.unit CSS px in both x and y).
 * - Wide call-pane stages get their horizontal reach purely from tilted 3D
 *   orbits (inclination i ~ 64–76 deg) whose nodes librate gently around
 *   horizontal, never stretching x after projection.
 * - z = v * sin(inc) > 0 is toward the viewer (front bucket); z < 0 is behind
 *   the avatar (rear bucket). Because every mote has a >= layout.minOrbitNdc,
 *   z = 0 (v = 0) always occurs strictly outside pictureR + sprite radius,
 *   making the rear/front bucket transition completely invisible (zero pop).
 * - Perspective size, alpha, and front emission are smooth continuous functions
 *   of z only — no per-layer front/back step functions.
 * - Elliptical radialFade brings every mote's alpha to strictly 0 before the
 *   stage boundary (rx - r, ry - r) so nothing clips or spills over transcript
 *   or controls.
 */
import { cloudScale, type IndicatorClock } from '../indicator/indicator-state';
import { DEFAULT_SEED, curl, radialFade, seededRandom, type Flow } from '../indicator/indicator-field';
import type { MoteTintV2 } from './indicator-v2-palette';
import { MAX_PLANE_PUSH_NDC, type IndicatorV2Layout, type IndicatorV2Tier } from './indicator-v2-state';

export { DEFAULT_SEED, radialFade };

export type OrbitFamily = 'halo' | 'beltA' | 'beltB' | 'outer' | 'crossingA' | 'crossingB';
export const ORBIT_FAMILIES: readonly OrbitFamily[] = ['halo', 'beltA', 'beltB', 'outer', 'crossingA', 'crossingB'];

/** Tier particle budgets (stratified across all families; ~1.75x v1 at tier L). */
export const TIER_PARTICLES_V2: Readonly<Record<IndicatorV2Tier, number>> = Object.freeze({
  S: 320,
  M: 1200,
  L: 2800,
});

/** Share of total motes per orbital family (crossingA + crossingB = 7.6%, ~213 motes at L). */
export const FAMILY_SHARE: Readonly<Record<OrbitFamily, number>> = Object.freeze({
  halo: 0.364,
  beltA: 0.24,
  beltB: 0.19,
  outer: 0.13,
  crossingA: 0.044,
  crossingB: 0.032,
});

/** Maximum face-over mote draw radius in CSS px (keeps dust delicate over the avatar). */
export const MAX_FACE_RADIUS_PX = 1.48;
/** Maximum face-over mote opacity (keeps face and identity crisp). */
export const MAX_FACE_ALPHA = 0.48;
/** Minimum screen distance fraction of pictureR for crossing motes on front pass (middle-third exclusion). */
export const MIDDLE_THIRD_FRAC = 1 / 3;
/** Face-over simultaneous mote count caps by tier. */
export const FACE_COUNT_CAP: Readonly<Record<IndicatorV2Tier, number>> = Object.freeze({
  S: 10,
  M: 24,
  L: 40,
});
/** Maximum alpha-weighted disc area coverage by front-face motes (2.5%). */
export const MAX_FACE_COVERAGE = 0.025;

export interface OrbitalMote {
  readonly index: number;
  readonly family: OrbitFamily;
  readonly crossing: boolean;
  /** Semi-major axis in isotropic NDC (>= layout.minOrbitNdc). */
  readonly a: number;
  /** Initial orbital angle in radians. */
  readonly theta0: number;
  /** Keplerian angular rate: (0.14 / a^1.5) * jitter, integrated with orbitPhase. */
  readonly kepler: number;
  /** Orbit direction (+1 prograde, -1 retrograde for subtle depth counterpoint). */
  readonly dir: 1 | -1;
  /** Orbital inclination in radians (0 = face-on, pi/2 = edge-on). */
  readonly inc: number;
  /** Base ascending node angle in screen plane (radians). */
  readonly omega0: number;
  /** Integer precession multiplier when circulating (0 when librating); integer keeps yawPhase 2pi wrap continuous. */
  readonly precessRate: -1 | 0 | 1;
  /** Libration half-amplitude in radians for wide belts (0 when circulating). */
  readonly librationAmp: number;
  /** Integer libration frequency multiplier on yawPhase; integer keeps yawPhase 2pi wrap continuous. */
  readonly librationFreq: 0 | 1 | 2;
  /** Libration phase offset in radians. */
  readonly librationPhase: number;
  /** Base sprite radius in CSS px at z = 0 before perspective modulation. */
  readonly baseRadiusPx: number;
  /** Per-mote base opacity multiplier (0.55..1.0). */
  readonly brightness: number;
  /** Which palette tint sprite to stamp. */
  readonly tint: MoteTintV2;
  /** Per-mote curl coupling (0.4..1.0; gentler on crossing lanes to protect middle-third exclusion). */
  readonly curlScale: number;
}

export interface MotePose {
  /** Screen position in CSS px. */
  x: number;
  y: number;
  /** Depth in isotropic NDC (> 0 toward viewer / front bucket, < 0 behind avatar / rear bucket). */
  z: number;
  /** Perspective factor f / (f - z). */
  persp: number;
  /** Sprite draw radius in CSS px. */
  r: number;
  /** Final opacity in [0, 1] after z-depth, elliptical edge fade, corona, wave gain, and face cap. */
  alpha: number;
  /** True when screen position lies inside the avatar disc (dist < pictureR). */
  insideDisc: boolean;
  /** True when behind the avatar and inside the avatar disc (occluded by opaque avatar). */
  occluded: boolean;
  /** True when in front of the avatar (z >= 0) and inside the avatar disc. */
  overFace: boolean;
}

export function createEmptyPose(): MotePose {
  return { x: 0, y: 0, z: 0, persp: 1, r: 0, alpha: 0, insideDisc: false, occluded: false, overFace: false };
}

/** Pre-allocate one reusable pose object per mote (zero per-frame allocations). */
export function allocatePoses(count: number): MotePose[] {
  return Array.from({ length: count }, createEmptyPose);
}

/** Compute exact stratified family counts summing to TIER_PARTICLES_V2[tier]. */
export function familyCounts(tier: IndicatorV2Tier): Record<OrbitFamily, number> {
  const total = TIER_PARTICLES_V2[tier];
  const counts: Record<OrbitFamily, number> = {
    halo: 0,
    beltA: 0,
    beltB: 0,
    outer: 0,
    crossingA: 0,
    crossingB: 0,
  };
  let placed = 0;
  for (const fam of ORBIT_FAMILIES) {
    if (fam === 'halo') continue;
    const n = Math.round(total * FAMILY_SHARE[fam]);
    counts[fam] = n;
    placed += n;
  }
  counts.halo = Math.max(0, total - placed);
  return counts;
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

const DEG = Math.PI / 180;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function pickTint(t: number): MoteTintV2 {
  if (t < 0.55) return 'primary';
  if (t < 0.75) return 'secondary';
  if (t < 0.87) return 'analogous';
  if (t < 0.95) return 'flare';
  return 'spark';
}

/**
 * Generate the deterministic 3D orbital mote population for a V2 layout and seed.
 * Every mote's orbit radius satisfies `a >= layout.minOrbitNdc`, guaranteeing z = 0
 * node crossings happen outside the avatar disc.
 */
export function dustForV2(layout: IndicatorV2Layout, seed: number = DEFAULT_SEED): OrbitalMote[] {
  const rand = seededRandom(seed);
  const counts = familyCounts(layout.tier);
  const order = interleaveFamilies(counts);
  const wide = layout.maxReachX > 1.18;
  const minA = layout.minOrbitNdc;
  const maxX = Math.max(minA + 0.2, layout.maxReachX * 0.94);
  const maxCircle = Math.max(minA + 0.14, 0.94);
  // Scale fine dust sizes gently at tiny compact boxes (e.g. 56px pill).
  const sizeScale = clamp(layout.unit / 95, 0.56, 1.0);
  // Let the halo and non-crossing belts feather right up to the avatar rim (no empty moat).
  const clearDiscNdc = layout.pictureNdc * 1.04 + MAX_PLANE_PUSH_NDC * 0.5;

  const motes: OrbitalMote[] = [];

  for (let idx = 0; idx < order.length; idx++) {
    const family = order[idx];
    const theta0 = rand() * Math.PI * 2;
    const u1 = rand();
    const u2 = rand();
    const u3 = rand();
    const u4 = rand();
    const tint = pickTint(rand());
    const emitter = tint === 'flare' || tint === 'spark' ? rand() < 0.28 : rand() < 0.06;

    let a: number;
    let inc: number;
    let omega0: number;
    let precessRate: -1 | 0 | 1 = 0;
    let librationAmp = 0;
    let librationFreq: 0 | 1 | 2 = 0;
    let librationPhase = 0;
    let dir: 1 | -1 = 1;
    let baseRadiusPx: number;
    let brightness: number;
    let curlScale = 0.85;
    let crossing = false;

    if (family === 'halo') {
      // Smooth low-inclination cosmic nebula hugging right up to the avatar rim; circulates with integer yaw multiple.
      a = minA + Math.pow(u1, 1.75) * Math.max(0.08, maxCircle - minA);
      const maxCos = clamp(clearDiscNdc / (a * 0.94), 0.2, 0.98);
      const maxInc = Math.acos(maxCos);
      inc = clamp((26 + (u2 - 0.5) * 18) * DEG, 12 * DEG, Math.max(14 * DEG, maxInc));
      omega0 = (u3 * 360 - 180) * DEG;
      precessRate = u4 < 0.5 ? 1 : -1;
      baseRadiusPx = (emitter ? 2.3 + u4 * 1.1 : 1.0 + u4 * 1.05) * sizeScale;
      brightness = emitter ? 0.88 + u4 * 0.12 : 0.58 + u4 * 0.32;
      curlScale = 1.0;
    } else if (family === 'beltA' || family === 'beltB') {
      // Two coherent tilted planetary rings carrying horizontal width across the pane.
      const isA = family === 'beltA';
      const lo = Math.max(minA * 1.02, Math.min(maxX * 0.65, minA * (isA ? 1.15 : 1.28)));
      const hi = Math.max(lo + 0.06, maxX * (isA ? 0.92 : 0.95));
      // Cluster more tightly around coherent orbital bands so the 3D planetary rings read unmistakably.
      const bandT = 0.55 * Math.pow(u1, 1.35) + 0.45 * (isA ? 0.42 + (u1 - 0.5) * 0.34 : 0.62 + (u1 - 0.5) * 0.36);
      a = lo + clamp(bandT, 0, 1) * Math.max(0.08, hi - lo);
      const baseIncDeg = wide ? (isA ? 70 : 73) : (isA ? 48 : 54);
      const rawInc = (baseIncDeg + (u2 - 0.5) * 7.5) * DEG;
      // Ensure non-crossing belts stay outside the avatar disc on their minor axis too.
      const minCosForClear = clamp(clearDiscNdc / (a * 0.94), 0.18, 0.96);
      const maxInc = Math.acos(minCosForClear);
      // Also ensure wide belts stay mostly inside vertical containment ry (a * cos(inc) <= 0.96).
      const maxCosForRy = clamp(0.92 / a, 0.18, 0.98);
      const minInc = Math.acos(maxCosForRy);
      inc = clamp(rawInc, Math.min(minInc, maxInc), Math.max(minInc, maxInc));

      const baseOmegaDeg = isA ? -12 : 15;
      omega0 = (baseOmegaDeg + (u3 - 0.5) * 7.5) * DEG;
      dir = isA ? 1 : -1;

      if (a > 0.98) {
        // Wide belt: integer-harmonic libration around horizontal (continuous across yawPhase 2pi wrap).
        librationAmp = (isA ? 13 : 14) * DEG;
        librationFreq = 2;
        librationPhase = isA ? 0 : 1.95;
      } else {
        precessRate = isA ? 1 : -1;
      }

      baseRadiusPx = (emitter ? 2.4 + u4 * 1.1 : 1.0 + u4 * 1.1) * sizeScale;
      brightness = emitter ? 0.9 + u4 * 0.1 : 0.62 + u4 * 0.34;
      curlScale = 0.85;
    } else if (family === 'outer') {
      // Sparse wide stardust mist giving depth across the full pane footprint.
      const lo = Math.max(minA * 1.08, Math.min(maxX * 0.72, Math.max(minA * 1.35, 0.78)));
      const hi = Math.max(lo + 0.06, maxX * 0.98);
      a = lo + Math.pow(u1, 0.85) * Math.max(0.08, hi - lo);
      const rawInc = (wide ? 64 + (u2 - 0.5) * 18 : 34 + (u2 - 0.5) * 20) * DEG;
      const minCosForClear = clamp(clearDiscNdc / (a * 0.94), 0.16, 0.96);
      const maxInc = Math.acos(minCosForClear);
      const maxCosForRy = clamp(0.95 / a, 0.16, 0.98);
      const minInc = Math.acos(maxCosForRy);
      inc = clamp(rawInc, Math.min(minInc, maxInc), Math.max(minInc, maxInc));

      omega0 = ((u3 - 0.5) * (wide ? 28 : 360)) * DEG;
      if (a > 0.98) {
        librationAmp = 11 * DEG;
        librationFreq = 1;
        librationPhase = 3.1;
      } else {
        precessRate = 1;
      }

      baseRadiusPx = (emitter ? 2.2 + u4 * 1.0 : 0.85 + u4 * 0.9) * sizeScale;
      brightness = emitter ? 0.78 + u4 * 0.14 : 0.44 + u4 * 0.3;
      curlScale = 0.95;
    } else {
      // crossingA / crossingB: two recognizable counter-tilted lanes that pass BEHIND the
      // avatar (occluded) and sweep IN FRONT across the outer part of the face ([0.53, 0.85] * R),
      // strictly excluding the middle third (< 0.333 * R).
      crossing = true;
      const isA = family === 'crossingA';
      const lo = minA * 1.14;
      const hi = Math.min(maxX * 0.68, Math.max(lo + 0.18, wide ? minA * 2.95 : maxCircle));
      a = lo + Math.pow(u1, 1.05) * Math.max(0.06, hi - lo);

      // Solve inclination so front-pass closest approach lands in [0.53, 0.85] * pictureNdc
      // AFTER perspective amplification F / (F - z), tightly grouped so each crossing lane reads as a ribbon.
      const targetFrac = (isA ? 0.62 : 0.72) + (u2 - 0.5) * 0.18;
      const targetFrontY = clamp(targetFrac, 0.53, 0.85) * layout.pictureNdc;
      const c0 = clamp(targetFrontY / a, 0.08, 0.55);
      const s0 = Math.sqrt(Math.max(0.01, 1 - c0 * c0));
      const perspEst = layout.focalNdc / Math.max(0.5, layout.focalNdc - a * s0);
      const cosInc = clamp(targetFrontY / (a * perspEst), 0.08, 0.52);
      inc = Math.acos(cosInc);

      const baseOmegaDeg = isA ? -18 : 22;
      omega0 = (baseOmegaDeg + (u3 - 0.5) * 6.5) * DEG;
      dir = isA ? 1 : -1;

      if (a > 0.98) {
        librationAmp = 14 * DEG;
        librationFreq = isA ? 2 : 1;
        librationPhase = isA ? 0.7 : 2.6;
      } else {
        precessRate = isA ? 1 : -1;
      }

      // Fine, delicate dust so crossing bands look luminous outside and crisp yet restrained over the face.
      baseRadiusPx = (emitter ? 1.85 + u4 * 0.45 : 1.05 + u4 * 0.65) * sizeScale;
      brightness = emitter ? 0.92 + u4 * 0.08 : 0.74 + u4 * 0.24;
      // Tighter curl coupling keeps the lane coherent and mathematically protects the middle third.
      curlScale = 0.36;
    }

    const kepler = (0.14 / Math.pow(Math.max(0.35, a), 1.5)) * (0.85 + 0.3 * rand());

    motes.push({
      index: idx,
      family,
      crossing,
      a,
      theta0,
      kepler,
      dir,
      inc,
      omega0,
      precessRate,
      librationAmp,
      librationFreq,
      librationPhase,
      baseRadiusPx,
      brightness,
      tint,
      curlScale,
    });
  }

  return motes;
}

/** Independent, smooth arrival streams. Return to scatter happens in darkness;
 * phases vary by identity, never by radius (no travelling radial pulse).
 * Frozen on hand-off while its weight decays, preserving the exact arrival pose.
 */
export function connectingGather(index: number, time: number): { offset: number; alpha: number } {
  const phase = ((time / 9 + index * 0.61803398875) % 1 + 1) % 1;
  const inward = smoothstep(0.08, 0.84, phase);
  const reset = smoothstep(0.9, 1, phase);
  return {
    offset: (1 - inward) * (1 - reset) + reset,
    alpha: smoothstep(0, 0.08, phase) * (1 - smoothstep(0.84, 0.9, phase)),
  };
}

const flowScratch: Flow = { vx: 0, vy: 0 };

/**
 * Compute a single mote's exact 3D pose and screen projection for this frame.
 *
 * Pure and zero-allocation when `out` is provided. Used by the orbital renderer
 * (populating the pre-allocated scene pose buffer once per frame) and directly
 * by unit tests and verification harnesses.
 */
export function motePose(
  m: OrbitalMote,
  L: IndicatorV2Layout,
  clock: IndicatorClock,
  corona = 1,
  out: MotePose = createEmptyPose(),
): MotePose {
  const [wI, wL, wT, wS] = clock.weights;
  const amp = clock.motionAmp;
  const reduced = amp < 0.3;
  const gather = connectingGather(m.index, clock.connectingTime);
  const gatherWeight = clock.connectingWeight;

  // Integrated orbital angle (Keplerian rate * orbitPhase; never wall time * rate).
  const theta = m.theta0 + m.dir * m.kepler * clock.orbitPhase;

  // Travelling radial wave in the orbit plane (replaces v1's bars and stroked ripples):
  // speaking radiates outward with envFast; listening breathes calmly inward.
  const speakPhase = 7.2 * m.a - clock.pulsePhase;
  const listenPhase = 7.2 * m.a + clock.pulsePhase;
  const speakWave = Math.sin(speakPhase);
  const listenWave = Math.sin(listenPhase);
  const thinkArms = Math.sin(2 * theta - 4.5 * m.a + clock.thinkPhase);

  const radialPulse =
    (wS * (0.008 + 0.012 * clock.envFast) * speakWave -
      wL * 0.009 * listenWave +
      wT * 0.01 * thinkArms) *
    amp *
    m.curlScale;

  // Bounded absolute radial breath damped by motionAmp so wide outer belts never lurch on
  // speak/listen transitions (normal or Reduce Motion), while still keeping z = 0 outside pictureR.
  const breathOffset = (cloudScale(clock) - 1) * Math.min(m.a, 0.38) * amp;
  const minSafeR = L.pictureNdc + L.maxInnerSpriteNdc + MAX_PLANE_PUSH_NDC * 1.25 + 0.01;
  const rEff = Math.max(minSafeR, m.a + breathOffset + radialPulse + (reduced || m.crossing ? 0 : gatherWeight * gather.offset * 0.65));

  // Orbit-plane coordinates before in-plane curl advection.
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  const u0 = rEff * cosT;
  const v0 = rEff * sinT;

  // Smooth divergence-free curl flow sampled in the orbit plane, clamped to MAX_PLANE_PUSH_NDC.
  const flow = curl(u0, v0, clock.fluidPhase, 1e-3, flowScratch);
  const tangSwirl = (wT * 0.016 * thinkArms + (wS + wL) * 0.01 * clock.envSlow) * amp * m.curlScale;
  const curlPush = 0.024 * amp * m.curlScale;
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

  // 1) Tilt around X-axis (line of nodes) by inclination `inc`.
  //    z > 0 is toward the viewer (front bucket); z < 0 is behind the avatar (rear bucket).
  const cosI = Math.cos(m.inc);
  const sinI = Math.sin(m.inc);
  const x1 = u;
  const y1 = v * cosI;
  const z = v * sinI;

  // 2) Rotate in the screen plane by ascending node Omega (circulating or librating).
  const omega =
    m.librationAmp > 0
      ? m.omega0 + m.librationAmp * Math.sin(clock.yawPhase * m.librationFreq + m.librationPhase)
      : m.omega0 + clock.yawPhase * m.precessRate;
  const cosO = Math.cos(omega);
  const sinO = Math.sin(omega);
  const x2 = x1 * cosO - y1 * sinO;
  const y2 = x1 * sinO + y1 * cosO;

  // 3) True isotropic perspective projection: s = F / (F - z).
  const persp = L.focalNdc / Math.max(0.5, L.focalNdc - z);
  const sx = L.cx + x2 * persp * L.unit;
  const sy = L.cy + y2 * persp * L.unit;

  // 4) Continuous z-only depth cues (rear ~0.58x size & ~0.46x alpha, front ~1.28x & full).
  const zRef = Math.max(0.65, 0.55 * L.maxReachX);
  const zCue = Math.tanh(z / zRef);
  const sizeDepth = 0.92 + 0.36 * zCue;
  const alphaDepth = 0.73 + 0.27 * zCue;
  const frontEmit = zCue > 0 ? 0.16 * Math.pow(zCue, 1.5) : 0;

  let drawR = m.baseRadiusPx * sizeDepth;

  // 5) Elliptical containment fade: strictly 0 before (rx - drawR, ry - drawR).
  const availRx = L.rx - drawR;
  const availRy = L.ry - drawR;
  let edgeFade = 0;
  if (availRx > 1 && availRy > 1) {
    const ellipD = Math.hypot((sx - L.cx) / availRx, (sy - L.cy) / availRy);
    edgeFade = radialFade(ellipD, 1.0, 0.24);
  }

  // 6) Travelling brightness wave + idle breath + corona dim on mute, all damped cleanly by motionAmp.
  const speakGlow = wS * (0.12 + 0.34 * clock.envFast) * (0.5 + 0.5 * speakWave - 0.32);
  const listenGlow = wL * 0.12 * (0.5 + 0.5 * listenWave - 0.45);
  const thinkGlow = wT * 0.14 * thinkArms;
  const idleBreath = wI * (1 - gatherWeight) * 0.07 * Math.sin(clock.thinkPhase);
  const waveGain = Math.max(0.45, 1 + (speakGlow + listenGlow + thinkGlow + idleBreath) * amp);

  // Under Reduce Motion, soften per-frame mute corona step so single drawn frames stay gentle (<= 0.10 opacity step).
  const effectiveCorona = 1 - (1 - corona) * (0.3 + 0.7 * amp);
  const outerCorona = m.a > L.minOrbitNdc * 1.2 ? effectiveCorona : 1;
  const arrivalAlpha = reduced ? clock.connectingFade : gather.alpha;
  const arrivalGain = 1 + gatherWeight * (arrivalAlpha - 1);
  let alpha = arrivalGain * m.brightness * (alphaDepth + frontEmit) * waveGain * edgeFade * outerCorona;

  // 7) Avatar disc relationship & continuous face-readability attenuation (no threshold pop).
  const dist = Math.hypot(sx - L.cx, sy - L.cy);
  const insideDisc = dist < L.pictureR;
  const occluded = z < 0 && insideDisc;
  const overFace = z >= 0 && insideDisc;

  if (z > 0) {
    // Keep face-safe size & opacity caps continuous in BOTH radial distance and z so bucket swaps
    // near [pictureR, 1.24 * pictureR] never pop. Motes actually over the face have z >= 0.17 >> 0.08,
    // so they receive full face-cap attenuation.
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
  return out;
}

/** Populate the pre-allocated pose buffer for all motes in one pass (zero allocations). */
export function evaluatePoses(
  dust: readonly OrbitalMote[],
  poses: MotePose[],
  layout: IndicatorV2Layout,
  clock: IndicatorClock,
  corona: number,
): void {
  for (let i = 0; i < dust.length; i++) {
    motePose(dust[i], layout, clock, corona, poses[i]);
  }
}

export interface FaceMetrics {
  /** Number of visible motes in front of and inside the avatar disc. */
  frontCount: number;
  /** Number of motes behind and occluded by the avatar disc. */
  occludedCount: number;
  /** Alpha-weighted disc area coverage: sum(alpha * pi * r^2) / (pi * pictureR^2). */
  alphaWeightedCoverage: number;
  /** Maximum draw radius (CSS px) among motes over the face. */
  maxFaceRadiusPx: number;
  /** Maximum alpha among motes over the face. */
  maxFaceAlpha: number;
  /** Closest distance (in fraction of pictureR) of any visible front mote to the avatar centre. */
  minFrontDistFrac: number;
}

/** Measure exact pixel-space face readability metrics from an evaluated pose frame. */
export function faceMetrics(poses: readonly MotePose[], layout: IndicatorV2Layout): FaceMetrics {
  let frontCount = 0;
  let occludedCount = 0;
  let weightedArea = 0;
  let maxFaceRadiusPx = 0;
  let maxFaceAlpha = 0;
  let minFrontDistFrac = Infinity;
  const discArea = Math.PI * layout.pictureR * layout.pictureR;

  for (let i = 0; i < poses.length; i++) {
    const p = poses[i];
    if (p.occluded) occludedCount++;
    if (p.overFace && p.alpha > 0.001) {
      frontCount++;
      weightedArea += p.alpha * Math.PI * p.r * p.r;
      if (p.r > maxFaceRadiusPx) maxFaceRadiusPx = p.r;
      if (p.alpha > maxFaceAlpha) maxFaceAlpha = p.alpha;
      const distFrac = Math.hypot(p.x - layout.cx, p.y - layout.cy) / layout.pictureR;
      if (distFrac < minFrontDistFrac) minFrontDistFrac = distFrac;
    }
  }

  return {
    frontCount,
    occludedCount,
    alphaWeightedCoverage: discArea > 0 ? weightedArea / discArea : 0,
    maxFaceRadiusPx,
    maxFaceAlpha,
    minFrontDistFrac,
  };
}
