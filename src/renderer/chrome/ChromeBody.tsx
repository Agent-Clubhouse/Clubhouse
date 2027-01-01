import { pluginTabRoute, usePluginHost, usePluginView } from './pluginTabSurfaces';
import { isRetiredTitleTab } from './retiredTitleTabs';
import { usePluginStore } from '../plugins/plugin-store';
import { CanvasHubView } from './CanvasHubView';
import { CANVAS_HUB_VIEW_ID, CANVAS_VIEW_ID } from './coreAppItems';
import { useDispatcherRestore } from '../features/dispatcher/useDispatcherRestore';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { ResizeDivider } from '../components/ResizeDivider';
import { MainContentView } from '../panels/MainContentView';
import { PluginContentView } from '../panels/PluginContentView';
import { AnnexDisabledView } from '../panels/AnnexDisabledView';
import { HelpView } from '../features/help/LazyHelp';
import { ChromeSidebar } from './ChromeSidebar';
import { AgentPanelShell } from './AgentPanelShell';
import { FilePreviewHost } from '../components/LazyFilePreviewHost';
import { useFilePreviewStore } from '../stores/filePreviewStore';
import { useAgentPanelScope } from './agentPanelScope';
import { coreAppViewFor } from './coreAppViews';
import { useChromeStore, syncProjectScopeWithActiveAgent, syncProjectActivityWithAgents, syncCollapsedAgentsWithAgents, NARROW_WINDOW_PX, sidebarHidden } from './chromeStore';
import { useSidebarMode, type SidebarMode } from './listTabs';
import { useChromeScope } from './scope';
import { hostOf } from './hosts';
import { ProjectStartPage } from './pages/ProjectStartPage';
import { ProjectHome } from './pages/ProjectChanges';
import { FirstRun } from './pages/FirstRun';
import { SatelliteStartPage } from './pages/SatelliteStartPage';
import { ProjectListUnreadable } from '../features/projects/ProjectListUnreadable';
import { NewAgentPage } from './pages/LazyNewAgentPage';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { ChromeAgentDialogs } from './sidebar/ChromeAgentDialogs';
import { reportChromePage, reportChromeSurface, reportChromeView, type ChromeSurface } from './telemetry';
import { DispatcherView } from '../features/dispatcher/LazyDispatcherView';
import { useDispatcherAgentId } from '../features/dispatcher/dispatcherStore';
import { useDispatcherSync } from '../features/dispatcher/useDispatcherSync';
import { WelcomeTour } from '../features/welcome-tour/LazyWelcomeTour';
import { VoiceCallShell } from '../features/dispatcher/VoiceCallShell';
import { useWelcomeTourStore } from '../features/welcome-tour/welcomeTourStore';

const SURFACE_FOR_MODE: Record<SidebarMode, ChromeSurface> = {
  tree: 'sidebar_agents',
  settings: 'sidebar_settings',
  help: 'sidebar_help',
  'agent-settings': 'sidebar_agent_settings',
};

/**
 * Handle both legacy routes here. A rejected project route must never fall through
 * to MainContentView, which has its own (pre-remap) plugin mounting path.
 */
function PluginRoute({ route, projectId }: { route: string; projectId: string | null }) {
  const app = route.startsWith('plugin:app:');
  const id = route.slice(app ? 'plugin:app:'.length : 'plugin:'.length);
  const CoreView = app && (id === CANVAS_HUB_VIEW_ID ? CanvasHubView : coreAppViewFor(id));
  const host = usePluginHost(projectId);
  const name = usePluginStore(s => s.plugins[id]?.manifest?.name || id);
  const saved = useUIStore(s => !!projectId && s.projectExplorerTab[projectId] === route);
  const view = usePluginView(id, app, projectId, saved);
  const mode = view === 'app' || view === 'project' ? view : null;
  const next = CoreView ? route : !view ? 'agents' : mode ? pluginTabRoute({ id, mode }) : route;
  useLayoutEffect(() => {
    const ui = useUIStore.getState();
    if (next !== route && ui.explorerTab === route) {
      ui.setExplorerTab(next, next === 'agents' && saved ? projectId ?? undefined : undefined);
    }
  }, [route, next, projectId, saved]);

  if (CoreView) return <CoreView />;
  if (!view) return null;
  const blocked = !host.allows(id);
  if (blocked || !mode) {
    return <div className="h-full flex flex-col items-center justify-center gap-3 text-ctp-subtext0">
      <div role="status">
        {blocked ? <AnnexDisabledView pluginName={name} /> : view === 'reloading' ? 'Reloading plugin…' : 'Opening plugin…'}
      </div>
      <button type="button" className="focus-ring rounded px-3 py-1.5 text-sm text-ctp-text bg-surface-0 hover:bg-surface-1"
        onClick={() => useUIStore.getState().setExplorerTab('agents', projectId ?? undefined)}>Back to agents</button>
    </div>;
  }
  if (id === CANVAS_VIEW_ID && mode === 'project') return <MainContentView />;
  return <PluginContentView key={JSON.stringify([id, mode, projectId, host.identity, host.generation])} pluginId={id} mode={mode} />;
}

/**
 * The start page shows on the Agents tab while the scope is the project root:
 * its header is selected, or no agent in it is (spec §2), unless a finished
 * quick agent is open.
 */
function useShowsStartPage(projectId: string | null): boolean {
  const explorerTab = useUIStore((s) => s.explorerTab);
  const scope = useChromeScope(projectId ?? undefined);
  const selectedCompletedId = useQuickAgentStore((s) => s.selectedCompletedId);
  return explorerTab === 'agents' && scope === 'project' && !selectedCompletedId;
}

/**
 * Follows the window's width. In a narrow window the sidebar opens over the
 * content and closes once something is picked from it. Opening Settings or Help
 * keeps it open, since their page lists live there.
 */
function useNarrowSidebar(): boolean {
  const narrow = useChromeStore((s) => s.narrowWindow);
  const tab = useUIStore((s) => s.explorerTab);
  const picked = useUIStore((s) => `${s.explorerTab}|${s.settingsSubPage}|${s.settingsContext}|${s.dispatcherOpen}`);
  const activeAgentId = useAgentStore((s) => s.activeAgentId);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const newAgent = useChromeStore((s) => s.newAgent);
  useLayoutEffect(() => {
    const measure = () => useChromeStore.getState().setNarrowWindow(window.innerWidth > 0 && window.innerWidth < NARROW_WINDOW_PX);
    measure();
    window.addEventListener('resize', measure);
    return () => { window.removeEventListener('resize', measure); useChromeStore.getState().setNarrowWindow(false); };
  }, []);
  const lastTab = useRef(tab);
  useEffect(() => {
    const opensNavigator = lastTab.current !== tab && (tab === 'settings' || tab === 'help');
    lastTab.current = tab;
    if (!opensNavigator) useChromeStore.getState().closeNarrowSidebar();
  }, [tab, picked, activeAgentId, activeProjectId, newAgent]);
  return narrow;
}

/** Esc in these belongs to them, not to the sidebar drawn over the page. */
const OWNS_ESCAPE = 'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"], [aria-haspopup][aria-expanded="true"]';

/** On a narrow window the sidebar covers the page, so Esc puts it away, like its backdrop. */
function useEscapeClosesNarrowSidebar(open: boolean): void {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(OWNS_ESCAPE)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      useChromeStore.getState().closeNarrowSidebar();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
}

export function ChromeBody() {
  const previewOpen = useFilePreviewStore(s => s.target !== null && s.visible);
  const panelScope = useAgentPanelScope();
  const projects = useProjectStore((s) => s.projects);
  const projectsLoaded = useProjectStore((s) => s.projectsLoaded);
  const projectsError = useProjectStore((s) => s.projectsError);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const explorerTab = useUIStore((s) => s.explorerTab);
  const previousExplorerTab = useUIStore(s => s.previousExplorerTab);
  const canvasNavigation = useUIStore(s => s.canvasNavigation);
  const canvasNavigationProjectId = useUIStore(s => s.canvasNavigationProjectId);
  const plugins = usePluginStore(s => s.plugins);
  const retiredTitleTab = isRetiredTitleTab(explorerTab, plugins, canvasNavigation && canvasNavigationProjectId === activeProjectId);
  useLayoutEffect(() => useUIStore.getState().normalizeChromeTabs(), [explorerTab, previousExplorerTab, canvasNavigation, canvasNavigationProjectId, activeProjectId, plugins]);
  const activeHostId = useUIStore((s) => s.activeHostId);
  const sidebarWidth = useChromeStore((s) => s.sidebarWidth);
  const sidebarCollapsed = useChromeStore(sidebarHidden);
  const resizeSidebar = useChromeStore((s) => s.resizeSidebar);
  const toggleSidebar = useChromeStore((s) => s.toggleSidebar);
  const narrowWindow = useNarrowSidebar();
  useEscapeClosesNarrowSidebar(narrowWindow && !sidebarCollapsed);
  const newAgent = useChromeStore((s) => s.newAgent);
  const activeAgentId = useAgentStore((s) => s.activeAgentId);
  const dispatcherOpen = useUIStore((s) => s.dispatcherOpen);
  // The welcome tour (#2814) covers the pane until something else opens.
  const tourOpen = useWelcomeTourStore((s) => s.open);

  // The Dispatcher (#2538): its state and agent, and its view while it's on and open.
  useDispatcherSync();
  const restoringDispatcher = useDispatcherRestore();
  const dispatcherAgentId = useDispatcherAgentId();
  const showDispatcher = dispatcherOpen && !!dispatcherAgentId;

  const isSettings = explorerTab === 'settings';
  const isHelp = explorerTab === 'help';
  const pluginRoute = explorerTab.startsWith('plugin:');

  const lastProjectId = useChromeStore((s) => s.lastProjectId);
  const setLastProjectId = useChromeStore((s) => s.setLastProjectId);

  useEffect(() => syncProjectScopeWithActiveAgent(), []);

  // The New agent page covers the pane until the user opens something else:
  // another tab, project, agent or host (#2031), from the sidebar, the palette
  // or a shortcut. The one exception is a selection the page makes itself, the
  // project it just added or the agent it is creating: one that didn't exist
  // when it went busy. That becomes the new baseline.
  const knownIds = useChromeStore((s) => s.newAgentKnownIds);
  const opened = useRef<{ tab: string; project: string | null; agent: string | null; host: string | null } | null>(null);
  useEffect(() => {
    if (!newAgent) { opened.current = null; return; }
    const now = { tab: explorerTab, project: activeProjectId, agent: activeAgentId, host: activeHostId };
    const base = opened.current;
    if (!base) { opened.current = now; return; }
    if (base.tab === now.tab && base.project === now.project && base.agent === now.agent && base.host === now.host) return;
    const own = !!knownIds && base.tab === now.tab && base.host === now.host
      && (now.project === base.project || (!!now.project && !knownIds.projectIds.includes(now.project)))
      && (now.agent === base.agent || now.agent === null || !knownIds.agentIds.includes(now.agent));
    if (own) opened.current = now;
    else useChromeStore.getState().closeNewAgent();
  }, [newAgent, knownIds, explorerTab, activeProjectId, activeAgentId, activeHostId]);
  const showNewAgent = !!newAgent;

  // Like the New agent page, the Dispatcher's view stays until something else
  // opens: a tab, project, agent or host, or the New agent page. Opening it
  // already settles the tab, so the state when it opens is the baseline. The
  // Dispatcher's own agent becoming active is part of its view, not something
  // else opening (#2563).
  const dispatcherBase = useRef<{ tab: string; project: string | null; agent: string | null; host: string | null } | null>(null);
  useEffect(() => {
    if (!dispatcherOpen) { dispatcherBase.current = null; return; }
    const now = { tab: explorerTab, project: activeProjectId, agent: activeAgentId, host: activeHostId };
    const base = dispatcherBase.current;
    if (!base) { dispatcherBase.current = now; return; }
    const ownAgent = !!dispatcherAgentId && now.agent === dispatcherAgentId;
    const same = base.tab === now.tab && base.project === now.project && (base.agent === now.agent || ownAgent) && base.host === now.host;
    if (!same) useUIStore.getState().setDispatcherOpen(false);
    else dispatcherBase.current = now;
  }, [dispatcherOpen, explorerTab, activeProjectId, activeAgentId, activeHostId, dispatcherAgentId]);
  useEffect(() => {
    if (newAgent) useUIStore.getState().setDispatcherOpen(false);
  }, [newAgent]);
  useEffect(() => syncProjectActivityWithAgents(), []);
  useEffect(() => syncCollapsedAgentsWithAgents(), []);

  // The active project decides the host: opening a local agent from the palette
  // or a notification while a satellite is shown brings the sidebar back to
  // Local, and the other way round. A host switch clears the project in the same
  // update (hosts.ts), so this never undoes one.
  useEffect(() => {
    if (!activeProjectId) return;
    const host = hostOf(activeProjectId);
    if (host !== activeHostId) useUIStore.getState().setActiveHost(host);
  }, [activeProjectId, activeHostId]);

  // Remember the most recently active local project.
  useEffect(() => {
    if (activeProjectId && projects.some((p) => p.id === activeProjectId)) setLastProjectId(activeProjectId);
  }, [activeProjectId, projects, setLastProjectId]);

  // There is no Home in the new shell (spec §5.2). With no project selected and
  // nothing else open (startup, or the legacy "Go to Home" shortcut), reopen the
  // most recently active project, falling back to the first one.
  const fallbackProjectId = (lastProjectId && projects.some((p) => p.id === lastProjectId) ? lastProjectId : projects[0]?.id) ?? null;
  useEffect(() => {
    if (!restoringDispatcher && !activeProjectId && !activeHostId && !isSettings && !isHelp && !pluginRoute && !showDispatcher && fallbackProjectId) {
      useProjectStore.getState().setActiveProject(fallbackProjectId);
    }
  }, [restoringDispatcher, activeProjectId, activeHostId, isSettings, isHelp, pluginRoute, showDispatcher, fallbackProjectId]);

  const mode = useSidebarMode();
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const startPage = useShowsStartPage(activeProjectId) && !!activeProject;
  // Not before the project list loads, or first run would flash on every launch.
  const noLocalProjects = projectsLoaded && projects.length === 0 && !activeHostId;
  // An unreadable list is not a fresh install (#4474).
  const firstRun = noLocalProjects && !projectsError;
  const listUnreadable = noLocalProjects && !!projectsError;
  const inPane = !isSettings && !isHelp && !pluginRoute && !showDispatcher;
  const page = tourOpen || restoringDispatcher ? null : showNewAgent ? 'new_agent' : !inPane ? null : activeProjectId ? (startPage ? 'start_page' : null)
    : activeHostId ? 'satellite_start' : (firstRun ? 'first_run' : null);

  // clubhouse.view and clubhouse.ui.surface for slow-frame and render-error
  // signals (spec §8). The start page and first run are panes of their own.
  useEffect(() => {
    if (page) {
      reportChromePage(page);
      return;
    }
    reportChromeView(explorerTab);
    reportChromeSurface(SURFACE_FOR_MODE[mode]);
  }, [page, explorerTab, mode]);

  const content = useMemo(() => {
    // Recover before painting, without mounting a retired plugin view even for one commit.
    if (retiredTitleTab) return null;
    if (tourOpen) return <WelcomeTour />;
    if (showNewAgent && newAgent) return <NewAgentPage key={newAgent.seq} request={newAgent} />;
    // The settings navigator is in the sidebar; the pane shows the selected page.
    if (isSettings) return <MainContentView />;
    if (isHelp) return <HelpView />;
    // The Dispatcher can cover a project plugin without changing its route.
    if (showDispatcher) return <DispatcherView />;
    if (pluginRoute) return <PluginRoute route={explorerTab} projectId={activeProjectId} />;
    if (!activeProjectId) {
      if (activeHostId) return <SatelliteStartPage activeHostId={activeHostId} />;
      // With projects, the fallback above selects one on the next render.
      if (listUnreadable) return <ProjectListUnreadable />;
      return firstRun ? <FirstRun /> : null;
    }
    if (startPage && activeProject) return <ProjectHome project={activeProject}
      overview={(onOpenChanges) => <ProjectStartPage project={activeProject} onOpenChanges={onOpenChanges} />} />;
    return <MainContentView />;
  }, [retiredTitleTab, explorerTab, tourOpen, showNewAgent, newAgent, isSettings, isHelp, pluginRoute, showDispatcher, activeProjectId, activeHostId, firstRun, listUnreadable, startPage, activeProject]);


  return (
    <div className="relative flex-1 min-w-0 min-h-0 flex flex-row" data-testid="chrome-body">
      {/* Here, not in the sidebar, so they open with the sidebar hidden (From a template… on the New agent page). */}
      <ChromeAgentDialogs />
      {/* The window's voice call and its pill (#5158): above the routed views, so opening another one never ends it. */}
      <VoiceCallShell />
      {!sidebarCollapsed && narrowWindow && (
        <button type="button" tabIndex={-1} aria-label="Hide sidebar" data-testid="chrome-sidebar-backdrop"
          className="absolute inset-0 z-dropdown-backdrop bg-ctp-crust/60 cursor-default" onClick={() => useChromeStore.getState().closeNarrowSidebar()} />
      )}
      {!sidebarCollapsed && (
        <div style={{ width: sidebarWidth }} data-testid="chrome-sidebar-slot" data-overlay={narrowWindow || undefined}
          className={narrowWindow ? 'absolute inset-y-0 left-0 z-dropdown max-w-[85%] bg-ctp-mantle border-r border-surface-1 shadow-xl' : 'flex-shrink-0 min-h-0'}>
          <ChromeSidebar />
        </div>
      )}
      {!narrowWindow && <ResizeDivider
        onResize={resizeSidebar}
        onToggleCollapse={toggleSidebar}
        collapsed={sidebarCollapsed}
      />}
      <div className="flex-1 min-w-0 min-h-0 bg-ctp-base">
        <AgentPanelShell scope={panelScope} preview={<FilePreviewHost />} previewOpen={previewOpen}>{content}</AgentPanelShell>
      </div>
    </div>
  );
}
