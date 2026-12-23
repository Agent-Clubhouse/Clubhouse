import type { ButtonHTMLAttributes } from 'react';
import { Tooltip } from '../../../components/Tooltip';

/** An icon button with a tooltip, for card title bars and the canvas toolbar. `size` is its Tailwind width and height. */
export function CanvasIconButton({ tooltip, label = tooltip, active = false, size, testId, children, ...button }: {
  tooltip: string;
  label?: string;
  active?: boolean;
  size: string;
  testId: string;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <Tooltip content={tooltip}>
      <button
        className={`${size} flex items-center justify-center rounded-md transition-colors ${
          active ? 'text-ctp-text bg-surface-0' : 'text-ctp-overlay1 hover:bg-surface-0 hover:text-ctp-text'
        }`}
        aria-label={label}
        data-testid={testId}
        {...button}
      >
        {children}
      </button>
    </Tooltip>
  );
}

export function CenterIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <circle cx="12" cy="12" r="3" />
      <line x1="12" y1="2" x2="12" y2="6" />
      <line x1="12" y1="18" x2="12" y2="22" />
      <line x1="2" y1="12" x2="6" y2="12" />
      <line x1="18" y1="12" x2="22" y2="12" />
    </svg>
  );
}

export function AnchorIcon({ size, strokeWidth = 2, className }: { size: number; strokeWidth?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="12" cy="5" r="3" />
      <line x1="12" y1="8" x2="12" y2="22" />
      <path d="M5 12H2a10 10 0 0 0 20 0h-3" />
    </svg>
  );
}

export function WireIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <circle cx="5" cy="12" r="3" />
      <circle cx="19" cy="12" r="3" />
      <line x1="8" y1="12" x2="16" y2="12" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}
