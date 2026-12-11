/**
 * #5365: the Cosmic V3 orbit must keep animating for the whole call, whatever
 * the voice backend sends. These tests drive the real V3 frame path (loop →
 * morph → pose evaluation → drawFrameV3) on a hand-cranked frame clock with a
 * no-op canvas, under call streams shaped like each backend's.
 *
 * Both backends feed the indicator the same three inputs: the call status, a
 * speaking flag and a level read from the remote WebRTC track's analyser. An
 * Azure-like stream here has no speaking edges or levels at all for long
 * stretches, plus the odd values a stalled or missing meter could give.
 */
import { describe, expect, it, vi } from 'vitest';
import { createIndicatorLoop } from '../indicator/indicator-loop';
import { callIndicatorState, type CallIndicatorStatus } from '../indicator/CallIndicator';
import { createClock, oneHot, stepClock, type IndicatorClock, type IndicatorProps } from '../indicator/indicator-state';
import { drawFrameV3, sceneForV3, type SceneV3 } from './CosmicIndicatorV3';
import { createMorphState, stepMorphState, type MorphState } from './indicator-v3-state';

// Sample the real draw path without rendering every display frame: 83 ms is
// below stepClock's 140 ms clamp, so the same simulated streams still advance.
// The clock-only loop test separately checks three minutes at 60 fps, and one
// short case here runs the full path at 60 fps, where a frame is only 16.7 ms.
const FPS = 12;

/** A canvas context that accepts every call the frame path makes and draws nothing. */
function noopCtx(width: number, height: number, hooks: { arc?: () => void } = {}): CanvasRenderingContext2D {
  const grad = { addColorStop() {} };
  return {
    canvas: { width, height },
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    fillStyle: '#000',
    strokeStyle: '#000',
    setTransform() {},
    clearRect() {},
    setLineDash() {},
    beginPath() {},
    closePath() {},
    save() {},
    restore() {},
    clip() {},
    arc() { hooks.arc?.(); },
    fill() {},
    stroke() {},
    fillText() {},
    drawImage() {},
    createRadialGradient: () => grad,
  } as unknown as CanvasRenderingContext2D;
}

interface CallFrame { status: CallIndicatorStatus; speaking: boolean; level: unknown; state?: unknown }

/** The V3 component's loop, minus React and the DOM: the same host callbacks CosmicIndicatorV3 wires. */
function v3Harness(stream: (ms: number) => CallFrame, opts: { arc?: () => void; onFrameError?: (e: unknown) => void; fps?: number } = {}) {
  const frameMs = 1000 / (opts.fps ?? FPS);
  const pending = new Map<number, (now: number) => void>();
  let id = 1;
  let now = 0;
  const scene = sceneForV3(800, 320, 1)!;
  const ctx = noopCtx(800, 320, { arc: opts.arc });
  let morph: MorphState = createMorphState('connecting');
  let draws = 0;
  const loop = createIndicatorLoop<SceneV3>({
    requestFrame: (cb) => { const n = id++; pending.set(n, cb); return n; },
    cancelFrame: (n) => { pending.delete(n); },
    measure: () => scene,
    draw: (s, clock, _bars, p) => {
      draws++;
      morph = stepMorphState(morph, clock);
      drawFrameV3(ctx, s, clock, p, null, null, morph.weights, morph.ringPhase);
    },
    props: () => {
      const f = stream(now);
      const state = 'state' in f ? f.state : callIndicatorState(f.status, f.speaking);
      return {
        state: state as IndicatorProps['state'],
        muted: false,
        level: f.level as number,
        inputLevel: 0,
        reducedMotion: false,
        picture: null,
        initials: 'NV',
        fallbackColor: '#e86f51',
      };
    },
    onFrameError: opts.onFrameError,
  });
  const frame = () => {
    now += frameMs;
    const cbs = [...pending.values()];
    pending.clear();
    for (const cb of cbs) cb(now);
  };
  return { loop, scene, frame, frameMs, draws: () => draws, morph: () => morph, now: () => now };
}

/** Sum of how far every mote moved since `prev`, in CSS px. NaN counts as no movement. */
function motion(scene: SceneV3, prev: Array<{ x: number; y: number }>): number {
  let d = 0;
  for (let i = 0; i < scene.poses.length; i++) {
    const m = Math.abs(scene.poses[i].x - prev[i].x) + Math.abs(scene.poses[i].y - prev[i].y);
    if (Number.isFinite(m)) d += m;
  }
  return d;
}

const snapshot = (scene: SceneV3) => scene.poses.map((p) => ({ x: p.x, y: p.y }));

/**
 * The watchdog: over `seconds` of call, every window of `windowMs` must have drawn
 * frames, advanced the orbit phase, and visibly moved the dust with finite poses.
 */
function watchdog(h: ReturnType<typeof v3Harness>, seconds: number, windowMs = 500) {
  h.loop.resize();
  h.frame();
  const perWindow = Math.round(windowMs / h.frameMs);
  let prevPoses = snapshot(h.scene);
  let prevOrbit = h.loop.clock.orbitPhase;
  let prevDraws = h.draws();
  for (let w = 0; w < (seconds * 1000) / windowMs; w++) {
    for (let f = 0; f < perWindow; f++) h.frame();
    const at = `window ending ${h.now().toFixed(0)} ms`;
    expect(h.loop.running, at).toBe(true);
    expect(h.draws() - prevDraws, at).toBe(perWindow);
    expect(h.loop.clock.orbitPhase, at).toBeGreaterThan(prevOrbit);
    expect(Number.isFinite(h.morph().ringPhase), at).toBe(true);
    expect(h.morph().weights.every(Number.isFinite), at).toBe(true);
    expect(h.scene.poses.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)), at).toBe(true);
    expect(motion(h.scene, prevPoses), at).toBeGreaterThan(1);
    prevPoses = snapshot(h.scene);
    prevOrbit = h.loop.clock.orbitPhase;
    prevDraws = h.draws();
  }
}

describe('Cosmic V3 keeps animating on any backend stream (#5365)', () => {
  it('an Azure-like stream with no levels or speaking edges keeps the loop running across connecting, idle orbit and listen', () => {
    // Connecting 2 s, then a live call that never reports a level or speaking (no analyser data), then ended.
    const h = v3Harness((ms) => {
      if (ms < 2000) return { status: 'connecting', speaking: false, level: undefined };
      if (ms < 28000) return { status: 'active', speaking: false, level: undefined };
      return { status: 'ended', speaking: false, level: undefined };
    });
    watchdog(h, 30);
  });

  it('at 60 fps every 16.7 ms frame draws and advances the clock', () => {
    const h = v3Harness((ms) => ({ status: 'active', speaking: Math.floor(ms / 500) % 2 === 1, level: 0.3 }), { fps: 60 });
    watchdog(h, 2);
    expect(h.loop.clock.realClock).toBeCloseTo(2, 6);
  });

  it('missing, NaN, infinite, negative and zero levels never stop it, through speak and listen', () => {
    const odd: unknown[] = [NaN, undefined, null, 0, -1, Infinity, -Infinity, '0.4', 0.5, 2];
    const h = v3Harness((ms) => {
      if (ms < 1000) return { status: 'connecting', speaking: false, level: NaN };
      const i = Math.floor(ms / 250);
      return { status: i % 7 === 0 ? 'standby' : 'active', speaking: i % 3 === 0, level: odd[i % odd.length] };
    });
    watchdog(h, 20);
  });

  it('unknown state strings (and a non-string) read as idle and keep the orbit moving', () => {
    const states: unknown[] = ['responding', 'connected', '', undefined, 42, 'speak', 'listen'];
    const h = v3Harness((ms) => ({ status: 'active', speaking: false, level: 0, state: states[Math.floor(ms / 4000) % states.length] }));
    // The clock-only loop test runs 3 minutes; this one cycles every odd state through the full V3 draw.
    watchdog(h, 30, 1000);
  });

  it('a frame that throws mid-call is reported once and the next frames still draw and move', () => {
    let failures = 0;
    const onFrameError = vi.fn();
    const h: ReturnType<typeof v3Harness> = v3Harness(() => ({ status: 'active', speaking: false, level: 0 }), {
      // Fail the first arc on two different frames, independent of the mote count.
      arc: () => { if (h.draws() === 3 || h.draws() === 7) { failures++; throw new Error('IndexSizeError'); } },
      onFrameError,
    });
    watchdog(h, 10);
    expect(failures).toBe(2);
    expect(onFrameError).toHaveBeenCalledTimes(1);
  });

  it.each(['weird', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])('oneHot reads the unknown state %j as idle', (state) => {
    expect(oneHot(state as unknown as IndicatorProps['state'])).toEqual([1, 0, 0, 0]);
  });

  it('a non-finite morph is re-anchored and a non-finite clock is held, never spread into the poses', () => {
    const clock = { ...createClock('listen'), visualTime: 1, orbitPhase: 1, weights: [0, 1, 0, 0] } as IndicatorClock;
    const bad: MorphState = { weights: [NaN, 0, 0, 0], lastVisualTime: 0.5, ringPhase: NaN, lastOrbitPhase: 0 };
    const fixed = stepMorphState(bad, clock);
    expect(fixed.weights).toEqual([0, 1, 0, 0]);
    expect(Number.isFinite(fixed.ringPhase)).toBe(true);
    const good = stepMorphState(createMorphState('listen'), clock);
    expect(stepMorphState(good, { ...clock, visualTime: 2, weights: [NaN, 0, 0, 0] })).toBe(good);
  });
});

describe('GPT-Live stream is unchanged by the guard (#5365)', () => {
  it('the loop yields exactly the clocks a plain stepClock fold gives for a valid stream', () => {
    // GPT-Live-like: connecting, then listen / speak edges with finite levels from the analyser.
    const stream = (ms: number): CallFrame => {
      if (ms < 1500) return { status: 'connecting', speaking: false, level: 0 };
      const t = ms / 1000;
      const speaking = Math.floor(t / 2) % 2 === 1;
      return { status: 'active', speaking, level: speaking ? 0.4 + 0.3 * Math.sin(t * 7) : 0.02 };
    };
    const h = v3Harness(stream);
    h.loop.resize();
    // Reference: the pre-#5365 loop body, folded by hand (props → stepClock each frame).
    let ref: IndicatorClock = createClock('connecting', false);
    let refMorph = createMorphState('connecting');
    for (let f = 1; f <= 20 * FPS; f++) {
      h.frame();
      const now = h.now();
      const s = stream(now);
      const p = { state: callIndicatorState(s.status, s.speaking), muted: false, level: s.level as number, inputLevel: 0, reducedMotion: false };
      ref = stepClock(ref, now, p);
      refMorph = stepMorphState(refMorph, ref);
      expect(h.loop.clock).toEqual(ref);
    }
    expect(h.morph()).toEqual(refMorph);
  });
});
