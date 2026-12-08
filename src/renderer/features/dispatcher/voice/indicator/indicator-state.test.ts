import { describe, it, expect } from 'vitest';
import {
  INDICATOR_STATES, MAX_FRAME_DT_S, MIN_INDICATOR_SIZE, STATE_MOTION, createClock, effectiveLevel, isIndicatorState, layoutFor, stepClock,
  type IndicatorClock, type IndicatorState,
} from './indicator-state';

const base = { muted: false, level: 0.5, reducedMotion: false };

/** Run frames at a fixed rate, returning every clock. */
function run(clock: IndicatorClock, fromMs: number, frames: number, fps: number, props: { state: IndicatorState; muted?: boolean; level?: number; reducedMotion?: boolean }) {
  const out: IndicatorClock[] = [];
  let c = clock;
  for (let i = 1; i <= frames; i++) {
    c = stepClock(c, fromMs + (i * 1000) / fps, { ...base, ...props });
    out.push(c);
  }
  return out;
}

describe('state mapping', () => {
  it('has the four states, and checks values', () => {
    expect(INDICATOR_STATES).toEqual(['idle', 'think', 'listen', 'speak']);
    expect(isIndicatorState('speak')).toBe(true);
    expect(isIndicatorState('talking')).toBe(false);
  });

  it('keeps idle and think quiet, and listen and speak distinct from them and each other', () => {
    expect(STATE_MOTION.idle.ripple).toBe(0);
    expect(STATE_MOTION.think.ripple).toBe(0);
    expect(STATE_MOTION.listen.ripple).toBe(-1);
    expect(STATE_MOTION.speak.ripple).toBe(1);
    expect(STATE_MOTION.idle.rate).toBeLessThan(STATE_MOTION.listen.rate);
    expect(STATE_MOTION.listen.rate).toBeLessThan(STATE_MOTION.speak.rate);
    // Think differs from idle by motion, not colour: it turns.
    expect(STATE_MOTION.idle.spin).toBe(0);
    expect(STATE_MOTION.think.spin).toBeGreaterThan(0);
  });

  it('drives motion from the level only while listening unmuted or speaking', () => {
    expect(effectiveLevel('listen', false, 0.7)).toBe(0.7);
    expect(effectiveLevel('listen', true, 0.7)).toBe(0);
    expect(effectiveLevel('speak', true, 0.7)).toBe(0.7);
    expect(effectiveLevel('idle', false, 0.7)).toBe(0);
    expect(effectiveLevel('think', false, 0.7)).toBe(0);
    expect(effectiveLevel('speak', false, 3)).toBe(1);
    expect(effectiveLevel('speak', false, -1)).toBe(0);
    expect(effectiveLevel('speak', false, Number.NaN)).toBe(0);
  });
});

describe('phase continuity (B1)', () => {
  it('never jumps when the state changes: the per-frame phase step stays bounded by the faster rate', () => {
    const before = run(createClock('idle'), 0, 120, 60, { state: 'idle' });
    const after = run(before.at(-1)!, 2000, 120, 60, { state: 'speak' });
    const all = [...before, ...after];
    const maxStep = (Math.max(STATE_MOTION.idle.rate, STATE_MOTION.speak.rate) / 60) * 1.0001;
    for (let i = 1; i < all.length; i++) {
      const step = all[i].phase - all[i - 1].phase;
      expect(step).toBeGreaterThanOrEqual(0);
      expect(step).toBeLessThanOrEqual(maxStep);
    }
  });

  it('is integrated, not rate × global time: a late state change leaves the phase where it was', () => {
    // After a long time in idle, rate × time would put speak's phase far ahead of idle's.
    const long = run(createClock('idle'), 0, 600, 60, { state: 'idle' });
    const last = long.at(-1)!;
    const next = stepClock(last, last.lastMs! + 1000 / 60, { ...base, state: 'speak' });
    expect(next.phase - last.phase).toBeLessThan(STATE_MOTION.speak.rate / 60);
    expect(last.phase).toBeCloseTo(STATE_MOTION.idle.rate * 10, 1);
  });

  it('eases the rate toward the new state rather than switching it', () => {
    const c = run(createClock('idle'), 0, 1, 60, { state: 'idle' })[0];
    const next = stepClock(c, c.lastMs! + 16, { ...base, state: 'speak' });
    expect(next.rate).toBeGreaterThan(STATE_MOTION.idle.rate);
    expect(next.rate).toBeLessThan(STATE_MOTION.speak.rate);
    const settled = run(next, next.lastMs!, 180, 60, { state: 'speak' }).at(-1)!;
    expect(settled.rate).toBeCloseTo(STATE_MOTION.speak.rate, 3);
  });
});

describe('the elapsed clock (B2)', () => {
  it.each([false, true])('counts real time at 60 fps, with reducedMotion %s', (reducedMotion) => {
    const frames = run(createClock('listen'), 1000, 300, 60, { state: 'listen', reducedMotion });
    // The first frame only sets the start; the other 299 are 1/60 s apart.
    expect(frames.at(-1)!.elapsed).toBeCloseTo(299 / 60, 6);
  });

  it('counts real time when frames are irregular, as long as none is a long pause', () => {
    let c = createClock('speak');
    const times = [0, 16, 40, 41, 90, 150, 166];
    for (const t of times) c = stepClock(c, t, { ...base, state: 'speak', reducedMotion: true });
    expect(c.elapsed).toBeCloseTo(0.166, 6);
  });

  it('counts at most a short step for a long pause (a hidden tab), and never runs backwards', () => {
    let c = stepClock(createClock('idle'), 0, { ...base, state: 'idle' });
    c = stepClock(c, 60_000, { ...base, state: 'idle' });
    expect(c.elapsed).toBe(MAX_FRAME_DT_S);
    const back = stepClock(c, 10_000, { ...base, state: 'idle' });
    expect(back.elapsed).toBe(c.elapsed);
  });

  it('under Reduce Motion, the phase and rotation settle still while the clock keeps counting', () => {
    const frames = run(createClock('think'), 0, 600, 60, { state: 'think', reducedMotion: true });
    const a = frames[480]; const b = frames[599];
    expect(b.elapsed - a.elapsed).toBeCloseTo(119 / 60, 6);
    expect(b.phase - a.phase).toBeLessThan(1e-3);
    expect(b.rotation - a.rotation).toBeLessThan(1e-3);
  });
});

describe('layout (B3)', () => {
  it.each([
    [320, 320], [1200, 300], [200, 900], [48, 48], [57, 83], [375, 120],
  ])('keeps everything inside a %i × %i box', (w, h) => {
    const L = layoutFor(w, h)!;
    expect(L).not.toBeNull();
    expect(L.size).toBeLessThanOrEqual(Math.min(w, h));
    const reach = L.ringR * (1 + STATE_MOTION.speak.waveReach + STATE_MOTION.speak.waveFloor);
    expect(reach).toBeLessThanOrEqual(L.outerR);
    expect(L.cx - L.outerR).toBeGreaterThanOrEqual(0);
    expect(L.cy - L.outerR).toBeGreaterThanOrEqual(0);
    expect(L.cx + L.outerR).toBeLessThanOrEqual(w);
    expect(L.cy + L.outerR).toBeLessThanOrEqual(h);
    expect(L.pictureR).toBeLessThan(L.ringR);
  });

  it('draws nothing in a box too small or not measured yet, rather than overflowing', () => {
    expect(layoutFor(MIN_INDICATOR_SIZE - 1, 500)).toBeNull();
    expect(layoutFor(0, 0)).toBeNull();
    expect(layoutFor(Number.NaN, 300)).toBeNull();
  });
});
