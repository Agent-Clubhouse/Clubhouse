/**
 * The call indicator's contract (#5173): what it is given, and the pure
 * functions that turn that into motion. No DOM, no clock of its own: the
 * component feeds frame timestamps in, so every rule here is testable.
 *
 * - States: idle and think are quiet; listen and speak are distinct. Each is
 *   told apart by motion and shape, never by colour alone (see STATE_MOTION).
 * - Phase is integrated per frame (phase += rate * dt), and the rate eases
 *   toward the new state's rate, so a state change never jumps (B1).
 * - The elapsed clock is the sum of real frame deltas, clamped, under Reduce
 *   Motion too (B2).
 * - Layout fits the smaller side of any viewport (B3).
 * - Muted: no mic-driven listening activity.
 */

export const INDICATOR_STATES = ['idle', 'think', 'listen', 'speak'] as const;
export type IndicatorState = (typeof INDICATOR_STATES)[number];

/** What the call screen gives the indicator. */
export interface IndicatorProps {
  state: IndicatorState;
  /** The person's microphone is muted: listening shows no mic-driven activity. */
  muted: boolean;
  /** The current audio level, 0..1: the mic while listening, the voice while speaking. */
  level: number;
  /** The person asked for less motion (prefers-reduced-motion, or the app's own setting). */
  reducedMotion: boolean;
  /** The locally cached profile picture as a data: or blob: URL, or null. Never fetched from the network. */
  picture: string | null;
  /** The agent's colour, as an AGENT_COLORS id or a #rrggbb hex. Used when there is no picture. */
  fallbackColor: string;
}

/**
 * How each state moves, so they can be told apart without colour.
 * - idle/think: the ring breathes slowly; think also turns slowly. No ripples.
 * - listen: ripples travel inward, toward the picture; the ring follows the mic level.
 * - speak: ripples travel outward; the identity waveform swells with the voice's level.
 */
export interface StateMotion {
  /** Phase speed, radians per second. */
  rate: number;
  /** Ripple direction: -1 inward, +1 outward, 0 none. */
  ripple: -1 | 0 | 1;
  /** Ring rotation, radians per second (applied to the integrated rotation, never to time). */
  spin: number;
  /** How far the waveform reaches out from the ring at full level, as a fraction of the ring radius. */
  waveReach: number;
  /** The waveform's floor when the level is 0, so the identity shape always shows. */
  waveFloor: number;
  /** Dust drift speed multiplier. */
  dust: number;
}

export const STATE_MOTION: Readonly<Record<IndicatorState, StateMotion>> = Object.freeze({
  idle: Object.freeze({ rate: 0.6, ripple: 0, spin: 0, waveReach: 0.04, waveFloor: 0.025, dust: 0.35 }),
  think: Object.freeze({ rate: 0.9, ripple: 0, spin: 0.25, waveReach: 0.05, waveFloor: 0.03, dust: 0.5 }),
  listen: Object.freeze({ rate: 1.6, ripple: -1, spin: 0, waveReach: 0.12, waveFloor: 0.02, dust: 0.7 }),
  speak: Object.freeze({ rate: 2.4, ripple: 1, spin: 0, waveReach: 0.22, waveFloor: 0.05, dust: 1 }),
});

/** Under Reduce Motion: no drift, no spin, no ripples travelling; the shape alone says the state. */
export const REDUCED_MOTION_SCALE = 0;

/** The longest frame delta counted, so a hidden tab or a debugger pause doesn't leap ahead. */
export const MAX_FRAME_DT_S = 0.1;
/** How quickly a rate eases to a new state's rate: the time constant, in seconds. */
export const RATE_EASE_S = 0.35;

export function isIndicatorState(value: unknown): value is IndicatorState {
  return (INDICATOR_STATES as readonly unknown[]).includes(value);
}

/** The level that drives motion: 0..1, 0 for anything unusable, and 0 while listening muted. */
export function effectiveLevel(state: IndicatorState, muted: boolean, level: number): number {
  if (state === 'listen' && muted) return 0;
  if (state === 'idle' || state === 'think') return 0;
  if (!Number.isFinite(level)) return 0;
  return Math.min(1, Math.max(0, level));
}

/** The frame clock: real elapsed seconds, and the integrated phases. */
export interface IndicatorClock {
  /** The last frame's timestamp (ms), or null before the first. */
  lastMs: number | null;
  /** Seconds of real time since the first frame, each delta clamped to MAX_FRAME_DT_S. */
  elapsed: number;
  /** The rate in use now, easing toward the state's. */
  rate: number;
  spin: number;
  /** Integrated phase, radians. Only ever advanced by rate * dt. */
  phase: number;
  /** Integrated rotation, radians. */
  rotation: number;
  /** The level in use now, eased so the waveform doesn't flicker. */
  level: number;
}

export function createClock(state: IndicatorState = 'idle'): IndicatorClock {
  const m = STATE_MOTION[state];
  return { lastMs: null, elapsed: 0, rate: m.rate, spin: m.spin, phase: 0, rotation: 0, level: 0 };
}

/** Ease `from` toward `to` over dt with time constant tau (frame-rate independent). */
export function ease(from: number, to: number, dt: number, tau: number): number {
  if (tau <= 0 || dt <= 0) return dt > 0 ? to : from;
  return to + (from - to) * Math.exp(-dt / tau);
}

/**
 * Advance the clock to a frame at `nowMs`. The elapsed clock always counts
 * real time (B2): Reduce Motion stops the phase, not the clock. Phase and
 * rotation are integrated from the eased rate, so changing state bends the
 * speed and never jumps the phase (B1). Returns a new clock.
 */
export function stepClock(clock: IndicatorClock, nowMs: number, props: Pick<IndicatorProps, 'state' | 'muted' | 'level' | 'reducedMotion'>): IndicatorClock {
  const raw = clock.lastMs === null ? 0 : (nowMs - clock.lastMs) / 1000;
  const dt = Number.isFinite(raw) ? Math.min(MAX_FRAME_DT_S, Math.max(0, raw)) : 0;
  const m = STATE_MOTION[props.state];
  const scale = props.reducedMotion ? REDUCED_MOTION_SCALE : 1;
  const rate = ease(clock.rate, m.rate * scale, dt, RATE_EASE_S);
  const spin = ease(clock.spin, m.spin * scale, dt, RATE_EASE_S);
  const target = effectiveLevel(props.state, props.muted, props.level);
  return {
    lastMs: nowMs,
    elapsed: clock.elapsed + dt,
    rate,
    spin,
    // Trapezoid: the average of the old and new rate over the frame.
    phase: clock.phase + ((clock.rate + rate) / 2) * dt,
    rotation: clock.rotation + ((clock.spin + spin) / 2) * dt,
    // Reduce Motion still shows the level, but settles it instead of tracking every wobble.
    level: ease(clock.level, target, dt, props.reducedMotion ? 0.4 : 0.08),
  };
}

/** Where everything goes inside a box of this size, in CSS pixels. Always inside the box (B3). */
export interface IndicatorLayout {
  /** The square drawn into, centred in the box. */
  size: number;
  cx: number;
  cy: number;
  /** The profile picture's radius. */
  pictureR: number;
  /** The identity waveform's base ring. */
  ringR: number;
  /** The furthest anything is drawn from the centre (waveform peaks, ripples, glow, dust). */
  outerR: number;
}

/** The smallest square the indicator draws into; below it, it draws nothing rather than overflow. */
export const MIN_INDICATOR_SIZE = 48;

export function layoutFor(width: number, height: number): IndicatorLayout | null {
  const w = Number.isFinite(width) ? Math.max(0, width) : 0;
  const h = Number.isFinite(height) ? Math.max(0, height) : 0;
  const size = Math.floor(Math.min(w, h));
  if (size < MIN_INDICATOR_SIZE) return null;
  const outerR = size / 2 - Math.max(2, size * 0.02);
  // The waveform's furthest reach is the speak state's at full level: ringR * (1 + waveReach + waveFloor).
  const reach = 1 + STATE_MOTION.speak.waveReach + STATE_MOTION.speak.waveFloor;
  const ringR = (outerR * 0.62) / reach;
  return { size, cx: w / 2, cy: h / 2, pictureR: ringR * 0.72, ringR, outerR };
}
