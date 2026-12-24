/** How readable the avatar stays under the call indicator's front dust, measured from one evaluated frame. */
import type { MotePose } from '../src/renderer/features/dispatcher/voice/indicator-v2/indicator-v2-orbit';
import type { IndicatorV2Layout } from '../src/renderer/features/dispatcher/voice/indicator-v2/indicator-v2-state';

/** Closest a visible front mote may come to the avatar's centre, as a fraction of its radius (middle-third exclusion). */
export const MIDDLE_THIRD_FRAC = 1 / 3;

interface FaceMetrics {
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
