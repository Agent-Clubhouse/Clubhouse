import type { KeyboardEvent } from 'react';

/** Arrow navigation for button-based radio groups with one roving Tab stop. */
export function moveRadio(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const { key } = event;
  const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled')];
  const index = radios.indexOf(event.target as HTMLButtonElement);
  if (index < 0 || radios.length < 2) return;
  event.preventDefault();
  event.stopPropagation();
  const next = radios[(index + step + radios.length) % radios.length];
  next.focus();
  next.click();
}
