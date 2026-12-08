/**
 * The indicator's frame loop (#5173 review LOW-1, LOW-4), apart from React
 * and the canvas so it can be tested with a hand-cranked frame clock.
 *
 * It ticks only while there is something to see: the document is visible,
 * the indicator is on screen, and its box is big enough to draw (a scene).
 * Any of those going away stops the frames and suspends the clock, so the
 * first frame back re-anchors with no catch-up; a resize that brings a scene
 * back starts it again.
 */
import { createClock, stepClock, suspendClock, waveAmplitude, type IndicatorClock, type IndicatorProps } from './indicator-state';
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
  const first = host.props();
  let clock: IndicatorClock = createClock(first.state, first.reducedMotion);
  let scene: S | null = null;
  let bars: Bars = emptyBars(9);
  let frame = 0;
  let running = false;
  let hidden = false;
  let onscreen = true;
  let disposed = false;

  const tick = (now: number) => {
    const p = host.props();
    const next = stepClock(clock, now, p);
    // A frame Reduce Motion skips: nothing moves and nothing is drawn.
    if (next !== clock && scene) {
      const realDt = next.realClock - clock.realClock;
      clock = next;
      bars = stepBars(bars, barTargets(p.state, waveAmplitude(clock, p), scene.profile, clock), realDt, p.state === 'listen' && p.muted);
      host.draw(scene, clock, bars, p);
    }
    frame = host.requestFrame(tick);
  };
  const start = () => { if (!running) { running = true; frame = host.requestFrame(tick); } };
  const stop = () => { if (running) { running = false; host.cancelFrame(frame); clock = suspendClock(clock); } };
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
