import { create } from 'zustand';

export const VISIBLE_TOAST_LIMIT = 2;
export const QUEUED_TOAST_LIMIT = 10;

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface Toast {
  id: string;
  message: string;
  type: 'error' | 'info';
  action?: ToastAction;
  /** Stable source/operation identity; deduplicates visible and queued deliveries. */
  dedupeKey?: string;
}

interface ToastStoreState {
  /** FIFO: first two are visible, remaining entries wait without starting a timer. */
  toasts: Toast[];
  addToast: (message: string, type: Toast['type'], action?: ToastAction, dedupeKey?: string) => void;
  removeToast: (id: string) => void;
}

export const useToastStore = create<ToastStoreState>((set) => ({
  toasts: [],
  addToast: (message, type, action, dedupeKey) => {
    set((s) => {
      if (s.toasts.some((t) => dedupeKey !== undefined
        ? t.dedupeKey === dedupeKey
        : t.dedupeKey === undefined && t.message === message && t.type === type && t.action === action)) return s;
      // Preserve the oldest feedback and its actions when a burst exceeds capacity.
      if (s.toasts.length >= VISIBLE_TOAST_LIMIT + QUEUED_TOAST_LIMIT) return s;
      const id = crypto.randomUUID();
      return { toasts: [...s.toasts, { id, message, type, ...(action && { action }), ...(dedupeKey !== undefined && { dedupeKey }) }] };
    });
  },
  removeToast: (id) => {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));
