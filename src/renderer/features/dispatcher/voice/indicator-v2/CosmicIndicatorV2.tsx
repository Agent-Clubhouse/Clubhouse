/**
 * Cosmic V2 call indicator: a transparent 3D orbital particle volume centred
 * on the Dispatcher's avatar.
 *
 * Reuses v1's frame loop, clock/Reduce Motion timebase, DPR watcher, local-only
 * picture rules, and accessible status region without forking them.
 *
 * Depth & occlusion (two buckets from one evaluated pose buffer per frame):
 * 1. Soft rim glow drawn UNDER the rear bucket so the z = 0 swap is exact.
 * 2. Rear bucket: every mote with z < 0.
 * 3. Opaque avatar disc (backdrop-matched fill + picture/initials + crisp rim),
 *    physically occluding all rear motes behind it even for transparent PNGs.
 * 4. Front bucket: every mote with z >= 0 (with continuous smoothstep size and
 *    opacity attenuation over the face so identity stays readable).
 * 5. Calm amber approval beacon (when approvalPending), strictly contained.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  coronaAlpha,
  resolvePicture,
  type IndicatorClock,
  type IndicatorProps,
} from '../indicator/indicator-state';
import { createIndicatorLoop, watchDevicePixelRatio } from '../indicator/indicator-loop';
import { indicatorLabel } from '../indicator/CosmicIndicator';
import {
  DEFAULT_BACKDROP,
  SAMPLE_SIZE,
  createPaletteStoreV2,
  isLocalPicture,
  makeSpritesV2,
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
} from './indicator-v2-palette';
import {
  DEFAULT_SEED,
  allocatePoses,
  dustForV2,
  evaluatePoses,
  type MotePose,
  type OrbitalMote,
} from './indicator-v2-orbit';
import {
  backingSizeV2,
  layoutForV2,
  type IndicatorV2Layout,
} from './indicator-v2-state';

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

export interface CosmicIndicatorV2Props extends IndicatorProps {
  /** uint32 PRNG seed for the 3D orbital dust (default 1208). */
  seed?: number;
  /** Read each frame instead of `level`, so a meter feeds the canvas without React re-renders. */
  getLevel?: () => number;
  className?: string;
}

export interface SceneV2 {
  layout: IndicatorV2Layout;
  scale: number;
  dust: OrbitalMote[];
  /** Pre-allocated pose buffer evaluated once per frame (zero per-frame allocations). */
  poses: MotePose[];
  /** Empty profile so v1's unmodified createIndicatorLoop skips bar computation. */
  profile: number[];
}

/** Build the V2 scene for a `width` × `height` CSS px box, or null if below MIN_INDICATOR_SIZE. */
export function sceneForV2(width: number, height: number, dpr: number, seed: number = DEFAULT_SEED): SceneV2 | null {
  const layout = layoutForV2(width, height);
  if (!layout) return null;
  const dust = dustForV2(layout, seed);
  return {
    layout,
    scale: backingSizeV2(width, height, dpr).scale,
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

function badgeLayoutFor(layout: IndicatorV2Layout | null): MutedBadgeLayout {
  if (!layout) return DEFAULT_BADGE_LAYOUT;
  // Position cleanly on the lower-right rim of the avatar disc (45 deg), >= 12 px.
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

export function CosmicIndicatorV2(props: CosmicIndicatorV2Props) {
  const { state, muted, approvalPending, picture, fallbackColor, highContrast = false, seed = DEFAULT_SEED, className } = props;
  const box = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const latest = useRef(props);
  latest.current = props;

  const store = useRef(createPaletteStoreV2());
  const entry = useRef<PaletteEntryV2 | null>(null);
  const image = useRef<HTMLImageElement | null>(null);
  const loadedUrl = useRef<string | null>(null);
  const backdropRef = useRef<BackdropInfo>(DEFAULT_BACKDROP);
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
      const made: PaletteEntryV2 = { palette, sprites: safeSpritesV2(palette) };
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
      entry.current = cached ?? remember(key, sampleV2(image.current, fallbackColor, highContrast, backdrop));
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
      if (!cached) entry.current = remember(key, sampleV2(img, fallbackColor, highContrast, backdrop));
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

    const loop = createIndicatorLoop<SceneV2>({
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
        const backing = backingSizeV2(rect.width, rect.height, dpr);
        // Resizing the backing store clears it so below-minimum boxes remain blank.
        el.width = backing.width;
        el.height = backing.height;
        const scene = sceneForV2(rect.width, rect.height, dpr, seed);
        setBadgeLayout((prev) => {
          const next = badgeLayoutFor(scene?.layout ?? null);
          return prev.left === next.left && prev.top === next.top && prev.sizePx === next.sizePx ? prev : next;
        });
        return scene;
      },
      draw: (scene, clock, _bars, p) => drawFrameV2(ctx, scene, clock, p, entry.current, image.current),
      props: () => {
        const p = latest.current;
        return p.getLevel ? { ...p, level: p.getLevel() } : p;
      },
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

function safeSpritesV2(palette: IndicatorV2Palette): SpritesV2 | null {
  try {
    return makeSpritesV2(palette, createCanvas);
  } catch {
    // telemetry-exempt: falls back to direct filled discs if offscreen sprite creation fails.
    return null;
  }
}

function sampleV2(img: HTMLImageElement, fallbackColor: string, highContrast: boolean, backdrop: BackdropInfo) {
  try {
    const c = createCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return paletteV2FromColor(fallbackColor, highContrast, backdrop);
    ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const data = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
    // Release sampling canvas immediately; only the palette tokens are kept.
    c.width = 0;
    c.height = 0;
    return paletteV2FromPixels(data, fallbackColor, highContrast, backdrop);
  } catch {
    // telemetry-exempt: unreadable image keeps the agent colour palette.
    return paletteV2FromColor(fallbackColor, highContrast, backdrop);
  }
}

/**
 * Draw one dust depth bucket ('rear': z < 0, 'front': z >= 0) from the already-evaluated
 * scene pose buffer. Every mote belongs to strictly one bucket per frame.
 */
export function drawDustBucket(
  ctx: CanvasRenderingContext2D,
  scene: SceneV2,
  pal: IndicatorV2Palette,
  sprites: SpritesV2 | null,
  bucket: 'rear' | 'front',
): void {
  const { dust, poses } = scene;
  const wantFront = bucket === 'front';
  ctx.globalCompositeOperation = pal.composite;

  for (let i = 0; i < dust.length; i++) {
    const pose = poses[i];
    if ((pose.z >= 0) !== wantFront) continue;
    if (pose.alpha <= 0.002 || pose.r <= 0.05) continue;

    ctx.globalAlpha = pose.alpha;
    const tint = dust[i].tint;
    const s = sprites?.[tint];
    if (s && s.width > 0) {
      // Soft radial sprite extends to 2x visual core radius; drawR is the exact outer containment radius.
      const d = pose.r * 2;
      ctx.drawImage(s as CanvasImageSource, pose.x - pose.r, pose.y - pose.r, d, d);
    } else {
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
 * Draw the opaque avatar disc (solid backdrop-matched backing so transparent PNGs
 * occlude rear dust completely, followed by the clipped picture or initials and a subtle rim).
 */
export function drawAvatarDisc(
  ctx: CanvasRenderingContext2D,
  L: IndicatorV2Layout,
  pal: IndicatorV2Palette,
  img: HTMLImageElement | null,
  initials?: string,
): void {
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;

  // Opaque backing circle: guarantees rear dust never bleeds through transparent PNG avatars.
  ctx.fillStyle = rgbCss(pal.discFill);
  ctx.beginPath();
  ctx.arc(L.cx, L.cy, L.pictureR, 0, Math.PI * 2);
  ctx.fill();

  // Avatar picture or initials clipped cleanly to the disc.
  ctx.save();
  ctx.beginPath();
  ctx.arc(L.cx, L.cy, L.pictureR, 0, Math.PI * 2);
  ctx.clip();
  if (img) {
    ctx.drawImage(img, L.cx - L.pictureR, L.cy - L.pictureR, L.pictureR * 2, L.pictureR * 2);
  } else {
    const letters = (initials ?? '').trim().slice(0, 2);
    if (letters) {
      ctx.fillStyle = rgbCss(pal.mode === 'dark' ? pal.flare : pal.primary);
      ctx.font = `600 ${Math.round(L.pictureR * 0.78)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(letters, L.cx, L.cy);
    }
  }
  ctx.restore();

  // Subtle 1px rim ring so the avatar edge stays crisp against both rear and front dust.
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgbCss(pal.rimStroke, pal.mode === 'dark' ? 0.34 : 0.42);
  ctx.beginPath();
  ctx.arc(L.cx, L.cy, L.pictureR, 0, Math.PI * 2);
  ctx.stroke();
}

/**
 * Draw one complete Cosmic V2 frame. Exported for render tests and headless capture harnesses.
 * Strictly transparent background: no void, no sanctuary, no waveform bars or dots.
 */
export function drawFrameV2(
  ctx: CanvasRenderingContext2D,
  scene: SceneV2,
  clock: IndicatorClock,
  p: IndicatorProps,
  entry: PaletteEntryV2 | null,
  img: HTMLImageElement | null,
): void {
  const { layout: L, scale } = scene;
  const pal = entry?.palette ?? paletteV2FromColor(p.fallbackColor, p.highContrast);
  const sprites = entry?.sprites ?? null;
  const corona = coronaAlpha(clock);

  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width / scale, ctx.canvas.height / scale);

  // Evaluate every mote's 3D pose once into the pre-allocated scene pose buffer.
  evaluatePoses(scene.dust, scene.poses, L, clock, corona);

  // 1) Subtle avatar rim glow drawn UNDER the rear bucket so z = 0 swaps are exact.
  const glowR = Math.min(L.pictureR * 1.28, Math.min(L.rx, L.ry) * 0.96);
  const glowAlpha = (pal.mode === 'dark' ? 0.09 + 0.09 * clock.envSlow : 0.07 + 0.06 * clock.envSlow) * corona;
  const glow = ctx.createRadialGradient(L.cx, L.cy, L.pictureR * 0.88, L.cx, L.cy, glowR);
  glow.addColorStop(0, rgbCss(pal.primary, glowAlpha));
  glow.addColorStop(1, rgbCss(pal.primary, 0));
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(L.cx, L.cy, glowR, 0, Math.PI * 2);
  ctx.fill();

  // 2) Rear dust bucket (z < 0), drawn before the opaque avatar disc.
  drawDustBucket(ctx, scene, pal, sprites, 'rear');

  // 3) Opaque avatar disc: occludes rear dust completely.
  drawAvatarDisc(ctx, L, pal, img, p.initials);

  // 4) Front dust bucket (z >= 0), gliding over the outer avatar rim with face-safe caps.
  drawDustBucket(ctx, scene, pal, sprites, 'front');

  // 5) Calm amber approval beacon (when waiting on the person), strictly inside containment.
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
