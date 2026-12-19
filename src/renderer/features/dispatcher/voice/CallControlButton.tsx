import type { ComponentProps, ReactNode } from 'react';

/**
 * A round call button: 64px, a 1px border, no shadow. Keyboard focus draws a
 * 2px accent outline 3px outside the circle.
 */
const CIRCLE = 'w-16 h-16 rounded-full border flex items-center justify-center transition-colors group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:outline-offset-[3px] group-focus-visible:outline-ctp-accent';

const TONE = {
  plain: 'bg-surface-0 text-ctp-text border-surface-1 group-hover:bg-surface-1',
  pressed: 'bg-ctp-text text-ctp-base border-ctp-text',
  end: 'bg-ctp-error text-ctp-base border-ctp-error group-hover:bg-ctp-error/90',
};

/** A call screen's control: the circle with its icon, and the word under it. */
export function CallControlButton({ label, icon, tone = 'plain', ...rest }: ComponentProps<'button'> & {
  label: string;
  icon: ReactNode;
  tone?: keyof typeof TONE;
}) {
  return (
    <button type="button" className="group flex flex-col items-center gap-2 focus:outline-none" {...rest}>
      <span className={`${CIRCLE} ${TONE[tone]}`} aria-hidden="true">{icon}</span>
      <span className="text-xs text-ctp-subtext1">{label}</span>
    </button>
  );
}
