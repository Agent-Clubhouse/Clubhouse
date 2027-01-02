import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Agent, AgentDetailedStatus, CompletedQuickAgent, Project } from '../../../shared/types';
import { useChromeStore, foldKey } from '../chromeStore';
import { hostOf } from '../hosts';
import { IDLE_KEY, ProjectGroup, showReorderHint, type ProjectGroupActions } from './ProjectGroup';
import { FoldChevron } from './FoldChevron';
import type { MachineInfo } from './AgentRow';
import { buildProjectTree, isInSleepingFold, localParentId, moveProject } from './treeModel';
import { useHeldOrder } from './useHeldOrder';
import { sidebarProjectGroups } from './sidebarProjectOrder';
import { useAgentStore } from '../../stores/agentStore';
import { PopupMenu, type MenuEntry, type MenuItem } from '../../components/PopupMenu';
import { reportChromeFeature } from '../telemetry';
import { IconButton, Tooltip } from '../../components/Tooltip';

/**
 * The project tree (docs/chrome-redesign-spec.md §2, §4.2): pinned projects
 * first, then active ones in saved order, then one "N idle projects" row.
 * Projects collapse one by one or all at once, and reorder by drag or by Move
 * up / Move down in the project menu, within their section.
 *
 * Order (#2116): projects and agents each follow the saved, manual order or
 * most recent activity first (sorted upstream by useSidebarOrder). In Recent
 * order reordering is off, and trying to drag says how to turn it back on.
 * While the pointer is over the tree, a changing Recent order is held still,
 * and it catches up when the pointer leaves, so no row jumps under it.
 *
 * Keyboard (§4.8): a tree with one tab stop (roving tabindex). Up and Down
 * move, Home and End jump, Right expands or steps in, Left collapses or steps
 * out to the parent, Enter opens, Shift+F10 opens the row's menu.
 */

const EMPTY_AGENTS: Agent[] = [];
const EMPTY_COMPLETED: CompletedQuickAgent[] = [];
const EMPTY_DETAILED: Record<string, AgentDetailedStatus> = {};

/**
 * Returns a per-project slice of `detailed`, reusing `prev` when none of the
 * project's agents changed status so memoized `ProjectGroup` instances skip
 * unrelated updates.
 */
function sliceProjectDetailed(
  prev: Record<string, AgentDetailedStatus> | undefined,
  agents: readonly Agent[],
  detailed: Record<string, AgentDetailedStatus>,
): Record<string, AgentDetailedStatus> {
  let count = 0;
  let same = prev !== undefined;
  for (const agent of agents) {
    const status = detailed[agent.id];
    if (status !== undefined) {
      count += 1;
      if (same && prev![agent.id] !== status) same = false;
    } else if (same && agent.id in prev!) {
      same = false;
    }
  }
  if (count === 0) return EMPTY_DETAILED;
  if (same && Object.keys(prev!).length === count) return prev!;
  const next: Record<string, AgentDetailedStatus> = {};
  for (const agent of agents) {
    const status = detailed[agent.id];
    if (status !== undefined) next[agent.id] = status;
  }
  return next;
}

/**
 * A project on another machine (#3065) is shown with this machine's, and the
 * actions that change a project's place here (reordering, and marking it
 * inactive unless it's linked) are left out for it.
 */
export interface ProjectTreeProps extends ProjectGroupActions {
  projects: Project[];
  projectIcons: Record<string, string>;
  agentsByProject: Record<string, Agent[]>;
  /** The project ids each row stands for (linked copies); the idle fold counts their activity too (#3557). */
  members?: Readonly<Record<string, readonly string[]>>;
  detailed: Record<string, AgentDetailedStatus>;
  completedByProject: Record<string, CompletedQuickAgent[]>;
  activeProjectId: string | null;
  activeAgentId: string | null;
  /** The project whose header is selected (project-root scope), if any. */
  projectScopeId: string | null;
  selectedCompletedId: string | null;
  onReorder: (orderedIds: string[]) => void;
  onReorderAgents: (projectId: string, orderedIds: string[]) => void;
  onOpenTerminal?: (agent: Agent) => void;
  /** Projects with the Terminal plugin enabled; the hover card offers Open terminal only there. */
  terminalProjectIds?: ReadonlySet<string>;
  /** A project in a linked group: its Pin and Mark inactive are shared by every copy, so a remote row may mark it too. */
  isLinkedProject?: (projectId: string) => boolean;
  /** For a project on another machine, every computer in its group, for its header (#3607). */
  projectMachines?: (projectId: string) => MachineInfo[];
  /** More items for a project's menu: Merge with… and Split per computer. */
  projectMenuItems?: (projectId: string) => MenuItem[];
}

const SortIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 4v16M4 17l3 3 3-3M14 6h7M14 12h5M14 18h3" />
  </svg>
);

/** Opens a project's sleeping fold, unless it is open. */
function openSleepingFold(projectId: string) {
  const chrome = useChromeStore.getState();
  if (!chrome.expandedFolds.includes(foldKey(projectId, 'sleeping'))) chrome.toggleFold(projectId, 'sleeping');
}

const CollapseAllIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 15l5-5 5 5M7 9l5-5 5 5" />
  </svg>
);

/** Arrow-key handling for the tree, on the DOM order of its treeitems. */
export function useTreeKeyboard(treeRef: React.RefObject<HTMLDivElement | null>, selectedKey: string | null) {
  const focusKey = useRef<string | null>(null);

  const items = useCallback(
    () => [...(treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])],
    [treeRef],
  );

  // One tab stop: the last focused item, else the selection, else the first item.
  // Applied to the DOM directly so memoized rows don't re-render on focus moves.
  const applyTabStop = useCallback(() => {
    const all = items();
    const want = [focusKey.current, selectedKey].find((k) => k && all.some((el) => el.dataset.treeKey === k));
    all.forEach((el, i) => { el.tabIndex = (want ? el.dataset.treeKey === want : i === 0) ? 0 : -1; });
  }, [items, selectedKey]);
  useLayoutEffect(applyTabStop);

  const focus = (el: HTMLElement | undefined) => {
    if (!el) return;
    focusKey.current = el.dataset.treeKey ?? null;
    applyTabStop();
    el.focus();
  };

  const onFocus = (e: React.FocusEvent) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
    if (item?.dataset.treeKey && item.dataset.treeKey !== focusKey.current) {
      focusKey.current = item.dataset.treeKey;
      applyTabStop();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target.getAttribute('role') !== 'treeitem') return;
    const all = items();
    const at = all.indexOf(target);
    const expanded = target.getAttribute('aria-expanded');
    const toggle = () => (target.hasAttribute('data-tree-toggle') ? target : target.querySelector<HTMLElement>('[data-tree-toggle]'))?.click();
    const move = (el: HTMLElement | undefined) => { e.preventDefault(); focus(el); };
    switch (e.key) {
      case 'ArrowDown': return move(all[at + 1]);
      case 'ArrowUp': return move(all[at - 1]);
      case 'Home': return move(all[0]);
      case 'End': return move(all[all.length - 1]);
      case 'ArrowRight':
        e.preventDefault();
        if (expanded === 'false') toggle();
        // Step in only if there is a child: an expanded project with no agents stays put.
        else if (expanded === 'true' && all[at + 1]?.dataset.treeParent === target.dataset.treeKey) focus(all[at + 1]);
        return;
      case 'ArrowLeft': {
        e.preventDefault();
        if (expanded === 'true') return toggle();
        const parent = target.dataset.treeParent;
        if (parent) focus(all.find((el) => el.dataset.treeKey === parent));
        return;
      }
    }
  };

  return { onKeyDown, onFocus };
}

export function ProjectTree({
  projects: givenProjects, agentsByProject: givenAgents, projectIcons, members, detailed, completedByProject, projectScopeId,
  activeProjectId, activeAgentId, selectedCompletedId,
  onReorder: saveOrder, onReorderAgents: saveAgentOrder, onOpenTerminal, terminalProjectIds,
  isLinkedProject, projectMachines, projectMenuItems, ...groupProps
}: ProjectTreeProps) {
  const projectSort = useChromeStore((s) => s.projectSort);
  const agentSort = useChromeStore((s) => s.agentSort);
  const setProjectSort = useChromeStore((s) => s.setProjectSort);
  const setAgentSort = useChromeStore((s) => s.setAgentSort);
  const inactiveProjectIds = useChromeStore((s) => s.inactiveProjectIds);
  // Reordering is a manual-order action.
  const onReorder = projectSort === 'manual' ? saveOrder : undefined;
  const onReorderAgents = agentSort === 'manual' ? saveAgentOrder : undefined;

  // Hold a Recent order still while someone is using the tree.
  const { projects, agentsByProject, handlers: hold } = useHeldOrder(givenProjects, givenAgents);

  const pinnedProjectIds = useChromeStore((s) => s.pinnedProjectIds);
  const collapsedProjectIds = useChromeStore((s) => s.collapsedProjectIds);
  const projectActivity = useChromeStore((s) => s.projectActivity);
  const idleDays = useChromeStore((s) => s.idleDays);
  const idleOpen = useChromeStore((s) => s.idleOpen);
  const toggleIdleOpen = useChromeStore((s) => s.toggleIdleOpen);
  const toggleCollapseAll = useChromeStore((s) => s.toggleCollapseAll);
  // Choosing a helper from elsewhere (Needs you, the palette, a notification)
  // unfolds the parents it is folded under, and the sleeping fold it is in,
  // so the selection is never hidden. Only a fresh choice counts
  // (agentSelectionSeq): not the selection at startup, and not a project
  // switch restoring its last agent, so the user's folds survive both. A
  // choice made before its agents load waits for them.
  const selectionSeq = useAgentStore((s) => s.agentSelectionSeq);
  const seenSeq = useRef(selectionSeq);
  const pendingReveal = useRef<string | null>(null);
  if (selectionSeq !== seenSeq.current) {
    seenSeq.current = selectionSeq;
    // The chosen agent, from the store: the tree's own prop may catch up a render later.
    pendingReveal.current = useAgentStore.getState().activeAgentId;
  }
  useEffect(() => {
    const agentId = pendingReveal.current;
    if (!agentId || agentId !== activeAgentId || !activeProjectId) return;
    const list = agentsByProject[activeProjectId] ?? [];
    const byId = new Map(list.filter((a) => a.kind === 'durable').map((a) => [a.id, a]));
    const target = byId.get(agentId);
    // Not loaded yet: try again when the agents arrive.
    if (!target) return;
    pendingReveal.current = null;
    const chrome = useChromeStore.getState();
    const collapsed = new Set(chrome.collapsedAgentIds);
    const seen = new Set<string>();
    let parent: string | undefined = localParentId(target);
    while (parent && byId.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      if (collapsed.has(parent)) chrome.toggleAgentCollapsed(parent);
      parent = localParentId(byId.get(parent)!);
    }
    if (isInSleepingFold(buildProjectTree(list), agentId)) openSleepingFold(activeProjectId);
  }, [selectionSeq, activeAgentId, activeProjectId, agentsByProject]);

  // The one exception for a project switch (#2580): a sleeping fold that closed
  // itself while you were away reopens if the selection you come back to is
  // inside. A fold you closed yourself isn't noted, so it stays closed. The
  // selection catches up after the project does, so wait until it is this
  // project's before using up the note.
  useEffect(() => {
    if (!activeProjectId || !activeAgentId) return;
    const list = agentsByProject[activeProjectId] ?? [];
    if (!list.some((a) => a.id === activeAgentId)) return;
    if (!useChromeStore.getState().takeSleepingFoldClosedAway(activeProjectId)) return;
    if (isInSleepingFold(buildProjectTree(list), activeAgentId)) openSleepingFold(activeProjectId);
  }, [activeProjectId, activeAgentId, agentsByProject]);

  // The selected agent moving into the sleeping fold (#2594): it went to sleep,
  // or was the last awake one in its team. Only that move opens the fold, seen
  // as the same selection outside it last time and inside it now, so startup, a
  // project switch and a fold closed by hand afterwards are all left alone.
  const selectionOutsideFold = useRef<string | null>(null);
  useEffect(() => {
    const list = activeProjectId ? agentsByProject[activeProjectId] : undefined;
    const selection = activeProjectId && activeAgentId && list?.some((a) => a.id === activeAgentId) ? `${activeProjectId}:${activeAgentId}` : null;
    const wasOutside = selection !== null && selectionOutsideFold.current === selection;
    const inFold = selection !== null && isInSleepingFold(buildProjectTree(list!), activeAgentId!);
    selectionOutsideFold.current = inFold ? null : selection;
    if (inFold && wasOutside) openSleepingFold(activeProjectId!);
  }, [activeProjectId, activeAgentId, agentsByProject]);

  const runningIds = useMemo(() => new Set(
    Object.entries(agentsByProject).filter(([, list]) => list.some((a) => a.status === 'running')).map(([id]) => id),
  ), [agentsByProject]);
  // Already sorted (useSidebarOrder); the same grouping canvas pickers use (#2447).
  const { pinned, active, idle } = useMemo(() => sidebarProjectGroups(projects, {
    projectSort: 'manual', projectActivity, pinnedProjectIds, inactiveProjectIds, idleDays,
  }, { runningIds, activeProjectId, now: Date.now(), members }), [projects, members, projectActivity, pinnedProjectIds, runningIds, activeProjectId, idleDays, inactiveProjectIds]);

  const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  /** Which section each project is shown in; drags and moves stay inside it. */
  const sectionOf = useMemo(() => {
    const map = new Map<string, 'pinned' | 'active' | 'idle'>();
    pinned.forEach((p) => map.set(p.id, 'pinned'));
    active.forEach((p) => map.set(p.id, 'active'));
    idle.forEach((p) => map.set(p.id, 'idle'));
    return map;
  }, [pinned, active, idle]);
  /** Order as shown. Reordering works on this, so a drop lands where it looks like it will. */
  const displayIds = useMemo(() => [...pinned, ...active, ...idle].map((p) => p.id), [pinned, active, idle]);
  const allCollapsed = projectIds.length > 0 && projectIds.every((id) => collapsedProjectIds.includes(id));

  // Read layout order through a ref inside event handlers so switching projects
  // (which recomputes sidebarProjectGroups) doesn't recreate handlers for every group.
  const layoutRef = useRef({ displayIds, sectionOf });
  layoutRef.current = { displayIds, sectionOf };

  // Drag-to-reorder projects
  const dragIdRef = useRef<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const dragHandlers = useMemo(() => ({
    onDragStart: (e: React.DragEvent, id: string) => {
      if (!onReorder) {
        // Recent order: nothing to drag, but say how to get manual order back.
        e.preventDefault();
        showReorderHint('project');
        return;
      }
      dragIdRef.current = id;
      setDragId(id);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    },
    onDragOver: (e: React.DragEvent, id: string) => {
      const dragged = dragIdRef.current;
      // Drops stay inside their section: pinned among pinned, and so on.
      if (!dragged || layoutRef.current.sectionOf.get(dragged) !== layoutRef.current.sectionOf.get(id)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setOverId((prev) => (prev === id ? prev : id));
    },
    onDrop: (e: React.DragEvent, id: string) => {
      e.preventDefault();
      const dragged = dragIdRef.current;
      const { displayIds: ids, sectionOf: sections } = layoutRef.current;
      const sameSection = !!dragged && sections.get(dragged) === sections.get(id);
      const next = dragged && sameSection ? moveProject(ids, dragged, id) : null;
      dragIdRef.current = null;
      setDragId(null);
      setOverId(null);
      if (next) onReorder?.(next);
    },
    onDragEnd: () => { dragIdRef.current = null; setDragId(null); setOverId(null); },
  }), [onReorder]);

  /** Move up / Move down: the neighbour in the same section, as shown. */
  const neighbour = (id: string, direction: -1 | 1) => {
    const i = displayIds.indexOf(id);
    const other = displayIds[i + direction];
    return other && sectionOf.get(other) === sectionOf.get(id) ? other : null;
  };
  const onMoveProject = useCallback((id: string, direction: -1 | 1) => {
    const { displayIds: ids, sectionOf: sections } = layoutRef.current;
    const i = ids.indexOf(id);
    const other = ids[i + direction];
    if (!other || sections.get(other) !== sections.get(id)) return;
    const next = direction === -1 ? moveProject(ids, id, other) : moveProject(ids, other, id);
    if (next) {
      onReorder?.(next);
      reportChromeFeature('project_reorder');
    }
  }, [onReorder]);

  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null);
  const sortItems: MenuEntry[] = [
    { id: 'projects-manual', label: 'Projects in manual order', selected: projectSort === 'manual', onSelect: () => setProjectSort('manual') },
    { id: 'projects-recent', label: 'Projects most recent first', selected: projectSort === 'recent', onSelect: () => setProjectSort('recent') },
    { id: 'sort-separator', separator: true },
    { id: 'agents-manual', label: 'Agents in manual order', selected: agentSort === 'manual', onSelect: () => setAgentSort('manual') },
    { id: 'agents-recent', label: 'Agents most recent first', selected: agentSort === 'recent', onSelect: () => setAgentSort('recent') },
  ];

  const treeRef = useRef<HTMLDivElement>(null);
  const selectedKey = projectScopeId && projectScopeId === activeProjectId
    ? `project:${projectScopeId}`
    : selectedCompletedId ? `finished:${selectedCompletedId}`
      : activeAgentId ? `agent:${activeAgentId}`
        : activeProjectId ? `project:${activeProjectId}` : null;
  // Opening or closing a fold adds or removes rows, and useTreeKeyboard sets the tab stop after each render here.
  useChromeStore((s) => s.expandedFolds);
  useChromeStore((s) => s.collapsedAgentIds);
  const keyboard = useTreeKeyboard(treeRef, selectedKey);

  // Stable per-project detailed slices so an agent tick in one project doesn't re-render others.
  const detailedSlicesRef = useRef(new Map<string, Record<string, AgentDetailedStatus>>());
  const detailedByProject = useMemo(() => {
    const prevMap = detailedSlicesRef.current;
    const nextMap = new Map<string, Record<string, AgentDetailedStatus>>();
    for (const p of projects) {
      const list = agentsByProject[p.id] ?? EMPTY_AGENTS;
      nextMap.set(p.id, sliceProjectDetailed(prevMap.get(p.id), list, detailed));
    }
    detailedSlicesRef.current = nextMap;
    return nextMap;
  }, [projects, agentsByProject, detailed]);

  const renderGroup = (project: Project, idle = false) => {
    const remote = hostOf(project.id) !== null;
    const projectAgents = agentsByProject[project.id] ?? EMPTY_AGENTS;
    const projectCompleted = completedByProject[project.id] ?? EMPTY_COMPLETED;
    const groupHasActiveProject = activeProjectId !== null && (
      project.id === activeProjectId
      || (members?.[project.id]?.includes(activeProjectId) ?? false)
      || projectAgents.some((a) => a.projectId === activeProjectId)
    );
    const groupActiveProjectId = groupHasActiveProject ? activeProjectId : null;
    const groupActiveAgentId = groupHasActiveProject && projectScopeId !== project.id && activeAgentId !== null
      && projectAgents.some((a) => a.id === activeAgentId)
      ? activeAgentId
      : null;
    const groupSelectedCompletedId = selectedCompletedId !== null
      && projectCompleted.some((c) => c.id === selectedCompletedId)
      ? selectedCompletedId
      : null;
    return (
      <ProjectGroup
        {...groupProps}
        key={project.id}
        idle={idle}
        project={project}
        iconUrl={projectIcons[project.id]}
        agents={projectAgents}
        detailed={detailedByProject.get(project.id) ?? EMPTY_DETAILED}
        completed={projectCompleted}
        activeProjectId={groupActiveProjectId}
        activeAgentId={groupActiveAgentId}
        headerSelected={projectScopeId === project.id && activeProjectId === project.id}
        selectedCompletedId={groupSelectedCompletedId}
        draggable={!remote}
        onOpenTerminal={terminalProjectIds?.has(project.id) ? onOpenTerminal : undefined}
        dragHandlers={dragHandlers}
        dropIndicator={overId === project.id && dragId !== null && dragId !== project.id}
        onMoveProject={onReorder && !remote ? onMoveProject : undefined}
        sortedByRecent={!onReorder}
        canSetInactive={!remote || !!isLinkedProject?.(project.id)}
        canMoveUp={neighbour(project.id, -1) !== null}
        canMoveDown={neighbour(project.id, 1) !== null}
        onReorderAgents={onReorderAgents}
        machines={projectMachines?.(project.id)}
        extraMenuItems={projectMenuItems?.(project.id)}
      />
    );
  };

  return (
    <section aria-label="Projects" data-testid="agent-list" className="flex flex-col min-h-0">
      <div className="flex-shrink-0 flex items-center px-3 pt-2 pb-1 border-t border-surface-0">
        <span className="text-xs font-semibold text-ctp-subtext0">Projects</span>
        <span className="ml-auto text-xs text-ctp-overlay1">{projects.length}</span>
        <IconButton
          tip="Order"
          label="Projects order"
          data-testid="sidebar-sort-menu"
          aria-haspopup="menu"
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setSortMenu({ x: r.right, y: r.bottom }); }}
          className="ml-1.5 w-6 h-6 rounded flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
        >
          {SortIcon}
        </IconButton>
        <IconButton
          tip={allCollapsed ? 'Expand all projects' : 'Collapse all projects'}
          data-testid="project-collapse-all"
          onClick={() => { toggleCollapseAll(projectIds); reportChromeFeature('project_collapse_all'); }}
          className="ml-1.5 w-6 h-6 rounded flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
          style={allCollapsed ? { transform: 'rotate(180deg)' } : undefined}
        >
          {CollapseAllIcon}
        </IconButton>
      </div>
      <div
        ref={treeRef}
        role="tree"
        data-testid="project-tree"
        aria-label="Projects and agents"
        {...hold}
        onKeyDown={(e) => { hold.onKeyDown(); keyboard.onKeyDown(e); }}
        onFocus={(e) => { hold.onFocus(); keyboard.onFocus(e); }}
        className="flex-1 min-h-0 overflow-y-auto pb-2 flex flex-col gap-px"
      >
        {pinned.map((p) => renderGroup(p))}
        {pinned.length > 0 && active.length > 0 && <div className="h-px mx-3 my-1 bg-surface-0 flex-shrink-0" role="separator" />}
        {active.map((p) => renderGroup(p))}
        {idle.length > 0 && (
          <>
            <Tooltip content={`No activity in ${idleDays} days`} disabled={idleDays <= 0} side="right">
            <button
              type="button"
              role="treeitem"
              aria-level={1}
              aria-expanded={idleOpen}
              data-tree-key={IDLE_KEY}
              data-tree-toggle
              data-testid="idle-projects"
              onClick={() => { toggleIdleOpen(); reportChromeFeature('idle_toggle'); }}
              className="h-7 mx-1.5 mt-1 px-1.5 rounded-md flex items-center gap-1.5 text-xs text-ctp-overlay1 hover:text-ctp-text hover:bg-surface-0/60 cursor-pointer focus-ring"
            >
              <FoldChevron open={idleOpen} />
              <span>{idle.length} idle project{idle.length === 1 ? '' : 's'}</span>
            </button>
            </Tooltip>
            {idleOpen && idle.map((p) => renderGroup(p, true))}
          </>
        )}
      </div>
      {sortMenu && <PopupMenu items={sortItems} position={sortMenu} label="Projects order" testId="sidebar-sort" onClose={() => setSortMenu(null)} />}
    </section>
  );
}
