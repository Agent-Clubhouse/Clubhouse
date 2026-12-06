import { useEffect, useState } from 'react';
import { useUIStore } from '../stores/uiStore';
import { usePluginStore } from '../plugins/plugin-store';
import { useProjectStore } from '../stores/projectStore';
import { useUpdateStore } from '../stores/updateStore';
import { useRemoteProjectStore, isRemoteProjectId, parseNamespacedId } from '../stores/remoteProjectStore';
import { PluginAPIProvider } from '../plugins/plugin-context';
import { createPluginAPI } from '../plugins/plugin-api-factory';
import { getActiveContext } from '../plugins/plugin-loader';
import { PluginErrorBoundary } from './PluginContentView';
import { AgentList } from '../features/agents/AgentList';
import { SettingsSubPage } from '../../shared/types';
import { useFeedbackStore } from '../stores/feedbackStore';


export interface SettingsCategory {
  label: string;
  page: SettingsSubPage;
  /** The sidebar group the page sits in. Pages without one are plain App pages. */
  group?: 'managed';
  /** Indented under the group's "Agent parts" label. */
  part?: boolean;
}

/** Clubhouse-managed agents (#2819): the group that follows About and Agents & CLIs. */
const MANAGED_PAGES: SettingsCategory[] = [
  { label: 'Instruction blocks', page: 'managed-blocks', group: 'managed', part: true },
  { label: 'Skills', page: 'managed-skills', group: 'managed', part: true },
  { label: 'MCP servers', page: 'managed-mcp', group: 'managed', part: true },
  { label: 'Templates', page: 'managed-templates', group: 'managed' },
  { label: 'Orchestration', page: 'managed-orchestration', group: 'managed' },
  { label: 'Helpers', page: 'helpers', group: 'managed' },
  { label: 'Move to managed', page: 'managed-switch', group: 'managed' },
];

/**
 * The settings categories, split into app-wide and per-project pages. Shared by
 * the legacy settings column and the new chrome's sidebar settings navigator.
 */
export function useSettingsCategories(): { app: SettingsCategory[]; project: SettingsCategory[] } {
  const previewChannel = useUpdateStore((s) => s.settings.previewChannel);
  const [showExperimental, setShowExperimental] = useState(false);
  const [showGoobers, setShowGoobers] = useState(false);
  const initFeedback = useFeedbackStore((s) => s.init);
  useEffect(() => { void initFeedback(); }, [initFeedback]);
  useEffect(() => {
    window.clubhouse.app.isPreviewEligible().then((isPreview) => {
      setShowExperimental(isPreview);
    });
    window.clubhouse.app.getExperimentalSettings().then((s) => {
      setShowGoobers(!!s.goobers);
    });
  }, [previewChannel]);

  const app: SettingsCategory[] = [
    { label: 'About', page: 'about' },
    { label: 'Agents & CLIs', page: 'orchestrators' },
    ...MANAGED_PAGES,
    // Auto and the difficulty presets (#3186): they pick for more than helpers, so not under Managed agents.
    { label: 'Smart routing', page: 'smart-selection' },
    // Plan limits and token use for every provider (docs/usage-attribution.md).
    { label: 'Usage', page: 'usage' },
    { label: 'Dispatcher', page: 'dispatcher' },
    // After Dispatcher for now; the settings reorganization (#2750) moves it.
    { label: 'Actions', page: 'actions' },
    { label: 'Group Projects', page: 'group-projects' },
    { label: 'Display & UI', page: 'display' },
    { label: 'External editor', page: 'editor' },
    { label: 'Keyboard shortcuts', page: 'keyboard-shortcuts' },
    { label: 'Notifications & alerts', page: 'notifications' },
    { label: 'Plugins', page: 'plugins' },
    // Annex is stable (#1151), so its page shows with Preview off too (#2811). One page for the network (#3067).
    { label: 'Annex Network', page: 'annex' },
    { label: 'Repository imports', page: 'repository-imports' },
    ...(showGoobers ? [{ label: 'Goobers', page: 'goobers' as SettingsSubPage }] : []),
    { label: 'Updates', page: 'updates' },
    { label: 'Logging', page: 'logging' },
    { label: 'Feedback', page: 'feedback' },
    ...(showExperimental ? [{ label: 'Experimental', page: 'experimental' as SettingsSubPage }] : []),
    { label: "What's new", page: 'whats-new' },
  ];
  const project: SettingsCategory[] = [
    { label: 'General', page: 'project' },
    { label: 'Agents & CLIs', page: 'orchestrators' },
    { label: 'Notifications & alerts', page: 'notifications' },
    { label: 'Plugins', page: 'plugins' },
  ];
  return { app, project };
}

/** Whether `page` is the selected settings page (plugin detail counts as Plugins). */
export function isSettingsPageActive(current: SettingsSubPage, page: SettingsSubPage): boolean {
  return current === page || (page === 'plugins' && current === 'plugin-detail') || (page === 'annex' && current === 'annex-control');
}

function SettingsCategoryNav() {
  const settingsContext = useUIStore((s) => s.settingsContext);
  const settingsSubPage = useUIStore((s) => s.settingsSubPage);
  const setSettingsSubPage = useUIStore((s) => s.setSettingsSubPage);
  const { app, project } = useSettingsCategories();

  const navButton = ({ label, page, group, part }: SettingsCategory) => (
    <button
      key={page}
      onClick={() => setSettingsSubPage(page)}
      className={`w-full ${part ? 'pl-9' : group ? 'pl-6' : 'pl-3'} pr-3 py-2 text-sm text-left cursor-pointer ${
        isSettingsPageActive(settingsSubPage, page)
          ? 'text-ctp-text bg-surface-1'
          : 'text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-subtext1'
      }`}
    >
      {label}
    </button>
  );

  // The same group labels as the new layout's sidebar (SettingsNav), so
  // Skills and MCP servers read as parts of managed agents here too.
  const appRow = (c: SettingsCategory, i: number) => {
    if (c.group !== 'managed') return navButton(c);
    const prev = app[i - 1];
    return (
      <div key={c.page} className="contents">
        {prev?.group !== 'managed' && (
          <div className="px-3 pt-2 pb-1 text-xs font-semibold text-ctp-subtext0" data-testid="settings-classic-group-managed">Managed agents</div>
        )}
        {c.part && !prev?.part && <div className="pl-6 pr-3 pt-1 pb-0.5 text-xs text-ctp-overlay1">Agent parts</div>}
        {navButton(c)}
      </div>
    );
  };

  const isApp = settingsContext === 'app';

  return (
    <div className="flex flex-col bg-ctp-base border-r border-surface-0 h-full min-h-0 overflow-hidden">
      <div className="px-3 py-2 border-b border-surface-0">
        <span className="text-xs font-semibold text-ctp-subtext0">
          {isApp ? 'App settings' : 'Project settings'}
        </span>
      </div>
      <nav className="py-1 flex-1 flex flex-col min-h-0 overflow-y-auto">
        {isApp ? app.map(appRow) : project.map(navButton)}
      </nav>
    </div>
  );
}

function PluginSidebarPanel({ pluginId }: { pluginId: string }) {
  const mod = usePluginStore((s) => s.modules[pluginId]);
  const entry = usePluginStore((s) => s.plugins[pluginId]);
  const _contextRevision = usePluginStore((s) => s.contextRevision);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);

  if (!mod?.SidebarPanel) return null;

  const ctx = getActiveContext(pluginId, activeProjectId || undefined);
  if (!ctx) return null;

  const api = createPluginAPI(ctx, undefined, entry?.manifest);
  const SidebarPanel = mod.SidebarPanel;

  return (
    <PluginErrorBoundary key={pluginId} pluginId={pluginId}>
      <PluginAPIProvider api={api}>
        <SidebarPanel api={api} />
      </PluginAPIProvider>
    </PluginErrorBoundary>
  );
}

/**
 * `bare` drops the panel's own background and right border, for hosts that
 * already draw them (the new chrome's sidebar, spec #2023).
 */
export function AccessoryPanel({ bare = false }: { bare?: boolean } = {}) {
  const explorerTab = useUIStore((s) => s.explorerTab);
  const activePluginId = explorerTab.startsWith('plugin:') ? explorerTab.slice('plugin:'.length) : null;
  const activePluginEntry = usePluginStore((s) => activePluginId ? s.plugins[activePluginId] : undefined);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const pluginMatchState = useRemoteProjectStore((s) => s.pluginMatchState);
  const isRemoteProject = activeProjectId ? isRemoteProjectId(activeProjectId) : false;

  const frame = bare
    ? 'flex flex-col h-full min-h-0 overflow-hidden'
    : 'flex flex-col bg-ctp-base border-r border-surface-0 h-full min-h-0 overflow-hidden';

  if (explorerTab === 'agents') {
    return (
      <div className={frame}>
        <AgentList />
      </div>
    );
  }

  if (explorerTab === 'settings') {
    return <SettingsCategoryNav />;
  }

  // Plugin tabs with sidebar layout
  if (activePluginId) {
    // Security gate: block sidebar rendering for non-annex-enabled plugins on remote projects.
    // Only enforce once satellite snapshot has loaded (matches !== undefined).
    if (isRemoteProject && activeProjectId) {
      const parsed = parseNamespacedId(activeProjectId);
      if (parsed) {
        const matches = pluginMatchState[parsed.satelliteId];
        if (matches !== undefined) {
          const match = matches.find((p) => p.id === activePluginId);
          if (!match?.annexEnabled) {
            return null;
          }
        }
      }
    }

    const layout = activePluginEntry?.manifest.contributes?.tab?.layout ?? 'sidebar-content';

    if (layout === 'sidebar-content') {
      return (
        <div className={frame} data-testid="accessory-plugin-panel">
          <PluginSidebarPanel pluginId={activePluginId} />
        </div>
      );
    }
  }

  return null;
}
