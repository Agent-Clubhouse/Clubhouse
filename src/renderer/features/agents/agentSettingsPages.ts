import { useEffect, useLayoutEffect, useRef } from 'react';
import { create } from 'zustand';
import { useAgentStore } from '../../stores/agentStore';
import { guarded, registerNavigationGuard, runUnguarded } from '../../stores/navigationGuard';
import { useProjectStore } from '../../stores/projectStore';
import type { Agent } from '../../../shared/types';

/**
 * Agent settings as pages (#2015). In the new chrome the sidebar lists these
 * pages, like Settings, and the pane shows the selected one. The classic shell
 * stacks them on one page. The sidebar and the pane share this store.
 */
export type AgentSettingsPage =
  | 'general'
  | 'instructions'
  | 'skills'
  | 'mcp'
  | 'settings'
  | 'grants'
  | 'permissions'
  | 'helpers'
  | 'quick'
  | 'actions'
  | 'preview';

export const AGENT_SETTINGS_PAGES: ReadonlyArray<{ page: AgentSettingsPage; label: string }> = [
  { page: 'settings', label: 'Settings' },
  { page: 'skills', label: 'Skills' },
  { page: 'instructions', label: 'Instructions' },
  { page: 'mcp', label: 'MCP servers' },
  { page: 'general', label: 'General' },
  { page: 'grants', label: 'Clubhouse permissions' },
  { page: 'permissions', label: 'Allow and deny rules' },
  { page: 'helpers', label: 'Helpers' },
  { page: 'quick', label: 'Quick agent defaults' },
  { page: 'actions', label: 'Actions' },
  { page: 'preview', label: 'Preview' },
];

interface AgentSettingsPagesState {
  page: AgentSettingsPage;
  /** Pages with unsaved edits, in page order. The sidebar marks them. */
  dirtyPages: AgentSettingsPage[];
  /** Items on the list pages, for the sidebar. Missing until loaded. */
  counts: Partial<Record<AgentSettingsPage, number>>;
  /** Pages this agent doesn't have (Helpers for a helper or a remote agent). */
  hiddenPages: AgentSettingsPage[];
  shellOpen: boolean;
  /**
   * Someone asked to leave settings while edits were unsaved; the view asks to
   * confirm, then closes settings and runs this (what the user was going to).
   */
  pendingLeave: (() => void) | null;
  /**
   * A page asked for by whoever opened settings (openAgentSettingsOn). The view
   * selects it once the page is shown for that agent: a managed agent's
   * builder pages appear only after its setup loads.
   */
  requestedPage: { agentId: string; page: AgentSettingsPage | 'runtime' } | null;
  setPage: (page: AgentSettingsPage) => void;
  /**
   * The pane's unsaved pages. When they become none while a navigation waits on
   * the leave question (a save finished first), nothing is left to lose: the
   * navigation runs and the question goes.
   */
  setDirtyPages: (pages: AgentSettingsPage[]) => void;
  /** The pane is gone: nothing is unsaved, and a navigation queued behind its question is dropped. */
  releaseDirtyPages: () => void;
  setCount: (page: AgentSettingsPage, count: number) => void;
  setHiddenPages: (pages: AgentSettingsPage[]) => void;
  setShellOpen: (open: boolean) => void;
  setPendingLeave: (then: (() => void) | null) => void;
  setRequestedPage: (request: AgentSettingsPagesState['requestedPage']) => void;
  /** Back to General with nothing dirty, for a newly opened agent. Keeps a requested page. */
  reset: () => void;
}

const INITIAL: Pick<AgentSettingsPagesState, 'page' | 'dirtyPages' | 'counts' | 'hiddenPages' | 'shellOpen' | 'pendingLeave'> = {
  page: 'general',
  dirtyPages: [],
  counts: {},
  // Preview is for managed agents only (#2895); the view unhides it.
  hiddenPages: ['preview'],
  shellOpen: false,
  pendingLeave: null,
};

export const useAgentSettingsPages = create<AgentSettingsPagesState>((set, get) => ({
  ...INITIAL,
  requestedPage: null,
  // Picking a page drops a request that hasn't been met yet.
  setPage: (page) => set({ page, requestedPage: null }),
  setDirtyPages: (pages) => {
    const prev = get().dirtyPages;
    if (prev.length === pages.length && prev.every((p, i) => p === pages[i])) return;
    const queued = pages.length === 0 ? get().pendingLeave : null;
    set(queued ? { dirtyPages: pages, pendingLeave: null } : { dirtyPages: pages });
    if (queued) {
      // Same as answering Leave, without the dialog.
      runUnguarded(() => {
        useAgentStore.getState().closeAgentSettings();
        queued();
      });
    }
  },
  releaseDirtyPages: () => set({ dirtyPages: [], pendingLeave: null }),
  setCount: (page, count) => {
    if (get().counts[page] === count) return;
    set((s) => ({ counts: { ...s.counts, [page]: count } }));
  },
  setHiddenPages: (pages) => {
    const prev = get().hiddenPages;
    if (prev.length === pages.length && prev.every((p, i) => p === pages[i])) return;
    // A hidden page can't stay selected.
    set((s) => ({ hiddenPages: pages, page: pages.includes(s.page) ? 'general' : s.page }));
  },
  setShellOpen: (shellOpen) => set({ shellOpen }),
  setPendingLeave: (pendingLeave) => set({ pendingLeave }),
  setRequestedPage: (requestedPage) => set({ requestedPage }),
  reset: () => set(INITIAL),
}));

/**
 * Open an agent's settings on one page (the setup-changed bar's "What changed"
 * opens Preview). Runtime opens General for a plain agent or Settings for a
 * managed agent, after its config loads.
 */
export function openAgentSettingsOn(agentId: string, page: AgentSettingsPage | 'runtime'): void {
  useAgentSettingsPages.getState().setRequestedPage({ agentId, page });
  useAgentStore.getState().openAgentSettings(agentId);
}

/** Unsaved edits are open in the pane: leaving it would lose them. */
function settingsHoldUnsavedEdits(): boolean {
  return useAgentStore.getState().agentSettingsOpenFor !== null
    && useAgentSettingsPages.getState().dirtyPages.length > 0;
}

/**
 * The one guard behind every navigation (#4509): the store actions that can
 * unmount the pane (active agent, project, explorer tab, closing settings) ask
 * through it, so no caller can skip the prompt. A navigation made of several
 * store calls (project, then tab, then agent) is queued call by call and runs
 * in order on "Leave".
 */
registerNavigationGuard({
  blocks: settingsHoldUnsavedEdits,
  pending: () => useAgentSettingsPages.getState().pendingLeave !== null,
  ask: (proceed) => {
    const { pendingLeave, setPendingLeave } = useAgentSettingsPages.getState();
    setPendingLeave(pendingLeave ? () => { pendingLeave(); proceed(); } : proceed);
  },
});

/**
 * Leave agent settings and then do `then` (open another agent, say), or ask
 * first when edits are unsaved. With settings closed it just runs `then`.
 * The sidebar's back crumb, Esc, the classic Back button and picking another
 * agent in either sidebar come through here.
 */
export function requestLeaveAgentSettings(then?: () => void): void {
  guarded(() => {
    if (useAgentStore.getState().agentSettingsOpenFor !== null) useAgentStore.getState().closeAgentSettings();
    useAgentSettingsPages.getState().setRequestedPage(null);
    then?.();
  });
}

/** Close agent settings, asking first when edits are unsaved. */
export function requestCloseAgentSettings(): void {
  requestLeaveAgentSettings();
}

/** What a section hands the save bar so the bar can save or discard its edits. */
export interface SaveHandle {
  save: () => Promise<void>;
  discard: () => void;
}

/**
 * For a section that can join the pane's one save bar: registers stable
 * save/discard functions that always call the section's latest ones.
 */
export function useSaveBarSlot(
  register: ((handle: SaveHandle | null) => void) | undefined,
  save: () => Promise<void>,
  discard: () => void,
): void {
  const latest = useRef({ save, discard });
  useLayoutEffect(() => {
    latest.current = { save, discard };
  });
  useEffect(() => {
    if (!register) return;
    register({ save: () => latest.current.save(), discard: () => latest.current.discard() });
    return () => register(null);
  }, [register]);
}

/** Tells the parent whether a section holds unsaved edits, and clears that when it unmounts. */
export function useReportDirty(onDirtyChange: ((dirty: boolean) => void) | undefined, dirty: boolean): void {
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [onDirtyChange, dirty]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
}

/**
 * The agent whose settings fill the pane, or null. Mirrors MainContentView:
 * the Agents tab, settings opened for the active agent, a durable agent in the
 * active project.
 */
export function useAgentSettingsTarget(explorerTab: string): Agent | null {
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const agent = useAgentStore((s) =>
    s.agentSettingsOpenFor && s.agentSettingsOpenFor === s.activeAgentId ? s.agents[s.agentSettingsOpenFor] : undefined,
  );
  if (explorerTab !== 'agents' || !agent) return null;
  return agent.kind === 'durable' && agent.projectId === activeProjectId ? agent : null;
}

/**
 * The pages an agent leaves out (#2232): Helpers for a helper, which can't
 * orchestrate in v1, and for an agent on another machine, whose policy lives
 * there. The same rule as the Orchestration card.
 */
export function hiddenAgentSettingsPages(
  agent: Pick<Agent, 'parentAgentId' | 'projectId'>,
  remote: boolean,
  managed: boolean,
): AgentSettingsPage[] {
  const hidden: AgentSettingsPage[] = agent.parentAgentId || remote ? ['helpers'] : [];
  // Clubhouse-managed agents (#2893): the builder takes over the file pages for
  // a managed agent; an unmanaged agent keeps one basic page plus orchestration.
  // A managed agent's Settings page holds what Helpers had (#2895).
  // Clubhouse permissions (#2971) and Actions are for local agents only: a remote agent's live on its machine.
  if (remote) return [...hidden, 'settings', 'grants', 'preview', 'actions'];
  if (managed) return ['helpers', 'permissions'];
  return [...hidden, 'instructions', 'skills', 'mcp', 'settings', 'permissions', 'preview'];
}
