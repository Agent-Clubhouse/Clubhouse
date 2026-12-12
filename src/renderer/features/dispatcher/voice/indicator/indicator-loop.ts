/**
 * The indicator's frame loop (#5173 review LOW-1, LOW-4), apart from React
 * and the canvas so it can be tested with a hand-cranked frame clock.
 *
 * It ticks only while there is something to see: the document is visible,
 * the indicator is on screen, and its box is big enough to draw (a scene).
 * Any of those going away stops the frames and suspends the clock, so the
 * first frame back re-anchors with no catch-up; a resize that brings a scene
 * back starts it again.
 *
 * One bad frame can't stop it (#5365): whatever a frame throws, the next frame
 * is still requested, so the animation never dies with `running` stuck true
 * (which would also make resize / visibility changes unable to restart it).
 * The first failure per loop goes to `onFrameError`; later ones are dropped.
 */
import { createClock, isIndicatorState, stepClock, suspendClock, waveAmplitude, type IndicatorClock, type IndicatorProps } from './indicator-state';
import { barTargets, emptyBars, stepBars, type Bars } from './indicator-field';

export interface LoopScene { layout: { bars: number }; profile: number[] }

export interface LoopHost<S extends LoopScene> {
  requestFrame(cb: (now: number) => void): number;
  cancelFrame(id: number): void;
  /** Measure the box, size the backing store, and return the scene, or null when it is too small to draw. */
  measure(): S | null;
  draw(scene: S, clock: IndicatorClock, bars: Bars, p: IndicatorProps): void;
  /** The current props, with the level already resolved for this frame. */
  props(): IndicatorProps;
  /** A frame threw. Called once per loop (the first failure); the loop keeps running either way. */
  onFrameError?(error: unknown): void;
}

export interface IndicatorLoop {
  /** Re-measure (on resize or a DPR change), then start or stop. */
  resize(): void;
  setHidden(hidden: boolean): void;
  setOnscreen(onscreen: boolean): void;
  dispose(): void;
  readonly running: boolean;
  readonly clock: IndicatorClock;
}

export function createIndicatorLoop<S extends LoopScene>(host: LoopHost<S>): IndicatorLoop {
  const first = safeProps(host.props());
  let clock: IndicatorClock = createClock(first.state, first.reducedMotion);
  let scene: S | null = null;
  let bars: Bars = emptyBars(9);
  let frame = 0;
  let running = false;
  let hidden = false;
  let onscreen = true;
  let disposed = false;
  let reported = false;

  const step = (now: number) => {
    const p = safeProps(host.props());
    const next = stepClock(clock, now, p);
    // A frame Reduce Motion skips: nothing moves and nothing is drawn.
    if (next !== clock && scene) {
      const realDt = next.realClock - clock.realClock;
      clock = next;
      bars = stepBars(bars, barTargets(p.state, waveAmplitude(clock, p), scene.profile, clock), realDt, p.state === 'listen' && p.muted);
      host.draw(scene, clock, bars, p);
    }
  };
  /** The one frame that may run: a callback from an older request (cancelled or not) is ignored. Never more than one is pending. */
  let token = 0;
  let pending = false;
  const schedule = () => {
    const mine = ++token;
    pending = true;
    frame = host.requestFrame((now) => {
      if (mine !== token) return;
      pending = false;
      tick(now);
    });
  };
  const tick = (now: number) => {
    if (disposed || !running) return;
    try {
      step(now);
    } catch (error) {
      if (!reported) {
        reported = true;
        try { host.onFrameError?.(error); } catch { /* telemetry-exempt: the reporter itself failed; the loop must still go on. */ }
      }
    }
    // Always ask for the next frame, even after a throw: stopping here would freeze the indicator for good.
    // A stop and start inside this frame (say, from the error callback) has already scheduled it.
    if (running && !pending) schedule();
  };
  const start = () => { if (!running) { running = true; if (!pending) schedule(); } };
  const stop = () => {
    if (!running) return;
    running = false;
    if (pending) { pending = false; token++; host.cancelFrame(frame); }
    clock = suspendClock(clock);
  };
  const sync = () => { if (!disposed && !hidden && onscreen && scene) start(); else stop(); };

  return {
    resize() {
      if (disposed) return;
      scene = host.measure();
      if (scene && bars.heights.length !== scene.layout.bars) bars = emptyBars(scene.layout.bars);
      sync();
    },
    setHidden(h) { hidden = h; sync(); },
    setOnscreen(v) { onscreen = v; sync(); },
    dispose() { disposed = true; stop(); },
    get running() { return running; },
    get clock() { return clock; },
  };
}

/** The props with an unknown state read as idle (a state string from a newer or odd source must never stop the motion). */
function safeProps(p: IndicatorProps): IndicatorProps {
  return isIndicatorState(p.state) ? p : { ...p, state: 'idle' };
}

/** Just enough of window for watching the device pixel ratio. */
export interface DprWindow {
  devicePixelRatio: number;
  matchMedia?: (query: string) => { addEventListener?: (t: 'change', l: () => void) => void; removeEventListener?: (t: 'change', l: () => void) => void };
}

/**
 * Calls `onChange` whenever the device pixel ratio changes (the window moved
 * to another display, or zoom), via a resolution media query re-armed at
 * each new ratio. Returns the unsubscribe.
 */
export function watchDevicePixelRatio(win: DprWindow, onChange: () => void): () => void {
  if (typeof win.matchMedia !== 'function') return () => {};
  let query: ReturnType<NonNullable<DprWindow['matchMedia']>> | null = null;
  const arm = () => {
    query?.removeEventListener?.('change', fire);
    query = win.matchMedia!(`(resolution: ${win.devicePixelRatio || 1}dppx)`);
    query.addEventListener?.('change', fire);
  };
  function fire() { arm(); onChange(); }
  arm();
  return () => { query?.removeEventListener?.('change', fire); query = null; };
}
