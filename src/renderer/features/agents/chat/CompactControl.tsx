import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { ChevronDown, CheckIcon } from './icons';

/** Shared composer presentation: 26px icon/value/chevron triggers, neutral selection
 * marks, a viewport-bounded action summary, and named secondary evidence.
 * Form controls use dialogs; model/effort/Behavior choices use radio menus.
 * State changes remain owned by each control. */
export const compactTriggerClass = 'h-[26px] min-w-0 max-w-full overflow-hidden inline-flex items-center gap-1.5 px-2.5 rounded-md bg-surface-0 text-ctp-subtext1 text-[12px] whitespace-nowrap hover:bg-surface-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-overlay1 disabled:opacity-50 disabled:cursor-default';
export function CompactControlTrigger({ icon, children, className = '', ...props }: ComponentProps<'button'> & { icon: ReactNode }) {
  const id = useId();
  const buttonId = props.id ?? id;
  return <button type="button" id={buttonId} aria-controls={props['aria-expanded'] ? `${buttonId}-popover` : undefined} className={`${compactTriggerClass} ${className}`} {...props}>
    {icon}<span className="truncate min-w-0">{children}</span><ChevronDown className="text-ctp-overlay1" />
  </button>;
}
export const controlFieldClass = 'h-7 w-full rounded-md border border-surface-1 bg-ctp-base px-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-overlay1 disabled:opacity-50';
export const controlOptionClass = (selected: boolean) => `w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-left text-[12.5px] text-ctp-text disabled:opacity-50 ${selected ? 'bg-surface-0' : 'hover:bg-surface-0'}`;
export function ControlSelection({ selected }: { selected: boolean }) {
  return <span className="w-3 flex-shrink-0" aria-hidden="true">{selected && <CheckIcon size={12} />}</span>;
}
/** One choice of a radio menu: its mark, then `children`. */
export function ControlOption({ selected, children, ...props }: ComponentProps<'button'> & { selected: boolean }) {
  return <button type="button" role="menuitemradio" aria-checked={selected} className={controlOptionClass(selected)} {...props}>
    <ControlSelection selected={selected} />{children}
  </button>;
}
export function ControlDetails({ label, children }: { label: string; children: ReactNode }) {
  return <details className="px-2 py-1 text-xs text-ctp-overlay1"><summary className="cursor-pointer rounded focus-visible:outline focus-visible:outline-2">{label}</summary><div className="pt-2 flex flex-col gap-1.5">{children}</div></details>;
}

/** Fixed, viewport-bounded layout, with form or menu semantics chosen by the caller. */
export function ControlPopover({ label, summary, role = 'dialog', trigger, onClose, children, testId, busy, descriptionId }: {
  label: string; summary: string; role?: 'dialog' | 'menu'; trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void; children: ReactNode; testId?: string; busy?: boolean; descriptionId?: string;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 12, top: 12 });
  const close = useRef(onClose); close.current = onClose;
  useLayoutEffect(() => {
    const element = panel.current;
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect || !element) return;
      const height = element.getBoundingClientRect().height;
      setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - element.getBoundingClientRect().width - 12)),
        top: Math.max(12, rect.top >= height + 20 ? rect.top - height - 8 : Math.min(rect.bottom + 8, window.innerHeight - height - 12)) });
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (element) observer?.observe(element);
    const first = element?.querySelector<HTMLElement>('select:not([disabled])')
      ?? element?.querySelector<HTMLElement>('[aria-checked="true"]:not([disabled])')
      ?? element?.querySelector<HTMLElement>('button:not([disabled]), summary');
    (first ?? element)?.focus();
    const outside = (event: MouseEvent) => { if (!element?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) close.current(); };
    window.addEventListener('mousedown', outside);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer?.disconnect(); window.removeEventListener('mousedown', outside); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true);
      if (element?.contains(document.activeElement) || document.activeElement === document.body) trigger.current?.focus();
    };
  }, [trigger]);
  return <div ref={panel} id={trigger.current ? `${trigger.current.id}-popover` : undefined} role={role} aria-label={label} aria-describedby={descriptionId} aria-busy={busy || undefined} tabIndex={-1} data-testid={testId}
    className="fixed w-[320px] max-w-[calc(100vw-24px)] max-h-[calc(100vh-24px)] overflow-y-auto rounded-lg border border-surface-1 bg-ctp-crust shadow-xl p-1.5 z-dropdown flex flex-col gap-1 text-xs text-ctp-subtext1"
    style={position} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); }
      const menu = (event.target as HTMLElement).closest('[role="menu"]');
      if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...(menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])'))];
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    }}>
    <p className="px-2 py-1.5 text-[12px] text-ctp-text">{summary}</p>
    {children}
  </div>;
}
