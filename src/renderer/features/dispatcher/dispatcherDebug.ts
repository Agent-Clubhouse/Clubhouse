import { useCallback, useEffect } from 'react';
import { create } from 'zustand';
import { DISPATCHER_DEBUG_FLAG } from '../../../shared/types';
import type { InspectorControllerHelper, InspectorScribeSummary } from '../../../shared/dispatcher-inspector';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

/**
 * The Dispatcher debug view (#3188, #4757), a switch in Settings > Experimental. It
 * changes only what is shown, never what the Dispatcher does:
 *
 * - its controller (the one that holds its connections, `state.agentId`) gets
 *   a row under the Dispatcher's, which opens that agent's chat read-only
 *   (DispatcherWorkView);
 * - controller generic helpers and scribes appear nested under the controller
 *   row and in the Inspect tab, opening read-only stream views (#4757);
 * - the Dispatcher's chat shows what it normally hides (tool calls, Clubhouse
 *   updates, agents' raw news, uncleaned replies), each marked as debug
 *   (groupChatDebugMarks).
 *
 * Off, everything reads as before. The flag is preview-only, like every flag
 * on that page, so a stable build reads it as off.
 */

export { DISPATCHER_DEBUG_FLAG };

export type DispatcherDebugTarget =
  | { kind: 'helper'; agentId: string }
  | { kind: 'scribe'; scribeId: string; agentId: string | null };

const EMPTY_HELPERS: InspectorControllerHelper[] = [];
const EMPTY_SCRIBES: InspectorScribeSummary[] = [];

/** How often the debug sidebar refreshes controller helpers and scribes while debug is on. */
const DEBUG_HELPERS_POLL_MS = 5_000;

interface DispatcherDebugState {
  on: boolean;
  /** The Dispatcher's view shows the controller's chat rather than its own. Only read while `on`. */
  workOpen: boolean;
  /** Selected controller helper or scribe in debug view (#4757). Only read while `on`. */
  debugTarget: DispatcherDebugTarget | null;
  /** Latest controller generic helpers snapshot while debug is on. Never written into agentStore. */
  helpers: InspectorControllerHelper[];
  /** Latest scribes snapshot while debug is on. Never written into agentStore. */
  scribes: InspectorScribeSummary[];
  setOn: (on: boolean) => void;
  setWorkOpen: (open: boolean) => void;
  setDebugTarget: (target: DispatcherDebugTarget | null) => void;
  setHelpersAndScribes: (data: { helpers: InspectorControllerHelper[]; scribes: InspectorScribeSummary[] }) => void;
}

function sameJson<T>(a: T, b: T): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b) && a.length === 0 && b.length === 0) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

export const useDispatcherDebugStore = create<DispatcherDebugState>((set, get) => ({
  on: false,
  workOpen: false,
  debugTarget: null,
  helpers: EMPTY_HELPERS,
  scribes: EMPTY_SCRIBES,
  setOn: (on) => {
    if (get().on === on) return;
    if (!on) {
      set({ on: false, debugTarget: null, helpers: EMPTY_HELPERS, scribes: EMPTY_SCRIBES });
    } else {
      set({ on: true });
    }
  },
  setWorkOpen: (workOpen) => {
    const state = get();
    if (workOpen) {
      if (!state.workOpen || state.debugTarget !== null) set({ workOpen: true, debugTarget: null });
    } else if (state.workOpen) {
      set({ workOpen: false });
    }
  },
  setDebugTarget: (debugTarget) => {
    const state = get();
    const nextWorkOpen = debugTarget ? false : state.workOpen;
    if (state.debugTarget === debugTarget && state.workOpen === nextWorkOpen) return;
    set({ debugTarget, workOpen: nextWorkOpen });
  },
  setHelpersAndScribes: ({ helpers, scribes }) => {
    const state = get();
    if (!state.on) return;
    // This snapshot feeds the sidebar and preview. The inspector keeps its
    // separate history query, including disposed rows.
    helpers = helpers.filter((helper) => !helper.disposedAt && helper.status !== 'disposed');
    if (sameJson(state.helpers, helpers) && sameJson(state.scribes, scribes)) return;
    set({ helpers, scribes });
  },
}));

/** Read the saved switch once; the Experimental page updates the store as it saves. */
export async function loadDispatcherDebug(): Promise<void> {
  try {
    const flags = await window.clubhouse.app.getExperimentalSettings();
    useDispatcherDebugStore.getState().setOn(!!flags[DISPATCHER_DEBUG_FLAG]);
  } catch {
    // telemetry-exempt: a debug view; unreadable settings leave it off.
  }
}

/** Fetch controller helpers and scribes from main only when Dispatcher debug is on (#4757). */
export async function refreshDispatcherDebugHelpers(): Promise<void> {
  if (!useDispatcherDebugStore.getState().on) return;
  try {
    const data = await window.clubhouse.dispatcher.inspector.helpers();
    if (!useDispatcherDebugStore.getState().on) return;
    useDispatcherDebugStore.getState().setHelpersAndScribes({
      helpers: data.helpers ?? EMPTY_HELPERS,
      scribes: data.scribes ?? EMPTY_SCRIBES,
    });
  } catch {
    // telemetry-exempt: debug-only sidebar refresh fails closed silently when off or unavailable.
  }
}

/** Keep debug-only controller helpers and scribes fresh while Dispatcher debug is on. */
export function useDispatcherDebugHelpersSync(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    void refreshDispatcherDebugHelpers();
    const unsubConfigs = window.clubhouse.agent?.onConfigsChanged?.(() => {
      void refreshDispatcherDebugHelpers();
    });
    const timer = setInterval(() => {
      void refreshDispatcherDebugHelpers();
    }, DEBUG_HELPERS_POLL_MS);
    return () => {
      unsubConfigs?.();
      clearInterval(timer);
    };
  }, [enabled]);
}

export function useDispatcherDebug(): boolean {
  return useDispatcherDebugStore((s) => s.on);
}

/** Whether the Dispatcher's view shows the controller's chat. */
export function useDispatcherWorkOpen(): boolean {
  return useDispatcherDebugStore((s) => s.on && s.workOpen);
}

/** Selected controller helper or scribe in debug view, or null while debug is off. */
export function useDispatcherDebugTarget(): DispatcherDebugTarget | null {
  return useDispatcherDebugStore((s) => (s.on ? s.debugTarget : null));
}

export function useDispatcherDebugHelpers(): InspectorControllerHelper[] {
  return useDispatcherDebugStore((s) => (s.on ? s.helpers : EMPTY_HELPERS));
}

export function useDispatcherDebugScribes(): InspectorScribeSummary[] {
  return useDispatcherDebugStore((s) => (s.on ? s.scribes : EMPTY_SCRIBES));
}

/** A CLI's display name by id; an id nothing names reads as itself. */
export function useProviderName(): (id: string | null) => string {
  const all = useOrchestratorStore((s) => s.allOrchestrators);
  return useCallback((id) => (id ? all.find((o) => o.id === id)?.displayName ?? id : ''), [all]);
}
