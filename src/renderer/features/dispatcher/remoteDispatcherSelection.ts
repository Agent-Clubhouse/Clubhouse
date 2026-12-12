import { create } from 'zustand';

/**
 * Which Dispatcher the sidebar picked besides this computer's own: another
 * computer's, by its machine (lowercased fingerprint), not by a chat id, so
 * the pick holds across that computer's connect, snapshot and reconnect.
 */
export const useRemoteDispatcherSelection = create<{ machine: string | null; controller: boolean; approvalsOnly: boolean; select: (machine: string | null, controller?: boolean, approvalsOnly?: boolean) => void }>((set) => ({
  machine: null,
  controller: false,
  approvalsOnly: false,
  select: (machine, controller = false, approvalsOnly = false) => set({ machine, controller: !!machine && controller, approvalsOnly }),
}));
