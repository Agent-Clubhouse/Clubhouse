import { artifactPanelTitle } from '../../shared/agent-panel-mcp';
import { isValidPluginId } from '../../shared/manifest-validator';
import { create } from 'zustand';
import { hasOpenModal, isTopModal } from '../components/layers';
import { reportChromeActionFailed } from './telemetry';
import { parseNamespacedId } from '../stores/remoteProjectStore';

export const PANEL_STORAGE_KEY = 'clubhouse_agent_panels_v1';
/** Fixed slots, including on restricted rails such as the Dispatcher. */
export const PANEL_SURFACES = ['files', 'changes', 'terminal', 'browser', 'artifacts'] as const;
export type PanelSurface = typeof PANEL_SURFACES[number] | `plugin:${string}`;
export interface AgentPanelScope { hostId: string; projectId: string; agentId: string; allowedSurfaces?: readonly PanelSurface[] }
export interface ChangedLines { startLine: number; endLine: number }
export interface PanelFileLocation { line: number; column?: number }
export const BROWSER_TAB_TITLE_MAX_LENGTH = 200;
const BROWSER_TAB_URL_MAX_LENGTH = 8192;
export interface PanelTab { location?: PanelFileLocation; artifactId?: string; version?: number; pendingVersion?: number; id: string; title: string; url?: string; changed?: boolean; follow?: boolean; changedLines?: ChangedLines[]; revision?: number }

export function isPlaceholderBrowserTabTitle(title: string): boolean {
  return /^Browser \d+$/.test(title);
}

/** Collapse control characters and whitespace and bound browser tab labels. */
export function sanitizeBrowserTabTitle(raw: string): string {
  let cleaned = '';
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    cleaned += code < 32 || code === 127 || (code >= 128 && code <= 159) ? ' ' : raw[index];
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, BROWSER_TAB_TITLE_MAX_LENGTH).trimEnd();
}

export function cleanTabFallbackTitle(url: string): string {
  return sanitizeBrowserTabTitle(url);
}

/** Resolve a Browser tab's URL, staying compatible with persisted tabs that stored it in `title`. */
export function resolveBrowserTabUrl(tab: Pick<PanelTab, 'title' | 'url'>): string {
  if (typeof tab.url === 'string') return tab.url;
  return !tab.title || isPlaceholderBrowserTabTitle(tab.title) ? '' : tab.title;
}
export type PanelChangesScope = 'uncommitted' | 'branch' | 'turn';
export interface SurfaceTabs { tabs: PanelTab[]; activeTab: string | null }
export interface AgentPanelState {
  backgroundOpen?: boolean;
  selection?: { path: string; startLine: number; endLine: number } | null;
  open: boolean;
  width: number;
  surface: PanelSurface;
  follow: boolean;
  changesScope?: PanelChangesScope;
  expanded: boolean;
  sheet: boolean;
  innerTabs: Partial<Record<PanelSurface, SurfaceTabs>>;
  changed: Partial<Record<PanelSurface, boolean>>;
}
export const DEFAULT_PANEL: AgentPanelState = {
  open: false, width: 420, surface: 'files', follow: true, expanded: false, sheet: false, innerTabs: {}, changed: {},
};
export const DISPATCHER_PANEL_SURFACES = ['browser', 'artifacts'] as const;
export const panelSurfaceAllowed = (scope: AgentPanelScope | null, surface: PanelSurface): boolean =>
  isSurface(surface) && (!scope?.allowedSurfaces || scope.allowedSurfaces.includes(surface));
export function clampPanelSurface(scope: AgentPanelScope | null, surface: PanelSurface): PanelSurface {
  return panelSurfaceAllowed(scope, surface) ? surface
    : scope?.allowedSurfaces?.includes('artifacts') ? 'artifacts' : scope?.allowedSurfaces?.[0] ?? 'files';
}
/**
 * The panel scope of an agent, from the ids this window gives it. Local is this renderer profile. A paired
 * host is its pinned fingerprint, never a routing ID or path; null when it isn't known or the ids don't match.
 */
export function panelScopeFor(projectId: string, agentId: string, satellites: ReadonlyArray<{ id: string; fingerprint: string }>): AgentPanelScope | null {
  const project = parseNamespacedId(projectId);
  const agent = parseNamespacedId(agentId);
  if (project?.satelliteId !== agent?.satelliteId) return null;
  if (!project || !agent) return { hostId: 'local', projectId, agentId };
  const fingerprint = satellites.find((host) => host.id === project.satelliteId)?.fingerprint;
  return fingerprint ? { hostId: `remote:${fingerprint.toLowerCase()}`, projectId: project.agentId, agentId: agent.agentId } : null;
}
export const panelScopeKey = (scope: AgentPanelScope): string => JSON.stringify([scope.hostId, scope.projectId, scope.agentId]);
const RESERVED_PLUGIN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const isSurface = (value: unknown): value is PanelSurface => {
  if (PANEL_SURFACES.some(s => s === value)) return true;
  if (typeof value !== 'string' || !value.startsWith('plugin:')) return false;
  const id = value.slice('plugin:'.length);
  // Reject final line terminators too: the manifest validator uses a dollar anchor.
  return id.length <= 128 && isValidPluginId(id) && !/[^a-z0-9-]/.test(id) && !RESERVED_PLUGIN_IDS.has(id);
};

export type PanelTabSurface = 'terminal' | 'browser';
/** Appends an active Terminal or Browser tab. Mounting a Terminal tab is what spawns its shell. */
export function appendPanelTab(innerTabs: AgentPanelState['innerTabs'], surface: PanelTabSurface): AgentPanelState['innerTabs'] {
  const tabs = innerTabs[surface]?.tabs ?? [];
  const id = crypto.randomUUID();
  const label = surface === 'terminal' ? 'Terminal' : 'Browser';
  let number = 1;
  while (tabs.some(tab => tab.title === `${label} ${number}`)) number += 1;
  const title = `${label} ${number}`;
  return { ...innerTabs, [surface]: { tabs: [...tabs, { id, title }], activeTab: id } };
}

/** Versioned separately from Classic Explorer and old Chrome tab layouts; neither is rewritten. */
export function loadAgentPanels(): Record<string, AgentPanelState> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PANEL_STORAGE_KEY) ?? 'null');
    if (!stored || typeof stored !== 'object' || !('version' in stored) || stored.version !== 1 || !('panels' in stored)
      || !stored.panels || typeof stored.panels !== 'object') return {};
    const result: Record<string, AgentPanelState> = {};
    for (const [key, value] of Object.entries(stored.panels)) {
      let tuple: unknown;
      try { tuple = JSON.parse(key); }
      catch {
        // telemetry-exempt: malformed local preference key. Keep the other agents' settings.
        continue;
      }
      if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every(id => typeof id === 'string' && id.length > 0)) continue;
      if (!value || typeof value !== 'object') continue;
      const p = value as Partial<AgentPanelState>;
      const innerTabs: AgentPanelState['innerTabs'] = {};
      for (const surface of PANEL_SURFACES) {
        const saved = p.innerTabs?.[surface];
        if (!saved || !Array.isArray(saved.tabs)) continue;
        const tabs = saved.tabs.filter(t => t && typeof t.id === 'string' && typeof t.title === 'string')
          .map(t => ({ id: t.id, title: surface === 'artifacts' ? artifactPanelTitle(t.title) : t.title, changed: t.changed === true, follow: t.follow !== false,
            ...(surface === 'browser' && typeof t.url === 'string' && t.url.length <= BROWSER_TAB_URL_MAX_LENGTH ? { url: t.url } : {}),
            ...(surface === 'artifacts' && typeof t.artifactId === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(t.artifactId) ? { artifactId: t.artifactId,
              ...(Number.isSafeInteger(t.version) && t.version! > 0 ? { version: t.version } : {}),
              ...(Number.isSafeInteger(t.pendingVersion) && t.pendingVersion! > 0 ? { pendingVersion: t.pendingVersion } : {}) } : {}) }));
        innerTabs[surface] = { tabs, activeTab: tabs.some(t => t.id === saved.activeTab) ? saved.activeTab : tabs[0]?.id ?? null };
      }
      result[key] = { ...DEFAULT_PANEL, open: p.open === true, width: Number.isFinite(p.width) ? Math.max(280, p.width!) : 420,
        surface: isSurface(p.surface) ? p.surface : 'files', follow: p.follow !== false, expanded: p.expanded === true,
        sheet: p.sheet === true, changesScope: p.changesScope === 'branch' || p.changesScope === 'turn' ? p.changesScope : 'uncommitted',
        innerTabs, changed: Object.fromEntries(PANEL_SURFACES.map(s => [s, p.changed?.[s] === true])) };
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
  /** Browser tabs explicitly opened while their scope is showing. In memory only, so restored tabs stay unloaded. */
  liveBrowserTabs: Record<string, string[]>;
  requestBrowserMount: (scope: AgentPanelScope, tabId: string) => void;
  releaseBrowserMounts: (key: string) => void;
  setActiveScope: (scope: AgentPanelScope | null) => void;
  update: (scope: AgentPanelScope, patch: Partial<AgentPanelState>) => void;
  toggle: (scope: AgentPanelScope, surface?: PanelSurface) => void;
  addTab: (scope: AgentPanelScope, surface: PanelTabSurface) => void;
  openFile: (scope: AgentPanelScope, path: string, location?: PanelFileLocation) => void;
  setFileFollow: (scope: AgentPanelScope, follow: boolean) => void;
  agentEdited: (scope: AgentPanelScope, path: string, lines: ChangedLines[]) => void;
}
export const useAgentPanelStore = create<PanelStore>((set, get) => ({
  panels: loadAgentPanels(), activeScope: null, liveBrowserTabs: {},
  requestBrowserMount: (scope, tabId) => {
    const key = panelScopeKey(scope), tabs = get().liveBrowserTabs[key] ?? [];
    if (!tabs.includes(tabId)) set({ liveBrowserTabs: { ...get().liveBrowserTabs, [key]: [...tabs, tabId] } });
  },
  releaseBrowserMounts: key => {
    const { [key]: released, ...liveBrowserTabs } = get().liveBrowserTabs;
    if (released) set({ liveBrowserTabs });
  },
  setActiveScope: activeScope => set({ activeScope }),
  update: (scope, patch) => {
    const key = panelScopeKey(scope);
    const current = { ...(get().panels[key] ?? DEFAULT_PANEL), ...patch };
    const panels = { ...get().panels, [key]: { ...current, surface: clampPanelSurface(scope, current.surface) } };
    set({ panels });
    try { localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify({ version: 1, panels })); }
    catch (err) { reportChromeActionFailed('chrome_state_save', err); }
  },
  toggle: (scope, surface) => {
    if (surface && !panelSurfaceAllowed(scope, surface)) return;
    const current = get().panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    const next = clampPanelSurface(scope, surface ?? current.surface);
    const open = surface ? !(current.open && current.surface === surface) : !current.open;
    // Seed a first tab only on an actual open, so a closed panel never spawns a shell.
    // Remote browsers have no tabs to show.
    const seed = open && (next === 'terminal' || (next === 'browser' && scope.hostId === 'local'))
      && !current.innerTabs[next]?.tabs.length ? next : null;
    get().update(scope, { surface: next, open, backgroundOpen: false, changed: { ...current.changed, [next]: false },
      ...(seed ? { innerTabs: appendPanelTab(current.innerTabs, seed) } : {}) });
  },
  addTab: (scope, surface) => {
    if (surface === 'browser' && scope.hostId !== 'local') return;
    const current = get().panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    get().update(scope, { innerTabs: appendPanelTab(current.innerTabs, surface) });
  },
  openFile: (scope, path, location) => {
    const current = get().panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    const files = current.innerTabs.files ?? { tabs: [], activeTab: null };
    const tabs = files.tabs.some(t => t.id === path) ? files.tabs : [...files.tabs, { id: path, title: path, follow: true }];
    get().update(scope, { innerTabs: { ...current.innerTabs, files: { activeTab: path, tabs: tabs.map(t => t.id === path ? { ...t, changed: false, location } : t) } } });
  },
  setFileFollow: (scope, follow) => {
    const current = get().panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    const files = current.innerTabs.files;
    if (!files) { get().update(scope, { follow }); return; }
    get().update(scope, { innerTabs: { ...current.innerTabs, files: { ...files, tabs: files.tabs.map(t => t.id === files.activeTab ? { ...t, follow } : t) } } });
  },
  agentEdited: (scope, path, lines) => {
    const current = get().panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    const files = current.innerTabs.files ?? { tabs: [], activeTab: null };
    const existing = files.tabs.find(t => t.id === path);
    const showing = current.open && current.surface === 'files';
    const follow = existing?.follow !== false;
    const next = { id: path, title: path, ...existing, follow, changed: !showing || !follow,
      location: follow ? undefined : existing?.location, changedLines: lines, revision: (existing?.revision ?? 0) + 1 };
    get().update(scope, {
      innerTabs: { ...current.innerTabs, files: { tabs: existing ? files.tabs.map(t => t.id === path ? next : t) : [...files.tabs, next],
        activeTab: showing && follow ? path : files.activeTab } },
      changed: { ...current.changed, files: !showing || !follow || current.changed.files,
        changes: !(current.open && current.surface === 'changes') || current.changed.changes },
    });
  },
}));

/** Actions act only on the agent shell currently mounted in the main Chrome window. */
export function toggleActiveAgentPanel(surface?: PanelSurface): void {
  const store = useAgentPanelStore.getState();
  if (store.activeScope && agentPanelShortcutAllowed()) store.toggle(store.activeScope, surface);
}
