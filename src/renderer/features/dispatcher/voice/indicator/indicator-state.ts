/**
 * The call indicator's state and timebase (#5173), per the shared visual
 * contract docs/contracts/voice-indicator-cosmic-v1.md (cosmic-v1-1208),
 * §1–§3 and §5. Pure: no DOM and no clock of its own. The component feeds
 * frame timestamps in, so every rule here is testable.
 *
 * - §2.2 Real and visual clocks are separate. realClock counts 1.00× elapsed
 *   time during active, regular cadence (normal, or ≤12 fps under Reduce
 *   Motion), pauses while suspended (hidden, offscreen), and clamps stalls
 *   to 0.14 s. Throttled frames return before the timestamp moves, so they
 *   lose no time (B2).
 * - §3 Every variable-speed phase integrates visualDt × rate per step, never
 *   time × rate (B1).
 * - §5 Everything fits inside r = 0.88 of the half-width (B3).
 */

export const COSMIC_CONTRACT_VERSION = 'cosmic-v1-1208';

export const INDICATOR_STATES = ['idle', 'think', 'listen', 'speak', 'connecting'] as const;
export type IndicatorState = (typeof INDICATOR_STATES)[number];

/** Contract §1 picture: a caller-supplied stable key and the local image (a data: or blob: URL). */
export interface IndicatorPicture { cacheKey: string; source: string }

/** The picture's URL and its palette cache key, whichever form it came in. Null if there is none. */
export function resolvePicture(picture: IndicatorProps['picture'], hash: (url: string) => string | null): { url: string; key: string } | null {
  if (!picture) return null;
  if (typeof picture === 'string') { const key = hash(picture); return key ? { url: picture, key } : null; }
  // A caller key is kept apart from hashed ones, so the two can never collide.
  return picture.source && picture.cacheKey ? { url: picture.source, key: `k:${picture.cacheKey}` } : null;
}

/** What the call screen gives the indicator (contract §1). */
export interface IndicatorProps {
  state: IndicatorState;
  /** The person's mic is muted: listening shows a flat baseline. Speaking is unaffected. */
  muted: boolean;
  /** The active audio level, 0..1: the mic while listening, the voice while speaking. */
  level: number;
  /** A separate mic level; overrides `level` while listening. */
  inputLevel?: number;
  /** A separate voice level; overrides `level` while speaking. */
  outputLevel?: number;
  /** Something waits on the person: a calm amber beacon. Visual only. */
  approvalPending?: boolean;
  reducedMotion: boolean;
  highContrast?: boolean;
  /**
   * The locally cached profile picture, as a data: or blob: URL, or null.
   * Never fetched from the network. The contract's `{ cacheKey, source }`
   * form lets a caller give a stable key (a file hash or mtime+size), so the
   * picture isn't hashed to key the palette cache.
   */
  picture: string | IndicatorPicture | null;
  /** One or two letters shown when there is no picture. */
  initials?: string;
  /** The agent's colour: an AGENT_COLORS id or a #rrggbb hex. */
  fallbackColor: string;
}

export function isIndicatorState(value: unknown): value is IndicatorState {
  return (INDICATOR_STATES as readonly unknown[]).includes(value);
}

const clamp01 = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** §2.1 The active raw level: listen uses the mic (0 when muted), speak the voice, idle and think nothing. */
export function rawLevel(p: Pick<IndicatorProps, 'state' | 'muted' | 'level' | 'inputLevel' | 'outputLevel'>): number {
  if (p.state === 'listen') return p.muted ? 0 : clamp01(p.inputLevel ?? p.level);
  if (p.state === 'speak') return clamp01(p.outputLevel ?? p.level);
  return 0;
}

// §2.2 timebase
export const REAL_DT_MAX_S = 0.14;
export const REDUCED_MIN_INTERVAL_S = 1 / 12;
export const REDUCED_MOTION_AMP = 0.22;
// §2.3 smoothing
export const ENV_FAST = { attack: 0.042, release: 0.165 } as const;
export const ENV_SLOW = { attack: 0.175, release: 0.62 } as const;
export const STATE_WEIGHT_TAU = 0.16;
export const MODIFIER_TAU = 0.18;
// §2.4 silence hold
export const SILENCE_RAW = 0.04;
export const SILENCE_HOLD_S = 0.45;
/** §3 The waveform never falls below this while alive (any state but muted listening). */
export const ALIVE_FLOOR = 0.15;
const TAU = Math.PI * 2;

/** [idle, listen, think, speak], as the contract orders them. */
export type StateWeights = [number, number, number, number];
const WEIGHT_INDEX: Record<IndicatorState, number> = { idle: 0, listen: 1, think: 2, speak: 3, connecting: 0 };

export function oneHot(state: IndicatorState): StateWeights {
  const w: StateWeights = [0, 0, 0, 0];
  // An unknown state reads as idle (inherited keys like 'constructor' included): an all-zero target would decay every phase rate to 0 and stop the motion (#5365).
  w[isIndicatorState(state) ? WEIGHT_INDEX[state] : 0] = 1;
  return w;
}

export interface IndicatorClock {
  /** The last frame that counted (ms), or null before the first or after a suspension. */
  lastMs: number | null;
  /** 1.00× elapsed time during active cadence. */
  realClock: number;
  visualTime: number;
  envFast: number;
  envSlow: number;
  weights: StateWeights;
  /** 0..1 toward muted listening: dims the corona. Speaking never counts as muted. */
  mutedWeight: number;
  approvalWeight: number;
  connectingWeight: number;
  connectingTime: number;
  connectingFade: number;
  /** 1 normal, 0.22 under Reduce Motion, smoothed: scales the curl push. */
  motionAmp: number;
  silenceSeconds: number;
  inSilenceHold: boolean;
  yawPhase: number;
  orbitPhase: number;
  fluidPhase: number;
  thinkPhase: number;
  pulsePhase: number;
}

export function createClock(state: IndicatorState = 'idle', reducedMotion = false): IndicatorClock {
  return {
    lastMs: null, realClock: 0, visualTime: 0, envFast: 0, envSlow: 0, weights: oneHot(state),
    mutedWeight: 0, approvalWeight: 0, connectingWeight: state === 'connecting' ? 1 : 0, connectingTime: 0, connectingFade: 0, motionAmp: reducedMotion ? REDUCED_MOTION_AMP : 1,
    silenceSeconds: 0, inSilenceHold: false,
    yawPhase: 0, orbitPhase: 0, fluidPhase: 0, thinkPhase: 0, pulsePhase: 0,
  };
}

/** §2.3 alpha = 1 − exp(−dt/τ). */
export function approach(from: number, to: number, dt: number, tau: number): number {
  if (dt <= 0) return from;
  return from + (to - from) * (1 - Math.exp(-dt / tau));
}

function envelope(env: number, raw: number, dt: number, t: { attack: number; release: number }): number {
  return approach(env, raw, dt, raw > env ? t.attack : t.release);
}

/** §3 The phase rates for these weights and envelopes. */
export function phaseRates(w: StateWeights, envFast: number, envSlow: number) {
  const [wI, wL, wT, wS] = w;
  return {
    yaw: 0.05 + wT * 0.14 + wS * 0.05,
    orbit: wI * 0.35 + wL * (0.72 + envSlow * 0.35) + wT * 1.15 + wS * (0.95 + envSlow * 0.65),
    fluid: wI * 0.3 + wL * (0.55 + envFast * 0.5) + wT * 0.75 + wS * (0.85 + envFast * 0.9),
  };
}

/** §2.2 The page was hidden or the indicator went offscreen: stop counting. The next frame re-anchors with no catch-up. */
export function suspendClock(clock: IndicatorClock): IndicatorClock {
  return { ...clock, lastMs: null };
}

/**
 * Advance to a frame at `nowMs`. Returns the same clock (unchanged) for a
 * frame Reduce Motion skips, so the caller can skip drawing it too.
 */
export function stepClock(clock: IndicatorClock, nowMs: number, p: Pick<IndicatorProps, 'state' | 'muted' | 'level' | 'inputLevel' | 'outputLevel' | 'reducedMotion' | 'approvalPending'>): IndicatorClock {
  if (clock.lastMs === null || !Number.isFinite(nowMs)) return { ...clock, lastMs: Number.isFinite(nowMs) ? nowMs : null };
  const elapsed = (nowMs - clock.lastMs) / 1000;
  // Throttled: return before the timestamp moves, so the skipped time counts on the next drawn frame.
  // A 1 ms tolerance keeps a display running at exactly 12 fps from losing frames to rounding.
  if (p.reducedMotion && elapsed < REDUCED_MIN_INTERVAL_S - 0.001) return clock;
  const realDt = Math.min(REAL_DT_MAX_S, Math.max(0, elapsed));
  const visualDt = realDt * (p.reducedMotion ? REDUCED_MOTION_AMP : 1);

  const raw = rawLevel(p);
  const envFast = envelope(clock.envFast, raw, realDt, ENV_FAST);
  const envSlow = envelope(clock.envSlow, raw, realDt, ENV_SLOW);
  const target = oneHot(p.state);
  const eased = clock.weights.map((w, i) => approach(w, target[i], realDt, STATE_WEIGHT_TAU));
  const sum = eased.reduce((a, b) => a + b, 0) || 1;
  const weights = eased.map((w) => w / sum) as StateWeights;
  const mutedWeight = approach(clock.mutedWeight, p.state === 'listen' && p.muted ? 1 : 0, realDt, MODIFIER_TAU);
  const approvalWeight = approach(clock.approvalWeight, p.approvalPending ? 1 : 0, realDt, MODIFIER_TAU);
  const motionAmp = approach(clock.motionAmp, p.reducedMotion ? REDUCED_MOTION_AMP : 1, realDt, MODIFIER_TAU);

  // Muting silences only the person's side; the Dispatcher speaking is unaffected.
  const live = p.state === 'speak' || (p.state === 'listen' && !p.muted);
  const silenceSeconds = live && raw < SILENCE_RAW ? clock.silenceSeconds + realDt : 0;
  const rates = phaseRates(weights, envFast, envSlow);
  return {
    lastMs: nowMs,
    realClock: clock.realClock + realDt,
    visualTime: clock.visualTime + visualDt,
    envFast, envSlow, weights, mutedWeight, approvalWeight, motionAmp,
    connectingWeight: approach(clock.connectingWeight, p.state === 'connecting' ? 1 : 0, realDt, 1.2),
    connectingTime: clock.connectingTime + (p.state === 'connecting' ? visualDt : 0),
    connectingFade: approach(clock.connectingFade, 1, realDt, 2.4),
    silenceSeconds,
    inSilenceHold: silenceSeconds >= SILENCE_HOLD_S,
    yawPhase: (clock.yawPhase + visualDt * rates.yaw) % TAU,
    orbitPhase: clock.orbitPhase + visualDt * rates.orbit,
    fluidPhase: clock.fluidPhase + visualDt * rates.fluid,
    thinkPhase: (clock.thinkPhase + visualDt * 1.25) % TAU,
    pulsePhase: (clock.pulsePhase + visualDt * 0.65 * TAU) % TAU,
  };
}

/**
 * The waveform's amplitude, 0..1. Muted listening is flat (0), overriding
 * the alive floor. Otherwise never below ALIVE_FLOOR, breathing a little in
 * the quiet states (0.15–0.20) and following the fast envelope when there is
 * sound.
 */
export function waveAmplitude(clock: IndicatorClock, p: Pick<IndicatorProps, 'state' | 'muted'>): number {
  if (p.state === 'listen' && p.muted) return 0;
  const carrier = ALIVE_FLOOR + 0.05 * (0.5 + 0.5 * Math.sin(clock.thinkPhase));
  const [, wL, , wS] = clock.weights;
  return Math.min(1, Math.max(carrier, (wL + wS) * clock.envFast));
}

/** How bright the outer dust is: dimmed ~45% while listening muted. Speaking is never dimmed by the mic mute. */
export function coronaAlpha(clock: IndicatorClock): number {
  return 1 - 0.45 * clock.mutedWeight;
}

/** §1 Radial scale of the cloud per state: listen draws in, speak expands with the voice. */
export function cloudScale(clock: IndicatorClock): number {
  const [wI, wL, wT, wS] = clock.weights;
  return wI * 1 + wL * 0.94 + wT * 1 + wS * (1.03 + 0.06 * clock.envSlow + 0.04 * clock.envFast);
}

/** §5 The containment radius, in NDC: nothing has alpha beyond it. */
export const CONTAINMENT_NDC = 0.88;
/** The largest cloudScale can reach (speak, both envelopes at 1). */
export const MAX_CLOUD_SCALE = 1.03 + 0.06 + 0.04;

/** Where everything goes, in CSS pixels. */
export interface IndicatorLayout {
  /** The square drawn into, centred in the box. */
  size: number;
  cx: number;
  cy: number;
  /** Half the square: NDC 1. */
  half: number;
  /** CONTAINMENT_NDC × half: alpha is 0 from here out. */
  outerR: number;
  /** The dark sanctuary around the picture and waveform; the dust starts outside it. */
  sanctuaryR: number;
  /** The picture, a little above centre so the waveform sits below it. */
  pictureR: number;
  pictureCy: number;
  /** The waveform row: its centre line, its width, and the tallest a bar reaches either side of it. */
  waveCy: number;
  waveWidth: number;
  waveHalfMax: number;
  /** 9 bars, or 7 at 140 px and under. */
  bars: number;
  /** The subtle harmonic trace shows at 220 px and up. */
  harmonicTrace: boolean;
  tier: 'S' | 'M' | 'L';
}

/** Below this the indicator draws nothing rather than overflow. */
export const MIN_INDICATOR_SIZE = 48;

export function layoutFor(width: number, height: number): IndicatorLayout | null {
  const w = Number.isFinite(width) ? Math.max(0, width) : 0;
  const h = Number.isFinite(height) ? Math.max(0, height) : 0;
  const size = Math.floor(Math.min(w, h));
  if (size < MIN_INDICATOR_SIZE) return null;
  const half = size / 2;
  const outerR = CONTAINMENT_NDC * half;
  const sanctuaryR = 0.42 * half;
  const pictureR = 0.2 * half;
  return {
    size, cx: w / 2, cy: h / 2, half, outerR, sanctuaryR,
    pictureR, pictureCy: h / 2 - 0.1 * half,
    waveCy: h / 2 + 0.22 * half,
    waveWidth: 0.5 * half,
    waveHalfMax: 0.085 * half,
    bars: size <= 140 ? 7 : 9,
    harmonicTrace: size >= 220,
    tier: size <= 140 ? 'S' : size <= 390 ? 'M' : 'L',
  };
}
