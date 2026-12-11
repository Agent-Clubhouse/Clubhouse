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

describe('one bad frame never stops the loop (#5365)', () => {
  function crank(opts: { draw?: () => void; props?: () => IndicatorProps; onFrameError?: (e: unknown) => void }) {
    const pending = new Map<number, (now: number) => void>();
    let next = 1;
    let now = 0;
    const scene: LoopScene = { layout: { bars: 9 }, profile: Array(9).fill(1) };
    const loop = createIndicatorLoop({
      requestFrame: (cb) => { const id = next++; pending.set(id, cb); return id; },
      cancelFrame: (id) => { pending.delete(id); },
      measure: () => scene,
      draw: opts.draw ?? (() => {}),
      props: opts.props ?? (() => props),
      onFrameError: opts.onFrameError,
    });
    const frame = (ms = 1000 / 60) => {
      now += ms;
      const cbs = [...pending.values()];
      pending.clear();
      for (const cb of cbs) cb(now);
    };
    return { loop, frame, pending };
  }

  it('keeps requesting frames after a draw throws, and reports only the first failure', () => {
    let calls = 0;
    const onFrameError = vi.fn();
    const h = crank({
      draw: () => { calls++; if (calls === 3 || calls === 5) throw new Error('bad frame'); },
      onFrameError,
    });
    h.loop.resize();
    for (let i = 0; i < 10; i++) h.frame();
    expect(calls).toBe(10);
    expect(h.pending.size).toBe(1);
    expect(h.loop.running).toBe(true);
    expect(onFrameError).toHaveBeenCalledTimes(1);
    expect(onFrameError.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('keeps going when props() itself throws, and when the error reporter throws', () => {
    let n = 0;
    const h = crank({
      props: () => { n++; if (n === 4) throw new Error('props'); return props; },
      onFrameError: () => { throw new Error('reporter'); },
    });
    h.loop.resize();
    const before = h.loop.clock.realClock;
    for (let i = 0; i < 20; i++) h.frame();
    expect(h.pending.size).toBe(1);
    expect(h.loop.clock.realClock).toBeGreaterThan(before);
  });

  it('a throwing loop still stops on hide and restarts on show (running is never stuck)', () => {
    const h = crank({ draw: () => { throw new Error('always'); } });
    h.loop.resize();
    h.frame(); h.frame();
    h.loop.setHidden(true);
    expect(h.loop.running).toBe(false);
    expect(h.pending.size).toBe(0);
    h.loop.setHidden(false);
    expect(h.loop.running).toBe(true);
    expect(h.pending.size).toBe(1);
  });

  it('does not request a stray frame when disposed from inside a frame', () => {
    let dispose = () => {};
    const h = crank({ draw: () => dispose() });
    dispose = () => h.loop.dispose();
    h.loop.resize();
    h.frame(); h.frame();
    expect(h.pending.size).toBe(0);
  });

  it('keeps exactly one frame pending when the error callback hides and shows the loop, and draws nothing after dispose', () => {
    let hideShow = () => {};
    const draw = vi.fn(() => { throw new Error('bad frame'); });
    const h = crank({ draw, onFrameError: () => hideShow() });
    hideShow = () => { h.loop.setHidden(true); h.loop.setHidden(false); };
    h.loop.resize();
    h.frame();
    expect(h.pending.size).toBe(1);
    h.frame(); h.frame();
    expect(h.pending.size).toBe(1);
    h.loop.dispose();
    expect(h.pending.size).toBe(0);
    const drawn = draw.mock.calls.length;
    h.frame(); h.frame();
    expect(draw).toHaveBeenCalledTimes(drawn);
  });

  it('a frame that was already handed out does nothing once the loop stopped', () => {
    const draw = vi.fn();
    const pending: Array<(now: number) => void> = [];
    const loop = createIndicatorLoop({
      // A host whose cancel can't reach a callback already in flight.
      requestFrame: (cb) => { pending.push(cb); return pending.length; },
      cancelFrame: () => {},
      measure: () => ({ layout: { bars: 9 }, profile: Array(9).fill(1) }),
      draw,
      props: () => props,
    });
    loop.resize();
    loop.dispose();
    for (const cb of pending.splice(0)) cb(16);
    expect(draw).not.toHaveBeenCalled();
    expect(pending).toHaveLength(0);
  });

  it('reads an unknown state as idle, so the phases keep advancing for minutes', () => {
    const odd = { ...props, state: 'responding' as unknown as IndicatorProps['state'] };
    const h = crank({ props: () => odd });
    h.loop.resize();
    h.frame();
    let last = h.loop.clock.orbitPhase;
    // Three minutes at 60 fps: long enough for an all-zero weight vector to have underflowed before the fix.
    for (let s = 0; s < 180; s++) {
      for (let f = 0; f < 60; f++) h.frame();
      expect(h.loop.clock.orbitPhase).toBeGreaterThan(last);
      expect(h.loop.clock.weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
      last = h.loop.clock.orbitPhase;
    }
    expect(h.loop.clock.weights[0]).toBeCloseTo(1, 9);
  });
});
