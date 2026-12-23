import type { ComponentProps, ReactNode } from 'react';

// Literal class strings so Tailwind can see every variant it needs to generate.
const TONES = {
  peach: {
    bar: 'bg-ctp-peach/10 border-ctp-peach/20 text-ctp-peach',
    action: 'bg-ctp-peach/20 hover:bg-ctp-peach/30',
    quiet: 'text-ctp-peach/50 hover:text-ctp-peach',
  },
  info: {
    bar: 'bg-ctp-info/10 border-ctp-info/20 text-ctp-info',
    action: 'bg-ctp-info/20 hover:bg-ctp-info/30',
    quiet: 'text-ctp-info/50 hover:text-ctp-info',
  },
  success: {
    bar: 'bg-ctp-success/10 border-ctp-success/20 text-ctp-success',
    action: 'bg-ctp-success/20 hover:bg-ctp-success/30',
    quiet: 'text-ctp-success/50 hover:text-ctp-success',
  },
  warning: {
    bar: 'bg-ctp-warning/10 border-ctp-warning/20 text-ctp-warning',
    action: 'bg-ctp-warning/20 hover:bg-ctp-warning/30',
    quiet: 'text-ctp-warning/50 hover:text-ctp-warning',
  },
  error: {
    bar: 'bg-ctp-error/10 border-ctp-error/20 text-ctp-error',
    action: 'bg-ctp-error/20 hover:bg-ctp-error/30',
    quiet: 'text-ctp-error/50 hover:text-ctp-error',
  },
  neutral: {
    bar: 'bg-ctp-overlay0/10 border-ctp-overlay0/20 text-ctp-subtext0',
    action: 'bg-ctp-overlay0/20 hover:bg-ctp-overlay0/30',
    quiet: 'text-ctp-overlay0/50 hover:text-ctp-subtext0',
  },
} as const;

export type NoticeBarTone = keyof typeof TONES;

const ICONS = {
  info: <><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></>,
  warning: <><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></>,
  blocked: <><circle cx="12" cy="12" r="10" /><line x1="15" y1="9" x2="9" y2="15" /><line x1="9" y1="9" x2="15" y2="15" /></>,
  package: <><path d="M16.5 9.4 7.55 4.24" /><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /><polyline points="3.29 7 12 12 20.71 7" /><line x1="12" y1="22" x2="12" y2="12" /></>,
};

/** An app-wide notice as a full-width strip, the classic form of NoticeCard. */
export function NoticeBar({ tone, icon, children, actions, onDismiss, testId, messageTestId, dismissTestId }: {
  tone: NoticeBarTone;
  icon: keyof typeof ICONS;
  children: ReactNode;
  /** `NoticeBarButton`s, before the dismiss button. */
  actions?: ReactNode;
  onDismiss: () => void;
  testId?: string;
  messageTestId?: string;
  dismissTestId?: string;
}) {
  return (
    <div className={`flex-shrink-0 flex items-center gap-3 px-4 py-2 border-b ${TONES[tone].bar} text-sm`} data-testid={testId}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0">
        {ICONS[icon]}
      </svg>
      <span className="flex-1" data-testid={messageTestId}>{children}</span>
      {actions}
      <button onClick={onDismiss} className={`${TONES[tone].quiet} transition-colors cursor-pointer px-1`} data-testid={dismissTestId}>x</button>
    </div>
  );
}

export function NoticeBarButton({ tone, quiet, className = '', ...button }: ComponentProps<'button'> & { tone: NoticeBarTone; quiet?: boolean }) {
  const look = quiet ? `${TONES[tone].quiet} px-2` : `px-3 py-1 rounded ${TONES[tone].action}`;
  return <button {...button} className={`${look} text-xs transition-colors cursor-pointer ${className}`} />;
}
