import { useEffect } from 'react';
import { create } from 'zustand';
import type { DispatcherHelperSummary } from '../../../shared/helper-ownership';

/**
 * The Dispatcher's controller helpers in the normal sidebar (helper
 * ownership): a Helpers row under the Dispatcher's, listing each one's name,
 * task, state and time in it. Picking one opens its view in the Dispatcher's
 * pane, where a person can answer its permission prompt. Read from main; never
 * written into the agent store, which leaves controller helpers out (#4749).
 */

/** How often the row refreshes while it is shown. Main reads only its own records and event state. */
const HELPERS_POLL_MS = 10_000;

const EMPTY: DispatcherHelperSummary[] = [];

interface DispatcherHelpersState {
  helpers: DispatcherHelperSummary[];
  /** The helper open in the Dispatcher's pane, or null. */
  selected: string | null;
  setHelpers: (helpers: DispatcherHelperSummary[]) => void;
  select: (agentId: string | null) => void;
}

export const useDispatcherHelpersStore = create<DispatcherHelpersState>((set, get) => ({
  helpers: EMPTY,
  selected: null,
  setHelpers: (helpers) => {
    if (JSON.stringify(get().helpers) === JSON.stringify(helpers)) return;
    set({ helpers: helpers.length ? helpers : EMPTY });
  },
  select: (selected) => {
    if (get().selected !== selected) set({ selected });
  },
}));

export async function refreshDispatcherHelpers(): Promise<void> {
  try {
    const helpers = await window.clubhouse.dispatcher.helperSummaries();
    useDispatcherHelpersStore.getState().setHelpers(Array.isArray(helpers) ? helpers : EMPTY);
  } catch {
    // telemetry-exempt: the row keeps its last list until the next read
  }
}

/** Runs `refresh` now, whenever agents' settings change and every `ms`, while enabled. */
export function useHelperRefresh(enabled: boolean, refresh: () => Promise<void>, ms: number): void {
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const unsubConfigs = window.clubhouse.agent?.onConfigsChanged?.(() => { void refresh(); });
    const onVisibilityChange = () => { if (!document.hidden) void refresh(); };
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, ms);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      unsubConfigs?.();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, refresh, ms]);
}

/** Keep the Helpers row fresh while the Dispatcher row is shown. */
export function useDispatcherHelpersSync(enabled: boolean): void {
  useHelperRefresh(enabled, refreshDispatcherHelpers, HELPERS_POLL_MS);
}

export function useDispatcherHelpers(): DispatcherHelperSummary[] {
  return useDispatcherHelpersStore((s) => s.helpers);
}

export function useSelectedDispatcherHelper(): string | null {
  return useDispatcherHelpersStore((s) => s.selected);
}
