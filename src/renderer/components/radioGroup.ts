import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';

/** Rove from the focused item, leaving nested controls (such as a tab's rename input) alone. */
function moveRoving(event: KeyboardEvent<HTMLElement>, role: 'radio' | 'tab') {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const { key } = event;
  const forward = key === 'ArrowRight' || (role === 'radio' && key === 'ArrowDown');
  const backward = key === 'ArrowLeft' || (role === 'radio' && key === 'ArrowUp');
  if (!forward && !backward && key !== 'Home' && key !== 'End') return;

  const selector = role === 'radio' ? 'button[role="radio"]:enabled' : '[role="tab"]:not(:disabled)';
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(`${selector}:not([aria-disabled="true"])`)];
  const index = items.indexOf(event.target as HTMLElement);
  if (index < 0 || items.length < 2) return;
  event.preventDefault();
  event.stopPropagation();
  const next = key === 'Home' ? items[0] : key === 'End' ? items[items.length - 1]
    : items[(index + (forward ? 1 : -1) + items.length) % items.length];
  if (next === event.target && next.getAttribute(role === 'radio' ? 'aria-checked' : 'aria-selected') === 'true') return;
  next.focus();
  next.click();
}

export function moveRadio(event: KeyboardEvent<HTMLElement>) {
  moveRoving(event, 'radio');
}

export function moveTab(event: KeyboardEvent<HTMLElement>) {
  moveRoving(event, 'tab');
}

/** Chromium blurs a focused radio when a pending save disables the group. */
export function useRadioGroupFocus(saving: boolean) {
  const group = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (saving) {
      previous.current = active instanceof HTMLElement && group.current?.contains(active) ? active : null;
    } else {
      if (active === document.body) previous.current?.focus();
      previous.current = null;
    }
  }, [saving]);
  return group;
}
