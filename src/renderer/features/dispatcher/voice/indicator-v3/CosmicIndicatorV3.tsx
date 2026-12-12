/**
 * Cosmic V3 call indicator: a transparent 3D orbital particle volume centred
 * on the Dispatcher's avatar with fluid per-mote orbital morphing between
 * idle/connecting swirl, listening tilted orbital rings, thinking Saturn rings,
 * and speaking voice-flexing rings. At call start (connecting -> listen) the
 * swirl visibly spirals into the rings.
 *
 * Draw order per frame: rear dust (z < 0, with defocus) -> opaque avatar disc
 * (occludes every rear mote inside the silhouette) -> front dust (z >= 0) ->
 * approval beacon. No decorative rim glow.
 *
 * Reuses V1's loop/clock/Reduce Motion timebase and V2's backdrop-aware
 * palette, sprite cache, layout, and avatar disc read-only without modifying
 * `indicator-v2/`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  coronaAlpha,
  resolvePicture,
  type IndicatorClock,
  type IndicatorProps,
  type StateWeights,
} from '../indicator/indicator-state';
import { createIndicatorLoop, watchDevicePixelRatio } from '../indicator/indicator-loop';
import { tel } from '../../../../telemetry/facade';
import { indicatorLabel } from '../indicator/CosmicIndicator';
import { drawAvatarDisc } from '../indicator-v2/CosmicIndicatorV2';
import {
  DEFAULT_BACKDROP,
  SAMPLE_SIZE,
  isLocalPicture,
  paletteV2CacheKey,
  paletteV2FromColor,
  paletteV2FromPixels,
  pictureCacheKey,
  resolveElementBackdrop,
  rgbCss,
  type BackdropInfo,
  type IndicatorV2Palette,
  type PaletteEntryV2,
  type SpritesV2,
} from '../indicator-v2/indicator-v2-palette';
import { SOFT_FROM, SOFT_TO, createPaletteStoreV3, makeEntryV3, type PaletteEntryV3 } from './indicator-v3-sprites';
import {
  DEFAULT_SEED,
  allocatePoses,
  dustForV3,
  evaluatePosesV3,
  type MotePose,
  type OrbitalMoteV3,
} from './indicator-v3-orbit';
import {
  backingSizeV3,
  createMorphState,
  layoutForV3,
  stepMorphState,
  type IndicatorV3Layout,
  type MorphState,
} from './indicator-v3-state';

export { indicatorLabel };

/** Struck-through microphone badge shown whenever muted, at every size (min 12 px). */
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

export interface CosmicIndicatorV3Props extends IndicatorProps {
  /** uint32 PRNG seed for the 3D orbital dust (default 1208). */
  seed?: number;
  /** Read each frame instead of `level`, so a meter feeds the canvas without React re-renders. */
  getLevel?: () => number;
  className?: string;
}

export interface SceneV3 {
  layout: IndicatorV3Layout;
  scale: number;
  dust: OrbitalMoteV3[];
  /** Pre-allocated pose buffer evaluated once per frame (zero per-frame allocations). */
  poses: MotePose[];
  /** Empty profile so v1's unmodified createIndicatorLoop skips bar computation. */
  profile: number[];
}

/** Build the V3 scene for a `width` × `height` CSS px box, or null if below MIN_INDICATOR_SIZE. */
export function sceneForV3(width: number, height: number, dpr: number, seed: number = DEFAULT_SEED): SceneV3 | null {
  const layout = layoutForV3(width, height);
  if (!layout) return null;
  const dust = dustForV3(layout, seed);
  return {
    layout,
    scale: backingSizeV3(width, height, dpr).scale,
    dust,
    poses: allocatePoses(dust.length),
    profile: [],
  };
}

interface MutedBadgeLayout {
  left: string;
  top: string;
  sizePx: number;
}

const DEFAULT_BADGE_LAYOUT: MutedBadgeLayout = { left: '50%', top: '76%', sizePx: 14 };

function badgeLayoutFor(layout: IndicatorV3Layout | null): MutedBadgeLayout {
  if (!layout) return DEFAULT_BADGE_LAYOUT;
  const offset = layout.pictureR * 0.76;
  const sizePx = Math.max(12, Math.min(22, Math.round(layout.pictureR * 0.36)));
  return {
    left: `${(layout.cx + offset).toFixed(1)}px`,
    top: `${(layout.cy + offset).toFixed(1)}px`,
    sizePx,
  };
}

const createCanvas = (w: number, h: number) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
};

export function CosmicIndicatorV3(props: CosmicIndicatorV3Props) {
  const { state, muted, approvalPending, picture, fallbackColor, highContrast = false, seed = DEFAULT_SEED, className } = props;
  const box = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const latest = useRef(props);
  latest.current = props;

  const store = useRef(createPaletteStoreV3());
  const entry = useRef<PaletteEntryV3 | null>(null);
  const image = useRef<HTMLImageElement | null>(null);
  const loadedUrl = useRef<string | null>(null);
  const backdropRef = useRef<BackdropInfo>(DEFAULT_BACKDROP);
  const morphRef = useRef<MorphState>(createMorphState(state));
  const [backdropKey, setBackdropKey] = useState(DEFAULT_BACKDROP.key);
  const [badgeLayout, setBadgeLayout] = useState<MutedBadgeLayout>(DEFAULT_BADGE_LAYOUT);

  // Only a local picture (data:/blob:) is ever read; remote URLs are ignored.
  const pic = useMemo(() => {
    const r = resolvePicture(picture, pictureCacheKey);
    return r && isLocalPicture(r.url) ? r : null;
  }, [picture]);
  const pictureUrl = pic?.url ?? null;
  const pictureKey = pic?.key ?? null;

  // Release all cached sprite bitmaps on unmount.
  useEffect(() => {
    const s = store.current;
    return () => {
      s.clear();
      entry.current = null;
    };
  }, []);

  // Watch theme / gradient class & style mutations on <html> so palette re-adapts on theme switch.
  useEffect(() => {
    const syncBackdrop = () => {
      const next = resolveElementBackdrop(box.current);
      if (next.key !== backdropRef.current.key) {
        backdropRef.current = next;
        setBackdropKey(next.key);
      }
    };
    syncBackdrop();
    if (typeof MutationObserver !== 'function') return undefined;
    const observer = new MutationObserver(syncBackdrop);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    return () => { observer.disconnect(); };
  }, []);

  // Derive or recall the backdrop-aware local palette from the bounded LRU.
  useEffect(() => {
    const s = store.current;
    const backdrop = backdropRef.current;
    const remember = (key: string, palette: IndicatorV2Palette) => {
      const made = safeEntryV3(palette);
      s.set(key, made);
      return made;
    };

    const colorKey = paletteV2CacheKey(null, fallbackColor, highContrast, backdrop.key);
    const colorEntry = s.get(colorKey) ?? remember(colorKey, paletteV2FromColor(fallbackColor, highContrast, backdrop));

    if (!pictureKey || !pictureUrl) {
      image.current = null;
      loadedUrl.current = null;
      entry.current = colorEntry;
      return undefined;
    }

    const key = paletteV2CacheKey(pictureKey, fallbackColor, highContrast, backdrop.key);
    const cached = s.get(key);

    // Keep the already-loaded avatar image across backdrop/theme/contrast changes (no empty-disc flicker).
    if (loadedUrl.current === pictureUrl && image.current) {
      entry.current = cached ?? remember(key, sampleV3(image.current, fallbackColor, highContrast, backdrop));
      return undefined;
    }

    image.current = null;
    loadedUrl.current = null;
    entry.current = cached ?? colorEntry;

    let live = true;
    const img = new Image();
    img.onload = () => {
      if (!live) return;
      image.current = img;
      loadedUrl.current = pictureUrl;
      if (!cached) entry.current = remember(key, sampleV3(img, fallbackColor, highContrast, backdrop));
    };
    img.src = pictureUrl;
    return () => {
      live = false;
      img.onload = null;
    };
  }, [pictureUrl, pictureKey, fallbackColor, highContrast, backdropKey]);

  // Main animation loop: reuses v1's unmodified createIndicatorLoop & watchDevicePixelRatio.
  useEffect(() => {
    const el = canvas.current;
    const host = box.current;
    const ctx = el?.getContext('2d') ?? null;
    if (!el || !host || !ctx) return undefined;

    morphRef.current = createMorphState(latest.current.state);

    const loop = createIndicatorLoop<SceneV3>({
      requestFrame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (id) => cancelAnimationFrame(id),
      measure: () => {
        const nextBackdrop = resolveElementBackdrop(host);
        if (nextBackdrop.key !== backdropRef.current.key) {
          backdropRef.current = nextBackdrop;
          setBackdropKey(nextBackdrop.key);
        }
        const rect = host.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const backing = backingSizeV3(rect.width, rect.height, dpr);
        el.width = backing.width;
        el.height = backing.height;
        const scene = sceneForV3(rect.width, rect.height, dpr, seed);
        setBadgeLayout((prev) => {
          const next = badgeLayoutFor(scene?.layout ?? null);
          return prev.left === next.left && prev.top === next.top && prev.sizePx === next.sizePx ? prev : next;
        });
        return scene;
      },
      draw: (scene, clock, _bars, p) => {
        morphRef.current = stepMorphState(morphRef.current, clock);
        drawFrameV3(ctx, scene, clock, p, entry.current, image.current, morphRef.current.weights, morphRef.current.ringPhase);
      },
      props: () => {
        const p = latest.current;
        return p.getLevel ? { ...p, level: p.getLevel() } : p;
      },
      // The loop keeps animating after a bad frame; the first failure is reported once (#5365).
      onFrameError: (error) => tel.exception(error, { handled: true }),
    });

    const onVisibility = () => loop.setHidden(document.hidden);
    const resizer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => loop.resize()) : null;
    const seen =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => {
            const e = entries[entries.length - 1];
            if (e) loop.setOnscreen(e.isIntersecting);
          })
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
  }, [seed]);

  const label = indicatorLabel(state, muted, !!approvalPending);

  return (
    <div
      ref={box}
      role="group"
      aria-label="Voice call"
      data-testid="cosmic-indicator"
      data-state={state}
      data-muted={muted ? 'true' : 'false'}
      data-reduced-motion={props.reducedMotion ? 'true' : 'false'}
      className={`relative w-full h-full max-w-full min-w-0 min-h-0 overflow-hidden ${className ?? ''}`}
    >
      <canvas ref={canvas} className="absolute inset-0 w-full h-full" aria-hidden="true" />
      {muted && (
        <span
          data-testid="cosmic-indicator-muted"
          aria-hidden="true"
          className="absolute -translate-x-1/2 -translate-y-1/2 min-w-[12px] min-h-[12px] rounded-full bg-ctp-base/90 border border-surface-1 p-[2px] text-ctp-text pointer-events-none flex items-center justify-center"
          style={{
            left: badgeLayout.left,
            top: badgeLayout.top,
            width: `${badgeLayout.sizePx}px`,
            height: `${badgeLayout.sizePx}px`,
          }}
        >
          <MicOffIcon />
        </span>
      )}
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {label}
      </span>
    </div>
  );
}

function safeEntryV3(palette: IndicatorV2Palette): PaletteEntryV3 {
  try {
    return makeEntryV3(palette, createCanvas);
  } catch {
    // telemetry-exempt: falls back to direct filled discs if offscreen sprite creation fails.
    return { palette, sprites: null, soft: null };
  }
}

function sampleV3(img: HTMLImageElement, fallbackColor: string, highContrast: boolean, backdrop: BackdropInfo) {
  try {
    const c = createCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return paletteV2FromColor(fallbackColor, highContrast, backdrop);
    ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const data = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
    c.width = 0;
    c.height = 0;
    return paletteV2FromPixels(data, fallbackColor, highContrast, backdrop);
  } catch {
    // telemetry-exempt: unreadable image keeps the agent colour palette.
    return paletteV2FromColor(fallbackColor, highContrast, backdrop);
  }
}

function softMix(blur: number): number {
  if (blur <= SOFT_FROM) return 0;
  if (blur >= SOFT_TO) return 1;
  const x = (blur - SOFT_FROM) / (SOFT_TO - SOFT_FROM);
  return x * x * (3 - 2 * x);
}

/**
 * Draw one dust depth bucket ('rear': z < 0, 'front': z >= 0) from the already-evaluated
 * V3 scene pose buffer. Every mote belongs to strictly one bucket per frame.
 */
export function drawDustBucketV3(
  ctx: CanvasRenderingContext2D,
  scene: SceneV3,
  pal: IndicatorV2Palette,
  sprites: SpritesV2 | null,
  bucket: 'rear' | 'front',
  soft: SpritesV2 | null = null,
): void {
  const { dust, poses } = scene;
  const wantFront = bucket === 'front';
  ctx.globalCompositeOperation = pal.composite;

  for (let i = 0; i < dust.length; i++) {
    const pose = poses[i];
    if ((pose.z >= 0) !== wantFront) continue;
    if (pose.alpha <= 0.002 || pose.r <= 0.05) continue;

    const tint = dust[i].tint;
    const s = sprites?.[tint];
    const sb = soft?.[tint];
    if (s && s.width > 0) {
      const d = pose.r * 2;
      const x = pose.x - pose.r;
      const y = pose.y - pose.r;
      // Focus cue: cross-fade the crisp sprite into the defocus sprite as blur rises (one stamp outside the band).
      const t = sb && sb.width > 0 ? softMix(pose.blur) : 0;
      if (t < 1) {
        ctx.globalAlpha = pose.alpha * (1 - t);
        ctx.drawImage(s as CanvasImageSource, x, y, d, d);
      }
      if (t > 0 && sb) {
        ctx.globalAlpha = pose.alpha * t;
        ctx.drawImage(sb as CanvasImageSource, x, y, d, d);
      }
    } else {
      ctx.globalAlpha = pose.alpha;
      ctx.fillStyle = rgbCss(pal[tint]);
      ctx.beginPath();
      ctx.arc(pose.x, pose.y, pose.r * 0.55, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

/**
 * Draw one complete Cosmic V3 frame. Exported for render tests.
 * Strictly transparent background: no void, no sanctuary, no waveform bars or dots.
 */
export function drawFrameV3(
  ctx: CanvasRenderingContext2D,
  scene: SceneV3,
  clock: IndicatorClock,
  p: IndicatorProps,
  entry: PaletteEntryV3 | PaletteEntryV2 | null,
  img: HTMLImageElement | null,
  morphWeights: StateWeights = clock.weights,
  ringPhase?: number,
): void {
  const { layout: L, scale } = scene;
  const pal = entry?.palette ?? paletteV2FromColor(p.fallbackColor, p.highContrast);
  const sprites = entry?.sprites ?? null;
  const soft = (entry as PaletteEntryV3 | null)?.soft ?? null;
  const corona = coronaAlpha(clock);

  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width / scale, ctx.canvas.height / scale);

  evaluatePosesV3(scene.dust, scene.poses, L, clock, corona, morphWeights, ringPhase);

  // No rim glow: a lit band around the picture read as a flat halo on the picture's plane (and is decoration).
  // Depth comes from the dust itself: rear arcs pass behind the opaque disc, front arcs pass over it.

  // 1) Rear dust bucket (z < 0), drawn before the opaque avatar disc.
  drawDustBucketV3(ctx, scene, pal, sprites, 'rear', soft);

  // 2) Opaque avatar disc: occludes rear dust completely.
  drawAvatarDisc(ctx, L, pal, img, p.initials);

  // 3) Front dust bucket (z >= 0): front arcs sweep beneath the face; crossing lanes pass over it with face-safe caps.
  drawDustBucketV3(ctx, scene, pal, sprites, 'front', soft);

  // 4) Calm amber approval beacon (when waiting on the person), strictly inside containment.
  if (clock.approvalWeight > 0.01) {
    const innerR = L.pictureR * 1.18;
    const outerR = Math.min(Math.min(L.rx, L.ry) * 0.92, L.pictureR * 1.72);
    if (outerR > innerR + 1) {
      const midR = (innerR + outerR) * 0.5;
      const pulse = clock.approvalWeight * (0.18 + 0.14 * Math.sin(clock.pulsePhase));
      const beacon = ctx.createRadialGradient(L.cx, L.cy, innerR, L.cx, L.cy, outerR);
      beacon.addColorStop(0, rgbCss(pal.attention, 0));
      beacon.addColorStop(Math.min(0.85, (midR - innerR) / (outerR - innerR)), rgbCss(pal.attention, pulse));
      beacon.addColorStop(1, rgbCss(pal.attention, 0));
      ctx.fillStyle = beacon;
      ctx.beginPath();
      ctx.arc(L.cx, L.cy, outerR, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
