/**
 * The call indicator (#5173, cosmic v1), per docs/contracts/voice-indicator-cosmic-v1.md:
 * the profile picture (or initials) and the bar waveform in a dark
 * sanctuary, inside a layered dust cloud on Keplerian orbits with curl
 * advection, in an orbital void.
 *
 * Canvas 2D, not WebGL: the contract's Canvas2D path (three pre-rendered
 * soft sprites per palette, stamped additively) meets the look without a
 * shader pipeline, context-loss handling or a GPU-only failure mode, and it
 * degrades to an empty box where there is no canvas. Motion rules live in
 * the pure modules beside it.
 *
 * States, apart from colour: idle breathes; think runs a travelling wave
 * through the bars; listen draws dashed rings in and the cloud tightens;
 * speak sends solid rings out and the cloud swells. The dust moves as one
 * swarm by sampling a shared field (O(N), no neighbour search). Muted
 * listening is a flat line with a slash and a dimmed corona; speaking still
 * animates. A struck-through microphone shows whenever the mic is muted, at
 * every size. A polite status region names the state, mute and attention,
 * and changes only when they do (a listen/speak turn once it has held).
 * Reduce Motion: ≤12 fps at 0.22× speed. Hidden, offscreen or too small to
 * draw: no frames, and the clock pauses. A DPR change re-sizes the canvas.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  coronaAlpha, layoutFor, resolvePicture,
  type IndicatorClock, type IndicatorLayout, type IndicatorProps, type IndicatorState,
} from './indicator-state';
import { identitySeed, isLocalPicture, paletteCacheKey, paletteFromColor, paletteFromPixels, pictureCacheKey, rgbCss, SAMPLE_SIZE } from './indicator-palette';
import {
  DEFAULT_SEED, RIPPLE_LINE_NDC, RIPPLE_STYLE, barProfile, dustFor, moteAt, ripplesAt,
  type Bars, type DustMote, type MoteFrame,
} from './indicator-field';
import { backingSize, createPaletteStore, makeSprites, type PaletteEntry } from './indicator-resources';
import { createIndicatorLoop, watchDevicePixelRatio } from './indicator-loop';

const LABELS: Record<IndicatorState, string> = {
  idle: 'Voice call: waiting',
  think: 'Voice call: thinking',
  listen: 'Voice call: listening',
  speak: 'Voice call: speaking',
};

/**
 * What the indicator says, from the state, mute and attention only (never
 * levels), so the live region speaks only when one of those changes.
 */
export function indicatorLabel(state: IndicatorState, muted: boolean, approvalPending = false): string {
  const base = !muted ? LABELS[state] : state === 'listen' ? 'Voice call: microphone muted' : `${LABELS[state]}, microphone muted`;
  return approvalPending ? `${base}. Something needs you in Clubhouse.` : base;
}

/** How long a listen/speak turn must hold before it is announced. */
export const TURN_SETTLE_MS = 1200;

const isTurn = (s: IndicatorState) => s === 'listen' || s === 'speak';

/**
 * The text for the live region. A change of mute, attention, or to or from
 * idle or thinking is announced at once. A turn between listening and
 * speaking is announced only once it has held for TURN_SETTLE_MS, so a
 * screen reader isn't talking over every back-and-forth of the call.
 */
export function useAnnouncedLabel(state: IndicatorState, muted: boolean, approvalPending: boolean): string {
  const label = indicatorLabel(state, muted, approvalPending);
  const [announced, setAnnounced] = useState(label);
  const shown = useRef({ state, muted, approvalPending });
  useEffect(() => {
    const before = shown.current;
    const turnOnly = before.muted === muted && before.approvalPending === approvalPending && isTurn(before.state) && isTurn(state);
    const commit = () => { shown.current = { state, muted, approvalPending }; setAnnounced(label); };
    if (!turnOnly) { commit(); return undefined; }
    const timer = setTimeout(commit, TURN_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [label, state, muted, approvalPending]);
  return announced;
}

/** The muted cue that does not rely on colour: a struck-through microphone, shown at every size. */
function MicOffIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-full h-full">
      <path d="M9 9v3a3 3 0 0 0 5.1 2.1" />
      <path d="M15 9.3V5a3 3 0 0 0-5.9-.7" />
      <path d="M18.4 15A7 7 0 0 0 19 12" />
      <path d="M5 12a7 7 0 0 0 11.2 5.6" />
      <path d="M12 19v3" />
      <path d="M3 3l18 18" />
    </svg>
  );
}

export interface CosmicIndicatorProps extends IndicatorProps {
  /** What makes the waveform this agent's own, e.g. its id. */
  identity?: string;
  /** uint32 PRNG seed for the dust (contract default 1208). */
  seed?: number;
  /** Read each frame instead of `level`, so a meter can feed the indicator without re-rendering it. */
  getLevel?: () => number;
  className?: string;
}

export interface Scene { layout: IndicatorLayout; scale: number; dust: DustMote[]; profile: number[] }

/** The scene for a box of `width` × `height` CSS pixels, or null if it is too small to draw. */
export function sceneFor(width: number, height: number, dpr: number, seed: number, identity: number): Scene | null {
  const layout = layoutFor(width, height);
  if (!layout) return null;
  return { layout, scale: backingSize(width, height, dpr).scale, dust: dustFor(layout, seed), profile: barProfile(layout.bars, identity) };
}

const createCanvas = (w: number, h: number) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

export function CosmicIndicator(props: CosmicIndicatorProps) {
  const { state, muted, approvalPending, picture, fallbackColor, highContrast = false, identity, seed = DEFAULT_SEED, className } = props;
  const box = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const store = useRef(createPaletteStore());
  const entry = useRef<PaletteEntry | null>(null);
  const image = useRef<HTMLImageElement | null>(null);
  const identitySeedValue = useMemo(() => identitySeed(identity ?? fallbackColor), [identity, fallbackColor]);
  // Only a local picture is ever read; its key is the caller's stable key, else a hash of the URL.
  const pic = useMemo(() => {
    const r = resolvePicture(picture, pictureCacheKey);
    return r && isLocalPicture(r.url) ? r : null;
  }, [picture]);
  const pictureUrl = pic?.url ?? null;
  const pictureKey = pic?.key ?? null;

  // Everything cached is released when the indicator goes away.
  useEffect(() => { const s = store.current; return () => { s.clear(); entry.current = null; }; }, []);

  // The palette: from the cache by all four key parts, else computed locally once.
  useEffect(() => {
    const s = store.current;
    const remember = (key: string, palette: PaletteEntry['palette']) => {
      const made: PaletteEntry = { palette, sprites: safeSprites(palette) };
      s.set(key, made);
      return made;
    };
    const colorKey = paletteCacheKey(null, fallbackColor, highContrast);
    const colorEntry = s.get(colorKey) ?? remember(colorKey, paletteFromColor(fallbackColor, highContrast));
    image.current = null;
    if (!pictureKey || !pictureUrl) { entry.current = colorEntry; return; }
    const key = paletteCacheKey(pictureKey, fallbackColor, highContrast);
    const cached = s.get(key);
    entry.current = cached ?? colorEntry;
    let live = true;
    const img = new Image();
    img.onload = () => {
      if (!live) return;
      image.current = img;
      if (!cached) entry.current = remember(key, sample(img, fallbackColor, highContrast));
    };
    img.src = pictureUrl;
    return () => { live = false; img.onload = null; };
  }, [pictureUrl, pictureKey, fallbackColor, highContrast]);

  useEffect(() => {
    const el = canvas.current;
    const host = box.current;
    const ctx = el?.getContext('2d') ?? null;
    if (!el || !host || !ctx) return;
    // One props object reused every frame, with the meter's level read into it.
    const frameProps: CosmicIndicatorProps = { ...latest.current };
    const loop = createIndicatorLoop<Scene>({
      requestFrame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (id) => cancelAnimationFrame(id),
      measure: () => {
        const rect = host.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const backing = backingSize(rect.width, rect.height, dpr);
        // Resizing the backing store also clears it, so a box too small to draw is left blank.
        el.width = backing.width; el.height = backing.height;
        return sceneFor(rect.width, rect.height, dpr, seed, identitySeedValue);
      },
      draw: (scene, clock, bars, p) => drawFrame(ctx, scene, clock, bars, p, entry.current, image.current),
      props: () => {
        Object.assign(frameProps, latest.current);
        if (latest.current.getLevel) frameProps.level = latest.current.getLevel();
        return frameProps;
      },
    });

    const onVisibility = () => loop.setHidden(document.hidden);
    const resizer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => loop.resize()) : null;
    const seen = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => { const e = entries[entries.length - 1]; if (e) loop.setOnscreen(e.isIntersecting); })
      : null;
    loop.setHidden(document.hidden);
    loop.resize();
    resizer?.observe(host);
    seen?.observe(host);
    const unwatchDpr = watchDevicePixelRatio(window, () => loop.resize());
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      loop.dispose();
      resizer?.disconnect();
      seen?.disconnect();
      unwatchDpr();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [seed, identitySeedValue]);

  const label = useAnnouncedLabel(state, muted, !!approvalPending);
  return (
    <div
      ref={box}
      role="group"
      aria-label="Voice call"
      data-testid="cosmic-indicator"
      data-state={state}
      data-muted={muted ? 'true' : 'false'}
      data-reduced-motion={props.reducedMotion ? 'true' : 'false'}
      className={`relative w-full max-w-full aspect-square min-w-0 min-h-0 overflow-hidden ${className ?? ''}`}
    >
      <canvas ref={canvas} className="absolute inset-0 w-full h-full" aria-hidden="true" />
      {muted && (
        // Below the sanctuary, inside r = 0.88, never smaller than 12 px.
        <span
          data-testid="cosmic-indicator-muted"
          aria-hidden="true"
          className="absolute -translate-x-1/2 -translate-y-1/2 min-w-[12px] min-h-[12px] text-white/90 pointer-events-none"
          style={{ left: '50%', top: '78%', width: '10%', height: '10%' }}
        >
          <MicOffIcon />
        </span>
      )}
      {/* Announced only when the state, mute or attention changes; levels never touch this text. */}
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">{label}</span>
    </div>
  );
}

function safeSprites(palette: PaletteEntry['palette']): PaletteEntry['sprites'] {
  try {
    return makeSprites(palette, createCanvas);
  } catch {
    // telemetry-exempt: without sprites the dust is drawn as plain dots.
    return null;
  }
}

function sample(img: HTMLImageElement, fallbackColor: string, highContrast: boolean) {
  try {
    const c = createCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return paletteFromColor(fallbackColor, highContrast);
    ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const data = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
    // The sample canvas is let go at once: only the palette is kept.
    c.width = 0; c.height = 0;
    return paletteFromPixels(data, fallbackColor, highContrast);
  } catch {
    // telemetry-exempt: an unreadable picture keeps the agent colour's palette.
    return paletteFromColor(fallbackColor, highContrast);
  }
}

/** One mote's frame, reused for every mote in every frame (review LOW-2). */
const moteScratch: MoteFrame = { x: 0, y: 0, r: 0, alpha: 0 };

/** Draws one frame. Exported so tests can record what reaches the canvas. */
export function drawFrame(
  ctx: CanvasRenderingContext2D, scene: Scene, clock: IndicatorClock, bars: Bars, p: IndicatorProps,
  entry: PaletteEntry | null, img: HTMLImageElement | null,
) {
  const { layout: L, scale } = scene;
  const pal = entry?.palette ?? paletteFromColor(p.fallbackColor, p.highContrast);
  const sprites = entry?.sprites ?? null;
  const mutedListen = p.state === 'listen' && p.muted;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width / scale, ctx.canvas.height / scale);

  // The void: black, fading to clear before r = 0.88 so there is no edge.
  const v = ctx.createRadialGradient(L.cx, L.cy, 0, L.cx, L.cy, L.outerR);
  v.addColorStop(0, 'rgba(0, 0, 0, 0.94)');
  v.addColorStop(0.8, 'rgba(0, 0, 0, 0.7)');
  v.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = v;
  ctx.beginPath(); ctx.arc(L.cx, L.cy, L.outerR, 0, Math.PI * 2); ctx.fill();

  // Dust, stamped additively from the palette's soft sprites.
  const corona = coronaAlpha(clock);
  ctx.globalCompositeOperation = 'lighter';
  const at = moteScratch;
  for (const m of scene.dust) {
    moteAt(m, L, clock, corona, at);
    if (at.alpha <= 0) continue;
    ctx.globalAlpha = Math.min(1, at.alpha);
    const s = sprites?.[m.tint];
    if (s && s.width > 0) {
      ctx.drawImage(s as CanvasImageSource, at.x - at.r, at.y - at.r, at.r * 2, at.r * 2);
    } else {
      ctx.fillStyle = rgbCss(m.tint === 'deep' ? pal.deep : m.tint === 'flare' ? pal.flare : pal.primary);
      ctx.beginPath(); ctx.arc(at.x, at.y, at.r * 0.5, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';

  // Ripples: dashed and drawing in while listening, solid and spreading while speaking.
  ctx.setLineDash(RIPPLE_STYLE[p.state]?.dash ?? []);
  ctx.lineWidth = Math.max(1, RIPPLE_LINE_NDC * L.half);
  for (const r of ripplesAt(L, p.state, clock, p.muted)) {
    ctx.strokeStyle = rgbCss(pal.secondary, r.alpha);
    ctx.beginPath(); ctx.arc(L.cx, L.cy, r.r, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.setLineDash([]);

  // The approval beacon: a calm amber ring, well inside the containment radius.
  if (clock.approvalWeight > 0.01) {
    ctx.lineWidth = Math.max(1, 0.012 * L.half);
    ctx.strokeStyle = rgbCss(pal.attention, clock.approvalWeight * (0.25 + 0.2 * Math.sin(clock.pulsePhase)));
    ctx.beginPath(); ctx.arc(L.cx, L.cy, L.half * 0.7, 0, Math.PI * 2); ctx.stroke();
  }

  // The sanctuary: a dark aperture for the picture and waveform.
  const sanc = ctx.createRadialGradient(L.cx, L.cy, L.sanctuaryR * 0.7, L.cx, L.cy, L.sanctuaryR);
  sanc.addColorStop(0, 'rgba(0, 0, 0, 0.9)');
  sanc.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = sanc;
  ctx.beginPath(); ctx.arc(L.cx, L.cy, L.sanctuaryR, 0, Math.PI * 2); ctx.fill();

  // A subtle glow just around the picture.
  const glow = ctx.createRadialGradient(L.cx, L.pictureCy, L.pictureR * 0.95, L.cx, L.pictureCy, L.pictureR * 1.28);
  glow.addColorStop(0, rgbCss(pal.primary, (0.16 + 0.12 * clock.envSlow) * corona));
  glow.addColorStop(1, rgbCss(pal.primary, 0));
  ctx.fillStyle = glow;
  ctx.beginPath(); ctx.arc(L.cx, L.pictureCy, L.pictureR * 1.28, 0, Math.PI * 2); ctx.fill();

  // The subtle harmonic trace around the picture, at 220 px and up.
  if (L.harmonicTrace && !mutedListen) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgbCss(pal.primary, 0.35);
    ctx.beginPath();
    for (let i = 0; i <= 96; i++) {
      const t = (i / 96) * Math.PI * 2;
      const r = L.pictureR * (1.1 + 0.025 * Math.sin(5 * t + clock.fluidPhase) * (0.4 + clock.envFast));
      const x = L.cx + Math.cos(t) * r; const y = L.pictureCy + Math.sin(t) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // The picture, or initials on the agent colour.
  ctx.save();
  ctx.beginPath(); ctx.arc(L.cx, L.pictureCy, L.pictureR, 0, Math.PI * 2); ctx.clip();
  if (img) {
    ctx.drawImage(img, L.cx - L.pictureR, L.pictureCy - L.pictureR, L.pictureR * 2, L.pictureR * 2);
  } else {
    ctx.fillStyle = rgbCss(pal.deep);
    ctx.fillRect(L.cx - L.pictureR, L.pictureCy - L.pictureR, L.pictureR * 2, L.pictureR * 2);
    const letters = (p.initials ?? '').trim().slice(0, 2);
    if (letters) {
      ctx.fillStyle = rgbCss(pal.flare);
      ctx.font = `600 ${Math.round(L.pictureR * 0.8)}px system-ui, sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(letters, L.cx, L.pictureCy);
    }
  }
  ctx.restore();

  // The waveform: centred capsules with peak-hold ticks. Flat with a slash while listening muted.
  const n = bars.heights.length;
  const gap = L.waveWidth / n;
  const barW = Math.max(2, gap * 0.5);
  const minH = barW / 2;
  ctx.fillStyle = rgbCss(pal.primary, mutedListen ? 0.5 : 0.95);
  for (let i = 0; i < n; i++) {
    const x = L.cx - L.waveWidth / 2 + gap * (i + 0.5);
    const h = Math.max(minH, bars.heights[i] * L.waveHalfMax);
    capsule(ctx, x - barW / 2, L.waveCy - h, barW, h * 2);
    if (!mutedListen && bars.peaks[i] > bars.heights[i] + 0.02) {
      const py = L.waveCy - bars.peaks[i] * L.waveHalfMax - 2;
      ctx.fillRect(x - barW / 2, py - 1, barW, 1.5);
    }
  }
  if (mutedListen) {
    // The explicit muted cue: a slash through the flat line.
    ctx.strokeStyle = rgbCss(pal.flare, 0.9);
    ctx.lineWidth = Math.max(1.5, 0.014 * L.half);
    const s = L.waveHalfMax * 0.9;
    ctx.beginPath(); ctx.moveTo(L.cx - s, L.waveCy + s); ctx.lineTo(L.cx + s, L.waveCy - s); ctx.stroke();
  }
}

function capsule(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  const r = Math.min(w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fill();
}
