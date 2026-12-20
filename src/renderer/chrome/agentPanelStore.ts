import { create } from 'zustand';
import { hasOpenModal, isTopModal } from '../components/layers';
import { reportChromeActionFailed } from './telemetry';

export const PANEL_STORAGE_KEY = 'clubhouse_agent_panels_v1';
/** Fixed slots, including on restricted rails such as the Dispatcher. */
export const PANEL_SURFACES = ['files', 'changes', 'terminal', 'browser', 'artifacts'] as const;
export type PanelSurface = typeof PANEL_SURFACES[number];
export interface AgentPanelScope { hostId: string; projectId: string; agentId: string }
export interface PanelTab { id: string; title: string; changed?: boolean }
export interface SurfaceTabs { tabs: PanelTab[]; activeTab: string | null }
export interface AgentPanelState {
  open: boolean;
  width: number;
  surface: PanelSurface;
  follow: boolean;
  expanded: boolean;
  sheet: boolean;
  innerTabs: Partial<Record<PanelSurface, SurfaceTabs>>;
  changed: Partial<Record<PanelSurface, boolean>>;
}
export const DEFAULT_PANEL: AgentPanelState = {
  open: false, width: 420, surface: 'files', follow: true, expanded: false, sheet: false, innerTabs: {}, changed: {},
};
export const panelScopeKey = (scope: AgentPanelScope): string => JSON.stringify([scope.hostId, scope.projectId, scope.agentId]);
const isSurface = (value: unknown): value is PanelSurface => PANEL_SURFACES.some(s => s === value);

/** Versioned separately from Classic Explorer and old Chrome tab layouts; neither is rewritten. */
export function loadAgentPanels(): Record<string, AgentPanelState> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PANEL_STORAGE_KEY) ?? 'null');
    if (!stored || typeof stored !== 'object' || !('version' in stored) || stored.version !== 1 || !('panels' in stored)
      || !stored.panels || typeof stored.panels !== 'object') return {};
    const result: Record<string, AgentPanelState> = {};
    for (const [key, value] of Object.entries(stored.panels)) {
      const tuple: unknown = JSON.parse(key);
      if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every(id => typeof id === 'string' && id.length > 0)) continue;
      if (!value || typeof value !== 'object') continue;
      const p = value as Partial<AgentPanelState>;
      const innerTabs: AgentPanelState['innerTabs'] = {};
      for (const surface of PANEL_SURFACES) {
        const saved = p.innerTabs?.[surface];
        if (!saved || !Array.isArray(saved.tabs)) continue;
        const tabs = saved.tabs.filter(t => t && typeof t.id === 'string' && typeof t.title === 'string')
          .map(t => ({ id: t.id, title: t.title, changed: t.changed === true }));
        innerTabs[surface] = { tabs, activeTab: tabs.some(t => t.id === saved.activeTab) ? saved.activeTab : tabs[0]?.id ?? null };
      }
      result[key] = { ...DEFAULT_PANEL, open: p.open === true, width: Number.isFinite(p.width) ? Math.max(280, p.width!) : 420,
        surface: isSurface(p.surface) ? p.surface : 'files', follow: p.follow !== false, expanded: p.expanded === true,
        sheet: p.sheet === true, innerTabs, changed: Object.fromEntries(PANEL_SURFACES.map(s => [s, p.changed?.[s] === true])) };
    }
    return result;
  } catch {
    // telemetry-exempt: module-load preference read; malformed state remains on disk and uses defaults
    return {};
  }
}

let sheetToken: symbol | null = null;
export const setAgentPanelSheetToken = (token: symbol | null): void => { sheetToken = token; };
export const agentPanelShortcutAllowed = (): boolean => !hasOpenModal() || (!!sheetToken && isTopModal(sheetToken));

interface PanelStore {
  panels: Record<string, AgentPanelState>;
  activeScope: AgentPanelScope | null;
  setActiveScope: (scope: AgentPanelScope | null) => void;
  update: (scope: AgentPanelScope, patch: Partial<AgentPanelState>) => void;
  toggle: (scope: AgentPanelScope, surface?: PanelSurface) => void;
  markChanged: (scope: AgentPanelScope, surface: PanelSurface) => void;
}
export const useAgentPanelStore = create<PanelStore>((set, get) => ({
  panels: loadAgentPanels(), activeScope: null,
  setActiveScope: activeScope => set({ activeScope }),
  update: (scope, patch) => {
    const key = panelScopeKey(scope);
    const panels = { ...get().panels, [key]: { ...(get().panels[key] ?? DEFAULT_PANEL), ...patch } };
    set({ panels });
    try { localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify({ version: 1, panels })); }
    catch (err) { reportChromeActionFailed('chrome_state_save', err); }
  },
  toggle: (scope, surface) => {
    const current = get().panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    const next = surface ?? current.surface;
    get().update(scope, { surface: next, open: surface ? !(current.open && current.surface === surface) : !current.open,
      changed: { ...current.changed, [next]: false } });
  },
  markChanged: (scope, surface) => {
    const current = get().panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    if (current.open && current.surface === surface) return;
    get().update(scope, { changed: { ...current.changed, [surface]: true } });
  },
}));

/** Actions act only on the agent shell currently mounted in the main Chrome window. */
export function toggleActiveAgentPanel(surface?: PanelSurface): void {
  const store = useAgentPanelStore.getState();
  if (store.activeScope && agentPanelShortcutAllowed()) store.toggle(store.activeScope, surface);
}
