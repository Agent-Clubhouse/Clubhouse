import { useLegacyPluginTabs } from './pluginTabSurfaces';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { RemoteProjectDialog } from '../features/projects/RemoteProjectDialog';
import { useSettingsHostStore } from '../features/settings/settingsHostStore';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAgentStatuses } from '../features/agents/agent-status-store';
import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useAnnexClientStore, type SatelliteConnection } from '../stores/annexClientStore';
import { useRemoteProjectStore, satellitePrefix, parseNamespacedId } from '../stores/remoteProjectStore';
import { usePendingPermissionStore } from '../stores/pendingPermissionStore';
import { useCommandPaletteStore } from '../stores/commandPaletteStore';
import { usePluginStore } from '../plugins/plugin-store';
import { useOrderedShallow } from '../hooks/useOrderedShallow';
import type { PluginRegistryEntry } from '../../shared/plugin-types';
import type { Agent } from '../../shared/types';
import { sanitizeSvg } from '../utils/sanitize-svg';
import { useSidebarOrder } from './sidebar/useSidebarOrder';
import { ProjectTree } from './sidebar/ProjectTree';
import { FilterResults } from './sidebar/FilterResults';
import { useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
import { Tooltip, formatShortcut } from '../components/Tooltip';
import { NeedsYou, NeedsYouStrip } from './sidebar/NeedsYou';
import { ListBody } from './sidebar/ListBody';
import { SettingsNav } from './sidebar/SettingsNav';
import { AgentSettingsNav } from './sidebar/AgentSettingsNav';
import { requestCloseAgentSettings, requestLeaveAgentSettings } from '../features/agents/agentSettingsPages';
import { HelpNav } from '../features/help/LazyHelp';
import { SidebarBreadcrumb } from './sidebar/SidebarBreadcrumb';
import { useSidebarMode } from './listTabs';
import type { NeedsAttentionItem } from './sidebar/treeModel';
import { useEveryHostNeedsAttention, useLocalNeedsAttention } from './sidebar/useNeedsAttention';
import { useHelperDisposeRequestStore } from '../stores/helperDisposeRequestStore';
import { useHelperStartRequestStore } from '../stores/helperStartRequestStore';
import { grantRequestsByAgent, useGrantRequestStore } from '../stores/grantRequestStore';
import { useAgentDetailsStore } from '../features/agents/details/detailsStore';
import { ShowMenu, LOCAL_HOST } from './sidebar/ShowMenu';
import { buildNetworkProjects, linkGroupOf } from './sidebar/networkTree';
import { useNetworkSidebarStore } from './sidebar/networkSidebarStore';
import { useVisibleProjectLinks } from './sidebar/projectLinks';
import { LinkSuggestionLine } from './sidebar/LinkSuggestionLine';
import { PopupMenu, type MenuItem } from '../components/PopupMenu';
import { useClickOutside } from './sidebar/useClickOutside';
import { hostOf, returnToThisMachine, switchHost } from './hosts';
import { openNewAgentOrDialog } from './startPage';
import { useChromeStore, appRowShowsLabels, APP_ROW_ICON_BUTTON_PX } from './chromeStore';
import { CHROME_CORE_APP_ITEMS, GROUP_PROJECTS_VIEW_ID, CANVAS_VIEW_ID, CANVAS_HUB_VIEW_ID } from './coreAppItems';
import { openGroupProjectsHub } from '../features/group-projects/groupProjectsNav';
import { openAppView } from './openAppView';
import { reportChromeFeature, reportChromeActionFailed } from './telemetry';
import { FeedbackButton } from '../features/feedback/FeedbackButton';
import { AppNotices } from '../features/app/AppNotices';
import { TruncatedLabel } from '../components/TruncatedLabel';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { DispatcherDebugChildRows, DispatcherHelpersRows, DispatcherRow, DispatcherWorkRow, RemoteDispatcherRow } from './sidebar/DispatcherRow';
import { useDispatcherHelpers, useDispatcherHelpersSync, useSelectedDispatcherHelper } from '../features/dispatcher/dispatcherHelpers';
import {
  useDispatcherDebug,
  useDispatcherDebugHelpers,
  useDispatcherDebugHelpersSync,
  useDispatcherDebugScribes,
  useDispatcherDebugTarget,
  useDispatcherWorkOpen,
  type DispatcherDebugTarget,
} from '../features/dispatcher/dispatcherDebug';
import { visibleRequestAgentId, isDispatcherAgent, useDispatcherAgentId, useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { closeProjectFromUi } from '../features/projects/close-project';
import { useDispatcherPresence } from '../features/dispatcher/useDispatcherPresence';
import { useRemoteDispatcherSelection } from '../features/dispatcher/remoteDispatcherSelection';
import { closeDispatcher, openDispatcher } from '../features/dispatcher/dispatcherNav';
import { remoteDispatcherChat } from '../features/dispatcher/remoteDispatcherTarget';

/**
 * Sidebar for the new chrome (docs/chrome-redesign-spec.md §2, §4.2): the host
 * switcher, Canvas and Group Projects, search and New, “Needs you” across hosts, the
 * active host's project tree (or a tab's list, or Settings), and a footer.
 *
 * Legacy test IDs are kept where the element means the same thing (§9):
 * `project-<id>`, `agent-item-<id>`, `agent-list`, `nav-add-project`,
 * `nav-help`, `nav-settings`.
 */

const PLUGIN_FALLBACK_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  </svg>
);

/** App-level items that get the inline buttons; every other top rail item goes in the overflow menu. */
const INLINE_APP_ITEMS: string[] = [];


const railIcon = (entry: PluginRegistryEntry) => {
  const icon = entry.manifest.contributes!.railItem!.icon;
  return icon ? <span className="flex items-center" dangerouslySetInnerHTML={{ __html: sanitizeSvg(icon) }} /> : PLUGIN_FALLBACK_ICON;
};


function MenuButton({ label, testId, children, items, disabled }: {
  label: string;
  testId: string;
  children: React.ReactNode;
  items: Array<{ label: string; shortcut?: string; onSelect: () => void }>;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useClickOutside(ref, open, close);
  return (
    <div ref={ref} className="relative">
      <Tooltip content={label} disabled={open}>
        <button
          type="button"
          data-testid={testId}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={label}
          disabled={disabled}
          onClick={() => setOpen((o) => !o)}
          className="h-7 px-2.5 rounded-md flex items-center gap-1.5 text-xs font-medium text-ctp-accent bg-ctp-accent/15 hover:bg-ctp-accent/25 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {children}
        </button>
      </Tooltip>
      {open && (
        <div role="menu" className="absolute right-0 top-8 z-dropdown min-w-[180px] py-1 rounded-lg border border-surface-1 bg-ctp-mantle shadow-xl">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); item.onSelect(); }}
              className="w-full px-3 py-1.5 flex items-center gap-4 text-left text-xs text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
            >
              {item.label}
              {item.shortcut && <kbd className="ml-auto font-sans text-ctp-overlay1">{item.shortcut}</kbd>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface AppRowEntry {
  id: string;
  label: string;
  /** Shown in the tooltip when it differs from the label. */
  title: string;
  icon: React.ReactNode;
}

/**
 * The app row: Canvas (a plugin rail item), Group Projects (a core
 * entry, never in More), then More app views (#3544). Below
 * APP_ROW_LABELS_MIN_SIDEBAR (chromeStore.ts) only the selected entry shows its
 * label and the rest are icons. A button's aria-label is always its label; a
 * tooltip shows while its label is hidden, or when a shown label is cut off.
 */
function PluginTabRows() {
  const projectId = useProjectStore(s => s.activeProjectId);
  const explorerTab = useUIStore(s => s.explorerTab);
  const tabs = useLegacyPluginTabs(projectId).filter(tab => tab.layout === 'full');
  return <nav aria-label="Plugin views" className="px-2 text-xs">{tabs.map(tab => {
    const route = tab.mode === 'app' ? `plugin:app:${tab.id}` : `plugin:${tab.id}`;
    return <button key={tab.id} type="button" data-testid={`chrome-plugin-row-${tab.id}`} aria-pressed={explorerTab === route}
      className="w-full flex items-center gap-2 p-2 rounded hover:bg-surface-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue"
      onClick={() => useUIStore.getState().setExplorerTab(route)}>
      {tab.icon && <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: sanitizeSvg(tab.icon) }} />}{tab.label}
    </button>;
  })}</nav>;
}

function AppRow({ inline, overflow, explorerTab, onOpen }: {
  inline: PluginRegistryEntry[];
  overflow: PluginRegistryEntry[];
  explorerTab: string;
  onOpen: (id: string) => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setMoreOpen(false), []);
  useClickOutside(moreRef, moreOpen, close);
  const labels = appRowShowsLabels(useChromeStore((s) => s.sidebarWidth));

  const entries: AppRowEntry[] = [
    ...inline.map((entry) => {
      const rail = entry.manifest.contributes!.railItem!;
      return { id: entry.manifest.id, label: rail.label, title: rail.title || rail.label, icon: railIcon(entry) };
    }),
    ...CHROME_CORE_APP_ITEMS,
  ];

  // Narrow, the selected entry's label is the one that shows; with none selected they share the row as icons.
  const selectionShown = !labels && entries.some((entry) => explorerTab === `plugin:app:${entry.id}`);

  const menuItems = () => Array.from(moreRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
  const focusItem = (index: number) => {
    const items = menuItems();
    items[(index + items.length) % items.length]?.focus();
  };
  const onMoreKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' && moreOpen) {
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = menuItems();
      const at = items.indexOf(document.activeElement as HTMLElement);
      if (!moreOpen) {
        setMoreOpen(true);
        // The menu mounts on the next render; its first item takes focus then.
        requestAnimationFrame(() => focusItem(event.key === 'ArrowDown' ? 0 : -1));
      } else if (at === -1) {
        focusItem(event.key === 'ArrowDown' ? 0 : -1);
      } else {
        focusItem(at + (event.key === 'ArrowDown' ? 1 : -1));
      }
    }
  };

  return (
    <nav aria-label="App views" className="flex-shrink-0 px-2 pb-2 flex items-center gap-1.5">
      {entries.map((entry) => {
        const active = explorerTab === `plugin:app:${entry.id}`;
        const showLabel = labels || active;
        // With the label shown, a title that differs from it is the tooltip; otherwise the label's own
        // tooltip opens only if it is cut off. With it hidden, the tooltip always names the entry.
        const distinctTitle = entry.title !== entry.label;
        return (
          <Tooltip key={entry.id} content={entry.title} disabled={showLabel && !distinctTitle}>
          <button
            type="button"
            data-testid={`app-row-${entry.id}`}
            data-active={active}
            aria-label={entry.label}
            aria-current={active ? 'page' : undefined}
            onClick={() => onOpen(entry.id)}
            style={showLabel || !selectionShown ? undefined : { width: APP_ROW_ICON_BUTTON_PX }}
            className={`min-w-0 h-[30px] rounded-md border flex items-center text-[13px] font-medium cursor-pointer [&_svg]:w-[15px] [&_svg]:h-[15px] [&_svg]:flex-shrink-0 ${
              showLabel ? 'flex-auto px-2 gap-1.5' : selectionShown ? 'flex-none justify-center' : 'flex-1 justify-center'
            } ${
              active ? 'border-surface-2 bg-surface-0 text-ctp-text' : 'border-surface-0 text-ctp-subtext1 hover:bg-surface-0/60 hover:text-ctp-text'
            }`}
          >
            {entry.icon}
            {showLabel && (distinctTitle ? <span className="truncate">{entry.label}</span> : <TruncatedLabel text={entry.label} />)}
          </button>
          </Tooltip>
        );
      })}
      {overflow.length > 0 && (
        <div ref={moreRef} className="relative" onKeyDown={onMoreKeyDown}>
          <Tooltip content="More app views" disabled={moreOpen}>
            <button
              ref={moreButtonRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-label="More app views"
              onClick={() => setMoreOpen((o) => !o)}
              className="h-[30px] w-[30px] rounded-md border border-surface-0 flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0/60 hover:text-ctp-text cursor-pointer"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
            </button>
          </Tooltip>
          {moreOpen && (
            <div role="menu" className="absolute right-0 top-9 z-dropdown min-w-[180px] py-1 rounded-lg border border-surface-1 bg-ctp-mantle shadow-xl">
              {overflow.map((entry) => (
                <button
                  key={entry.manifest.id}
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreOpen(false); onOpen(entry.manifest.id); }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer [&_svg]:w-[14px] [&_svg]:h-[14px]"
                >
                  {railIcon(entry)}
                  {entry.manifest.contributes!.railItem!.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </nav>
  );
}

const FunnelIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 5h16l-6 7.5V18l-4 2v-7.5z" />
  </svg>
);

/**
 * The filter field (#2031): a real text field that narrows the project tree in
 * place. Esc clears it, Down moves into the results, Enter opens the first one.
 */
function SidebarFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const results = () => e.currentTarget.closest('aside')?.querySelectorAll<HTMLElement>('[data-testid="filter-results"] [role="treeitem"]');
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (value) onChange('');
      else e.currentTarget.blur();
    } else if (e.key === 'ArrowDown' && value) {
      const first = results()?.[0];
      if (first) { e.preventDefault(); first.focus(); }
    } else if (e.key === 'Enter' && value) {
      e.preventDefault();
      // The first agent if there is one, else the first project.
      const items = [...(results() ?? [])];
      (items.find((el) => el.dataset.treeKey?.startsWith('agent:')) ?? items[0])?.click();
    }
  };
  return (
    <div className="relative flex-1 min-w-0">
      <span className="absolute left-2 top-1/2 -translate-y-1/2 flex text-ctp-overlay1 pointer-events-none">{FunnelIcon}</span>
      <input
        ref={inputRef}
        type="text"
        data-testid="chrome-filter"
        aria-label="Filter projects and agents"
        placeholder="Filter"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        spellCheck={false}
        autoComplete="off"
        className={`w-full h-7 pl-[26px] ${value ? 'pr-7' : 'pr-2'} rounded-md border border-surface-1 bg-ctp-crust text-[12.5px] text-ctp-text placeholder:text-ctp-overlay0 focus-ring`}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear filter"
          title="Clear filter"
          onClick={() => { onChange(''); inputRef.current?.focus(); }}
          className="absolute right-1 top-1/2 -translate-y-1/2 w-5 h-5 rounded flex items-center justify-center text-ctp-overlay1 hover:text-ctp-text cursor-pointer focus-ring"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12" /></svg>
        </button>
      )}
    </div>
  );
}

const CommandGlyph = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z" />
  </svg>
);

/**
 * The bordered command palette button (#2031): the ⌘ glyph on macOS, a Ctrl K
 * keycap elsewhere, where ⌘ means nothing. Pressed while the palette is open.
 */
function PaletteButton({ onOpen }: { onOpen: () => void }) {
  const isOpen = useCommandPaletteStore((s) => s.isOpen);
  const binding = useKeyboardShortcutsStore((s) => s.shortcuts['command-palette']?.currentBinding);
  const mac = window.clubhouse.platform === 'darwin';
  // ⌘K on macOS, Ctrl+K elsewhere; the keycap spells it "Ctrl K".
  const shortcut = binding ? formatShortcut(binding) : '';
  return (
    <Tooltip content="Command palette" shortcutAction="command-palette">
    <button
      type="button"
      data-testid="chrome-palette-button"
      aria-label="Command palette"
      aria-keyshortcuts={binding ? binding.replace('Meta', mac ? 'Meta' : 'Control') : undefined}
      aria-pressed={isOpen}
      onClick={onOpen}
      className={`flex-shrink-0 h-7 rounded-md border flex items-center justify-center cursor-pointer focus-ring ${
        mac || !shortcut ? 'w-7' : 'px-2 text-xs font-medium whitespace-nowrap'
      } ${isOpen ? 'border-surface-2 bg-surface-0 text-ctp-text' : 'border-surface-1 text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text'}`}
    >
      {mac || !shortcut ? CommandGlyph : shortcut.replace(/\+/g, ' ')}
    </button>
    </Tooltip>
  );
}

/** What the hover card and the row's name say for a computer with no alias (#3607). */
const UNKNOWN_COMPUTER = 'Unknown computer';
/** Its short label, which fits a row without being cut. */
const UNKNOWN_LABEL = 'Unknown';

/**
 * A machine's name, short enough for an agent row (#3065). Where aliases
 * collide the ID tail goes beside it (shown whole, never cut), so the name
 * gives way to it (#3607).
 */
function shortMachineLabel(alias: string | undefined, idTail = ''): string {
  const name = alias?.trim() || UNKNOWN_LABEL;
  const room = idTail ? 14 - 1 - idTail.length : 14;
  return name.length > room ? `${name.slice(0, room - 1)}…` : name;
}

export function ChromeSidebar() {
  const projects = useProjectStore((s) => s.projects);
  const projectIcons = useProjectStore((s) => s.projectIcons);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const setActiveProject = useProjectStore((s) => s.setActiveProject);
  const pickAndAddProject = useProjectStore((s) => s.pickAndAddProject);
  const reorderProjects = useProjectStore((s) => s.reorderProjects);
  const explorerTab = useUIStore((s) => s.explorerTab);
  const setExplorerTab = useUIStore((s) => s.setExplorerTab);
  const toggleHelp = useUIStore((s) => s.toggleHelp);
  const toggleSettings = useUIStore((s) => s.toggleSettings);
  const agents = useAgentStore(useOrderedShallow((s) => s.agents));
  // Chat agents show their chat session's state, as the chat header does (#2197).
  const detailed = useAgentStatuses();
  const activeAgentId = useAgentStore((s) => s.activeAgentId);
  const setActiveAgent = useAgentStore((s) => s.setActiveAgent);
  const completedByProject = useQuickAgentStore((s) => s.completedAgents);
  const selectedCompletedId = useQuickAgentStore((s) => s.selectedCompletedId);
  const plugins = usePluginStore((s) => s.plugins);
  const appEnabled = usePluginStore((s) => s.appEnabled);
  const setProjectCollapsed = useChromeStore((s) => s.setProjectCollapsed);
  const setProjectScope = useChromeStore((s) => s.setProjectScope);
  const projectScopeId = useChromeStore((s) => s.projectScopeId);
  const mode = useSidebarMode();
  const listLabel = usePluginStore((s) => {
    if (!explorerTab.startsWith('plugin:')) return undefined;
    const tab = s.plugins[explorerTab.slice('plugin:'.length)]?.manifest.contributes?.tab;
    return tab?.label;
  });
  const forgetProjects = useChromeStore((s) => s.forgetProjects);
  const activeHostId = useUIStore((s) => s.activeHostId);
  const satellites = useAnnexClientStore((s) => s.satellites);
  const satelliteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const remoteDetailed = useRemoteProjectStore((s) => s.remoteAgentDetailedStatus);
  const remoteProjectIcons = useRemoteProjectStore((s) => s.remoteProjectIcons);
  // Every machine's projects and agents in one list (#3065); Show narrows it to one machine.
  const show = useNetworkSidebarStore((s) => s.show);
  const links = useVisibleProjectLinks();
  // The Dispatcher's pinned row (#2538), while it's turned on.
  const dispatcherAgentId = useDispatcherAgentId();
  const dispatcherAgent = dispatcherAgentId ? agents[dispatcherAgentId] : undefined;
  const dispatcherPath = useDispatcherStore((s) => s.project?.path);
  const dispatcherLoadError = useDispatcherStore((s) => s.loadError);
  // Shown from its state, so a failed agent load still opens the view with its error (#2572).
  const dispatcherShown = useUIStore((s) => s.dispatcherOpen) && !!dispatcherAgentId;
  // The debug view (#3188): a row for its controller, whose chat the Dispatcher's view shows instead.
  const dispatcherDebug = useDispatcherDebug();
  const dispatcherPresence = useDispatcherPresence();
  const selectedRemoteMachine = useRemoteDispatcherSelection((s) => s.machine);
  const remoteControllerSelected = useRemoteDispatcherSelection((s) => s.controller);
  const remoteAgentIcons = useRemoteProjectStore((s) => s.remoteAgentIcons);
  const dispatcherWorkOpen = useDispatcherWorkOpen();
  const dispatcherDebugTarget = useDispatcherDebugTarget();
  const dispatcherWorkId = useDispatcherStore((s) => s.state?.agentId ?? null);
  useDispatcherDebugHelpersSync(!!dispatcherAgentId && dispatcherDebug && !!dispatcherWorkId);
  const debugHelpers = useDispatcherDebugHelpers();
  const debugScribes = useDispatcherDebugScribes();
  // Its controller helpers, in the normal sidebar (helper ownership).
  useDispatcherHelpersSync(!!dispatcherAgentId);
  const dispatcherHelpers = useDispatcherHelpers();
  const selectedDispatcherHelper = useSelectedDispatcherHelper();
  // The controller's own running state: `running` is true while either of its agents runs.
  const dispatcherWorkRunning = useDispatcherStore((s) => !!s.state?.workRunning);
  const dispatcherRequestsUnderWay = useDispatcherStore((s) => s.state?.requestsUnderWay ?? 0);

  // The filter narrows the tree in place (#2031); it applies only while the tree is shown.
  const [filter, setFilter] = useState('');
  const filtering = mode === 'tree' && filter.trim().length > 0;
  const changeFilter = useCallback((value: string) => {
    if (!filter.trim() && value.trim()) reportChromeFeature('sidebar_filter');
    setFilter(value);
  }, [filter]);

  // A satellite that was unpaired can't stay the host (as in the legacy rail), or what Show narrows to.
  useEffect(() => {
    if (activeHostId && satellites.length > 0 && !satellites.some((s) => s.id === activeHostId)) switchHost(null);
  }, [activeHostId, satellites]);
  // Only once the paired list has loaded (it's empty at startup), so a saved choice survives a restart.
  useEffect(() => {
    if (show !== 'all' && show !== 'local' && satellites.length > 0 && !satellites.some((s) => s.id === show)) useNetworkSidebarStore.getState().setShow('all');
  }, [show, satellites]);
  // Meanwhile, a choice of a computer that isn't paired shows everything rather than nothing.
  const effectiveShow = show === 'all' || show === 'local' || satellites.some((s) => s.id === show) ? show : 'all';

  // An unpaired satellite's pins, collapsed state and folds go with it. Only on
  // unpairing: a satellite that goes offline keeps them for when it is back.
  const prevSatelliteIdsRef = useRef<string[] | null>(null);
  useEffect(() => {
    const ids = satellites.map((s) => s.id);
    const prev = prevSatelliteIdsRef.current;
    if (prev) {
      const current = new Set(ids);
      for (const id of prev) {
        if (current.has(id)) continue;
        useChromeStore.getState().forgetProjectsWithPrefix(satellitePrefix(id));
        // Unpairing is local. Shared links survive and reappear after pairing again.
      }
    }
    if (ids.length > 0 || prev) prevSatelliteIdsRef.current = ids;
  }, [satellites]);

  // When a project is removed, drop its pin, collapsed state and folds. Compared
  // against the previous non-empty list so the empty list at startup prunes nothing.
  const prevProjectIdsRef = useRef<string[] | null>(null);
  useEffect(() => {
    const ids = projects.map((p) => p.id);
    const prev = prevProjectIdsRef.current;
    if (ids.length > 0 || prev) {
      if (prev) {
        const current = new Set(ids);
        const removed = prev.filter((id) => !current.has(id));
        if (removed.length > 0) {
          forgetProjects(removed);
          const gone = new Set(removed);
          useNetworkSidebarStore.getState().prune((projectId) => !gone.has(projectId));
        }
      }
      prevProjectIdsRef.current = ids;
    }
  }, [projects, forgetProjects]);

  // App-level plugin items, same visibility rule as the legacy rail.
  const { inlineItems, overflowItems, bottomItems } = useMemo(() => {
    const items = appEnabled
      .map((id) => plugins[id])
      .filter((entry): entry is PluginRegistryEntry => {
        if (!entry) return false;
        if (entry.manifest.scope !== 'app' && entry.manifest.scope !== 'dual') return false;
        if (entry.status === 'incompatible') return false;
        return !!entry.manifest.contributes?.railItem && !entry.manifest.contributes?.tab;
      });
    const top = items.filter((e) => (e.manifest.contributes!.railItem!.position ?? 'top') === 'top');
    return {
      inlineItems: INLINE_APP_ITEMS.map((id) => top.find((e) => e.manifest.id === id)).filter((e): e is PluginRegistryEntry => !!e),
      overflowItems: top.filter((e) => !INLINE_APP_ITEMS.includes(e.manifest.id) && !CHROME_CORE_APP_ITEMS.some(item => item.id === e.manifest.id)),
      bottomItems: items.filter((e) => e.manifest.contributes!.railItem!.position === 'bottom'),
    };
  }, [appEnabled, plugins]);

  // Every machine's projects, this one's first, grouped by project: linked projects show as one (#3065, #3066).
  const machineOrder = useMemo(
    () => [...satellites].sort((a, b) => a.alias.localeCompare(b.alias)).map((s) => s.id),
    [satellites],
  );
  const network = useMemo(
    () => buildNetworkProjects({ local: projects, remote: satelliteProjects, machineOrder, links, show: effectiveShow, machineOf: hostOf }),
    [projects, satelliteProjects, machineOrder, links, effectiveShow],
  );
  const treeProjects = network.projects;
  const treeAgents = useMemo(() => ({ ...agents, ...remoteAgents }), [agents, remoteAgents]);
  const treeDetailed = useMemo(() => ({ ...detailed, ...remoteDetailed }), [detailed, remoteDetailed]);
  const treeIcons = useMemo(() => ({ ...projectIcons, ...remoteProjectIcons }), [projectIcons, remoteProjectIcons]);
  const localProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const agentsByProject = useMemo(() => {
    // Each group's agents, from every project in it, each still on its own machine.
    const groupOf = new Map<string, string>();
    for (const [groupId, ids] of Object.entries(network.members)) for (const id of ids) groupOf.set(id, groupId);
    const map: Record<string, Agent[]> = {};
    for (const agent of Object.values(treeAgents)) {
      const groupId = groupOf.get(agent.projectId);
      if (!groupId) continue;
      (map[groupId] ??= []).push(agent);
    }
    return map;
  }, [treeAgents, network]);
  const isRemoteProject = useCallback((projectId: string) => hostOf(projectId) !== null, []);
  // Linked copies share Pin and Mark inactive across computers.
  const isLinkedProject = useCallback((projectId: string) => !!linkGroupOf(links, projectId), [links]);
  // A short label for an agent on another machine, and whether that machine is offline; none for this machine's.
  // One object per machine, so rows (and the memoized groups) see the same value until that machine changes.
  const machineInfo = useMemo(() => {
    // Computers that share an alias (compared without case) are told apart by the tail of each one's identity
    // fingerprint (the paired computer's, already held here; it doesn't change when the computer is renamed).
    // It is 4 characters, longer only if those still match. The rest of the computers get nothing added.
    const aliasOf = (s: { alias?: string }) => s.alias?.trim() || UNKNOWN_COMPUTER;
    const byAlias = new Map<string, typeof satellites>();
    for (const s of satellites) byAlias.set(aliasOf(s).toLowerCase(), [...(byAlias.get(aliasOf(s).toLowerCase()) ?? []), s]);
    const idTails = new Map<string, string>();
    for (const group of byAlias.values()) {
      if (group.length < 2) continue;
      const ids = group.map((s) => s.fingerprint.replace(/:/g, '').toUpperCase());
      let len = 4;
      while (len < Math.max(...ids.map((i) => i.length)) && new Set(ids.map((i) => i.slice(-len))).size < ids.length) len += 2;
      group.forEach((s, i) => idTails.set(s.id, ids[i].slice(-len)));
    }
    return new Map(satellites.map((s) => {
      const tail = idTails.get(s.id) ?? '';
      return [s.id, { label: shortMachineLabel(s.alias, tail), idTail: tail || undefined, fullName: tail ? `${aliasOf(s)} (ID ${tail})` : aliasOf(s), offline: s.state !== 'connected' }];
    }));
  }, [satellites]);
  const projectMachine = useCallback((projectId: string) => {
    const host = hostOf(projectId);
    return host ? machineInfo.get(host) ?? { label: shortMachineLabel(undefined), fullName: UNKNOWN_COMPUTER, offline: true } : undefined;
  }, [machineInfo]);
  const agentMachine = useCallback((agent: Agent) => projectMachine(agent.projectId), [projectMachine]);
  // A header on another computer names every computer in its group, not only its first copy's (#3607).
  // A group headed by this computer's project is this computer's, as before.
  const projectMachines = useCallback((projectId: string) => {
    if (!projectMachine(projectId)) return [];
    const seen = new Set<string>();
    return (network.members[projectId] ?? [projectId]).flatMap((id) => {
      const machine = projectMachine(id);
      return machine && !seen.has(machine.fullName ?? '') && seen.add(machine.fullName ?? '') ? [machine] : [];
    });
  }, [projectMachine, network]);
  // Manual or most-recent order (#2116), shared by the tree and the filter results.
  // A row's Recent activity counts its linked copies and its running agents on any machine (#3542).
  const ordered = useSidebarOrder(treeProjects, agentsByProject, network.members);

  // This computer's queue: agents' prompts plus dispose (#2229), start (#2234) and Clubhouse
  // permission (#2970) requests. The voice call screen reads the same hooks (useNeedsAttention).
  const localNeeds = useLocalNeedsAttention(agents, detailed, localProjectIds, dispatcherAgentId);
  // Needs you covers every host, so a blocked agent anywhere is one click away.
  const needs = useEveryHostNeedsAttention(localNeeds);
  const needsByHost = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of needs) counts[item.hostId ?? LOCAL_HOST] = (counts[item.hostId ?? LOCAL_HOST] ?? 0) + 1;
    return counts;
  }, [needs]);
  const projectNames = useMemo(() => {
    const names: Record<string, string> = {};
    for (const p of projects) names[p.id] = p.displayName || p.name;
    for (const list of Object.values(satelliteProjects)) for (const p of list) names[p.id] = p.displayName || p.name;
    return names;
  }, [projects, satelliteProjects]);

  // Group Projects opens its hub (all groups); any open group closes. Every other entry is a plain app view.
  const openAppItem = useCallback((id: string) => {
    if (id === GROUP_PROJECTS_VIEW_ID) openGroupProjectsHub();
    else openAppView(id === CANVAS_VIEW_ID ? CANVAS_HUB_VIEW_ID : id);
  }, []);

  const isProjectTab = explorerTab !== 'settings' && explorerTab !== 'help' && !explorerTab.startsWith('plugin:app:');
  // While the Dispatcher's view is open, its row is the selection, not the tree's.
  const treeActiveAgentId = dispatcherShown || !isProjectTab ? null : activeAgentId;
  const treeActiveProjectId = dispatcherShown || !isProjectTab ? null : activeProjectId;

  // Selecting a project header makes the project root the scope (spec §4.5).
  // The project's remembered agent is cleared too, so the project-switch effect
  // (App.tsx restoreProjectAgent) doesn't reselect it and end the project scope.
  const selectProject = useCallback((projectId: string) => {
    useChromeStore.getState().closeNewAgent();
    closeDispatcher();
    // A project on another machine shows that machine's views; this machine's, this one's.
    switchHost(hostOf(projectId));
    setActiveProject(projectId);
    setActiveAgent(null, projectId);
    setProjectScope(projectId);
    setProjectCollapsed(projectId, false);
    // A header selects the project start page, including when its Canvas is already open.
    setExplorerTab('agents', projectId);
    reportChromeFeature('project_select');
  }, [setActiveProject, setActiveAgent, setProjectScope, setProjectCollapsed, setExplorerTab]);

  // Selecting an agent opens its chat and its own saved panel.
  // An agent on another host switches the host first (a remote Needs you row).
  const openAgent = useCallback((agent: Agent, afterOpen?: () => void) => requestLeaveAgentSettings(() => {
    useChromeStore.getState().closeNewAgent();
    closeDispatcher();
    useQuickAgentStore.getState().selectCompleted(null);
    switchHost(hostOf(agent.projectId));
    setProjectScope(null);
    const sameProject = useProjectStore.getState().activeProjectId === agent.projectId;
    if (!sameProject) setActiveProject(agent.projectId);
    // Recording the tab for the project keeps the project-switch effect from restoring another one.
    setExplorerTab('agents', agent.projectId);
    setActiveAgent(agent.id, agent.projectId);
    afterOpen?.();
  }), [setActiveProject, setProjectScope, setExplorerTab, setActiveAgent]);

  const selectAgent = useCallback((agent: Agent) => {
    openAgent(agent);
    reportChromeFeature('agent_select');
  }, [openAgent]);

  const [remoteProjectAction, setRemoteProjectAction] = useState<{ mode: 'add' | 'settings'; machine?: string; projectId?: string } | null>(null);
  const openProjectSettings = useCallback((projectId: string) => {
    const remote = parseNamespacedId(projectId);
    if (remote) { setRemoteProjectAction({ mode: 'settings', machine: remote.satelliteId, projectId: remote.agentId }); return; }
    returnToThisMachine(projectId);
    useUIStore.getState().openProjectSettings(projectId);
  }, []);
  const reorderProjectAgents = useCallback((projectId: string, orderedIds: string[]) => {
    const remote = parseNamespacedId(projectId);
    if (remote) {
      const originals = orderedIds.map((id) => parseNamespacedId(id));
      if (originals.some((id) => !id || id.satelliteId !== remote.satelliteId)) return;
      void useAnnexClientStore.getState().sendAgentReorder(remote.satelliteId, remote.agentId, originals.map((id) => id!.agentId));
      reportChromeFeature('agent_reorder');
      return;
    }
    const project = useProjectStore.getState().projects.find((p) => p.id === projectId);
    if (!project) return;
    useAgentStore.getState().reorderAgents(project.path, orderedIds).catch((err) => reportChromeActionFailed('reorder_agents', err));
    reportChromeFeature('agent_reorder');
  }, []);

  // A project seen for the first time starts its idle clock now, so nothing
  // starts out idle when the rule ships (§2 idle rule).
  useEffect(() => {
    if (treeProjects.length > 0) useChromeStore.getState().seedActivity(treeProjects.map((p) => p.id));
  }, [treeProjects]);

  // A string key rather than the whole projectEnabled record (selector-safety
  // guard): the sidebar re-renders only when the set of Terminal projects changes.
  const terminalProjectKey = usePluginStore((s) => Object.entries(s.projectEnabled)
    .filter(([, ids]) => ids.includes('terminal')).map(([id]) => id).sort().join('\n'));
  const remotePluginMatches = useRemoteProjectStore((s) => s.pluginMatchState);
  const terminalProjectIds = useMemo(() => {
    const enabled = new Set(terminalProjectKey ? terminalProjectKey.split('\n') : []);
    for (const [satelliteId, matches] of Object.entries(remotePluginMatches)) {
      if (matches.some((plugin) => plugin.id === 'terminal' && plugin.status === 'matched' && plugin.annexEnabled)) {
        for (const project of satelliteProjects[satelliteId] ?? []) enabled.add(project.id);
      }
    }
    return enabled;
  }, [terminalProjectKey, remotePluginMatches, satelliteProjects]);
  // Open after the same navigation guard as selecting the agent.
  const openTerminal = useCallback((agent: Agent) => {
    if (agent.kind !== 'durable') return;
    openAgent(agent, () => {
      const remote = parseNamespacedId(agent.projectId);
      const remoteAgent = parseNamespacedId(agent.id);
      const fingerprint = remote ? useAnnexClientStore.getState().satellites.find(host => host.id === remote.satelliteId)?.fingerprint : null;
      if (remote && (!fingerprint || remoteAgent?.satelliteId !== remote.satelliteId)) return;
      const scope = { hostId: remote ? `remote:${fingerprint!.toLowerCase()}` : 'local',
        projectId: remote?.agentId ?? agent.projectId, agentId: remoteAgent?.agentId ?? agent.id };
      const store = useAgentPanelStore.getState();
      const panel = store.panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
      const tabs = panel.innerTabs.terminal;
      const id = crypto.randomUUID();
      store.update(scope, { open: true, surface: 'terminal', innerTabs: { ...panel.innerTabs,
        terminal: tabs?.tabs.length ? tabs : { tabs: [{ id, title: 'Terminal 1' }], activeTab: id } } });
    });
  }, [openAgent]);

  const selectNeedsYou = useCallback((item: NeedsAttentionItem) => {
    const { agent, reason, requestId, chatRequestId, requestSource, unlinkedQueueSource, controllerHelper, runId } = item;
    // Route only the chosen dialog/card for this specific Needs you item (#5261).
    if (reason === 'grant_request') {
      const asking = grantRequestsByAgent(
        useGrantRequestStore.getState().requests,
        (id) => visibleRequestAgentId(id, useDispatcherStore.getState().state),
      )[agent.id]?.[0];
      if (asking) useGrantRequestStore.getState().review(asking.agentId);
      if (isDispatcherAgent(agent)) {
        openDispatcher({ approvalsOnly: true });
        reportChromeFeature('needs_you_select');
        return;
      }
      const remote = hostOf(agent.projectId) !== null;
      openAgent(agent);
      reportChromeFeature(remote ? 'needs_you_remote_select' : 'needs_you_select');
      return;
    }
    if (reason === 'dispose_request') {
      const remote = hostOf(agent.projectId) !== null;
      useHelperDisposeRequestStore.getState().review(agent.id);
      openAgent(agent);
      reportChromeFeature(remote ? 'needs_you_remote_select' : 'needs_you_select');
      return;
    }
    if (reason === 'start_request') {
      const remote = hostOf(agent.projectId) !== null;
      openAgent(agent);
      if (Object.values(useHelperStartRequestStore.getState().requests).some((r) => r.orchestratorId === agent.id)) {
        useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'helpers' });
      }
      reportChromeFeature(remote ? 'needs_you_remote_select' : 'needs_you_select');
      return;
    }
    if ((reason === 'permission' || reason === 'question') && (requestId || chatRequestId)) {
      usePendingPermissionStore.getState().selectTarget({
        agentId: agent.id,
        kind: reason === 'question' ? 'question' : 'permission',
        runId,
        source: requestSource ?? (chatRequestId ? 'chat' : 'queue'),
        requestId,
        chatRequestId,
        unlinkedQueueSource,
      });
    }
    if (controllerHelper || (agent.projectId === DISPATCHER_PROJECT_ID && dispatcherHelpers.some((h) => h.agentId === agent.id))) {
      openDispatcher({ helper: agent.id });
      reportChromeFeature('needs_you_select');
      return;
    }
    if (isDispatcherAgent(agent)) {
      openDispatcher({ approvalsOnly: true });
      reportChromeFeature('needs_you_select');
      return;
    }
    const dispatcherHost = satellites.find((sat) => agent.projectId === `${satellitePrefix(sat.id)}${DISPATCHER_PROJECT_ID}`);
    if (dispatcherHost) {
      openDispatcher({ remoteMachine: dispatcherHost.fingerprint });
      reportChromeFeature('needs_you_remote_select');
      return;
    }
    const remote = hostOf(agent.projectId) !== null;
    openAgent(agent);
    reportChromeFeature(remote ? 'needs_you_remote_select' : 'needs_you_select');
  }, [openAgent, satellites, dispatcherHelpers]);

  const openDispatcherRow = useCallback(() => {
    openDispatcher();
    reportChromeFeature('dispatcher_open');
  }, []);
  const openDispatcherWorkRow = useCallback(() => openDispatcher({ work: true }), []);
  const openDispatcherDebugTarget = useCallback((target: DispatcherDebugTarget) => openDispatcher({ debugTarget: target }), []);
  const openDispatcherHelper = useCallback((agentId: string) => openDispatcher({ helper: agentId }), []);

  const onShow = useCallback((next: string) => {
    useNetworkSidebarStore.getState().setShow(next);
    reportChromeFeature('host_switch');
  }, []);
  const onRetryHost = useCallback((sat: SatelliteConnection) => {
    void useAnnexClientStore.getState().retry(sat.fingerprint);
    reportChromeFeature('host_retry');
  }, []);
  const openAnnexSettings = useCallback(() => {
    const ui = useUIStore.getState();
    ui.setSettingsContext('app');
    ui.setSettingsSubPage('annex');
    if (ui.explorerTab !== 'settings') ui.toggleSettings();
    useSettingsHostStore.getState().setHostId(null);
    reportChromeFeature('host_settings_open');
  }, []);

  const selectCompleted = useCallback((projectId: string, completedId: string) => {
    useChromeStore.getState().closeNewAgent();
    closeDispatcher();
    setProjectScope(null);
    if (useProjectStore.getState().activeProjectId !== projectId) setActiveProject(projectId);
    setExplorerTab('agents', projectId);
    setActiveAgent(null, projectId);
    useQuickAgentStore.getState().selectCompleted(completedId);
  }, [setProjectScope, setActiveProject, setExplorerTab, setActiveAgent]);

  const dismissCompleted = useCallback((projectId: string, completedId: string) => {
    useQuickAgentStore.getState().dismissCompleted(projectId, completedId);
    reportChromeFeature('completed_dismiss');
  }, []);
  const clearCompleted = useCallback((projectId: string) => {
    useQuickAgentStore.getState().clearCompleted(projectId);
    reportChromeFeature('completed_clear');
  }, []);

  // The tree lists every machine's groups; only this machine's projects are reordered, each group in its place.
  const onReorder = useCallback((ids: string[]) => {
    const local = ids.flatMap((id) => (network.members[id] ?? [id]).filter((m) => hostOf(m) === null));
    const rest = projects.map((p) => p.id).filter((id) => !local.includes(id));
    reorderProjects([...local, ...rest]).catch((err) => reportChromeActionFailed('reorder_projects', err));
    reportChromeFeature('project_reorder');
  }, [reorderProjects, network, projects]);

  // Merge with… and Split per computer, in each project's menu (#3065): they change only the sidebar.
  const [merging, setMerging] = useState<{ projectId: string; x: number; y: number } | null>(null);
  const projectLabel = useCallback((projectId: string) => {
    const project = [...projects, ...satellites.flatMap((s) => satelliteProjects[s.id] ?? [])].find((p) => p.id === projectId);
    const name = project ? project.displayName || project.name : projectId;
    const host = hostOf(projectId);
    return host ? `${name} on ${satellites.find((s) => s.id === host)?.alias ?? 'another computer'}` : name;
  }, [projects, satelliteProjects, satellites]);
  // Built once per tree change, so each memoized group gets the same items until something changes.
  const menuItemsByProject = useMemo(() => {
    const build = (projectId: string): MenuItem[] => {
      const items: MenuItem[] = [];
      if (treeProjects.length > 1) {
        items.push({
          id: 'merge', label: 'Merge with…', onSelect: () => {
            const rect = document.querySelector(`[data-testid="project-${CSS.escape(projectId)}"]`)?.getBoundingClientRect();
            setMerging({ projectId, x: rect ? rect.left + 24 : 24, y: rect ? rect.bottom : 80 });
          },
        });
      }
      if ((network.members[projectId] ?? []).length > 1) {
        items.push({ id: 'split', label: 'Split per computer', onSelect: () => { useNetworkSidebarStore.getState().split(projectId); } });
      }
      return items;
    };
    return new Map(treeProjects.map((p) => [p.id, build(p.id)]));
  }, [treeProjects, network]);
  const projectMenuItems = useCallback((projectId: string): MenuItem[] => menuItemsByProject.get(projectId) ?? [], [menuItemsByProject]);

  // A project's +, and each New menu item, open the New agent page with that kind chosen (#2031).
  const onNewAgent = useCallback((projectId: string) => {
    openNewAgentOrDialog('durable', projectId);
    reportChromeFeature('new_agent_open');
  }, []);
  const newAgentBinding = useKeyboardShortcutsStore((s) => s.shortcuts['new-quick-agent']?.currentBinding);

  // Nothing here matched: hand the query to the palette, which searches everything.
  const searchEverything = () => {
    useCommandPaletteStore.getState().open(filter.trim());
    reportChromeFeature('filter_search_everything');
  };

  const addProject = () => {
    pickAndAddProject().catch((err) => reportChromeActionFailed('add_project', err));
  };
  // The footer's "Add project" menu, offered only while another computer is paired.
  const [addProjectMenu, setAddProjectMenu] = useState<{ x: number; y: number } | null>(null);
  const canAddRemote = satellites.length > 0;
  useEffect(() => { if (!canAddRemote) setAddProjectMenu(null); }, [canAddRemote]);

  const newItems = [
    {
      label: 'Durable agent…',
      shortcut: newAgentBinding ? formatShortcut(newAgentBinding) : undefined,
      onSelect: () => { openNewAgentOrDialog('durable'); reportChromeFeature('new_agent_open'); },
    },
    { label: 'Quick agent…', onSelect: () => { openNewAgentOrDialog('quick'); reportChromeFeature('new_agent_open'); } },
  ];

  // The breadcrumb, or Esc inside the sidebar, returns from a list or Settings to Agents (spec §4.6).
  const backToAgents = () => {
    if (mode === 'settings') useUIStore.getState().toggleSettings();
    else if (mode === 'help') useUIStore.getState().toggleHelp();
    else if (mode === 'agent-settings') requestCloseAgentSettings();
    else setExplorerTab('agents', activeProjectId ?? undefined);
  };
  const agentSettingsName = useAgentStore((s) => (mode === 'agent-settings' && s.activeAgentId ? s.agents[s.activeAgentId]?.name : undefined));
  const breadcrumbLabel = mode === 'settings' ? 'Settings'
    : mode === 'help' ? 'Help'
      : mode === 'agent-settings' ? agentSettingsName ?? 'Agent'
        : listLabel ?? 'List';
  const onSidebarKeyDown = (e: React.KeyboardEvent) => {
    if (mode === 'tree' || e.key !== 'Escape' || e.defaultPrevented) return;
    const target = e.target as HTMLElement;
    // Esc in a field belongs to the field (clearing a search, closing a picker).
    if (target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [aria-expanded="true"]')) return;
    e.preventDefault();
    backToAgents();
  };

  return (
    <aside
      data-testid="chrome-sidebar"
      onKeyDown={onSidebarKeyDown}
      aria-label="Sidebar"
      className="h-full min-h-0 flex flex-col bg-ctp-mantle border-r border-surface-0 overflow-hidden"
    >
      <div className="flex-shrink-0 pt-2" />
      <ShowMenu
        satellites={satellites}
        show={effectiveShow}
        needsByHost={needsByHost}
        onShow={onShow}
        onRetry={onRetryHost}
        onAnnexSettings={openAnnexSettings}
      />
      {merging && (
        <PopupMenu
          label={`Merge ${projectLabel(merging.projectId)} with`}
          testId="project-merge-menu"
          position={{ x: merging.x, y: merging.y }}
          onClose={() => setMerging(null)}
          items={treeProjects
            .filter((p) => !(network.members[merging.projectId] ?? [merging.projectId]).includes(p.id))
            .map((p) => ({
              id: `merge-${p.id}`,
              label: projectLabel(p.id),
              onSelect: () => { useNetworkSidebarStore.getState().link(merging.projectId, p.id); setMerging(null); },
            }))}
        />
      )}
      <div className="flex-shrink-0 px-2 pb-2 flex items-center gap-1.5">
        <SidebarFilter value={filter} onChange={changeFilter} />
        <PaletteButton onOpen={() => { useCommandPaletteStore.getState().open(); reportChromeFeature('search_open'); }} />
        <MenuButton label="New agent" testId="chrome-new" items={newItems} disabled={projects.length === 0}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
          New
        </MenuButton>
      </div>

      <PluginTabRows />
      <AppRow inline={inlineItems} overflow={overflowItems} explorerTab={explorerTab === `plugin:app:${CANVAS_HUB_VIEW_ID}` ? `plugin:app:${CANVAS_VIEW_ID}` : explorerTab} onOpen={openAppItem} />

      <div data-testid="dispatcher-group">
      {dispatcherAgentId && (
        <DispatcherRow
          agent={dispatcherAgent}
          detailed={detailed[dispatcherAgentId]}
          requestsUnderWay={dispatcherRequestsUnderWay}
          active={dispatcherShown && !dispatcherWorkOpen && !dispatcherDebugTarget && !selectedDispatcherHelper && !selectedRemoteMachine}
          projectPath={dispatcherPath}
          loadError={dispatcherLoadError}
          onSelect={openDispatcherRow}
        />
      )}
      {dispatcherAgentId && (dispatcherHelpers.length > 0 || (dispatcherDebug && dispatcherWorkId)) && (
        <DispatcherWorkRow
          agentId={dispatcherWorkId ?? undefined}
          running={dispatcherWorkRunning}
          active={dispatcherShown && dispatcherWorkOpen && !selectedRemoteMachine}
          onSelect={dispatcherDebug && dispatcherWorkId ? openDispatcherWorkRow : undefined}
        />
      )}
      {dispatcherAgentId && (
        <DispatcherHelpersRows
          helpers={dispatcherHelpers}
          debugHelpers={dispatcherDebug && dispatcherWorkId ? debugHelpers : []}
          activeId={dispatcherShown && !selectedRemoteMachine
            ? selectedDispatcherHelper ?? (dispatcherDebugTarget?.kind === 'helper' ? dispatcherDebugTarget.agentId : null)
            : null}
          onSelect={openDispatcherHelper}
          onSelectDebugHelper={(agentId) => openDispatcherDebugTarget({ kind: 'helper', agentId })}
        />
      )}
      {dispatcherAgentId && dispatcherDebug && dispatcherWorkId && (
        <DispatcherDebugChildRows
          scribes={debugScribes}
          activeTarget={dispatcherShown && !selectedRemoteMachine ? dispatcherDebugTarget : null}
          onSelect={openDispatcherDebugTarget}
        />
      )}


      {dispatcherAgentId && dispatcherPresence?.remotes.map((remote) => {
        const active = dispatcherShown && !dispatcherWorkOpen && !dispatcherDebugTarget && !remoteControllerSelected && selectedRemoteMachine === remote.machineId;
        const chat = remoteDispatcherChat(remote.machineId, satellites) ?? undefined;
        return <RemoteDispatcherRow
          key={remote.machineId}
          remote={remote}
          chat={chat}
          iconUrl={chat ? remoteAgentIcons[chat.id] : undefined}
          active={active}
          showController
          controllerActive={dispatcherShown && remoteControllerSelected && selectedRemoteMachine === remote.machineId}
          onSelectController={() => openDispatcher({ remoteMachine: remote.machineId, remoteController: true })}
          onSelect={() => openDispatcher({ remoteMachine: remote.machineId })}
        />;
      })}

      </div>

      {mode !== 'tree' && (
        <>
          <SidebarBreadcrumb current={breadcrumbLabel} onBack={backToAgents} />
          <NeedsYouStrip items={needs} onSelectItem={selectNeedsYou} />
          {mode === 'settings' ? <SettingsNav />
            : mode === 'help' ? <HelpNav />
              : mode === 'agent-settings' ? <AgentSettingsNav />
                : <ListBody explorerTab={explorerTab} projectId={activeProjectId} />}
        </>
      )}

      {filtering && (
        <div className="flex-1 min-h-0 flex flex-col">
          <FilterResults
            query={filter}
            projects={ordered.projects}
            projectIcons={treeIcons}
            agentsByProject={ordered.agentsByProject}
            detailed={treeDetailed}
            activeAgentId={isProjectTab ? activeAgentId : null}
            onSelectProject={selectProject}
            onSelectAgent={selectAgent}
            onOpenTerminal={openTerminal}
            terminalProjectIds={terminalProjectIds}
            agentMachine={agentMachine}
            projectMachines={projectMachines}
            onSearchEverything={searchEverything}
          />
        </div>
      )}

      {mode === 'tree' && !filtering && (
        <NeedsYou
          items={needs}
          projectNames={projectNames}
          activeAgentId={dispatcherShown ? (selectedDispatcherHelper ?? dispatcherAgentId) : activeAgentId}
          onSelectItem={selectNeedsYou}
        />
      )}

      <div className={`flex-1 min-h-0 flex-col ${mode === 'tree' && !filtering ? 'flex' : 'hidden'}`}>
        <LinkSuggestionLine />
        <ProjectTree
          projectScopeId={projectScopeId}
          projects={ordered.projects}
          projectIcons={treeIcons}
          agentsByProject={ordered.agentsByProject}
          members={network.members}
          detailed={treeDetailed}
          completedByProject={completedByProject}
          activeProjectId={treeActiveProjectId}
          activeAgentId={treeActiveAgentId}
          selectedCompletedId={selectedCompletedId}
          onReorder={onReorder}
          onSelectProject={selectProject}
          onNewAgent={onNewAgent}
          onSelectAgent={selectAgent}
          onOpenTerminal={openTerminal}
          terminalProjectIds={terminalProjectIds}
          onOpenSettings={openProjectSettings}
          onCloseProject={closeProjectFromUi}
          onReorderAgents={reorderProjectAgents}
          isRemoteProject={isRemoteProject}
          isLinkedProject={isLinkedProject}
          agentMachine={agentMachine}
          projectMachines={projectMachines}
          projectMenuItems={projectMenuItems}
          onSelectCompleted={selectCompleted}
          onDismissCompleted={dismissCompleted}
          onClearCompleted={clearCompleted}
        />
      </div>

      <AppNotices variant="card" />
      {remoteProjectAction && <RemoteProjectDialog mode={remoteProjectAction.mode} initialMachine={remoteProjectAction.machine} projectId={remoteProjectAction.projectId} computers={satellites.map(s => ({ id: s.id, alias: s.alias }))} onDismiss={() => setRemoteProjectAction(null)} />}

      <div className="flex-shrink-0 h-10 border-t border-surface-0 flex items-center gap-1 px-2">
        <div className="flex flex-shrink-0 items-center">
          <Tooltip content="Add project" side="top" shortcutAction="add-project">
          <button
            type="button"
            onClick={addProject}
            data-testid="nav-add-project"
            className={`h-7 px-2 flex items-center gap-1.5 whitespace-nowrap text-xs text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer ${canAddRemote ? 'rounded-l-md' : 'rounded-md'}`}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
            Add project
          </button>
          </Tooltip>
          {canAddRemote && (
            <button
              type="button"
              aria-label="More add project options"
              aria-haspopup="menu"
              aria-expanded={!!addProjectMenu}
              data-testid="nav-add-project-more"
              // Keep the open menu's click-outside handler from closing it before this click toggles it.
              onMouseDown={(e) => { if (addProjectMenu) e.stopPropagation(); }}
              onClick={(e) => {
                const box = e.currentTarget.parentElement!.getBoundingClientRect();
                setAddProjectMenu(addProjectMenu ? null : { x: box.left, y: box.top - 4 });
              }}
              className="h-7 w-5 rounded-r-md border-l border-surface-1 flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
            >
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
            </button>
          )}
        </div>
        {canAddRemote && addProjectMenu && (
          <PopupMenu
            label="Add project"
            testId="add-project-menu"
            position={addProjectMenu}
            above
            onClose={() => setAddProjectMenu(null)}
            items={[
              { id: 'local', label: 'On this computer…', onSelect: addProject },
              { id: 'remote', label: 'On another computer…', onSelect: () => setRemoteProjectAction({ mode: 'add' }) },
            ]}
          />
        )}
        <span className="flex-1" />
        {bottomItems.map((entry) => {
          const rail = entry.manifest.contributes!.railItem!;
          return (
            <Tooltip key={entry.manifest.id} content={rail.title || rail.label} side="top">
              <button
                type="button"
                aria-label={rail.label}
                onClick={() => openAppItem(entry.manifest.id)}
                className="w-7 h-7 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer [&_svg]:w-[15px] [&_svg]:h-[15px]"
              >
                {railIcon(entry)}
              </button>
            </Tooltip>
          );
        })}
        <FeedbackButton variant="sidebar" />
        <Tooltip content="Help" side="top" shortcutAction="toggle-help">
        <button
          type="button"
          onClick={toggleHelp}
          aria-label="Help"
          data-testid="nav-help"
          data-active={explorerTab === 'help'}
          className="w-7 h-7 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" /><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /><path d="M12 17h.01" />
          </svg>
        </button>
        </Tooltip>
        <Tooltip content="Settings" side="top" shortcutAction="toggle-settings">
        <button
          type="button"
          onClick={toggleSettings}
          aria-label="Settings"
          data-testid="nav-settings"
          data-active={explorerTab === 'settings'}
          className="w-7 h-7 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
        </Tooltip>
      </div>

    </aside>
  );
}
