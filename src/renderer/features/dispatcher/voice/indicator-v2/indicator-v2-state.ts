/**
 * Cosmic V2 layout and backing-store geometry.
 *
 * Reuses v1's state machine, clock, smoothing, Reduce Motion timebase, and
 * loop plumbing directly (`../indicator/indicator-state` and `../indicator/indicator-loop`)
 * without forking them. Only the V2 non-square stage layout, isotropic NDC
 * reference scale, and wide-stage backing store cap live here.
 */
import {
  MIN_INDICATOR_SIZE,
  type IndicatorClock,
  type IndicatorProps,
  type IndicatorState,
} from '../indicator/indicator-state';
import { MAX_DPR } from '../indicator/indicator-resources';

export const COSMIC_V2_CONTRACT_VERSION = 'cosmic-v2-0605';

/** Maximum in-plane curl + swarm push in isotropic NDC (clamped per mote). */
export const MAX_PLANE_PUSH_NDC = 0.024;

/** Maximum base emitter sprite radius in CSS px at desktop scale (used to derive swap-safe minOrbitNdc). */
export const MAX_INNER_SPRITE_PX = 3.6;

/** Minimum radial scale the cloud ever reaches (v1 cloudScale listen = 0.94). */
export const MIN_CLOUD_SCALE = 0.94;

/** Maximum horizontal reach ratio (rx / unit) used to distribute wide tilted belts. */
export const MAX_WIDE_REACH = 2.6;

/**
 * Longest-side backing cap for wide desktop stages (2400 px = 1200 CSS px at DPR 2)
 * paired with a total pixel area cap (2.4M px, ~9.6 MB RGBA max) so memory stays bounded.
 */
export const MAX_BACKING_PX_V2 = 2400;
export const MAX_BACKING_PIXELS_V2 = 2_400_000;

export type IndicatorV2Tier = 'S' | 'M' | 'L';

/**
 * Isotropic 3D stage layout for Cosmic V2.
 *
 * `unit = min(rx, ry)` is 1.0 NDC in BOTH x and y (no post-projection aspect stretch).
 * Wide call panes gain horizontal extent from genuinely tilted 3D orbital rings whose
 * major axis reaches up to `maxReachX` NDC while their foreshortened minor axis stays
 * comfortably within `1.0` NDC vertically.
 */
export interface IndicatorV2Layout {
  width: number;
  height: number;
  /** Exact centre of both the orbital volume and the avatar disc (CSS px). */
  cx: number;
  cy: number;
  /** Elliptical containment half-extents (CSS px); alpha reaches strictly 0 by (rx, ry). */
  rx: number;
  ry: number;
  /** Isotropic reference scale in CSS px (1.0 NDC = unit CSS px in both x and y). */
  unit: number;
  /** Horizontal half-extent in isotropic NDC (rx / unit, capped at MAX_WIDE_REACH). */
  maxReachX: number;
  /** Avatar disc radius in CSS px (~56–60 px on desktop stage, ~11–12 px on 56 px pill). */
  pictureR: number;
  /** Avatar disc radius in isotropic NDC (pictureR / unit). */
  pictureNdc: number;
  /** Actual worst-case inner/halo sprite radius in isotropic NDC (derived from pixel size scale). */
  maxInnerSpriteNdc: number;
  /**
   * Minimum 3D orbit radius in isotropic NDC so z = 0 node crossings always occur
   * strictly outside pictureR + sprite radius + max in-plane push.
   */
  minOrbitNdc: number;
  /** Perspective camera focal distance in isotropic NDC. */
  focalNdc: number;
  /** Particle LOD tier. */
  tier: IndicatorV2Tier;
  /** Kept at 0 so v1's unmodified createIndicatorLoop satisfies LoopScene with zero bar work. */
  bars: 0;
}

export type { IndicatorClock, IndicatorProps, IndicatorState };

/** Compute the V2 stage layout for `width` × `height` CSS px, or null if below MIN_INDICATOR_SIZE. */
export function layoutForV2(width: number, height: number): IndicatorV2Layout | null {
  const w = Number.isFinite(width) ? Math.max(0, width) : 0;
  const h = Number.isFinite(height) ? Math.max(0, height) : 0;
  const minDim = Math.floor(Math.min(w, h));
  if (minDim < MIN_INDICATOR_SIZE) return null;

  const rx = 0.47 * w;
  const ry = 0.46 * h;
  const unit = Math.min(rx, ry);
  const maxReachX = Math.min(MAX_WIDE_REACH, rx / unit);

  // Avatar diameter: ~112–120 px on desktop stages (~380–420 px tall), ~23 px in the 56 px pill.
  const desktopR = Math.min(60, unit * 0.31);
  const compactFloorR = Math.min(13, unit * 0.43);
  const pictureR = Math.max(desktopR, compactFloorR);
  const pictureNdc = pictureR / unit;

  // Derive the real max inner sprite radius in NDC from the pixel sizeScale (no oversized constant moat).
  const sizeScale = Math.min(1, Math.max(0.56, unit / 95));
  const maxInnerSpriteNdc = (MAX_INNER_SPRITE_PX * sizeScale) / unit;

  // Enforce z = 0 swap strictly outside pictureR + real sprite + real in-plane push + bounded breath compression.
  // At desktop (~1160x400), this lands at ~1.28x pictureR instead of a wide empty annulus.
  const safeSwapNdc = pictureNdc + maxInnerSpriteNdc + MAX_PLANE_PUSH_NDC * 1.25 + 0.015;
  const minOrbitNdc = safeSwapNdc / MIN_CLOUD_SCALE;

  // Perspective camera distance scaled with horizontal orbital reach so wide tilted rings stay natural.
  const maxOrbitR = Math.max(1, maxReachX * 0.94);
  const focalNdc = Math.max(3.0, maxOrbitR * 2.65);

  const tier: IndicatorV2Tier = minDim <= 140 ? 'S' : minDim <= 300 ? 'M' : 'L';

  return {
    width: w,
    height: h,
    cx: w / 2,
    cy: h / 2,
    rx,
    ry,
    unit,
    maxReachX,
    pictureR,
    pictureNdc,
    maxInnerSpriteNdc,
    minOrbitNdc,
    focalNdc,
    tier,
    bars: 0,
  };
}

/**
 * Backing canvas dimensions for Cosmic V2:
 * DPR capped at MAX_DPR (2), longest side capped at MAX_BACKING_PX_V2 (2400),
 * and total pixel area capped at MAX_BACKING_PIXELS_V2 (2.4M px).
 */
export function backingSizeV2(
  width: number,
  height: number,
  devicePixelRatio: number,
): { width: number; height: number; scale: number } {
  const w = Number.isFinite(width) ? Math.max(0, width) : 0;
  const h = Number.isFinite(height) ? Math.max(0, height) : 0;
  let scale = Math.min(MAX_DPR, Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1);

  const longest = Math.max(w, h) * scale;
  if (longest > MAX_BACKING_PX_V2 && longest > 0) {
    scale *= MAX_BACKING_PX_V2 / longest;
  }
  const pixels = w * scale * h * scale;
  if (pixels > MAX_BACKING_PIXELS_V2 && pixels > 0) {
    scale *= Math.sqrt(MAX_BACKING_PIXELS_V2 / pixels);
  }
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
    scale,
  };
}
