/**
 * A call screen's keyboard behaviour, for the 1:1 screen and the group
 * screen: it takes focus when it opens, keeps Tab on itself, and takes focus
 * back when the focused control goes away under the person.
 */
import { useEffect, useRef, type KeyboardEvent } from 'react';

/** What Tab can reach, as the app's Modal counts it: enabled controls and tab stops, outside anything inert. */
const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => !el.closest('[inert]'));
}

export function useCallScreenFocus() {
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => { region.current?.focus({ preventScroll: true }); }, []);

  // When the focused control goes away under the person (an approval answered by
  // its click, so its card unmounts), focus comes back to the screen instead of
  // dropping to the page behind it, so Tab still starts on the screen. Focus
  // that moved somewhere else on purpose (a dialog over the screen) is left alone.
  useEffect(() => {
    const root = region.current;
    if (!root || typeof MutationObserver !== 'function') return undefined;
    let inside = root.contains(document.activeElement);
    const onIn = () => { inside = true; };
    const onOut = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (to) { if (!root.contains(to)) inside = false; return; }
      // Focus went nowhere: a click outside leaves it there, but a control removed from the screen doesn't.
      const from = e.target as Node;
      queueMicrotask(() => { if (from.isConnected) inside = false; });
    };
    root.addEventListener('focusin', onIn);
    root.addEventListener('focusout', onOut);
    const observer = new MutationObserver(() => {
      const active = document.activeElement;
      if (inside && (!active || active === document.body || !active.isConnected)) root.focus({ preventScroll: true });
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      root.removeEventListener('focusin', onIn);
      root.removeEventListener('focusout', onOut);
    };
  }, []);

  // Tab and Shift-Tab stay on the call screen while it is up: past the last control
  // back to the first, and before the first round to the last. A dialog over it
  // (portaled outside, such as an approval's review) keeps its own focus.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const root = region.current;
    if (e.key !== 'Tab' || e.defaultPrevented || !root) return;
    const all = tabbables(root);
    if (all.length === 0) { e.preventDefault(); root.focus(); return; }
    const first = all[0];
    const last = all[all.length - 1];
    const active = document.activeElement;
    // The screen itself (focused when it opens) counts as before the first control.
    if (e.shiftKey && (active === first || active === root)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || active === root)) { e.preventDefault(); first.focus(); }
  };

  return { region, onKeyDown };
}
