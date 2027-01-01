import { useLayoutEffect, useState, type RefObject } from 'react';

/**
 * The element's layout width in pixels, kept current as it is resized. 0 until
 * measured, and where ResizeObserver is missing, so callers treat 0 as "wide".
 * `offsetWidth` ignores CSS transforms, so a zoomed canvas card reads its own size.
 * `active` names a mount that comes and goes: a change measures again.
 */
export function useElementWidth(ref: RefObject<HTMLElement | null>, active: unknown = true): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    // A hidden element measures 0; keep the last real width rather than flash the wide layout.
    const show = (next: number) => { if (next > 0) setWidth(Math.round(next)); };
    show(el.offsetWidth);
    const observer = new ResizeObserver((entries) => show(entries[0]?.contentRect.width ?? 0));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, active]);
  return width;
}
