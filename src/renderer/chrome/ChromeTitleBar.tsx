import { CanvasSwitcher } from './CanvasHubView';
import { useEffect, useState } from 'react';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useUIStore } from '../stores/uiStore';
import { useAgentStore } from '../stores/agentStore';
import { useAgentSettingsTarget } from '../features/agents/agentSettingsPages';
import { usePluginStore } from '../plugins/plugin-store';
import { sidebarHidden, useChromeStore } from './chromeStore';
import { panelScopeKey, toggleActiveAgentPanel, useAgentPanelStore } from './agentPanelStore';
import { reportChromeFeature } from './telemetry';
import { titleBarPadding } from './titlebar/platform';
import { IconButton, Tooltip } from '../components/Tooltip';
import { chromeCoreAppItemFor, GROUP_PROJECTS_VIEW_ID } from './coreAppItems';
import { useGroupProjectsNavStore } from '../features/group-projects/groupProjectsNavStore';
import { useGroupProjectStore } from '../stores/groupProjectStore';

/** Drag region, navigation controls and breadcrumb, with platform window-control space. */

/** Below this window width the breadcrumb shows only the current view. */
export const BREADCRUMB_SHORT_BELOW = 1100;

const SidebarIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M9 4v16" />
  </svg>
);

function useShortBreadcrumb(): boolean {
  const [short, setShort] = useState(() => window.innerWidth < BREADCRUMB_SHORT_BELOW);
  useEffect(() => {
    const onResize = () => setShort(window.innerWidth < BREADCRUMB_SHORT_BELOW);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return short;
}

/**
 * Breadcrumb text. Mirrors the legacy title (core label or the plugin's
 * tab/rail title, overridden by a plugin's window.setTitle()), shown as
 * "Project / Tab" in a project view (spec §6).
 */
function useBreadcrumb(projectLabel: string | undefined): { parent?: string; middle?: string; current: string } {
  const explorerTab = useUIStore((s) => s.explorerTab);
  const activeAgentName = useAgentStore((s) => (s.activeAgentId ? s.agents[s.activeAgentId]?.name : undefined));
  const agentSettings = useAgentSettingsTarget(explorerTab);
  const newAgentOpen = useChromeStore((s) => s.newAgent !== null);
  const dispatcherOpen = useUIStore((s) => s.dispatcherOpen);
  const appPluginId = explorerTab.startsWith('plugin:app:') ? explorerTab.slice('plugin:app:'.length) : null;
  const projectPluginId = !appPluginId && explorerTab.startsWith('plugin:') ? explorerTab.slice('plugin:'.length) : null;
  const pluginId = appPluginId ?? projectPluginId;
  const dynamicTitle = usePluginStore((s) => pluginId && typeof s.pluginTitles[pluginId] === 'string' ? s.pluginTitles[pluginId] : undefined);
  const appPluginLabel = usePluginStore((s) => {
    if (!appPluginId) return undefined;
    // A core app view has no plugin entry; it names itself.
    const core = chromeCoreAppItemFor(appPluginId);
    if (core) return core.label;
    const manifest = s.plugins[appPluginId]?.manifest;
    const { tab, railItem } = manifest?.contributes ?? {};
    return [tab?.title, tab?.label, railItem?.title, railItem?.label, manifest?.name].find(value => typeof value === 'string' && value.trim());
  });
  // In a group's workspace the breadcrumb names the group under Group Projects.
  const openGroupId = useGroupProjectsNavStore((nav) => nav.route?.groupId);
  const openGroupName = useGroupProjectStore((s) => (openGroupId ? s.projects.find((p) => p.id === openGroupId)?.name : undefined));
  const projectPluginTitle = usePluginStore((s) => {
    if (!projectPluginId) return undefined;
    const manifest = s.plugins[projectPluginId]?.manifest;
    const tab = manifest?.contributes?.tab;
    return [tab?.title, tab?.label, manifest?.name].find(value => typeof value === 'string' && value.trim());
  });

  if (newAgentOpen) return { current: 'New agent' };
  if (dispatcherOpen) return { current: 'Dispatcher' };
  if (explorerTab === 'settings') return { current: 'Settings' };
  if (explorerTab === 'help') return { current: 'Help' };
  if (appPluginId === GROUP_PROJECTS_VIEW_ID && openGroupName) return { parent: 'Group Projects', current: openGroupName };
  if (appPluginId) return { current: dynamicTitle || appPluginLabel || appPluginId };
  if (!projectLabel) return { current: 'Clubhouse' };
  if (agentSettings) return { parent: projectLabel, middle: agentSettings.name, current: 'Settings' };
  if (explorerTab === 'agents') return { parent: projectLabel, current: activeAgentName || 'Agents' };
  return { parent: projectLabel, current: dynamicTitle || projectPluginTitle || projectLabel };
}

export function ChromeTitleBar() {
  const explorerTab = useUIStore((s) => s.explorerTab);
  const sidebarCollapsed = useChromeStore(sidebarHidden);
  const toggleSidebar = useChromeStore((s) => s.toggleSidebar);
  const activeProjectId = useProjectStore(s => s.activeProjectId);
  const activeProject = useProjectStore(s => activeProjectId ? s.projects.find(project => project.id === activeProjectId) : undefined);
  const remoteProject = useRemoteProjectStore(s => {
    if (!activeProjectId || activeProject) return undefined;
    for (const projects of Object.values(s.satelliteProjects)) {
      const match = projects.find(project => project.id === activeProjectId);
      if (match) return match;
    }
    return undefined;
  });
  const shortBreadcrumb = useShortBreadcrumb();
  const panelScope = useAgentPanelStore(s => s.activeScope);
  const panelOpen = useAgentPanelStore(s => panelScope ? s.panels[panelScopeKey(panelScope)]?.open ?? false : false);

  const newAgentOpen = useChromeStore((s) => s.newAgent !== null);
  const dispatcherOpen = useUIStore((s) => s.dispatcherOpen);
  const project = activeProject ?? remoteProject;
  const projectLabel = project ? (project.displayName || project.name) : undefined;
  const crumb = useBreadcrumb(projectLabel);

  const onToggleSidebar = () => {
    toggleSidebar();
    reportChromeFeature('sidebar_toggle');
  };

  return (
    <div
      data-testid="chrome-title-bar"
      className={`h-[38px] flex-shrink-0 drag-region bg-ctp-mantle border-b border-surface-0 flex items-center gap-1 pr-3 ${titleBarPadding(window.clubhouse.platform)}`}
    >
      <IconButton
        tip={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'}
        shortcutAction="toggle-sidebar"
        onClick={onToggleSidebar}
        aria-pressed={!sidebarCollapsed}
        data-testid="chrome-sidebar-toggle"
        className="no-drag flex-shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
      >
        {SidebarIcon}
      </IconButton>

      <div className="flex-1 min-w-[80px] self-stretch" />

      {panelScope && <Tooltip content={panelOpen ? 'Hide panel' : 'Show panel'} shortcutAction="toggle-agent-panel">
        <button type="button" aria-label={panelOpen ? 'Hide panel' : 'Show panel'} aria-pressed={panelOpen}
          data-testid="chrome-panel-toggle" onClick={() => toggleActiveAgentPanel()}
          className="no-drag flex-shrink-0 h-7 px-2 rounded-md text-xs text-ctp-subtext0 hover:bg-surface-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue">Panel</button>
      </Tooltip>}

      <div className="flex-shrink-0 flex items-center gap-1.5 text-xs min-w-0 max-w-[40%]" data-testid="title-bar">
        {crumb.parent && !shortBreadcrumb && (
          <>
            <span className="text-ctp-subtext0 truncate">{crumb.parent}</span>
            <span className="text-ctp-overlay0" aria-hidden="true">/</span>
          </>
        )}
        {crumb.middle && (
          <>
            <span className="text-ctp-subtext0 truncate">{crumb.middle}</span>
            <span className="text-ctp-overlay0" aria-hidden="true">/</span>
          </>
        )}
        {(explorerTab === 'plugin:canvas' || explorerTab === 'plugin:app:canvas') && !newAgentOpen && !dispatcherOpen ? <CanvasSwitcher /> : <span className="text-ctp-text font-medium truncate">{crumb.current}</span>}
      </div>
    </div>
  );
}
