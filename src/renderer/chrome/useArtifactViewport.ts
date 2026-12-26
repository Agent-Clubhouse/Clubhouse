import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { AgentArtifactFrame, AgentArtifactRect } from '../../shared/agent-artifact-types';

const overlays = '[data-file-preview], [data-layer-portal], [aria-modal="true"], [role="menu"], [popover]:popover-open';

/** Native views paint above the host DOM. Detach before an overlay can obscure
 * the viewport. Only a transition to frozen needs a capture, never live input. */
export function useArtifactViewport(
  viewport: RefObject<HTMLDivElement | null>, view: string | null, active: boolean, covered: boolean,
  unavailable: () => void,
) {
  const api = window.clubhouse.agentArtifact;
  const [frame, setFrame] = useState<AgentArtifactFrame | null>(null);
  const update = useRef<() => void>(undefined);
  const state = useRef({ active, covered, unavailable });

  useLayoutEffect(() => {
    state.current = { active, covered, unavailable };
    update.current?.();
  }, [active, covered, unavailable]);

  useLayoutEffect(() => {
    const element = viewport.current;
    setFrame(null);
    if (!view || !element) return;
    let previous: AgentArtifactRect | null | undefined;
    let revision = 0;
    let lastScale = 0;
    let retry: number | undefined;
    const freeze = async (bounds: AgentArtifactRect, serial: number, retries = 2) => {
      try {
        const pixels = await api.frame(view, bounds.width, bounds.height);
        if (serial === revision) setFrame(pixels);
      } catch {
        // telemetry-exempt: a quick menu toggle can overlap the bounded native capture.
        if (serial !== revision) return;
        if (retries) retry = window.setTimeout(() => { void freeze(bounds, serial, retries - 1); }, 250);
        else if (state.current.active) state.current.unavailable();
      }
    };
    const measure = () => {
      if (!state.current.active && previous === null) return;
      const rect = element.getBoundingClientRect();
      const x = Math.round(rect.left), y = Math.round(rect.top);
      const bounds = { x, y, width: Math.round(rect.right) - x, height: Math.round(rect.bottom) - y };
      const hidden = !state.current.active || document.hidden || state.current.covered ||
        bounds.width <= 0 || bounds.height <= 0 || x < 0 || y < 0 || element.closest('[hidden],[inert]') ||
        (element.checkVisibility && !element.checkVisibility({ checkVisibilityCSS: true })) ||
        Array.from(document.querySelectorAll(overlays)).some(node => !node.contains(element) && !node.closest('[hidden]') &&
          (!node.checkVisibility || node.checkVisibility({ checkVisibilityCSS: true })));
      const next = hidden ? null : bounds;
      if (previous === next || (previous && next && lastScale === window.devicePixelRatio && previous.x === x && previous.y === y &&
        previous.width === bounds.width && previous.height === bounds.height)) return;
      const serial = ++revision;
      window.clearTimeout(retry);
      if (!next && previous) void freeze(previous, serial);
      else if (!next && state.current.active && bounds.width > 0 && bounds.height > 0) void freeze(bounds, serial);
      else if (next) setFrame(null);
      previous = next;
      lastScale = window.devicePixelRatio;
      void api.setBounds(view, next).catch(() => {
        // telemetry-exempt: only a current attach failure affects the visible view.
        if (next && serial === revision) state.current.unavailable();
      });
    };
    update.current = measure;
    measure();
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    resize?.observe(element);
    // Sibling drawers, portaled menus and ancestor changes can move or cover a
    // viewport without resizing it. Coalesce DOM churn into one layout read.
    let scheduled: number | undefined;
    const schedule = () => {
      scheduled ??= requestAnimationFrame(() => { scheduled = undefined; measure(); });
    };
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'inert', 'aria-modal', 'data-file-preview'] });
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', schedule, true);
    document.addEventListener('visibilitychange', measure);
    document.addEventListener('toggle', schedule, true);
    return () => {
      revision++;
      update.current = undefined;
      if (scheduled !== undefined) cancelAnimationFrame(scheduled);
      window.clearTimeout(retry);
      mutations.disconnect();
      resize?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', schedule, true);
      document.removeEventListener('visibilitychange', measure);
      document.removeEventListener('toggle', schedule, true);
      if (previous) void api.setBounds(view, null).catch(() => {}); // telemetry-exempt: close also detaches retired views.
    };
  }, [api, view, viewport]);
  return frame;
}
