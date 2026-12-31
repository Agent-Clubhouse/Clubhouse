import { ReactNode, RefObject, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button';
import { focusables, isInLayerPortal, isTopModal, keepTabInside, pushModal, removeModal } from './layers';

/**
 * The app's dialog (#2014): chrome tokens, a 44px title row with a close
 * button, the body, and footer actions on the right. `role="dialog"` with
 * `aria-modal`, focus moves in on open (to `initialFocusRef`, an autofocused
 * field, or the first focusable control), Tab stays inside, Esc closes the
 * topmost open modal, and focus returns to where it was on close. All
 * dismissal paths block while busy and ask before discarding dirty work.
 * Footer/body render callbacks receive the same guard for Cancel controls.
 */

interface Props {
  open: boolean;
  /** Called after the dismissal guard allows closing. Successful actions may call it directly. */
  onClose: () => void;
  /** Legacy override for Esc and backdrop. Prefer `busy` and `dirty` for state-aware dismissal. */
  onDismiss?: () => void;
  /** Blocks every dismissal path while an operation is pending. */
  busy?: boolean;
  /** Every dismissal path asks to discard unsaved changes before closing. */
  dirty?: boolean;
  /** When provided, renders the 44px title row with the title and a close button. */
  title?: ReactNode;
  /** Accessible name when there's no title row. */
  'aria-label'?: string;
  /** The element that holds the dialog's explanation, read with its name when it opens. */
  'aria-describedby'?: string;
  /** Width class; defaults to w-[360px]. */
  width?: string;
  /** Fixed height class, so the panel keeps its size and place as its content changes; the body scrolls and the footer stays at the bottom. */
  height?: string;
  /** Darker backdrop for image/media dialogs. */
  backdrop?: 'default' | 'heavy';
  /** Optional data-testid for the backdrop overlay div. */
  backdropTestId?: string;
  /** Optional data-testid for the dialog panel. */
  testId?: string;
  /** Footer actions (usually `Button`s), right-aligned in a bar below the body. */
  footer?: ReactNode | ((dismiss: () => void) => ReactNode);
  /** `none` drops the body padding, for content that runs edge to edge. */
  padding?: 'default' | 'none';
  /** The element to focus on open. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode | ((dismiss: () => void) => ReactNode);
}

export function Modal(props: Props) {
  return props.open ? <OpenModal {...props} /> : null;
}

function OpenModal({
  onClose, onDismiss, busy = false, dirty = false, title, 'aria-label': ariaLabel, 'aria-describedby': ariaDescribedBy, width = 'w-[360px]', height, backdrop = 'default', backdropTestId, testId,
  footer, padding = 'default', initialFocusRef, children,
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  // A child's autoFocus runs before effects. Capture the opener once per mount.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const titleId = useId();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const requestDismiss = (close: () => void) => {
    if (busy) return;
    if (dirty) setConfirmDiscard(true);
    else close();
  };
  const requestClose = () => requestDismiss(onClose);
  const dismiss = () => requestDismiss(onDismiss ?? onClose);
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  useEffect(() => {
    const token = Symbol('modal');
    pushModal(token);
    const panel = panelRef.current;
    const active = document.activeElement as HTMLElement | null;
    const previous = panel?.contains(active) ? opener : active;
    if (panel && !panel.contains(active)) {
      const stops = focusables(panel);
      const target = initialFocusRef?.current ?? stops.find((el) => el.dataset.modalClose === undefined) ?? stops[0] ?? panel;
      target.focus();
    }

    const onKey = (e: KeyboardEvent) => {
      if (!isTopModal(token)) return;
      // A menu or tooltip over the modal handled this Esc (layers.ts).
      if (e.key === 'Escape') {
        if (!e.defaultPrevented && !e.isComposing && e.keyCode !== 229) dismissRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panelRef.current) return;
      // Focus in a menu or tooltip portaled from this modal counts as inside; the popup handles Tab.
      if (isInLayerPortal(document.activeElement)) return;
      keepTabInside(e, panelRef.current);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      removeModal(token);
      // Leave focus alone on StrictMode replay or if the action already moved it elsewhere.
      if (previous?.isConnected && document.activeElement === document.body) previous.focus?.();
    };
    // initialFocusRef is read once, on open.
  }, [opener]);

  return createPortal(
    <div
      className={`fixed inset-0 z-modal flex items-center justify-center ${backdrop === 'heavy' ? 'bg-ctp-crust/80' : 'bg-ctp-crust/55'}`}
      onClick={(e) => { e.stopPropagation(); dismiss(); }}
      data-testid={backdropTestId}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : ariaLabel}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        data-testid={testId}
        className={`flex flex-col max-h-[calc(100vh-48px)] bg-ctp-base border border-surface-1 rounded-[10px] shadow-2xl overflow-hidden outline-none ${width} ${height ?? ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <div className="flex-shrink-0 flex items-center gap-2 h-11 pl-4 pr-2.5 border-b border-surface-0">
            <h2 id={titleId} className="min-w-0 truncate text-[13px] font-semibold text-ctp-text">{title}</h2>
            <button
              type="button"
              onClick={requestClose}
              disabled={busy}
              data-modal-close=""
              className="ml-auto flex-shrink-0 w-7 h-7 flex items-center justify-center rounded-md text-ctp-overlay1 hover:text-ctp-text hover:bg-surface-0 transition-colors"
              aria-label="Close"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        )}
        <div className={`min-h-0 overflow-auto ${height ? 'flex-1' : ''} ${padding === 'none' ? '' : 'p-4'}`}>
          {typeof children === 'function' ? children(requestClose) : children}
        </div>
        {footer && (
          <div className="flex-shrink-0 flex flex-wrap items-center justify-end gap-2 px-4 py-2.5 border-t border-surface-0 bg-ctp-mantle">
            {typeof footer === 'function' ? footer(requestClose) : footer}
          </div>
        )}
      </div>
      {confirmDiscard && (
        <Modal
          open
          onClose={() => setConfirmDiscard(false)}
          busy={busy}
          title="Discard changes?"
          footer={<>
            <Button onClick={() => setConfirmDiscard(false)} disabled={busy}>Keep editing</Button>
            <Button kind="danger-solid" disabled={busy} onClick={() => {
              if (busy) return;
              setConfirmDiscard(false);
              onClose();
            }}>Discard changes</Button>
          </>}
        >
          <p className="text-sm text-ctp-subtext1">Your unsaved changes will be lost.</p>
        </Modal>
      )}
    </div>,
    document.body,
  );
}
