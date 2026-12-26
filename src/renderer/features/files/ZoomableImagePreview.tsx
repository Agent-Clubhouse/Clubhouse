import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button';
import { isTextInputTarget } from '../../editing-keys';
import { PlusIcon } from '../agents/chat/icons';
import { usePreviewSize } from './usePreviewSize';

const MIN = 0.1;
const MAX = 8;
const STEP = 1.25;
interface View { scale: number | null; x: number; y: number }
const FIT: View = { scale: null, x: 0, y: 0 };

/** Pan from the center, stopping at either edge and centering axes that fit. */
function bounded(offset: number, overflow: number) {
  const limit = Math.max(0, overflow / 2);
  return Math.max(-limit, Math.min(limit, offset));
}

/** Even SVGs stay inside an img. The host supplies the existing data URL. */
export function ZoomableImagePreview({ src, alt }: { src: string; alt: string }) {
  const { ref, width, height } = usePreviewSize();
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState(FIT);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const ready = natural.width > 0 && natural.height > 0 && !failed;
  const fit = ready && width && height ? Math.min(1, width / natural.width, height / natural.height) : 1;
  const scale = view.scale ?? fit;
  const imageWidth = natural.width * scale;
  const imageHeight = natural.height * scale;
  const canPan = view.scale !== null && (imageWidth > width || imageHeight > height);

  const clamp = useCallback((scale: number, x: number, y: number) => ({
    scale,
    x: bounded(x, natural.width * scale - width),
    y: bounded(y, natural.height * scale - height),
  }), [natural, width, height]);

  // Even in manual zoom, resizing can make one or both axes fit again.
  useEffect(() => {
    setView(old => old.scale === null ? FIT : clamp(old.scale, old.x, old.y));
  }, [clamp]);

  const zoom = useCallback((factor: number, x = 0, y = 0) => {
    if (!ready) return;
    setView(old => {
      const from = old.scale ?? fit;
      // Fit may go below the manual minimum for very large images.
      if (from <= MIN && factor < 1) return old;
      const to = Math.max(MIN, Math.min(MAX, from * factor));
      // Keep the image pixel under the pointer at the same viewport coordinate.
      return clamp(to, x + (old.x - x) * to / from, y + (old.y - y) * to / from);
    });
  }, [clamp, fit, ready]);

  useEffect(() => {
    const viewport = ref.current!;
    const scope = viewport.closest<HTMLElement>('[data-file-preview]') ?? viewport.parentElement!;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || isTextInputTarget(event.target)) return;
      if (event.key === '+' || event.key === '=') zoom(STEP);
      else if (event.key === '-') zoom(1 / STEP);
      else if (event.key === '0') setView(FIT);
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = viewport.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      zoom(Math.exp(-event.deltaY * unit * 0.01), event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
    };
    // React's delegated wheel handler is passive and cannot cancel app zoom.
    viewport.addEventListener('wheel', onWheel, { passive: false });
    scope.addEventListener('keydown', onKey);
    return () => {
      viewport.removeEventListener('wheel', onWheel);
      scope.removeEventListener('keydown', onKey);
    };
  }, [ref, zoom]);

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0">
      <div role="group" aria-label="Image zoom" className="flex flex-wrap shrink-0 items-center gap-1 px-3 py-1.5 border-b border-surface-0 text-xs">
        <Button kind="quiet" aria-label="Zoom out" title="Zoom out (−)" icon={<span className="text-base">−</span>} disabled={!ready || scale <= MIN} onClick={() => zoom(1 / STEP)} />
        <output aria-label="Zoom level" className="w-12 text-center tabular-nums">{view.scale === null ? 'Fit' : `${Math.round(scale * 100)}%`}</output>
        <Button kind="quiet" aria-label="Zoom in" title="Zoom in (+)" icon={<PlusIcon />} disabled={!ready || scale >= MAX} onClick={() => zoom(STEP)} />
        <Button disabled={!ready} onClick={() => setView(view.scale === 1 ? FIT : { ...FIT, scale: 1 })}>{view.scale === 1 ? 'Fit' : '100%'}</Button>
        <Button kind="quiet" title="Reset zoom and pan (0)" disabled={!ready || view.scale === null} onClick={() => setView(FIT)}>Reset</Button>
        {ready && <span className="ml-auto text-ctp-subtext0 tabular-nums">{natural.width} × {natural.height}</span>}
      </div>
      <div
        ref={ref}
        role="group"
        aria-label="Image preview"
        tabIndex={0}
        className={`relative flex-1 min-h-0 overflow-hidden select-none touch-none bg-ctp-base focus-visible:outline-offset-[-2px] ${canPan ? 'cursor-grab active:cursor-grabbing' : view.scale === null ? 'cursor-zoom-in' : 'cursor-zoom-out'}`}
        style={{
          backgroundImage: 'conic-gradient(rgb(var(--ctp-surface0) / 0.55) 25%, transparent 0 50%, rgb(var(--ctp-surface0) / 0.55) 0 75%, transparent 0)',
          backgroundSize: '20px 20px',
        }}
        onDoubleClick={event => {
          if (view.scale !== null) { setView(FIT); return; }
          const rect = event.currentTarget.getBoundingClientRect();
          zoom((fit < 1 ? 1 : 2) / fit, event.clientX - rect.left - width / 2, event.clientY - rect.top - height / 2);
        }}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.currentTarget.focus({ preventScroll: true });
          if (!canPan) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (!start || start.id !== event.pointerId) return;
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          start.x = event.clientX;
          start.y = event.clientY;
          setView(old => old.scale === null ? FIT : clamp(old.scale, old.x + dx, old.y + dy));
        }}
        onPointerUp={event => {
          if (drag.current?.id !== event.pointerId) return;
          event.currentTarget.releasePointerCapture(event.pointerId);
          drag.current = null;
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          decoding="async"
          data-testid="chat-file-preview-image"
          className="absolute left-1/2 top-1/2 max-w-none"
          style={{
            width: imageWidth, height: imageHeight,
            transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px)`,
          }}
          onLoad={event => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            setFailed(!naturalWidth || !naturalHeight);
            setNatural({ width: naturalWidth, height: naturalHeight });
            setView(FIT);
          }}
          onError={() => setFailed(true)}
        />
        {!ready && <span role="status" className="absolute inset-0 grid place-items-center bg-ctp-base text-xs text-ctp-subtext0">
          {failed ? 'This image could not be displayed.' : 'Loading…'}
        </span>}
      </div>
    </div>
  );
}
