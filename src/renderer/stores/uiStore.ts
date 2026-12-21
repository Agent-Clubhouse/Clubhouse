import { create } from 'zustand';
import { ExplorerTab, SettingsSubPage } from '../../shared/types';
import { guarded } from './navigationGuard';
import { rendererLog } from '../plugins/renderer-logger';
import { usePluginStore } from '../plugins/plugin-store';
import { migrateRetiredExplorerTab } from '../plugins/retired-plugins';
import { isNewChromeEnabled } from '../chrome/chromeFlag';
import { isRetiredTitleTab } from '../chrome/retiredTitleTabs';
import { panelScopeKey, useAgentPanelStore } from '../chrome/agentPanelStore';
import { useAgentStore } from './agentStore';
import { useProjectStore } from './projectStore';
import { parseNamespacedId } from './remoteProjectStore';
import { useAnnexClientStore } from './annexClientStore';

const ACTIVE_HOST_KEY = 'clubhouse_active_host';

interface UIState {
  explorerTab: ExplorerTab;
  /** Session-only intent; restored project canvas title tabs still fall back. */
  canvasNavigation: boolean;
  /** The explicit Canvas destination, never a saved title-tab preference. */
  canvasNavigationProjectId: string | null;
  normalizeChromeTabs: () => void;
  previousExplorerTab: ExplorerTab | null;
  settingsSubPage: SettingsSubPage;
  settingsContext: 'app' | string;
  pluginSettingsId: string | null;
  helpSectionId: string;
  helpTopicId: string | null;
  helpSearchQuery: string;
  projectExplorerTab: Record<string, ExplorerTab>;
  /** Active host in the rail: null = local, satelliteId = remote host */
  activeHostId: string | null;
  /**
   * The Dispatcher's view covers the pane (#2538). It isn't a project tab, so
   * it doesn't touch the active project; opening anything else closes it.
   */
  dispatcherOpen: boolean;
  setDispatcherOpen: (open: boolean) => void;
  setActiveHost: (id: string | null) => void;
  setExplorerTab: (tab: ExplorerTab, projectId?: string, options?: { canvasNavigation?: boolean }) => void;
  restoreProjectView: (projectId: string) => void;
  setSettingsSubPage: (page: SettingsSubPage) => void;
  setSettingsContext: (context: 'app' | string) => void;
  toggleSettings: () => void;
  openProjectSettings: (projectId: string) => void;
  toggleHelp: () => void;
  setHelpSection: (id: string) => void;
  setHelpTopic: (id: string | null) => void;
  setHelpSearchQuery: (query: string) => void;
  openAbout: () => void;
  /**
   * One-shot focus target inside a settings page, cleared by the page once it
   * has scrolled there. `runtime:<providerId>` is a provider's Chat / CLI
   * runtime row on the Agents & providers page.
   */
  settingsFocus: string | null;
  setSettingsFocus: (focus: string | null) => void;
  /** Deep link: app settings › Agents & providers, scrolled to a provider's runtime setting. */
  openRuntimeSettings: (providerId: string) => void;
  openPluginSettings: (pluginId: string) => void;
  closePluginSettings: () => void;
  quickAgentDialogOpen: boolean;
  openQuickAgentDialog: () => void;
  closeQuickAgentDialog: () => void;
}


/** Redirect tabs that point at a removed built-in plugin (e.g. the Hub) to Agents. */
function resolveExplorerTab(tab: ExplorerTab, canvasNavigation = false): ExplorerTab {
  const plugins = usePluginStore.getState().plugins;
  if (isNewChromeEnabled() && isRetiredTitleTab(tab, plugins, canvasNavigation)) return 'agents';
  return migrateRetiredExplorerTab(tab, (id) => id in plugins);
}

function hasCurrentCanvasNavigation(state: Pick<UIState, 'canvasNavigation' | 'canvasNavigationProjectId'>): boolean {
  return state.canvasNavigation && state.canvasNavigationProjectId === useProjectStore.getState().activeProjectId;
}

/** Ignore retired navigation in memory only. Keep saved tabs, panel tabs and canvas data on disk. */
function closeFallbackPanel(projectId = useProjectStore.getState().activeProjectId): void {
  if (!isNewChromeEnabled()) return;
  if (!projectId) {
    const store = useAgentPanelStore.getState();
    const scope = store.activeScope;
    const key = scope ? panelScopeKey(scope) : null;
    const panel = key ? store.panels[key] : undefined;
    if (key && panel?.open) useAgentPanelStore.setState({ panels: { ...store.panels, [key]: { ...panel, open: false } } });
    return;
  }
  const agents = useAgentStore.getState();
  const agentId = agents.projectActiveAgent[projectId] ?? agents.activeAgentId;
  if (!agentId) return;
  const remote = parseNamespacedId(projectId);
  const remoteAgent = parseNamespacedId(agentId);
  const fingerprint = remote ? useAnnexClientStore.getState().satellites.find(host => host.id === remote.satelliteId)?.fingerprint : null;
  if (remote && (!fingerprint || remoteAgent?.satelliteId !== remote.satelliteId)) return;
  const key = panelScopeKey({ hostId: remote ? `remote:${fingerprint!.toLowerCase()}` : 'local',
    projectId: remote?.agentId ?? projectId, agentId: remoteAgent?.agentId ?? agentId });
  const current = useAgentPanelStore.getState().panels[key];
  if (current?.open) useAgentPanelStore.setState(state => ({ panels: { ...state.panels, [key]: { ...current, open: false } } }));
}

function loadActiveHost(): string | null {
  try {
    return localStorage.getItem(ACTIVE_HOST_KEY) || null;
  } catch {
    return null;
  }
}

export const useUIStore = create<UIState>((set, get) => ({
  explorerTab: 'agents',
  canvasNavigation: false,
  canvasNavigationProjectId: null,
  normalizeChromeTabs: () => {
    if (!isNewChromeEnabled()) return;
    const state = get();
    const canvasNavigation = hasCurrentCanvasNavigation(state);
    const explorerTab = resolveExplorerTab(state.explorerTab, canvasNavigation);
    const previousExplorerTab = state.previousExplorerTab ? resolveExplorerTab(state.previousExplorerTab, canvasNavigation) : null;
    if (explorerTab === state.explorerTab && previousExplorerTab === state.previousExplorerTab) return;
    closeFallbackPanel();
    set({ explorerTab, previousExplorerTab,
      ...((explorerTab !== state.explorerTab || !canvasNavigation) && { canvasNavigation: false, canvasNavigationProjectId: null }) });
  },
  previousExplorerTab: null,
  // Initial section shown the first time settings is opened in a session.
  // After that, toggleSettings restores whatever section/context was last viewed.
  settingsSubPage: 'orchestrators',
  settingsContext: 'app',
  pluginSettingsId: null,
  helpSectionId: 'general',
  helpTopicId: null,
  helpSearchQuery: '',
  projectExplorerTab: {},
  activeHostId: loadActiveHost(),
  dispatcherOpen: false,

  // The Dispatcher's view and a host switch replace the pane, so opening or switching asks first (#4509).
  setDispatcherOpen: (open) => guarded(() => set({ dispatcherOpen: open }), () => get().dispatcherOpen === open),

  setActiveHost: (id) => guarded(() => {
    set({ activeHostId: id });
    try {
      if (id) {
        localStorage.setItem(ACTIVE_HOST_KEY, id);
      } else {
        localStorage.removeItem(ACTIVE_HOST_KEY);
      }
    } catch (err) {
      rendererLog('store:ui', 'warn', 'Failed to persist active host to localStorage (quota?)', {
        meta: { key: ACTIVE_HOST_KEY, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }, () => get().activeHostId === id),

  // Leaving the Agents tab unmounts the agent settings pane, so the actions
  // that change tabs ask first when it holds unsaved edits (#4509). Staying on
  // the current tab never asks.
  setExplorerTab: (requestedTab, projectId, options) => {
    const canvasNavigation = options?.canvasNavigation === true && (requestedTab === 'plugin:canvas' || requestedTab === 'plugin:app:canvas');
    const canvasNavigationProjectId = canvasNavigation && requestedTab === 'plugin:canvas'
      ? projectId ?? useProjectStore.getState().activeProjectId : null;
    const tab = resolveExplorerTab(requestedTab, canvasNavigation);
    const change = () => {
      if (tab !== requestedTab) closeFallbackPanel(projectId);
      set({ explorerTab: tab, canvasNavigation, canvasNavigationProjectId });
      if (projectId && (!isNewChromeEnabled() || !isRetiredTitleTab(requestedTab, usePluginStore.getState().plugins, canvasNavigation)) && tab !== 'settings' && tab !== 'help') {
        set((s) => ({ projectExplorerTab: { ...s.projectExplorerTab, [projectId]: tab } }));
      }
    };
    guarded(change, () => get().explorerTab === tab);
  },

  restoreProjectView: (projectId) => {
    const saved = get().projectExplorerTab[projectId];
    const tab = saved ? resolveExplorerTab(saved) : 'agents';
    const change = () => {
      if (saved && tab !== saved) closeFallbackPanel(projectId);
      set({ explorerTab: tab, canvasNavigation: false, canvasNavigationProjectId: null });
    };
    guarded(change, () => get().explorerTab === tab);
  },
  // A focus target belongs to the page it was opened for; moving on drops it.
  setSettingsSubPage: (page) => set({ settingsSubPage: page, settingsFocus: null }),
  setSettingsContext: (context) => set({
    settingsContext: context,
    settingsSubPage: context === 'app' ? 'orchestrators' : 'project',
    settingsFocus: null,
  }),
  toggleSettings: () => guarded(() => {
    const { explorerTab, previousExplorerTab } = get();
    if (explorerTab !== 'settings') {
      // Re-enter settings on the last-viewed section/context (kept in store for the session)
      // rather than resetting to the root every time.
      set({ previousExplorerTab: explorerTab, explorerTab: 'settings' });
    } else {
      const previous = previousExplorerTab || 'agents';
      const tab = isNewChromeEnabled() ? resolveExplorerTab(previous, hasCurrentCanvasNavigation(get())) : previous;
      if (previousExplorerTab && tab !== previousExplorerTab) closeFallbackPanel();
      set({ explorerTab: tab, previousExplorerTab: null,
        ...(tab !== previous && { canvasNavigation: false, canvasNavigationProjectId: null }) });
    }
  }),
  openProjectSettings: (projectId) => guarded(() => {
    const { explorerTab, previousExplorerTab } = get();
    set({
      previousExplorerTab: explorerTab !== 'settings' ? explorerTab : previousExplorerTab,
      explorerTab: 'settings',
      settingsContext: projectId,
      settingsSubPage: 'project',
    });
  }),
  toggleHelp: () => guarded(() => {
    const { explorerTab, previousExplorerTab } = get();
    if (explorerTab !== 'help') {
      set({ previousExplorerTab: explorerTab, explorerTab: 'help', helpSectionId: 'general', helpTopicId: null, helpSearchQuery: '' });
    } else {
      const previous = previousExplorerTab || 'agents';
      const tab = isNewChromeEnabled() ? resolveExplorerTab(previous, hasCurrentCanvasNavigation(get())) : previous;
      if (previousExplorerTab && tab !== previousExplorerTab) closeFallbackPanel();
      set({ explorerTab: tab, previousExplorerTab: null,
        ...(tab !== previous && { canvasNavigation: false, canvasNavigationProjectId: null }) });
    }
  }),
  setHelpSection: (id) => set({ helpSectionId: id, helpTopicId: null }),
  setHelpTopic: (id) => set({ helpTopicId: id }),
  setHelpSearchQuery: (query) => set({ helpSearchQuery: query }),
  openAbout: () => guarded(() => {
    const { explorerTab } = get();
    set({ previousExplorerTab: explorerTab, explorerTab: 'settings', settingsSubPage: 'about', settingsContext: 'app' });
  }),
  settingsFocus: null,
  setSettingsFocus: (focus) => set({ settingsFocus: focus }),
  openRuntimeSettings: (providerId) => guarded(() => {
    const { explorerTab, previousExplorerTab } = get();
    set({
      previousExplorerTab: explorerTab !== 'settings' ? explorerTab : previousExplorerTab,
      explorerTab: 'settings',
      settingsContext: 'app',
      settingsSubPage: 'orchestrators',
      settingsFocus: `runtime:${providerId}`,
    });
  }),
  openPluginSettings: (pluginId) => {
    set({ pluginSettingsId: pluginId, settingsSubPage: 'plugin-detail' });
  },
  closePluginSettings: () => {
    set({ pluginSettingsId: null, settingsSubPage: 'plugins' });
  },
  quickAgentDialogOpen: false,
  openQuickAgentDialog: () => set({ quickAgentDialogOpen: true }),
  closeQuickAgentDialog: () => set({ quickAgentDialogOpen: false }),
}));
