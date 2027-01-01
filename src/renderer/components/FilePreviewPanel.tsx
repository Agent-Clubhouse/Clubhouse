import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { agentPanelShortcutAllowed } from '../chrome/agentPanelStore';
import { useChromeStore } from '../chrome/chromeStore';
import { useFilePreviewStore } from '../stores/filePreviewStore';
import { isTextInputTarget } from '../editing-keys';
import { focusables, hasOpenModal, isInLayerPortal, isTopModal, pushModal, removeModal } from './layers';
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
  /** Put away but still mounted, so the document, guest and scroll position survive. */
  hidden?: boolean;
  children: ReactNode;
}

const RAIL = '[data-testid="agent-panel-rail"]';
const RAIL_BUTTONS = `${RAIL} button:not([data-file-preview-toggle])`;
const isRailToggle = (el: Element | null) => !!el?.closest('[data-file-preview-toggle]');

/**
 * The drawer stops short of the rail, so Tab goes round both: the drawer's controls, then the
 * rail's, and back. Only the ends of each are handled, so the browser still moves focus within them.
 */
function keepTabInDrawer(event: KeyboardEvent, drawer: HTMLElement) {
  const rail = document.querySelector<HTMLElement>(RAIL);
  const all = [...focusables(drawer), ...(rail ? focusables(rail) : [])];
  const active = document.activeElement;
  const at = all.findIndex(el => el === active);
  // An HTML guest, say: the browser knows where it sits between the controls.
  if (at < 0 && active !== drawer && (drawer.contains(active) || rail?.contains(active))) return;
  const last = all.length - 1;
  const next = event.shiftKey ? (at <= 0 ? last : at - 1) : (at === last ? 0 : at + 1);
  const wraps = at < 0 || next === (event.shiftKey ? last : 0);
  if (!wraps && drawer.contains(active) === drawer.contains(all[next])) return;
  event.preventDefault();
  (all[next] ?? drawer).focus();
}

/** Keep the preview (including the guest, editor or player) mounted across layout changes. */
export function FilePreviewPanel({ popout, close, hidden = false, children }: Props) {
  const panel = useRef<HTMLElement>(null);
  /** Where focus goes back to on close. The Preview rail item leaves with the preview, so never it. */
  const opener = useRef<HTMLElement | null>(null);
  /** Showing, with no dialog above it. */
  const ownsKeyboard = useRef<() => boolean>(() => false);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferred, setPreferred] = useState(savedWidth);
  const target = useFilePreviewStore(s => s.target);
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

  useEffect(() => {
    useFilePreviewStore.setState({ drawer });
  }, [drawer]);

  useLayoutEffect(() => {
    const root = panel.current!;
    if (hidden) {
      root.querySelectorAll<HTMLMediaElement>('audio, video').forEach(media => media.pause());
      return;
    }
    const previous = document.activeElement;
    // Shown from the rail: stay there, so pressing it again hides the preview.
    const fromRail = isRailToggle(previous);
    if (previous instanceof HTMLElement && previous !== document.body && !root.contains(previous) && !fromRail) opener.current = previous;
    // The panel itself, never its first control: that is Close. An agent sheet still on the
    // modal stack is on its way out, since a showing preview takes over from it.
    if (agentPanelShortcutAllowed() && !fromRail && !root.contains(previous) && (drawer || !isTextInputTarget(previous))) {
      root.focus({ preventScroll: true });
    }
    const token = Symbol('file-preview');
    if (drawer) pushModal(token, 'base');
    const active = () => drawer ? isTopModal(token) : !hasOpenModal();
    ownsKeyboard.current = active;
    const onKey = (event: KeyboardEvent) => {
      if (!active() || event.defaultPrevented || event.isComposing || isInLayerPortal(document.activeElement)) return;
      if (drawer && event.key === 'Tab') keepTabInDrawer(event, root);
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
      const focused = document.activeElement;
      // Closing takes the rail's Preview item away too, so it can't keep the focus either.
      const closing = useFilePreviewStore.getState().target === null;
      if (active() && (root.contains(focused) || (closing && isRailToggle(focused)))) {
        const back = opener.current;
        // There may be no opener, or it may have gone since (a closed menu, another agent's chat).
        const usable = back?.isConnected && !back.closest('[hidden], [inert]');
        (usable ? back : document.querySelector<HTMLElement>(RAIL_BUTTONS))?.focus({ preventScroll: true });
      }
      ownsKeyboard.current = () => false;
      if (drawer) removeModal(token);
    };
  }, [drawer, close, hidden]);

  // Following a link inside the preview replaces the link, and the focus would go with it.
  useLayoutEffect(() => {
    if (document.activeElement === document.body && ownsKeyboard.current()) panel.current?.focus({ preventScroll: true });
  }, [target]);

  return (
    <>
      {/* Stops short of the rail, so its Preview item can put the drawer away without closing it. */}
      {drawer && !hidden && <div className="fixed inset-0 z-dropdown-backdrop bg-ctp-crust/40" style={{ right: railWidth }} data-testid="file-preview-backdrop" onClick={close} />}
      <aside
        ref={panel}
        id="file-preview-panel"
        role={drawer ? 'dialog' : 'region'}
        aria-modal={(drawer && !hidden) || undefined}
        inert={hidden ? true : undefined}
        aria-label="File preview"
        // The rail stays usable beside the drawer, so count it as part of the modal dialog.
        aria-owns={drawer && !hidden && railWidth ? 'agent-panel-rail' : undefined}
        tabIndex={-1}
        data-testid="local-file-preview"
        data-file-preview=""
        style={{ width, right: drawer || hidden ? railWidth : undefined, paddingTop: underControls ? 38 : undefined }}
        className={`surface-opaque flex flex-col shrink-0 min-h-0 min-w-0 border-l border-surface-1 bg-ctp-base outline-none ${drawer ? 'fixed inset-y-0 z-dropdown shadow-2xl no-drag' : hidden ? 'absolute inset-y-0' : 'relative'} ${hidden ? 'invisible opacity-0 pointer-events-none' : ''}`}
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
