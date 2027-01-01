import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useChromeStore } from '../chrome/chromeStore';
import { isTextInputTarget } from '../editing-keys';
import { hasOpenModal, isInLayerPortal, isTopModal, keepTabInside, pushModal, removeModal } from './layers';
import { FilePreviewRailWidth } from './FilePreviewPanel.layout';

const WIDTH_KEY = 'clubhouse-file-preview-width';
const DEFAULT_WIDTH = 512;
const MIN_WIDTH = 320;

function savedWidth() {
  try {
    const value = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isSafeInteger(value) && value >= MIN_WIDTH) return value;
  } catch {
    // telemetry-exempt: an optional layout preference can always fall back to the default.
  }
  return DEFAULT_WIDTH;
}

function rememberWidth(width: number) {
  try {
    localStorage.setItem(WIDTH_KEY, String(width));
  } catch {
    // telemetry-exempt: resizing still works in memory when storage is unavailable.
  }
}

interface Props {
  popout?: boolean;
  close: () => void;
  children: ReactNode;
}

/** Keep the preview (including the guest, editor or player) mounted across layout changes. */
export function FilePreviewPanel({ popout, close, children }: Props) {
  const panel = useRef<HTMLElement>(null);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferred, setPreferred] = useState(savedWidth);
  const railWidth = useContext(FilePreviewRailWidth);
  const rightEdge = viewport - railWidth;
  const sidebar = useChromeStore(s => s.sidebarCollapsed || s.narrowWindow ? 0 : s.sidebarWidth);
  // Reserve a 320px conversation, plus any sidebar and rail in the main window.
  const available = rightEdge - 320 - (popout ? 0 : sidebar + 5);
  const drawer = viewport < 900 || available < MIN_WIDTH;
  const max = Math.min(available, Math.floor(viewport * 0.68));
  const width = drawer ? Math.max(0, Math.min(rightEdge - 24, DEFAULT_WIDTH)) : Math.min(max, preferred);
  // Native caption buttons sit above renderer content. macOS puts them on the left.
  const underControls = drawer && (window.clubhouse.platform !== 'darwin' || viewport - width < 78);
  const clamp = (pixels: number) => Math.round(Math.min(max, Math.max(MIN_WIDTH, pixels)));
  const resize = (pixels: number) => {
    setPreferred(pixels);
    rememberWidth(pixels);
  };

  useEffect(() => {
    const measure = () => setViewport(window.innerWidth);
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  useLayoutEffect(() => {
    const root = panel.current!;
    const previous = document.activeElement;
    if (!hasOpenModal() && (drawer || !isTextInputTarget(previous))) {
      const initial = drawer ? root.querySelector('button') : root;
      initial?.focus({ preventScroll: true });
    }
    const token = Symbol('file-preview');
    if (drawer) pushModal(token, 'base');
    const active = () => drawer ? isTopModal(token) : !hasOpenModal();
    const onKey = (event: KeyboardEvent) => {
      if (!active() || event.defaultPrevented || event.isComposing || isInLayerPortal(document.activeElement)) return;
      if (drawer && event.key === 'Tab') keepTabInside(event, root);
      if (event.key !== 'Escape') return;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (isTextInputTarget(target) || target?.closest('select, [role="menu"]')) return;
      const dialog = target?.closest('[role="dialog"], [role="alertdialog"]');
      if (dialog && dialog !== root) return;
      event.preventDefault();
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (active() && root.contains(document.activeElement) && previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
      if (drawer) removeModal(token);
    };
  }, [drawer, close]);

  return (
    <>
      {drawer && <div className="fixed inset-0 z-dropdown-backdrop bg-ctp-crust/40" data-testid="file-preview-backdrop" onClick={close} />}
      <aside
        ref={panel}
        role={drawer ? 'dialog' : 'region'}
        aria-modal={drawer || undefined}
        aria-label="File preview"
        tabIndex={-1}
        data-testid="local-file-preview"
        data-file-preview=""
        style={{ width, right: drawer ? railWidth : undefined, paddingTop: underControls ? 38 : undefined }}
        className={`surface-opaque flex flex-col shrink-0 min-h-0 min-w-0 border-l border-surface-1 bg-ctp-base outline-none ${drawer ? 'fixed inset-y-0 z-dropdown shadow-2xl no-drag' : 'relative'}`}
      >
        {!drawer && <div
          role="separator"
          tabIndex={0}
          aria-label="Resize file preview"
          aria-orientation="vertical"
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={max}
          aria-valuenow={width}
          title="Drag to resize · Double-click to reset"
          className="absolute inset-y-0 -left-1 w-2 z-raised cursor-col-resize touch-none select-none focus-ring
            after:absolute after:inset-y-0 after:left-1 after:w-px hover:after:bg-surface-2 active:after:bg-surface-2"
          onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'].includes(event.key)) return;
            event.preventDefault();
            if (event.key === 'Home') resize(MIN_WIDTH);
            else if (event.key === 'End') resize(max);
            else if (event.key === 'Enter') resize(DEFAULT_WIDTH);
            else resize(clamp(width + (event.key === 'ArrowLeft' ? 20 : -20)));
          }}
          onDoubleClick={() => resize(DEFAULT_WIDTH)}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) setPreferred(clamp(rightEdge - event.clientX));
          }}
          onPointerUp={event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onLostPointerCapture={() => rememberWidth(preferred)}
        />}
        {children}
      </aside>
    </>
  );
}
