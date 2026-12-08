import { describe, it, expect, vi } from 'vitest';
import { createIndicatorLoop, watchDevicePixelRatio, type LoopScene } from './indicator-loop';
import type { IndicatorProps } from './indicator-state';

const props: IndicatorProps = { state: 'speak', muted: false, level: 0.5, reducedMotion: false, picture: null, fallbackColor: 'indigo' };

/** A loop on a hand-cranked frame clock, with a box whose size the test sets. */
function harness() {
  const pending = new Map<number, (now: number) => void>();
  let next = 1;
  let now = 0;
  const box = { scene: { layout: { bars: 9 }, profile: Array(9).fill(1) } as LoopScene | null };
  const draw = vi.fn();
  const measure = vi.fn(() => box.scene);
  const loop = createIndicatorLoop({
    requestFrame: (cb) => { const id = next++; pending.set(id, cb); return id; },
    cancelFrame: (id) => { pending.delete(id); },
    measure,
    draw,
    props: () => props,
  });
  /** Run the frames now pending, `ms` after the last ones. */
  const frame = (ms = 1000 / 60) => {
    now += ms;
    const cbs = [...pending.values()];
    pending.clear();
    for (const cb of cbs) cb(now);
  };
  return { loop, box, draw, measure, frame, pending };
}

describe('the frame loop (review LOW-1)', () => {
  it('ticks and draws while visible, on screen and big enough', () => {
    const h = harness();
    h.loop.resize();
    expect(h.loop.running).toBe(true);
    h.frame(); h.frame(); h.frame();
    expect(h.draw).toHaveBeenCalledTimes(3);
    // The first frame only anchors the clock: two frames of time have passed.
    expect(h.loop.clock.realClock).toBeCloseTo(2 / 60, 9);
  });

  it('never ticks in a box too small to draw, and starts when a resize gives it room', () => {
    const h = harness();
    h.box.scene = null;
    h.loop.resize();
    expect(h.loop.running).toBe(false);
    expect(h.pending.size).toBe(0);
    h.box.scene = { layout: { bars: 7 }, profile: Array(7).fill(1) };
    h.loop.resize();
    expect(h.loop.running).toBe(true);
    // Shrinking to nothing stops it again.
    h.box.scene = null;
    h.loop.resize();
    expect(h.loop.running).toBe(false);
    expect(h.pending.size).toBe(0);
  });

  it('stops offscreen and suspends the clock, so coming back has no catch-up', () => {
    const h = harness();
    h.loop.resize();
    h.frame(); h.frame();
    const before = h.loop.clock.realClock;
    h.loop.setOnscreen(false);
    expect(h.loop.running).toBe(false);
    expect(h.pending.size).toBe(0);
    expect(h.loop.clock.lastMs).toBeNull();
    h.frame(60_000);
    h.loop.setOnscreen(true);
    h.frame(); // re-anchors
    h.frame();
    expect(h.loop.clock.realClock).toBeCloseTo(before + 1 / 60, 9);
  });

  it('stops while the document is hidden, and needs every condition to run', () => {
    const h = harness();
    h.loop.setHidden(true);
    h.loop.resize();
    expect(h.loop.running).toBe(false);
    h.loop.setOnscreen(false);
    h.loop.setHidden(false);
    expect(h.loop.running).toBe(false);
    h.loop.setOnscreen(true);
    expect(h.loop.running).toBe(true);
  });

  it('stays stopped once disposed, whatever arrives late', () => {
    const h = harness();
    h.loop.resize();
    h.loop.dispose();
    expect(h.pending.size).toBe(0);
    h.loop.resize();
    h.loop.setOnscreen(true);
    h.loop.setHidden(false);
    expect(h.loop.running).toBe(false);
    expect(h.measure).toHaveBeenCalledTimes(1);
  });
});

describe('watching the device pixel ratio (review LOW-4)', () => {
  function fakeWindow(dpr: number) {
    const queries: Array<{ query: string; listeners: Set<() => void> }> = [];
    const win = {
      devicePixelRatio: dpr,
      matchMedia: (query: string) => {
        const q = { query, listeners: new Set<() => void>() };
        queries.push(q);
        return { addEventListener: (_: 'change', l: () => void) => q.listeners.add(l), removeEventListener: (_: 'change', l: () => void) => { q.listeners.delete(l); } };
      },
    };
    return { win, queries };
  }

  it('re-measures when the ratio changes, and re-arms at the new ratio', () => {
    const { win, queries } = fakeWindow(1);
    const onChange = vi.fn();
    const stop = watchDevicePixelRatio(win, onChange);
    expect(queries.map((q) => q.query)).toEqual(['(resolution: 1dppx)']);
    win.devicePixelRatio = 2;
    for (const l of [...queries[0].listeners]) l();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(queries[0].listeners.size).toBe(0);
    expect(queries[1].query).toBe('(resolution: 2dppx)');
    expect(queries[1].listeners.size).toBe(1);
    stop();
    expect(queries[1].listeners.size).toBe(0);
  });

  it('does nothing where matchMedia is missing', () => {
    expect(() => watchDevicePixelRatio({ devicePixelRatio: 1 }, vi.fn())()).not.toThrow();
  });

  it('the loop re-measures on that change', () => {
    const h = harness();
    const { win, queries } = fakeWindow(1);
    h.loop.resize();
    watchDevicePixelRatio(win, () => h.loop.resize());
    win.devicePixelRatio = 2;
    for (const l of [...queries[0].listeners]) l();
    expect(h.measure).toHaveBeenCalledTimes(2);
  });
});
