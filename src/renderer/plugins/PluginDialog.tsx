import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';

import type { ApprovalDialogAction, ApprovalDialogOptions, ConfirmDialogOptions } from '../../shared/plugin-types';

// ── Types ──────────────────────────────────────────────────────────────

interface InputDialogProps {
  prompt: string;
  defaultValue: string;
  onResolve: (value: string | null) => void;
  trustedOnly?: boolean;
}

interface ConfirmDialogProps {
  message: string;
  options?: ConfirmDialogOptions;
  onResolve: (confirmed: boolean) => void;
  trustedOnly?: boolean;
}

interface ApprovalDialogProps {
  options: ApprovalDialogOptions;
  onResolve: (value: string | null) => void;
  trustedOnly?: boolean;
}

/** Options for how a host dialog may be answered. */
export interface PluginDialogMountOptions {
  /**
   * Answer only from a trusted user event (a real click or key press). A
   * synthetic `dispatchEvent` leaves the dialog open and unresolved. Used for
   * isolated plugins (#4939); in-process plugins keep the default (`false`).
   */
  trustedOnly?: boolean;
}

/** True for a real user event; React synthetic events carry the DOM event as `nativeEvent`. */
export function isTrustedUserEvent(event: Event | { nativeEvent?: Event } | null | undefined): boolean {
  if (!event) return false;
  const native = 'nativeEvent' in event && event.nativeEvent ? event.nativeEvent : (event as Event);
  return native.isTrusted === true;
}

function ownsEnter(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('button, a, input, select, textarea, [role="button"]') !== null;
}

// ── InputDialog ────────────────────────────────────────────────────────

function InputDialog({ prompt, defaultValue, onResolve, trustedOnly = false }: InputDialogProps) {
  const [value, setValue] = useState(defaultValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const resolved = useRef(false);

  const resolveFrom = useCallback((event: Event | { nativeEvent?: Event }, result: string | null) => {
    if (resolved.current) return;
    if (trustedOnly && !isTrustedUserEvent(event)) return;
    resolved.current = true;
    onResolve(result);
  }, [onResolve, trustedOnly]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <div
      className="fixed inset-0 z-canvas-dialog flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={(e) => resolveFrom(e, null)}
      data-testid="plugin-dialog-overlay"
    >
      <div
        className="bg-ctp-mantle border border-surface-1 rounded-xl shadow-2xl w-[400px] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        data-testid="plugin-dialog"
      >
        <div className="px-4 py-3 border-b border-surface-0">
          <h3 className="text-sm font-semibold text-ctp-text">{prompt}</h3>
        </div>

        <div className="px-4 py-4">
          <input
            ref={inputRef}
            type="text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            data-testid="plugin-dialog-input"
            className="w-full bg-ctp-base border border-surface-1 rounded-lg px-3 py-2 text-sm text-ctp-text
              placeholder:text-ctp-subtext0 focus-ring"
            onKeyDown={(e) => {
              if (e.key === 'Enter') resolveFrom(e, value);
              if (e.key === 'Escape') resolveFrom(e, null);
            }}
          />
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-surface-0">
          <button
            onClick={(e) => resolveFrom(e, null)}
            data-testid="plugin-dialog-cancel"
            className="px-3 py-1.5 text-xs rounded-lg text-ctp-subtext0 hover:text-ctp-text
              hover:bg-surface-0 cursor-pointer transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={(e) => resolveFrom(e, value)}
            data-testid="plugin-dialog-ok"
            className="px-4 py-1.5 text-xs rounded-lg bg-ctp-accent text-ctp-on-accent hover:opacity-90
              cursor-pointer transition-colors font-medium"
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

// ── ConfirmDialog ──────────────────────────────────────────────────────

/** Without an explicit flag, a message that says "delete" is treated as destructive (the pre-option behavior). */
export function isDestructiveConfirm(message: string, options?: ConfirmDialogOptions): boolean {
  return options?.destructive ?? /\bdelete\b/i.test(message);
}

function ConfirmDialog({ message, options, onResolve, trustedOnly = false }: ConfirmDialogProps) {
  const resolved = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const isDestructive = isDestructiveConfirm(message, options);
  const confirmLabel = options?.confirmLabel?.trim() || (isDestructive ? 'Delete' : 'Confirm');

  const resolveFrom = useCallback((event: Event | { nativeEvent?: Event }, result: boolean) => {
    if (resolved.current) return;
    if (trustedOnly && !isTrustedUserEvent(event)) return;
    resolved.current = true;
    onResolve(result);
  }, [onResolve, trustedOnly]);

  // A destructive dialog starts on Cancel, so a stray Enter can't confirm it.
  useEffect(() => {
    if (isDestructive) cancelRef.current?.focus();
  }, [isDestructive]);

  // Keyboard support. A destructive dialog confirms on Enter only from its
  // confirm button; any other dialog confirms on Enter unless a control owns it.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { resolveFrom(e, false); return; }
      if (e.key !== 'Enter') return;
      if (isDestructive) {
        if (e.target === confirmRef.current) { e.preventDefault(); resolveFrom(e, true); }
        return;
      }
      if (!ownsEnter(e.target)) resolveFrom(e, true);
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [resolveFrom, isDestructive]);

  return (
    <div
      className="fixed inset-0 z-canvas-dialog flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={(e) => resolveFrom(e, false)}
      data-testid="plugin-dialog-overlay"
    >
      <div
        className="bg-ctp-mantle border border-surface-1 rounded-xl shadow-2xl w-[400px] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        data-testid="plugin-dialog"
      >
        <div className="px-4 py-3 border-b border-surface-0">
          <h3 className="text-sm font-semibold text-ctp-text">Confirm</h3>
        </div>

        <div className="px-4 py-4">
          <p className="text-sm text-ctp-subtext1" data-testid="plugin-dialog-message">{message}</p>
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-surface-0">
          <button
            ref={cancelRef}
            onClick={(e) => resolveFrom(e, false)}
            data-testid="plugin-dialog-cancel"
            className="px-3 py-1.5 text-xs rounded-lg text-ctp-subtext0 hover:text-ctp-text
              hover:bg-surface-0 cursor-pointer transition-colors focus-ring"
          >
            Cancel
          </button>
          <button
            ref={confirmRef}
            onClick={(e) => resolveFrom(e, true)}
            data-testid="plugin-dialog-confirm"
            className={`px-4 py-1.5 text-xs rounded-lg cursor-pointer transition-colors font-medium focus-ring ${
              isDestructive
                ? 'bg-ctp-error text-ctp-base hover:opacity-90'
                : 'bg-ctp-accent text-ctp-on-accent hover:opacity-90'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Helpers to mount dialogs ───────────────────────────────────────────

export function showInputDialog(
  prompt: string,
  defaultValue = '',
  mountOptions?: PluginDialogMountOptions,
): { promise: Promise<string | null>; cleanup: () => void } {
  const container = document.createElement('div');
  container.setAttribute('data-plugin-dialog', 'input');
  document.body.appendChild(container);
  const root = createRoot(container);

  let resolvePromise: (value: string | null) => void;
  const promise = new Promise<string | null>((resolve) => {
    resolvePromise = resolve;
  });

  const cleanup = () => {
    root.unmount();
    container.remove();
  };

  const handleResolve = (value: string | null) => {
    cleanup();
    resolvePromise(value);
  };

  root.render(
    <InputDialog prompt={prompt} defaultValue={defaultValue} onResolve={handleResolve} trustedOnly={mountOptions?.trustedOnly} />
  );

  return { promise, cleanup: () => handleResolve(null) };
}

export function showConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions,
  mountOptions?: PluginDialogMountOptions,
): { promise: Promise<boolean>; cleanup: () => void } {
  const container = document.createElement('div');
  container.setAttribute('data-plugin-dialog', 'confirm');
  document.body.appendChild(container);
  const root = createRoot(container);

  let resolvePromise: (value: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    resolvePromise = resolve;
  });

  const cleanup = () => {
    root.unmount();
    container.remove();
  };

  const handleResolve = (value: boolean) => {
    cleanup();
    resolvePromise(value);
  };

  root.render(
    <ConfirmDialog message={message} options={options} onResolve={handleResolve} trustedOnly={mountOptions?.trustedOnly} />
  );

  return { promise, cleanup: () => handleResolve(false) };
}

// ── ApprovalDialog ────────────────────────────────────────────────────

const ACTION_STYLE_CLASSES: Record<NonNullable<ApprovalDialogAction['style']>, string> = {
  primary: 'bg-ctp-accent text-ctp-on-accent hover:opacity-90 font-medium',
  danger: 'bg-ctp-error text-ctp-base hover:opacity-90 font-medium',
  default: 'text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0',
};

function ApprovalDialog({ options, onResolve, trustedOnly = false }: ApprovalDialogProps) {
  const resolved = useRef(false);

  const resolveFrom = useCallback((event: Event | { nativeEvent?: Event }, value: string | null) => {
    if (resolved.current) return;
    if (trustedOnly && !isTrustedUserEvent(event)) return;
    resolved.current = true;
    onResolve(value);
  }, [onResolve, trustedOnly]);

  // Find the primary action for Enter key (first 'primary', or first action)
  const primaryAction = options.actions.find((a) => a.style === 'primary') ?? options.actions[0];

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') resolveFrom(e, null);
      if (e.key === 'Enter' && primaryAction && !ownsEnter(e.target)) resolveFrom(e, primaryAction.value);
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [resolveFrom, primaryAction]);

  return (
    <div
      className="fixed inset-0 z-canvas-dialog flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={(e) => resolveFrom(e, null)}
      data-testid="plugin-dialog-overlay"
    >
      <div
        className="bg-ctp-mantle border border-surface-1 rounded-xl shadow-2xl w-[480px] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        data-testid="plugin-approval-dialog"
      >
        <div className="px-4 py-3 border-b border-surface-0">
          <h3 className="text-sm font-semibold text-ctp-text" data-testid="plugin-approval-title">
            {options.title}
          </h3>
        </div>

        <div className="px-4 py-4">
          <p className="text-sm text-ctp-subtext1 whitespace-pre-wrap" data-testid="plugin-approval-summary">
            {options.summary}
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-surface-0">
          {options.actions.map((action) => (
            <button
              key={action.value}
              onClick={(e) => resolveFrom(e, action.value)}
              data-testid={`plugin-approval-action-${action.value}`}
              className={`px-4 py-1.5 text-xs rounded-lg cursor-pointer transition-colors ${
                ACTION_STYLE_CLASSES[action.style ?? 'default']
              }`}
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function showApprovalDialog(
  options: ApprovalDialogOptions,
  mountOptions?: PluginDialogMountOptions,
): { promise: Promise<string | null>; cleanup: () => void } {
  const container = document.createElement('div');
  container.setAttribute('data-plugin-dialog', 'approval');
  document.body.appendChild(container);
  const root = createRoot(container);

  let resolvePromise: (value: string | null) => void;
  const promise = new Promise<string | null>((resolve) => {
    resolvePromise = resolve;
  });

  const cleanup = () => {
    root.unmount();
    container.remove();
  };

  const handleResolve = (value: string | null) => {
    cleanup();
    resolvePromise(value);
  };

  root.render(
    <ApprovalDialog options={options} onResolve={handleResolve} trustedOnly={mountOptions?.trustedOnly} />
  );

  return { promise, cleanup: () => handleResolve(null) };
}
