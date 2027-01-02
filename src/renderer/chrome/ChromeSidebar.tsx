import { DEFAULT_PANEL, panelScopeFor, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { RemoteProjectDialog } from '../features/projects/RemoteProjectDialog';
import { useSettingsHostStore } from '../features/settings/settingsHostStore';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAgentStatuses } from '../features/agents/agent-status-store';
import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { openSettingsPage } from '../stores/openSettingsPage';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useAnnexClientStore, type SatelliteConnection } from '../stores/annexClientStore';
import { useRemoteProjectStore, satellitePrefix, parseNamespacedId } from '../stores/remoteProjectStore';
import { usePendingPermissionStore } from '../stores/pendingPermissionStore';
import { useCommandPaletteStore } from '../stores/commandPaletteStore';
import { usePluginStore } from '../plugins/plugin-store';
import { useOrderedShallow } from '../hooks/useOrderedShallow';
import type { InspectorControllerHelper } from '../../shared/dispatcher-inspector';
import type { PluginRegistryEntry } from '../../shared/plugin-types';
import type { Agent } from '../../shared/types';
import { stabilizeAgentsByProject, useSidebarOrder } from './sidebar/useSidebarOrder';
import { ProjectTree } from './sidebar/ProjectTree';
import type { MachineInfo } from './sidebar/AgentRow';
import { FilterResults } from './sidebar/FilterResults';
import { useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
import { IconButton, Tooltip, formatShortcut } from '../components/Tooltip';
import { NeedsYou, NeedsYouStrip } from './sidebar/NeedsYou';
import { SettingsNav } from './sidebar/SettingsNav';
import { AgentSettingsNav } from './sidebar/AgentSettingsNav';
import { requestCloseAgentSettings, requestLeaveAgentSettings } from '../features/agents/agentSettingsPages';
import { HelpNav } from '../features/help/LazyHelp';
import { SidebarBreadcrumb } from './sidebar/SidebarBreadcrumb';
import { useSidebarMode } from './listTabs';
import type { NeedsAttentionItem } from './sidebar/treeModel';
import { useEveryHostNeedsAttention, useLocalNeedsAttention, useProjectNames } from './sidebar/useNeedsAttention';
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
import { hostOf, returnToThisMachine, switchHost } from './hosts';
import { openNewAgent } from './startPage';
import { useChromeStore } from './chromeStore';
import { CHROME_CORE_APP_ITEMS, GROUP_PROJECTS_VIEW_ID, CANVAS_VIEW_ID, CANVAS_HUB_VIEW_ID } from './coreAppItems';
import { openGroupProjectsHub } from '../features/group-projects/groupProjectsNav';
import { openAppView } from './openAppView';
import { reportChromeFeature, reportChromeActionFailed } from './telemetry';
import { FeedbackButton } from '../features/feedback/FeedbackButton';
import { AppNotices } from '../features/app/AppNotices';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { DispatcherHelpersRows, DispatcherRow, DispatcherWorkRow, RemoteDispatcherRow } from './sidebar/DispatcherRow';
import { useDispatcherHelpers, useDispatcherHelpersSync, useSelectedDispatcherHelper } from '../features/dispatcher/dispatcherHelpers';
import {
  useDispatcherDebug, useDispatcherDebugHelpers, useDispatcherDebugHelpersSync, useDispatcherDebugTarget, useDispatcherWorkOpen,
} from '../features/dispatcher/dispatcherDebug';
import { visibleRequestAgentId, isDispatcherAgent, useDispatcherAgentId, useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { closeProjectFromUi } from '../features/projects/close-project';
import { useDispatcherPresence } from '../features/dispatcher/useDispatcherPresence';
import { useRemoteDispatcherSelection } from '../features/dispatcher/remoteDispatcherSelection';
import { closeDispatcher, openDispatcher } from '../features/dispatcher/dispatcherNav';
import { remoteDispatcherChat } from '../features/dispatcher/remoteDispatcherTarget';
import { AppRow, PluginTabRows, railIcon } from './ChromeAppRow';
import { MenuButton, PaletteButton, SidebarFilter } from './ChromeSidebarTools';

const FOOTER_BUTTON = 'w-7 h-7 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer';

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

const NO_NAMES: Record<string, string> = {};
const EMPTY_HOST_COUNTS: Record<string, number> = {};
const EMPTY_MACHINES: MachineInfo[] = [];
const EMPTY_MENU_ITEMS: MenuItem[] = [];
const EMPTY_DEBUG_HELPERS: InspectorControllerHelper[] = [];

function hasKeys(obj: Record<string, unknown>): boolean {
  for (const _ in obj) return true;
  return false;
}

/** Tells `onRemoved` which ids left the list. An empty list at startup removes nothing. */
function useRemovedIds(list: ReadonlyArray<{ id: string }>, onRemoved: (removed: string[]) => void) {
  const previous = useRef<string[] | null>(null);
  useEffect(() => {
    const ids = list.map((item) => item.id);
    const removed = (previous.current ?? []).filter((id) => !ids.includes(id));
    if (removed.length > 0) onRemoved(removed);
    if (ids.length > 0 || previous.current) previous.current = ids;
  }, [list]);
}

/**
 * Sidebar for the new chrome (docs/chrome-redesign-spec.md §2, §4.2): the host
 * switcher, Canvas and Group Projects, search and New, “Needs you” across hosts, the
 * active host's project tree (or a tab's list, or Settings), and a footer.
 *
 * Legacy test IDs are kept where the element means the same thing (§9):
 * `project-<id>`, `agent-item-<id>`, `agent-list`, `nav-add-project`,
 * `nav-help`, `nav-settings`.
 */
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
  // Unpairing is local. Shared links survive and reappear after pairing again.
  useRemovedIds(satellites, (removed) => {
    for (const id of removed) useChromeStore.getState().forgetProjectsWithPrefix(satellitePrefix(id));
  });

  // When a project is removed, drop its pin, collapsed state and folds.
  useRemovedIds(projects, (removed) => {
    forgetProjects(removed);
    useNetworkSidebarStore.getState().prune((projectId) => !removed.includes(projectId));
  });

  // App-level plugin items, same visibility rule as the legacy rail.
  const { overflowItems, bottomItems } = useMemo(() => {
    const items = appEnabled
      .map((id) => plugins[id])
      .filter((entry): entry is PluginRegistryEntry => {
        if (!entry) return false;
        if (entry.manifest.scope !== 'app' && entry.manifest.scope !== 'dual') return false;
        if (entry.status === 'incompatible') return false;
        return !!entry.manifest.contributes?.railItem && !entry.manifest.contributes?.tab;
      });
    return {
      overflowItems: items.filter((e) => (e.manifest.contributes!.railItem!.position ?? 'top') === 'top'
        && !CHROME_CORE_APP_ITEMS.some(item => item.id === e.manifest.id)),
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
  const treeAgents = useMemo(() => (hasKeys(remoteAgents) ? { ...agents, ...remoteAgents } : agents), [agents, remoteAgents]);
  const treeDetailed = useMemo(() => (hasKeys(remoteDetailed) ? { ...detailed, ...remoteDetailed } : detailed), [detailed, remoteDetailed]);
  const treeIcons = useMemo(() => (hasKeys(remoteProjectIcons) ? { ...projectIcons, ...remoteProjectIcons } : projectIcons), [projectIcons, remoteProjectIcons]);
  const localProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const prevAgentsByProjectRef = useRef<Record<string, Agent[]>>({});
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
    const stable = stabilizeAgentsByProject(prevAgentsByProjectRef.current, map);
    prevAgentsByProjectRef.current = stable;
    return stable;
  }, [treeAgents, network]);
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
  // Built once per tree/machine change so memoized ProjectGroup instances receive stable array references.
  const projectMachinesByProject = useMemo(() => {
    const map = new Map<string, MachineInfo[]>();
    for (const p of treeProjects) {
      if (!projectMachine(p.id)) continue;
      const seen = new Set<string>();
      const list = (network.members[p.id] ?? [p.id]).flatMap((id) => {
        const machine = projectMachine(id);
        return machine && !seen.has(machine.fullName ?? '') && seen.add(machine.fullName ?? '') ? [machine] : [];
      });
      if (list.length > 0) map.set(p.id, list);
    }
    return map;
  }, [treeProjects, projectMachine, network]);
  const projectMachines = useCallback(
    (projectId: string) => projectMachinesByProject.get(projectId) ?? EMPTY_MACHINES,
    [projectMachinesByProject],
  );
  // Manual or most-recent order (#2116), shared by the tree and the filter results.
  // A row's Recent activity counts its linked copies and its running agents on any machine (#3542).
  const ordered = useSidebarOrder(treeProjects, agentsByProject, network.members);

  // This computer's queue: agents' prompts plus dispose (#2229), start (#2234) and Clubhouse
  // permission (#2970) requests. The voice call screen reads the same hooks (useNeedsAttention).
  const localNeeds = useLocalNeedsAttention(agents, detailed, localProjectIds, dispatcherAgentId);
  // Needs you covers every host, so a blocked agent anywhere is one click away.
  const needs = useEveryHostNeedsAttention(localNeeds);
  const needsByHost = useMemo(() => {
    if (needs.length === 0) return EMPTY_HOST_COUNTS;
    const counts: Record<string, number> = {};
    for (const item of needs) counts[item.hostId ?? LOCAL_HOST] = (counts[item.hostId ?? LOCAL_HOST] ?? 0) + 1;
    return counts;
  }, [needs]);
  const projectNames = useProjectNames(NO_NAMES);

  // Group Projects opens its hub (all groups); any open group closes. Every other entry is a plain app view.
  const openAppItem = useCallback((id: string) => {
    if (id === GROUP_PROJECTS_VIEW_ID) openGroupProjectsHub();
    else openAppView(id === CANVAS_VIEW_ID ? CANVAS_HUB_VIEW_ID : id);
  }, []);

  const isProjectTab = explorerTab !== 'settings' && explorerTab !== 'help' && !explorerTab.startsWith('plugin:app:');
  // While the Dispatcher's view is open, its row is the selection, not the tree's.
  const treeActiveAgentId = dispatcherShown || explorerTab !== 'agents' ? null : activeAgentId;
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
      const scope = panelScopeFor(agent.projectId, agent.id, useAnnexClientStore.getState().satellites);
      if (!scope) return;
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
    const openItsAgent = () => {
      openAgent(agent);
      reportChromeFeature(hostOf(agent.projectId) !== null ? 'needs_you_remote_select' : 'needs_you_select');
    };
    const openInDispatcher = (target: Parameters<typeof openDispatcher>[0], remote = false) => {
      openDispatcher(target);
      reportChromeFeature(remote ? 'needs_you_remote_select' : 'needs_you_select');
    };
    // Route only the chosen dialog/card for this specific Needs you item (#5261).
    if (reason === 'grant_request') {
      const asking = grantRequestsByAgent(
        useGrantRequestStore.getState().requests,
        (id) => visibleRequestAgentId(id, useDispatcherStore.getState().state),
      )[agent.id]?.[0];
      if (asking) useGrantRequestStore.getState().review(asking.agentId);
      if (isDispatcherAgent(agent)) openInDispatcher({ approvalsOnly: true });
      else openItsAgent();
      return;
    }
    if (reason === 'dispose_request') {
      useHelperDisposeRequestStore.getState().review(agent.id);
      openItsAgent();
      return;
    }
    if (reason === 'start_request') {
      openItsAgent();
      if (Object.values(useHelperStartRequestStore.getState().requests).some((r) => r.orchestratorId === agent.id)) {
        useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'helpers' });
      }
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
    const dispatcherHost = satellites.find((sat) => agent.projectId === `${satellitePrefix(sat.id)}${DISPATCHER_PROJECT_ID}`);
    if (controllerHelper || (agent.projectId === DISPATCHER_PROJECT_ID && dispatcherHelpers.some((h) => h.agentId === agent.id))) {
      openInDispatcher({ helper: agent.id });
    } else if (isDispatcherAgent(agent)) {
      openInDispatcher({ approvalsOnly: true });
    } else if (dispatcherHost) {
      openInDispatcher({ remoteMachine: dispatcherHost.fingerprint }, true);
    } else {
      openItsAgent();
    }
  }, [openAgent, satellites, dispatcherHelpers]);

  const openDispatcherRow = useCallback(() => {
    openDispatcher();
    reportChromeFeature('dispatcher_open');
  }, []);
  const openDispatcherWorkRow = useCallback(() => openDispatcher({ work: true }), []);
  const openDispatcherHelper = useCallback((agentId: string) => openDispatcher({ helper: agentId }), []);
  const openDispatcherDebugHelper = useCallback((agentId: string) => openDispatcher({ debugTarget: { kind: 'helper', agentId } }), []);

  const onShow = useCallback((next: string) => {
    useNetworkSidebarStore.getState().setShow(next);
    reportChromeFeature('host_switch');
  }, []);
  const onRetryHost = useCallback((sat: SatelliteConnection) => {
    void useAnnexClientStore.getState().retry(sat.fingerprint);
    reportChromeFeature('host_retry');
  }, []);
  const openAnnexSettings = useCallback(() => {
    openSettingsPage('annex');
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
  const projectMenuItems = useCallback((projectId: string): MenuItem[] => menuItemsByProject.get(projectId) ?? EMPTY_MENU_ITEMS, [menuItemsByProject]);

  // A project's +, and each New menu item, open the New agent page with that kind chosen (#2031).
  const onNewAgent = useCallback((projectId: string) => {
    openNewAgent('durable', projectId);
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
      onSelect: () => { openNewAgent('durable'); reportChromeFeature('new_agent_open'); },
    },
    { label: 'Quick agent…', onSelect: () => { openNewAgent('quick'); reportChromeFeature('new_agent_open'); } },
  ];

  // The breadcrumb, or Esc inside the sidebar, returns from Settings or Help to Agents (spec §4.6).
  const backToAgents = () => {
    if (mode === 'settings') useUIStore.getState().toggleSettings();
    else if (mode === 'help') useUIStore.getState().toggleHelp();
    else if (mode === 'agent-settings') requestCloseAgentSettings();
  };
  const agentSettingsName = useAgentStore((s) => (mode === 'agent-settings' && s.activeAgentId ? s.agents[s.activeAgentId]?.name : undefined));
  const breadcrumbLabel = mode === 'settings' ? 'Settings'
    : mode === 'help' ? 'Help'
      : agentSettingsName ?? 'Agent';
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
          New agent
        </MenuButton>
      </div>

      <PluginTabRows />
      <AppRow overflow={overflowItems} explorerTab={explorerTab === `plugin:app:${CANVAS_HUB_VIEW_ID}` ? `plugin:app:${CANVAS_VIEW_ID}` : explorerTab} onOpen={openAppItem} />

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
          debugHelpers={dispatcherDebug && dispatcherWorkId ? debugHelpers : EMPTY_DEBUG_HELPERS}
          activeId={dispatcherShown && !selectedRemoteMachine
            ? selectedDispatcherHelper ?? dispatcherDebugTarget?.agentId ?? null
            : null}
          onSelect={openDispatcherHelper}
          onSelectDebugHelper={openDispatcherDebugHelper}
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
              : <AgentSettingsNav />}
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
            activeAgentId={treeActiveAgentId}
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
          activeAgentId={dispatcherShown ? (selectedDispatcherHelper ?? dispatcherAgentId) : treeActiveAgentId}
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
          selectedCompletedId={explorerTab === 'agents' ? selectedCompletedId : null}
          onReorder={onReorder}
          onSelectProject={selectProject}
          onNewAgent={onNewAgent}
          onSelectAgent={selectAgent}
          onOpenTerminal={openTerminal}
          terminalProjectIds={terminalProjectIds}
          onOpenSettings={openProjectSettings}
          onCloseProject={closeProjectFromUi}
          onReorderAgents={reorderProjectAgents}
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
            <IconButton
              key={entry.manifest.id}
              tip={rail.title || rail.label}
              label={rail.label}
              side="top"
              onClick={() => openAppItem(entry.manifest.id)}
              className={`${FOOTER_BUTTON} [&_svg]:w-[15px] [&_svg]:h-[15px]`}
            >
              {railIcon(entry)}
            </IconButton>
          );
        })}
        <FeedbackButton />
        <IconButton tip="Help" side="top" shortcutAction="toggle-help" onClick={toggleHelp} data-testid="nav-help" data-active={explorerTab === 'help'} className={FOOTER_BUTTON}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" /><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /><path d="M12 17h.01" />
          </svg>
        </IconButton>
        <IconButton tip="Settings" side="top" shortcutAction="toggle-settings" onClick={toggleSettings} data-testid="nav-settings" data-active={explorerTab === 'settings'} className={FOOTER_BUTTON}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </IconButton>
      </div>

    </aside>
  );
}
