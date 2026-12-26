/**
 * Shared bookkeeping for the overlay components (Modal, PopupMenu, Tooltip).
 *
 * Esc: popups (menus, tooltips) listen in the capture phase and call
 * `preventDefault()` when they handle Esc; a Modal ignores Esc events that are
 * already `defaultPrevented`, so one press dismisses one layer.
 *
 * Focus: popups portal to <body> outside a Modal's panel, so they carry
 * LAYER_PORTAL_ATTR and an open Modal treats focus inside them as its own.
 */

export const LAYER_PORTAL_ATTR = 'data-layer-portal';

/** Open modals, innermost last. */
const modalStack: symbol[] = [];

/** Responsive shells belong below dialogs that may already be open when the shell becomes modal. */
export function pushModal(token: symbol, placement: 'top' | 'base' = 'top'): void {
  if (placement === 'base') modalStack.unshift(token);
  else modalStack.push(token);
}

export function removeModal(token: symbol): void {
  const i = modalStack.indexOf(token);
  if (i >= 0) modalStack.splice(i, 1);
}

export function isTopModal(token: symbol): boolean { return modalStack[modalStack.length - 1] === token; }

export function hasOpenModal(): boolean { return modalStack.length > 0; }

export function isInLayerPortal(el: Element | null): boolean {
  return !!el?.closest(`[${LAYER_PORTAL_ATTR}]`);
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

export function focusables(root: HTMLElement): HTMLElement[] {
  // Native controls can match FOCUSABLE even when excluded from sequential navigation.
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) =>
    !(el.hasAttribute('tabindex') && el.tabIndex < 0) &&
    !el.matches(':disabled, input[type="hidden"]') &&
    !el.closest('[inert], [hidden]') &&
    el.checkVisibility?.({ visibilityProperty: true }) !== false);
}

/** Tab past either end of a dialog goes round to its other end, and Tab from outside comes back in. */
export function keepTabInside(e: KeyboardEvent, dialog: HTMLElement): void {
  const all = focusables(dialog);
  if (all.length === 0) { e.preventDefault(); dialog.focus(); return; }
  const first = all[0];
  const last = all[all.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === dialog || active === first || !dialog.contains(active))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (active === last || !dialog.contains(active))) { e.preventDefault(); first.focus(); }
}

/** Up, Down, Home and End move focus through a vertical list's `items`, wrapping at its ends. */
export function moveListFocus(e: { key: string; preventDefault(): void }, items: HTMLElement[]): void {
  const at = items.indexOf(document.activeElement as HTMLElement);
  const targets: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 };
  if (!(e.key in targets)) return;
  e.preventDefault();
  items[(targets[e.key] + items.length) % items.length]?.focus();
}
