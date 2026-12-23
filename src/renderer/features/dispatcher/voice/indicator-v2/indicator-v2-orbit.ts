import type { IndicatorV2Tier } from './indicator-v2-state';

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

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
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
