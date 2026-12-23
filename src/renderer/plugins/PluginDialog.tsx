import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';

import type { ApprovalDialogAction, ApprovalDialogOptions, ConfirmDialogOptions } from '../../shared/plugin-types';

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

interface DialogProps<T> {
  onResolve: (value: T) => void;
  trustedOnly?: boolean;
}

/** Answers the dialog once, and only from a real event when `trustedOnly` asks for that. */
function useAnswerOnce<T>({ onResolve, trustedOnly = false }: DialogProps<T>) {
  const resolved = useRef(false);
  return useCallback((event: Event | { nativeEvent?: Event }, result: T) => {
    if (resolved.current) return;
    if (trustedOnly && !isTrustedUserEvent(event)) return;
    resolved.current = true;
    onResolve(result);
  }, [onResolve, trustedOnly]);
}

function useDocumentKeys(handler: (e: KeyboardEvent) => void): void {
  useEffect(() => {
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handler]);
}

function DialogFrame({ title, titleTestId, testId = 'plugin-dialog', width = 'w-[400px]', onDismiss, footer, children }: {
  title: string;
  titleTestId?: string;
  testId?: string;
  width?: string;
  onDismiss: (event: React.MouseEvent) => void;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-canvas-dialog flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={onDismiss}
      data-testid="plugin-dialog-overlay"
    >
      <div
        className={`bg-ctp-mantle border border-surface-1 rounded-xl shadow-2xl ${width} flex flex-col`}
        onClick={(e) => e.stopPropagation()}
        data-testid={testId}
      >
        <div className="px-4 py-3 border-b border-surface-0">
          <h3 className="text-sm font-semibold text-ctp-text" data-testid={titleTestId}>{title}</h3>
        </div>
        <div className="px-4 py-4">{children}</div>
        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-surface-0">{footer}</div>
      </div>
    </div>
  );
}

const CANCEL_CLASS = 'px-3 py-1.5 text-xs rounded-lg text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0 cursor-pointer transition-colors focus-ring';
const ANSWER_CLASS = 'px-4 py-1.5 text-xs rounded-lg cursor-pointer transition-colors';

const ACTION_STYLE_CLASSES: Record<NonNullable<ApprovalDialogAction['style']>, string> = {
  primary: 'bg-ctp-accent text-ctp-on-accent hover:opacity-90 font-medium',
  danger: 'bg-ctp-error text-ctp-base hover:opacity-90 font-medium',
  default: 'text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0',
};

function InputDialog({ prompt, defaultValue, ...answer }: DialogProps<string | null> & { prompt: string; defaultValue: string }) {
  const [value, setValue] = useState(defaultValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const resolveFrom = useAnswerOnce(answer);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <DialogFrame
      title={prompt}
      onDismiss={(e) => resolveFrom(e, null)}
      footer={<>
        <button onClick={(e) => resolveFrom(e, null)} data-testid="plugin-dialog-cancel" className={CANCEL_CLASS}>Cancel</button>
        <button onClick={(e) => resolveFrom(e, value)} data-testid="plugin-dialog-ok" className={`${ANSWER_CLASS} focus-ring ${ACTION_STYLE_CLASSES.primary}`}>OK</button>
      </>}
    >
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
    </DialogFrame>
  );
}

/** Without an explicit flag, a message that says "delete" is treated as destructive (the pre-option behavior). */
export function isDestructiveConfirm(message: string, options?: ConfirmDialogOptions): boolean {
  return options?.destructive ?? /\bdelete\b/i.test(message);
}

function ConfirmDialog({ message, options, ...answer }: DialogProps<boolean> & { message: string; options?: ConfirmDialogOptions }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const isDestructive = isDestructiveConfirm(message, options);
  const confirmLabel = options?.confirmLabel?.trim() || (isDestructive ? 'Delete' : 'Confirm');
  const resolveFrom = useAnswerOnce(answer);

  // A destructive dialog starts on Cancel, so a stray Enter can't confirm it.
  useEffect(() => {
    if (isDestructive) cancelRef.current?.focus();
  }, [isDestructive]);

  // Keyboard support. A destructive dialog confirms on Enter only from its
  // confirm button; any other dialog confirms on Enter unless a control owns it.
  useDocumentKeys(useCallback((e) => {
    if (e.key === 'Escape') { resolveFrom(e, false); return; }
    if (e.key !== 'Enter') return;
    if (isDestructive) {
      if (e.target === confirmRef.current) { e.preventDefault(); resolveFrom(e, true); }
      return;
    }
    if (!ownsEnter(e.target)) resolveFrom(e, true);
  }, [resolveFrom, isDestructive]));

  return (
    <DialogFrame
      title="Confirm"
      onDismiss={(e) => resolveFrom(e, false)}
      footer={<>
        <button ref={cancelRef} onClick={(e) => resolveFrom(e, false)} data-testid="plugin-dialog-cancel" className={CANCEL_CLASS}>Cancel</button>
        <button
          ref={confirmRef}
          onClick={(e) => resolveFrom(e, true)}
          data-testid="plugin-dialog-confirm"
          className={`${ANSWER_CLASS} focus-ring ${ACTION_STYLE_CLASSES[isDestructive ? 'danger' : 'primary']}`}
        >
          {confirmLabel}
        </button>
      </>}
    >
      <p className="text-sm text-ctp-subtext1" data-testid="plugin-dialog-message">{message}</p>
    </DialogFrame>
  );
}

function ApprovalDialog({ options, ...answer }: DialogProps<string | null> & { options: ApprovalDialogOptions }) {
  const resolveFrom = useAnswerOnce(answer);
  // Find the primary action for Enter key (first 'primary', or first action)
  const primaryAction = options.actions.find((a) => a.style === 'primary') ?? options.actions[0];

  useDocumentKeys(useCallback((e) => {
    if (e.key === 'Escape') resolveFrom(e, null);
    if (e.key === 'Enter' && primaryAction && !ownsEnter(e.target)) resolveFrom(e, primaryAction.value);
  }, [resolveFrom, primaryAction]));

  return (
    <DialogFrame
      title={options.title}
      titleTestId="plugin-approval-title"
      testId="plugin-approval-dialog"
      width="w-[480px]"
      onDismiss={(e) => resolveFrom(e, null)}
      footer={options.actions.map((action) => (
        <button
          key={action.value}
          onClick={(e) => resolveFrom(e, action.value)}
          data-testid={`plugin-approval-action-${action.value}`}
          className={`${ANSWER_CLASS} ${ACTION_STYLE_CLASSES[action.style ?? 'default']}`}
        >
          {action.label}
        </button>
      ))}
    >
      <p className="text-sm text-ctp-subtext1 whitespace-pre-wrap" data-testid="plugin-approval-summary">{options.summary}</p>
    </DialogFrame>
  );
}

// ── Helpers to mount dialogs ───────────────────────────────────────────

interface MountedDialog<T> { promise: Promise<T>; cleanup: () => void }

/** Mounts a dialog in its own root; answering it, or `cleanup` (which answers `dismissed`), takes it down. */
function mountDialog<T>(kind: string, dismissed: T, render: (onResolve: (value: T) => void) => React.ReactNode): MountedDialog<T> {
  const container = document.createElement('div');
  container.setAttribute('data-plugin-dialog', kind);
  document.body.appendChild(container);
  const root = createRoot(container);
  let resolvePromise: (value: T) => void;
  const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
  const handleResolve = (value: T) => {
    root.unmount();
    container.remove();
    resolvePromise(value);
  };
  root.render(render(handleResolve));
  return { promise, cleanup: () => handleResolve(dismissed) };
}

export function showInputDialog(prompt: string, defaultValue = '', mountOptions?: PluginDialogMountOptions): MountedDialog<string | null> {
  return mountDialog<string | null>('input', null, (onResolve) => (
    <InputDialog prompt={prompt} defaultValue={defaultValue} onResolve={onResolve} trustedOnly={mountOptions?.trustedOnly} />
  ));
}

export function showConfirmDialog(message: string, options?: ConfirmDialogOptions, mountOptions?: PluginDialogMountOptions): MountedDialog<boolean> {
  return mountDialog('confirm', false, (onResolve) => (
    <ConfirmDialog message={message} options={options} onResolve={onResolve} trustedOnly={mountOptions?.trustedOnly} />
  ));
}

export function showApprovalDialog(options: ApprovalDialogOptions, mountOptions?: PluginDialogMountOptions): MountedDialog<string | null> {
  return mountDialog<string | null>('approval', null, (onResolve) => (
    <ApprovalDialog options={options} onResolve={onResolve} trustedOnly={mountOptions?.trustedOnly} />
  ));
}
