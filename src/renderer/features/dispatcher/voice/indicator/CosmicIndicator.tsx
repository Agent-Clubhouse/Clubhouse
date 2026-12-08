/**
 * The call indicator (#5173, "cosmic v1"): the profile picture in an orbital
 * void, with fine dust swirling on a curl flow at several depths, a subtle
 * glow, and the agent's identity waveform around it.
 *
 * Canvas 2D: a few hundred small circles and one 160-point path a frame is
 * well inside its budget, it needs no shader compile or context-loss
 * handling, and it degrades to nothing (not an error) where there is no
 * canvas. All motion rules live in the pure modules beside it.
 *
 * States, told apart without colour: idle/think breathe quietly (think also
 * turns slowly); listen draws dashed ripples in toward the picture; speak
 * sends solid ripples out and swells the waveform. Muted: no ripples and a
 * flat, dashed ring. Reduce Motion: the dust and ripples hold still and the
 * shapes alone show the state; it redraws a few times a second.
 */
import { useEffect, useMemo, useRef } from 'react';
import { createClock, layoutFor, stepClock, type IndicatorClock, type IndicatorLayout, type IndicatorProps, type IndicatorState } from './indicator-state';
import { identitySeed, isLocalPicture, paletteFromColor, paletteFromPixels, rgbCss, type IndicatorPalette } from './indicator-palette';
import { dustCount, identityShape, moteAt, ripplesAt, RIPPLE_STYLE, seedDust, waveRadius, type DustMote, type IdentityShape } from './indicator-field';

const LABELS: Record<IndicatorState, string> = {
  idle: 'Voice call: waiting',
  think: 'Voice call: thinking',
  listen: 'Voice call: listening',
  speak: 'Voice call: speaking',
};

export function indicatorLabel(state: IndicatorState, muted: boolean): string {
  return state === 'listen' && muted ? 'Voice call: muted' : LABELS[state];
}

/** Under Reduce Motion, how often the picture is redrawn (the clock still steps every frame). */
const REDUCED_REDRAW_MS = 250;
const WAVE_POINTS = 160;
/** The picture is sampled at this size for its palette. */
const SAMPLE = 32;

export interface CosmicIndicatorProps extends IndicatorProps {
  /** What makes the waveform this agent's own, e.g. its id. Defaults to the colour. */
  identity?: string;
  className?: string;
}

interface Scene {
  layout: IndicatorLayout;
  dpr: number;
  dust: DustMote[];
}

export function CosmicIndicator(props: CosmicIndicatorProps) {
  const { state, muted, picture, fallbackColor, identity, className } = props;
  const box = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const palette = useRef<IndicatorPalette>(paletteFromColor(fallbackColor));
  const image = useRef<HTMLImageElement | null>(null);
  const seed = useMemo(() => identitySeed(identity ?? fallbackColor), [identity, fallbackColor]);
  const shape = useMemo<IdentityShape>(() => identityShape(seed), [seed]);

  // The palette and the picture: local only. Anything else keeps the agent colour.
  useEffect(() => {
    palette.current = paletteFromColor(fallbackColor);
    image.current = null;
    if (!isLocalPicture(picture)) return;
    let live = true;
    const img = new Image();
    img.onload = () => {
      if (!live) return;
      image.current = img;
      palette.current = pixelsOf(img, fallbackColor);
    };
    img.src = picture;
    return () => { live = false; img.onload = null; };
  }, [picture, fallbackColor]);

  useEffect(() => {
    const el = canvas.current;
    const host = box.current;
    const ctx = el?.getContext('2d') ?? null;
    if (!el || !host || !ctx) return;
    let scene: Scene | null = null;
    let clock: IndicatorClock = createClock(latest.current.state);
    let lastDraw = -Infinity;
    let frame = 0;

    const resize = () => {
      const rect = host.getBoundingClientRect();
      const layout = layoutFor(rect.width, rect.height);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      el.width = Math.max(1, Math.floor(rect.width * dpr));
      el.height = Math.max(1, Math.floor(rect.height * dpr));
      scene = layout ? { layout, dpr, dust: seedDust(seed, dustCount(layout.size)) } : null;
      lastDraw = -Infinity;
    };
    resize();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    observer?.observe(host);

    const tick = (now: number) => {
      const p = latest.current;
      // The clock steps every frame, under Reduce Motion too, so its elapsed time is real time.
      clock = stepClock(clock, now, p);
      if (!p.reducedMotion || now - lastDraw >= REDUCED_REDRAW_MS) {
        lastDraw = now;
        if (scene) draw(ctx, scene, clock, p, palette.current, image.current, shape);
        else ctx.clearRect(0, 0, el.width, el.height);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(frame); observer?.disconnect(); };
  }, [seed, shape]);

  return (
    <div
      ref={box}
      role="img"
      aria-label={indicatorLabel(state, muted)}
      data-testid="cosmic-indicator"
      data-state={state}
      data-muted={muted ? 'true' : 'false'}
      className={`relative w-full h-full min-w-0 min-h-0 overflow-hidden ${className ?? ''}`}
    >
      <canvas ref={canvas} className="absolute inset-0 w-full h-full" aria-hidden="true" />
    </div>
  );
}

function pixelsOf(img: HTMLImageElement, fallbackColor: string): IndicatorPalette {
  try {
    const c = document.createElement('canvas');
    c.width = SAMPLE; c.height = SAMPLE;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return paletteFromColor(fallbackColor);
    ctx.drawImage(img, 0, 0, SAMPLE, SAMPLE);
    return paletteFromPixels(ctx.getImageData(0, 0, SAMPLE, SAMPLE).data, fallbackColor);
  } catch {
    // telemetry-exempt: a picture that can't be read keeps the agent colour's palette.
    return paletteFromColor(fallbackColor);
  }
}

function draw(
  ctx: CanvasRenderingContext2D, scene: Scene, clock: IndicatorClock, p: IndicatorProps,
  pal: IndicatorPalette, img: HTMLImageElement | null, shape: IdentityShape,
) {
  const { layout: L, dpr } = scene;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width / dpr, ctx.canvas.height / dpr);

  // The void: a dark disc, and two faint orbits.
  ctx.fillStyle = rgbCss(pal.void);
  ctx.beginPath(); ctx.arc(L.cx, L.cy, L.outerR, 0, Math.PI * 2); ctx.fill();
  ctx.lineWidth = 1;
  for (const f of [0.78, 0.94]) {
    ctx.strokeStyle = rgbCss(pal.accent, 0.06);
    ctx.beginPath(); ctx.arc(L.cx, L.cy, L.outerR * f, 0, Math.PI * 2); ctx.stroke();
  }

  // Dust, far motes first so near ones sit on top.
  for (const m of scene.dust) {
    const at = moteAt(m, L, clock.phase, clock.rotation);
    ctx.fillStyle = rgbCss(m.accent ? pal.accent : pal.primary, at.alpha);
    ctx.beginPath(); ctx.arc(at.x, at.y, at.r, 0, Math.PI * 2); ctx.fill();
  }

  // Ripples: dashed and drawing in while listening, solid and spreading while speaking.
  const style = RIPPLE_STYLE[p.state];
  ctx.setLineDash(style?.dash ?? []);
  ctx.lineWidth = Math.max(1, L.size * 0.004);
  for (const r of ripplesAt(L, p.state, clock.phase, clock.level, p.muted)) {
    ctx.strokeStyle = rgbCss(pal.accent, r.alpha);
    ctx.beginPath(); ctx.arc(L.cx, L.cy, r.r, 0, Math.PI * 2); ctx.stroke();
  }

  // The identity waveform. Muted while listening: dashed and flat.
  const mutedListen = p.state === 'listen' && p.muted;
  ctx.setLineDash(mutedListen ? [3, 4] : []);
  ctx.lineWidth = Math.max(1.25, L.size * 0.009);
  ctx.strokeStyle = rgbCss(pal.primary, mutedListen ? 0.45 : 0.9);
  ctx.beginPath();
  for (let i = 0; i <= WAVE_POINTS; i++) {
    const theta = (i / WAVE_POINTS) * Math.PI * 2 + clock.rotation;
    const r = mutedListen ? L.ringR : waveRadius(L, shape, p.state, clock.level, theta, clock.phase);
    const x = L.cx + Math.cos(theta) * r; const y = L.cy + Math.sin(theta) * r;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.closePath(); ctx.stroke();
  ctx.setLineDash([]);

  // A subtle glow just around the picture, a little brighter with the level.
  const glow = ctx.createRadialGradient(L.cx, L.cy, L.pictureR * 0.95, L.cx, L.cy, L.pictureR * 1.3);
  glow.addColorStop(0, rgbCss(pal.glow, 0.18 + clock.level * 0.12));
  glow.addColorStop(1, rgbCss(pal.glow, 0));
  ctx.fillStyle = glow;
  ctx.beginPath(); ctx.arc(L.cx, L.cy, L.pictureR * 1.3, 0, Math.PI * 2); ctx.fill();

  // The picture, or a disc in the agent colour.
  ctx.save();
  ctx.beginPath(); ctx.arc(L.cx, L.cy, L.pictureR, 0, Math.PI * 2); ctx.clip();
  if (img) {
    ctx.drawImage(img, L.cx - L.pictureR, L.cy - L.pictureR, L.pictureR * 2, L.pictureR * 2);
  } else {
    ctx.fillStyle = rgbCss(pal.primary);
    ctx.fillRect(L.cx - L.pictureR, L.cy - L.pictureR, L.pictureR * 2, L.pictureR * 2);
  }
  ctx.restore();
}
