/**
 * Cosmic V3 morph timebase and layout re-exports.
 *
 * Reuses V2's isotropic stage layout and backing-store caps read-only without
 * editing `indicator-v2/`, and adds a visual-time morph state (`MorphState`)
 * so per-mote orbital parameter transitions glide fluidly over ~1 s in normal
 * motion and proportionally gently under Reduce Motion.
 */
import {
  approach,
  oneHot,
  type IndicatorClock,
  type IndicatorState,
  type StateWeights,
} from '../indicator/indicator-state';
import {
  MAX_BACKING_PIXELS_V2,
  MAX_BACKING_PX_V2,
  MAX_INNER_SPRITE_PX,
  MAX_PLANE_PUSH_NDC,
  MAX_WIDE_REACH,
  MIN_CLOUD_SCALE,
  backingSizeV2,
  layoutForV2,
  type IndicatorV2Layout,
  type IndicatorV2Tier,
} from '../indicator-v2/indicator-v2-state';
import { COSMIC_ORBITAL_SPEC } from '../../../../../shared/voice/cosmic-orbital-spec';

export const COSMIC_V3_CONTRACT_VERSION = 'cosmic-v3-1208';

/**
 * Exponential time constant (seconds of visual time) for per-mote orbital
 * morphing between states. Driven by `visualDt` so Reduce Motion (0.22x)
 * glides smoothly without per-frame leaps.
 */
export const MORPH_TAU_S = COSMIC_ORBITAL_SPEC.states.morphTauS;

export interface MorphState {
  weights: StateWeights;
  lastVisualTime: number | null;
  /**
   * Orbit phase accumulated only while in the call states (listen + speak weight), so ring motes
   * orbit at their ring speed there and at their Keplerian speed in idle/think, with no jump between.
   */
  ringPhase: number;
  lastOrbitPhase: number | null;
}

export function createMorphState(state: IndicatorState = 'idle'): MorphState {
  return {
    weights: oneHot(state),
    lastVisualTime: null,
    ringPhase: 0,
    lastOrbitPhase: null,
  };
}

/** The ring phase a clock that has held these weights since t = 0 would have (the default when none is tracked). */
export function steadyRingPhase(clock: IndicatorClock, weights: StateWeights = clock.weights): number {
  return clock.orbitPhase * (weights[1] + weights[3]);
}

/**
 * Advance the orbital morph weights toward the clock's target state weights
 * using elapsed `clock.visualTime`. Pure; returns the updated MorphState.
 */
export function stepMorphState(morph: MorphState, clock: IndicatorClock): MorphState {
  // A non-finite weight or phase (on either side) would turn every pose NaN for good (#5365): hold the last good morph on a bad clock, re-anchor a bad morph.
  if (!finiteWeights(clock.weights) || !Number.isFinite(clock.visualTime) || !Number.isFinite(clock.orbitPhase)) return morph;
  if (morph.lastVisualTime === null || !finiteWeights(morph.weights) || !Number.isFinite(morph.ringPhase)) {
    const weights: StateWeights = [clock.weights[0], clock.weights[1], clock.weights[2], clock.weights[3]];
    return {
      weights,
      lastVisualTime: clock.visualTime,
      ringPhase: steadyRingPhase(clock, weights),
      lastOrbitPhase: clock.orbitPhase,
    };
  }
  const dt = Math.max(0, clock.visualTime - morph.lastVisualTime);
  if (dt <= 0) return morph;
  const dOrbit = Math.max(0, clock.orbitPhase - (morph.lastOrbitPhase ?? clock.orbitPhase));

  const w0 = approach(morph.weights[0], clock.weights[0], dt, MORPH_TAU_S);
  const w1 = approach(morph.weights[1], clock.weights[1], dt, MORPH_TAU_S);
  const w2 = approach(morph.weights[2], clock.weights[2], dt, MORPH_TAU_S);
  const w3 = approach(morph.weights[3], clock.weights[3], dt, MORPH_TAU_S);
  const sum = w0 + w1 + w2 + w3 || 1;
  const weights: StateWeights = [w0 / sum, w1 / sum, w2 / sum, w3 / sum];
  return {
    weights,
    lastVisualTime: clock.visualTime,
    ringPhase: morph.ringPhase + dOrbit * (weights[1] + weights[3]),
    lastOrbitPhase: clock.orbitPhase,
  };
}

function finiteWeights(w: StateWeights): boolean {
  return Number.isFinite(w[0]) && Number.isFinite(w[1]) && Number.isFinite(w[2]) && Number.isFinite(w[3]);
}

export {
  MAX_BACKING_PIXELS_V2,
  MAX_BACKING_PX_V2,
  MAX_INNER_SPRITE_PX,
  MAX_PLANE_PUSH_NDC,
  MAX_WIDE_REACH,
  MIN_CLOUD_SCALE,
  backingSizeV2 as backingSizeV3,
  layoutForV2 as layoutForV3,
  type IndicatorV2Layout as IndicatorV3Layout,
  type IndicatorV2Tier as IndicatorV3Tier,
};
