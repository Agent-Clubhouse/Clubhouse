import { useEffect, useRef, useState } from 'react';
import { useToastStore, VISIBLE_TOAST_LIMIT, type Toast } from '../stores/toastStore';
import { Button } from './Button';

const AUTO_DISMISS_MS = 8000;

function ToastItem({ toast }: { toast: Toast }) {
  const removeToast = useToastStore((s) => s.removeToast);
  const remaining = useRef(AUTO_DISMISS_MS);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const paused = hovered || focused || hidden;

  useEffect(() => {
    const visibility = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);

  useEffect(() => {
    if (paused) return;
    const started = Date.now();
    const timer = setTimeout(() => removeToast(toast.id), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - started));
    };
  }, [toast.id, removeToast, paused]);

  return (
    <div
      role={toast.type === 'error' ? 'alert' : 'status'}
      aria-live={toast.type === 'error' ? 'assertive' : 'polite'}
      aria-atomic="true"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
      data-testid="toast-message"
      data-type={toast.type}
      className="flex items-center gap-2.5 min-h-10 w-80 max-w-[calc(100vw-32px)] py-1.5 pl-3 pr-1.5 rounded-lg border border-surface-1 bg-ctp-mantle shadow-xl text-[13px] text-ctp-text"
    >
      <span className={`w-2 h-2 rounded-full flex-shrink-0 ${toast.type === 'error' ? 'bg-ctp-error' : 'bg-ctp-info'}`} aria-hidden="true" />
      <span className="flex-1 min-w-0 break-words">{toast.message}</span>
      {toast.action && (
        <Button
          kind="ghost"
          data-testid="toast-action"
          onClick={() => {
            toast.action?.onClick();
            removeToast(toast.id);
          }}
        >
          {toast.action.label}
        </Button>
      )}
      <Button
        kind="quiet"
        aria-label="Dismiss notification"
        onClick={() => removeToast(toast.id)}
        data-testid="toast-dismiss"
        icon={
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        }
      />
    </div>
  );
}

export function ToastContainer() {
  const toasts = useToastStore((s) => s.toasts);
  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-toast flex flex-col gap-2" data-testid="toast-container">
      {toasts.slice(0, VISIBLE_TOAST_LIMIT).map((t) => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  );
}
