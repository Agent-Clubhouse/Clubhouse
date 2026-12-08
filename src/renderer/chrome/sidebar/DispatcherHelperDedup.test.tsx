import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, cleanup, screen, fireEvent, within, act, waitFor } from '@testing-library/react';

vi.mock('../../panels/AccessoryPanel', async (orig) => ({
  ...(await orig<typeof import('../../panels/AccessoryPanel')>()),
  AccessoryPanel: () => <div data-testid="accessory-panel" />,
}));

vi.mock('./ChromeAgentDialogs', () => ({ ChromeAgentDialogs: () => null }));

import { ChromeSidebar } from '../ChromeSidebar';
import { DispatcherDebugChildRows, DispatcherHelpersRows, DispatcherRow, DispatcherWorkRow } from './DispatcherRow';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentStore } from '../../stores/agentStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } from '../../stores/remoteProjectStore';
import { usePluginStore } from '../../plugins/plugin-store';
import { useChromeStore, SIDEBAR_DEFAULT } from '../chromeStore';
import { useGroupProjectsNavStore } from '../../features/group-projects/groupProjectsNavStore';
import { _resetNetworkSidebarForTesting } from './networkSidebarStore';
import { useAgentDetailsStore } from '../../features/agents/details/detailsStore';
import { _resetLeadStoreForTesting } from '../../features/dispatcher/leadStore';
import { useDispatcherStore } from '../../features/dispatcher/dispatcherStore';
import { useRemoteDispatcherSelection } from '../../features/dispatcher/remoteDispatcherSelection';
import { useDispatcherDebugStore } from '../../features/dispatcher/dispatcherDebug';
import { useDispatcherHelpersStore } from '../../features/dispatcher/dispatcherHelpers';
import { createChatViewState, useChatStore } from '../../stores/chatStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { InspectorControllerHelper, InspectorScribeSummary } from '../../../shared/dispatcher-inspector';
import type { DispatcherHelperSummary } from '../../../shared/helper-ownership';
import type { Agent } from '../../../shared/types';

async function renderSidebar(ui: React.ReactElement) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(ui); });
  return view;
}

/**
 * Determine the actual visible/accessible parent of `childRow` strictly within
 * its nearest `[role="tree"]`, using DOM document order and `aria-level` while
 * completely ignoring `data-parent-id`. Fails if parent and child sit in
 * sibling `role="tree"` roots or if a synthetic wrapper sits between them (#5246).
 */
function visibleTreeParentOf(childRow: HTMLElement): HTMLElement | null {
  const childItem = within(childRow).getByRole('treeitem');
  const tree = childItem.closest<HTMLElement>('[role="tree"]');
  const childLevel = Number(childItem.getAttribute('aria-level'));
  if (!tree || !Number.isFinite(childLevel)) return null;
  const items = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'));
  const childIndex = items.indexOf(childItem);
  if (childIndex <= 0) return null;
  for (let i = childIndex - 1; i >= 0; i -= 1) {
    const candidateLevel = Number(items[i].getAttribute('aria-level'));
    if (Number.isFinite(candidateLevel) && candidateLevel < childLevel) {
      return items[i];
    }
  }
  return null;
}

function assertNestedUnderVisibleParent(
  parentRow: HTMLElement,
  childRow: HTMLElement,
  { expectedTree, requireGuideLine = true }: { expectedTree: HTMLElement; requireGuideLine?: boolean },
) {
  const parentItem = within(parentRow).getByRole('treeitem');
  const childItem = within(childRow).getByRole('treeitem');
  const parentTree = parentItem.closest<HTMLElement>('[role="tree"]');
  const childTree = childItem.closest<HTMLElement>('[role="tree"]');

  // Both rows must belong to the same non-null shared ARIA tree (sibling role="tree" roots fail).
  expect(parentTree).not.toBeNull();
  expect(childTree).not.toBeNull();
  expect(parentTree).toBe(expectedTree);
  expect(childTree).toBe(parentTree);

  // Child must follow parent in real DOM order and have parent as nearest lower-level treeitem inside that tree.
  expect(Boolean(parentRow.compareDocumentPosition(childRow) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(visibleTreeParentOf(childRow)).toBe(parentItem);

  const parentLevel = Number(parentItem.getAttribute('aria-level'));
  const childLevel = Number(childItem.getAttribute('aria-level'));
  expect(childLevel).toBe(parentLevel + 1);

  const parentPad = Number.parseInt(parentItem.style.paddingLeft, 10);
  const childPad = Number.parseInt(childItem.style.paddingLeft, 10);
  expect(childPad).toBeGreaterThan(parentPad);

  // Rail continuity: no intermediate pb-1 on parentRow inside the shared tree; outer tree carries px-1.5 pb-1 gap-px.
  expect(parentRow.className.split(/\s+/)).not.toContain('pb-1');
  expect(expectedTree.className.split(/\s+/)).toContain('px-1.5');
  expect(expectedTree.className.split(/\s+/)).toContain('pb-1');
  expect(expectedTree.className.split(/\s+/)).toContain('gap-px');

  if (requireGuideLine) {
    // Helper guide rail sits directly under the visible parent's 8px status dot (indent + 4px).
    const guide = childRow.parentElement?.querySelector<HTMLElement>('[data-testid="helper-guide-line"]');
    expect(guide).toBeTruthy();
    expect(Number.parseInt(guide!.style.left, 10)).toBe(parentPad + 4);
  }
}

const NOW = Date.parse('2026-12-08T10:00:00Z');

const makeAgent = (id: string, projectId: string, over: Partial<Agent> = {}): Agent =>
  ({ id, projectId, name: id, kind: 'durable', status: 'running', color: 'blue', ...over }) as Agent;

const makeOwnedHelper = (
  over: Partial<DispatcherHelperSummary> & { agentId: string },
): DispatcherHelperSummary => ({
  name: 'Shared Helper',
  task: 'Redacted task',
  status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 },
  ...over,
});

const makeInspectorHelper = (
  over: Partial<InspectorControllerHelper> & { agentId: string },
): InspectorControllerHelper => ({
  name: 'Shared Helper',
  status: 'running',
  provider: 'claude-code',
  model: 'sonnet',
  effort: null,
  createdAt: '2026-12-08T09:50:00Z',
  startedAt: NOW - 60_000,
  ...over,
});

const makeScribe = (over: Partial<InspectorScribeSummary> = {}): InspectorScribeSummary => ({
  scribeId: 'scribe-s',
  title: 'Watch',
  status: 'active',
  running: true,
  activeHelperAgentId: 'scribe-pass-1',
  latestHelperAgentId: 'scribe-pass-1',
  provider: 'codex-cli',
  model: 'gpt-5-mini',
  effort: 'low',
  expiresAt: null,
  createdAt: NOW - 120_000,
  updatedAt: NOW - 30_000,
  lastPass: 1,
  lastPassAt: NOW - 30_000,
  cursor: 4,
  brief: 'Redacted brief.',
  goals: [],
  workingNotes: null,
  rawEventCount: 4,
  episodeCount: 1,
  openFindingsCount: 0,
  spend: { inputTokens: 100, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 20, reasoningTokens: null, turns: 1 },
  ...over,
});

function enableLocalDispatcher() {
  useDispatcherStore.getState().setState({
    ...DISPATCHER_OFF,
    enabled: true,
    flagOn: true,
    running: true,
    workRunning: true,
    agentId: 'disp-d-ctrl',
    path: '/tmp/machine-l/dispatcher-ctrl',
    chatAgentId: 'disp-d',
    chatPath: '/tmp/machine-l/dispatcher-chat',
    config: null,
  });
  useAgentStore.setState((s) => ({
    agents: {
      ...s.agents,
      'disp-d': makeAgent('disp-d', DISPATCHER_PROJECT_ID, { name: 'Dispatcher', status: 'running' }),
    },
  }));
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  localStorage.clear();
  useAgentDetailsStore.setState({ open: false, focus: null });
  useUIStore.setState({ explorerTab: 'agents', projectExplorerTab: {}, dispatcherOpen: false, activeHostId: null });
  useProjectStore.setState({
    projects: [{ id: 'proj-l', name: 'Workspace L', path: '/tmp/machine-l/ws' }] as never,
    activeProjectId: 'proj-l',
    projectIcons: {},
  });
  useAgentStore.setState({
    agents: { 'agent-l': makeAgent('agent-l', 'proj-l', { name: 'Local Agent' }) },
    agentDetailedStatus: {},
    activeAgentId: 'agent-l',
    projectActiveAgent: {},
    deleteDialogAgent: null,
    agentSettingsOpenFor: null,
    agentSpawnedAt: {},
  });
  useQuickAgentStore.setState({ completedAgents: {}, selectedCompletedId: null });
  usePluginStore.setState({ plugins: {}, appEnabled: [] });
  useGroupProjectsNavStore.setState({ route: null, view: { kind: 'all' }, query: '' });
  useChromeStore.setState({ sidebarWidth: SIDEBAR_DEFAULT, sidebarCollapsed: false, pinnedProjectIds: [], collapsedProjectIds: [], expandedFolds: [] });
  _resetNetworkSidebarForTesting();
  useAnnexClientStore.setState({ satellites: [] });
  useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {}, remoteProjectIcons: {}, pluginMatchState: {} });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  useRemoteDispatcherSelection.getState().select(null);
  useChatStore.setState({ agents: {} } as never);
  _resetLeadStoreForTesting();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  useRemoteDispatcherSelection.getState().select(null);
  useChatStore.setState({ agents: {} } as never);
  _resetLeadStoreForTesting();
});

describe('Dispatcher controller helper deduplication, shared ARIA tree, rail and identity (#5246)', () => {
  it('rejects synthetic wrappers and sibling role="tree" roots even when data-parent-id claims the controller id', () => {
    const { rerender } = render(
      <div role="tree" aria-label="Dispatcher">
        <div data-testid="owner"><div role="treeitem" aria-level={1} style={{ paddingLeft: 8 }}>Dispatcher</div></div>
        <div data-testid="synthetic-helpers"><div role="treeitem" aria-level={2} style={{ paddingLeft: 28 }}>Helpers</div></div>
        <div data-testid="misplaced-helper" data-parent-id="disp-d-ctrl">
          <div role="treeitem" aria-level={3} style={{ paddingLeft: 44 }}>Shared Helper</div>
        </div>
        <div data-testid="controller"><div role="treeitem" aria-level={2} style={{ paddingLeft: 28 }}>Dispatcher controller</div></div>
      </div>,
    );
    const controllerItem = within(screen.getByTestId('controller')).getByRole('treeitem');
    const syntheticItem = within(screen.getByTestId('synthetic-helpers')).getByRole('treeitem');
    const misplaced = screen.getByTestId('misplaced-helper');

    expect(misplaced.getAttribute('data-parent-id')).toBe('disp-d-ctrl');
    expect(visibleTreeParentOf(misplaced)).toBe(syntheticItem);
    expect(visibleTreeParentOf(misplaced)).not.toBe(controllerItem);

    // Sibling role="tree" roots split the accessibility tree even when DOM order and aria-level look nested.
    rerender(
      <div>
        <div role="tree" aria-label="Dispatcher" data-testid="sibling-owner">
          <div role="treeitem" aria-level={1} style={{ paddingLeft: 8 }}>Dispatcher</div>
        </div>
        <div role="tree" aria-label="Dispatcher controller (debug)" data-testid="sibling-controller">
          <div role="treeitem" aria-level={2} style={{ paddingLeft: 28 }}>Dispatcher controller</div>
        </div>
        <div role="tree" aria-label="Controller helpers and scribes" data-testid="sibling-child" data-parent-id="disp-d-ctrl">
          <div role="treeitem" aria-level={3} style={{ paddingLeft: 44 }}>Shared Helper</div>
        </div>
      </div>,
    );
    const sibCtrl = screen.getByTestId('sibling-controller');
    const sibChild = screen.getByTestId('sibling-child');
    expect(within(sibChild).getByRole('treeitem').closest('[role="tree"]')).not.toBe(
      within(sibCtrl).getByRole('treeitem').closest('[role="tree"]'),
    );
    expect(visibleTreeParentOf(sibChild)).toBeNull();
  });

  it('nests H inside one shared local ARIA tree in normal and debug views, with gap-px rail continuity, idle->working authority and permission selection', async () => {
    enableLocalDispatcher();
    const ownedIdle = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 } });
    const inspectedRunning = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });

    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([ownedIdle]);
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({ helpers: [inspectedRunning], scribes: [] });

    // Debug OFF (normal view): DispatcherRow and H share one local ARIA tree with no intermediate pb-1 and no synthetic Helpers row.
    await renderSidebar(<ChromeSidebar />);
    const localTree = screen.getByTestId('dispatcher-local-tree');
    expect(localTree.getAttribute('role')).toBe('tree');
    const rowOff = await within(localTree).findByTestId('dispatcher-helper-helper-h');
    const helpersContainer = within(localTree).getByTestId('dispatcher-helpers');
    expect(helpersContainer.getAttribute('role')).toBeNull();
    expect(helpersContainer.className.split(/\s+/)).not.toContain('pb-1');
    expect(helpersContainer.className.split(/\s+/)).toContain('gap-px');
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-helpers-row')).toBeNull();
    expect(screen.queryByTestId('dispatcher-work-row')).toBeNull();
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();
    assertNestedUnderVisibleParent(screen.getByTestId('dispatcher-row'), rowOff, { expectedTree: localTree });
    expect(rowOff.getAttribute('data-state')).toBe('idle');
    expect(within(rowOff).getByTestId('dispatcher-helper-status')).toHaveTextContent('Idle');
    expect(rowOff.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('idle');

    // Debug ON: both feeds carry H (ownership idle, inspector process running).
    // Owner, controller, and H all share `dispatcher-local-tree`, with H directly below DispatcherWorkRow.
    await act(async () => { useDispatcherDebugStore.getState().setOn(true); });
    await waitFor(() => {
      expect(useDispatcherDebugStore.getState().helpers.map((h) => h.agentId)).toEqual(['helper-h']);
    });
    expect(useDispatcherHelpersStore.getState().helpers.map((h) => h.agentId)).toEqual(['helper-h']);
    expect(screen.queryByTestId('dispatcher-helpers')).toBeNull();
    expect(screen.queryByTestId('dispatcher-helpers-row')).toBeNull();
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();

    const workRow = within(localTree).getByTestId('dispatcher-work-row');
    const debugChildren = within(localTree).getByTestId('dispatcher-debug-children');
    expect(workRow.getAttribute('role')).toBeNull();
    expect(debugChildren.getAttribute('role')).toBeNull();
    expect(debugChildren.className.split(/\s+/)).not.toContain('pb-1');
    expect(debugChildren.className.split(/\s+/)).toContain('gap-px');

    const rowOn = within(debugChildren).getByTestId('dispatcher-helper-helper-h');
    assertNestedUnderVisibleParent(screen.getByTestId('dispatcher-row'), workRow, { expectedTree: localTree, requireGuideLine: false });
    assertNestedUnderVisibleParent(workRow, rowOn, { expectedTree: localTree });
    expect(rowOn.getAttribute('data-state')).toBe('idle');
    expect(within(rowOn).getByTestId('dispatcher-helper-status')).toHaveTextContent('Idle');
    expect(rowOn.textContent).not.toContain('Running');

    // Clicking H invokes the normal ownership selection action (DispatcherHelperView with permission prompts).
    await act(async () => { fireEvent.click(rowOn); });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-h');
    expect(useDispatcherDebugStore.getState().debugTarget).toBeNull();
    expect(rowOn.getAttribute('data-active')).toBe('true');

    // Update H to working in ownership feed while inspector still reports running -> still one row under controller, now Working.
    act(() => {
      useDispatcherHelpersStore.getState().setHelpers([
        makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'working', since: NOW + 1_000, taps: 0, pendingTaps: 0 } }),
      ]);
    });
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();
    const rowWorking = within(screen.getByTestId('dispatcher-debug-children')).getByTestId('dispatcher-helper-helper-h');
    assertNestedUnderVisibleParent(workRow, rowWorking, { expectedTree: localTree });
    expect(rowWorking.getAttribute('data-state')).toBe('working');
    expect(rowWorking.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('working');
    expect(within(rowWorking).getByTestId('dispatcher-helper-status')).toHaveTextContent('Working');

    // Permission wait reflects directly on the single nested row and preserves normal ownership selection route.
    act(() => {
      useDispatcherHelpersStore.getState().setHelpers([
        makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'waiting_permission', since: NOW + 2_000, taps: 1, pendingTaps: 1 } }),
      ]);
    });
    const rowNeeds = within(screen.getByTestId('dispatcher-debug-children')).getByTestId('dispatcher-helper-helper-h');
    expect(rowNeeds.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('needs');
    expect(within(rowNeeds).getByTestId('dispatcher-helper-status')).toHaveTextContent('Waiting on a permission, 1 tap waiting');
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-h');
  });

  it('keeps owned helpers, distinct debug-only helpers and scribes on one continuous rail in the shared tree below DispatcherWorkRow', async () => {
    enableLocalDispatcher();
    const owned = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 } });
    const inspectedOwned = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });
    const debugOnly = makeInspectorHelper({ agentId: 'helper-debug', name: 'Debug Helper', status: 'running' });
    const scribe = makeScribe();

    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([owned]);
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({
      helpers: [inspectedOwned, debugOnly],
      scribes: [scribe],
    });

    act(() => { useDispatcherDebugStore.getState().setOn(true); });
    await renderSidebar(<ChromeSidebar />);

    const localTree = screen.getByTestId('dispatcher-local-tree');
    const workRow = within(localTree).getByTestId('dispatcher-work-row');
    const debugChildren = await within(localTree).findByTestId('dispatcher-debug-children');
    const ownedRow = within(debugChildren).getByTestId('dispatcher-helper-helper-h');
    const debugRow = within(debugChildren).getByTestId('dispatcher-debug-helper-helper-debug');
    const scribeRow = within(debugChildren).getByTestId('dispatcher-debug-scribe-scribe-s');

    expect(screen.queryByTestId('dispatcher-helpers')).toBeNull();
    expect(within(debugChildren).queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();
    expect(within(debugChildren).getAllByTestId('helper-guide-line')).toHaveLength(3);

    // Every child shares `dispatcher-local-tree` and sits below DispatcherWorkRow as a direct level-3 descendant.
    assertNestedUnderVisibleParent(workRow, ownedRow, { expectedTree: localTree });
    assertNestedUnderVisibleParent(workRow, debugRow, { expectedTree: localTree });
    assertNestedUnderVisibleParent(workRow, scribeRow, { expectedTree: localTree });

    // Debug-only helper with running process between turns shows Idle (consistent with dot), not "Running".
    expect(debugRow.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('idle');
    expect(within(debugRow).getByTestId('debug-row-status')).toHaveTextContent('Idle');

    // When a turn starts in chatStore, debug-only helper transitions cleanly to Working.
    act(() => {
      useChatStore.setState({
        agents: {
          'helper-debug': { ...createChatViewState('helper-debug'), state: 'running', turnStartedAt: NOW },
        },
      });
    });
    expect(debugRow.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('working');
    expect(within(debugRow).getByTestId('debug-row-status')).toHaveTextContent('Working');

    // Selecting debug-only helper routes to debugTarget; selecting owned H returns to normal ownership action.
    await act(async () => { fireEvent.click(debugRow); });
    expect(useDispatcherDebugStore.getState().debugTarget).toEqual({ kind: 'helper', agentId: 'helper-debug' });
    expect(useDispatcherHelpersStore.getState().selected).toBeNull();

    await act(async () => { fireEvent.click(ownedRow); });
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-h');
    expect(useDispatcherDebugStore.getState().debugTarget).toBeNull();

    // Toggling debug off removes debug controller/children and keeps owned H nested directly under DispatcherRow & active.
    act(() => { useDispatcherDebugStore.getState().setOn(false); });
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();
    expect(screen.queryByTestId('dispatcher-work-row')).toBeNull();
    const normalRow = within(localTree).getByTestId('dispatcher-helper-helper-h');
    assertNestedUnderVisibleParent(screen.getByTestId('dispatcher-row'), normalRow, { expectedTree: localTree });
    expect(normalRow.getAttribute('data-active')).toBe('true');
  });

  it('keeps remote Dispatcher peers in separate ARIA trees and keeps same-name helpers on machine R independent from local H', async () => {
    enableLocalDispatcher();
    const ownedLocalH = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 } });
    const ownedLocalH2 = makeOwnedHelper({ agentId: 'helper-h2', name: 'Shared Helper', status: { state: 'working', since: NOW, taps: 0, pendingTaps: 0 } });
    const inspectedLocalH = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });

    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([ownedLocalH, ownedLocalH2]);
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({ helpers: [inspectedLocalH], scribes: [] });

    const remoteProjectId = namespacedProjectId('sat-r', 'proj-r');
    const remoteParentId = namespacedAgentId('sat-r', 'lead-r');
    const remoteHelperId = namespacedAgentId('sat-r', 'helper-h');
    const remoteDispatcherChat = makeAgent('disp-r', DISPATCHER_PROJECT_ID, { name: 'Dispatcher', executionMode: 'chat' });

    act(() => {
      useAnnexClientStore.setState({
        satellites: [{
          id: 'sat-r',
          alias: 'Machine R',
          state: 'connected',
          fingerprint: 'fp-machine-r',
          icon: '',
          color: 'blue',
          host: 'machine-r.local',
          mainPort: 1,
          pairingPort: 2,
          snapshot: { dispatcher: { agent: remoteDispatcherChat } },
          lastError: null,
        } as never],
      });
      useRemoteProjectStore.setState({
        satelliteProjects: {
          'sat-r': [{ id: remoteProjectId, name: 'Workspace R', path: '/tmp/machine-r/ws', remote: true, satelliteId: 'sat-r', satelliteName: 'Machine R' } as never],
        },
        remoteAgents: {
          [remoteParentId]: makeAgent(remoteParentId, remoteProjectId, { name: 'Remote Lead' }),
          [remoteHelperId]: makeAgent(remoteHelperId, remoteProjectId, { name: 'Shared Helper', parentAgentId: remoteParentId }),
        },
      });
    });

    vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({
      remotes: [{
        machineId: 'fp-machine-r',
        machineName: 'Machine R',
        address: 'work@fp-machine-r',
        dispatcherName: 'Dispatcher',
        label: 'Dispatcher on Machine R',
        state: 'online',
        link: { state: 'active' },
      }],
    } as never);

    act(() => { useDispatcherDebugStore.getState().setOn(true); });
    await renderSidebar(<ChromeSidebar />);

    const remotePeerRow = await screen.findByTestId('remote-dispatcher-row');
    const localTree = screen.getByTestId('dispatcher-local-tree');
    const remoteTree = within(remotePeerRow).getByRole('treeitem').closest('[role="tree"]');
    expect(remoteTree).not.toBeNull();
    expect(remoteTree).not.toBe(localTree);

    const workRow = within(localTree).getByTestId('dispatcher-work-row');

    // Local machine L: H and H2 sit below DispatcherWorkRow inside the shared local tree (never collapsed by name).
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    const localH = within(localTree).getByTestId('dispatcher-helper-helper-h');
    const localH2 = within(localTree).getByTestId('dispatcher-helper-helper-h2');
    assertNestedUnderVisibleParent(workRow, localH, { expectedTree: localTree });
    assertNestedUnderVisibleParent(workRow, localH2, { expectedTree: localTree });
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();

    // Separate machine R: remote helper with exact same display name and raw agentId stays independent.
    const remoteHelperRow = screen.getByTestId(`agent-item-${remoteHelperId}`);
    expect(remoteHelperRow).toBeTruthy();
    expect(within(remoteHelperRow).getByTestId('agent-row-machine')).toHaveTextContent('Machine R');

    // Selecting remote helper R switches to machine R without colliding with local H's Dispatcher selection.
    await act(async () => { fireEvent.click(localH); });
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-h');
    expect(useUIStore.getState().dispatcherOpen).toBe(true);

    await act(async () => { fireEvent.click(remoteHelperRow); });
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(useUIStore.getState().activeHostId).toBe('sat-r');
    expect(useAgentStore.getState().activeAgentId).toBe(remoteHelperId);
  });

  it('preserves standalone role="tree" roots and defensive dedup outside DispatcherLocalTree', () => {
    const owned = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper' });
    const inspected = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });
    const onSelect = vi.fn();

    const { rerender } = render(
      <>
        <DispatcherRow agent={makeAgent('disp-d', DISPATCHER_PROJECT_ID, { name: 'Dispatcher' })} active={false} onSelect={() => {}} />
        <DispatcherWorkRow agentId="disp-d-ctrl" running active={false} onSelect={() => {}} />
        <DispatcherHelpersRows helpers={[owned, owned]} activeId={null} parentId="disp-d" onSelect={onSelect} />
        <DispatcherDebugChildRows helpers={[inspected]} scribes={[]} ownedHelpers={[owned]} activeTarget={null} parentId="disp-d-ctrl" onSelect={() => {}} />
      </>,
    );

    expect(screen.getByTestId('dispatcher-row').getAttribute('role')).toBe('tree');
    expect(screen.getByTestId('dispatcher-work-row').getAttribute('role')).toBe('tree');
    expect(screen.getByTestId('dispatcher-helpers').getAttribute('role')).toBe('tree');
    expect(screen.getAllByTestId('dispatcher-helper-helper-h')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-helpers-row')).toBeNull();
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();

    // A helper with a distinct machine-namespaced ID is not suppressed by the local helper.
    const remoteInspected = makeInspectorHelper({ agentId: namespacedAgentId('sat-r', 'helper-h'), name: 'Shared Helper', status: 'running' });
    rerender(
      <>
        <DispatcherHelpersRows helpers={[owned]} activeId={null} parentId="disp-d" onSelect={onSelect} />
        <DispatcherDebugChildRows helpers={[inspected, remoteInspected]} scribes={[]} ownedHelpers={[owned]} activeTarget={null} parentId="disp-d-ctrl" onSelect={() => {}} />
      </>,
    );
    expect(screen.getByTestId('dispatcher-debug-children').getAttribute('role')).toBe('tree');
    expect(screen.getByTestId(`dispatcher-debug-helper-${remoteInspected.agentId}`)).toBeTruthy();
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();
  });
});
