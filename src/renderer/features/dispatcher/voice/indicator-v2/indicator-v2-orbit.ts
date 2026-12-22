import { DEFAULT_SEED, radialFade } from '../indicator/indicator-field';
import { type IndicatorV2Layout, type IndicatorV2Tier } from './indicator-v2-state';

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

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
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
