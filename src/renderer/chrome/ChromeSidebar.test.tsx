import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, cleanup, screen, fireEvent, within, act, waitFor } from '@testing-library/react';

// Mount effects read bridge promises; settle them before checking the sidebar.
async function renderSidebar(ui: React.ReactElement) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(ui); });
  return view;
}

vi.mock('./sidebar/ChromeAgentDialogs', () => ({ ChromeAgentDialogs: () => null }));

import { fullPlugin, pluginSatellite } from './pluginTabTestUtils';
import { ChromeSidebar } from './ChromeSidebar';
import { panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { TOOLTIP_DELAY_MS } from '../components/Tooltip';
import { feedbackStatus, setFeedback } from '../features/feedback/feedback-test-utils';
import { useToastStore } from '../stores/toastStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } from '../stores/remoteProjectStore';
import { usePluginStore } from '../plugins/plugin-store';
import {
  useChromeStore, SIDEBAR_DEFAULT, SIDEBAR_MIN, SIDEBAR_MAX, APP_ROW_LABELS_MIN_INNER, APP_ROW_LABELS_MIN_SIDEBAR, APP_ROW_SIDEBAR_INSET, APP_ROW_ICON_BUTTON_PX,
  appRowShowsLabels, syncProjectScopeWithActiveAgent,
} from './chromeStore';
import * as chromeStoreMod from './chromeStore';
import * as pluginTabSurfacesMod from './pluginTabSurfaces';
import * as projectLinksMod from './sidebar/projectLinks';
import * as needsAttentionMod from './sidebar/useNeedsAttention';
import { useGroupProjectsNavStore } from '../features/group-projects/groupProjectsNavStore';
import { useNetworkSidebarStore, _resetNetworkSidebarForTesting } from './sidebar/networkSidebarStore';
import { useAgentSettingsPages } from '../features/agents/agentSettingsPages';
import { useWelcomeTourStore } from '../features/welcome-tour/welcomeTourStore';
import type { PluginManifest, PluginSource } from '../../shared/plugin-types';
import type { Agent, AgentDetailedStatus } from '../../shared/types';
import { useCommandPaletteStore } from '../stores/commandPaletteStore';
import { useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
import { useHelperStartRequestStore } from '../stores/helperStartRequestStore';
import { useAgentDetailsStore } from '../features/agents/details/detailsStore';
import { _resetRemoteApprovalsForTesting } from '../features/dispatcher/remoteApprovalRows';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { useRemoteDispatcherSelection } from '../features/dispatcher/remoteDispatcherSelection';
import { refreshDispatcherDebugHelpers, useDispatcherDebugStore } from '../features/dispatcher/dispatcherDebug';
import { refreshDispatcherHelpers, useDispatcherHelpersStore } from '../features/dispatcher/dispatcherHelpers';
import type { DispatcherHelperSummary } from '../../shared/helper-ownership';
import { useGrantRequestStore } from '../stores/grantRequestStore';
import { useDispatcherSync } from '../features/dispatcher/useDispatcherSync';
import { DispatcherView } from '../features/dispatcher/DispatcherView';
import { DISPATCHER_PROJECT_ID, DISPATCHER_OFF, type DispatcherState } from '../../shared/dispatcher-types';
import type { DurableAgentConfig } from '../../shared/types';

function registerAppPlugin(id: string, label: string, position: 'top' | 'bottom' = 'top') {
  usePluginStore.getState().registerPlugin(
    { id, version: '0.1.0', apiVersion: 0.8, name: label, scope: 'app', contributes: { railItem: { label, position } } } as unknown as PluginManifest,
    'builtin' as PluginSource,
    `/plugins/${id}`,
  );
}

const projects = [
  { id: 'p1', name: 'Clubhouse', path: '/tmp/ch' },
  { id: 'p2', name: 'Goobers', path: '/tmp/gb' },
  { id: 'p3', name: 'Site', path: '/tmp/site' },
];

const agent = (id: string, projectId: string, over: Partial<Agent> = {}): Agent =>
  ({ id, projectId, name: id, kind: 'durable', status: 'running', color: 'blue', ...over }) as Agent;

beforeEach(() => {
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  localStorage.clear();
  // The store outlives localStorage: a test that reveals a card would leave Agent details open for the rest.
  useAgentDetailsStore.setState({ open: false, focus: null });
  useUIStore.setState({ explorerTab: 'agents', canvasNavigation: false, canvasNavigationProjectId: null, projectExplorerTab: {} });
  useProjectStore.setState({ projects: projects as never, activeProjectId: 'p1', projectIcons: {} });
  useAgentStore.setState({
    agents: {
      a1: agent('a1', 'p1'),
      a2: agent('a2', 'p1', { status: 'sleeping' }),
      a3: agent('a3', 'p1', { status: 'sleeping' }),
      b1: agent('b1', 'p2'),
    },
    agentDetailedStatus: { b1: { state: 'needs_permission', message: 'Wants to run: npm test', timestamp: 1 } },
    activeAgentId: 'a1',
    projectActiveAgent: {},
  });
  useQuickAgentStore.setState({
    completedAgents: {
      p1: [
        { id: 'q1', projectId: 'p1', name: 'fix-flaky', mission: 'fix it', summary: 'Deflaked a test', filesModified: [], exitCode: 0, completedAt: 1 },
        { id: 'q2', projectId: 'p1', name: 'triage', mission: 'triage', summary: null, filesModified: [], exitCode: 0, completedAt: 2 },
      ],
    },
    selectedCompletedId: null,
  });
  usePluginStore.setState({ plugins: {}, modules: {}, projectEnabled: {}, appEnabled: [] });
  useGroupProjectsNavStore.setState({ route: null, view: { kind: 'all' }, query: '' });
  useChromeStore.setState({ sidebarWidth: SIDEBAR_DEFAULT, sidebarCollapsed: false, pinnedProjectIds: [], collapsedProjectIds: [], expandedFolds: [] });
  useUIStore.setState({ activeHostId: null, dispatcherOpen: false, previousExplorerTab: null });
  useChromeStore.setState({ newAgent: null, projectScopeId: null });
  _resetNetworkSidebarForTesting();
  useAnnexClientStore.setState({ satellites: [] });
  useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {}, remoteProjectIcons: {}, pluginMatchState: {} });
});

describe('ChromeSidebar', () => {
  it('renders the tree with legacy test ids and 30px agent rows for awake agents', async () => {
    await renderSidebar(<ChromeSidebar />);
    expect(screen.getByTestId('agent-list')).toBeTruthy();
    expect(screen.getByTestId('project-p1').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('agent-item-a1').getAttribute('data-active')).toBe('true');
    // Sleeping agents are folded away until the fold is opened.
    expect(screen.queryByTestId('agent-item-a2')).toBeNull();
    expect(screen.getByTestId('sleeping-fold-p1').textContent).toContain('2 sleeping');
  });

  it('opens the sleeping fold', async () => {
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.click(screen.getByTestId('sleeping-fold-p1')); });
    expect(screen.getByTestId('agent-item-a2')).toBeTruthy();
    expect(useChromeStore.getState().expandedFolds).toEqual(['p1:sleeping']);
  });

  it('selects an agent in another project and switches to its Agents tab', async () => {
    act(() => { useUIStore.setState({ explorerTab: 'plugin:files' }); });
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.click(screen.getByTestId('agent-item-b1')); });
    expect(useProjectStore.getState().activeProjectId).toBe('p2');
    expect(useAgentStore.getState().activeAgentId).toBe('b1');
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useUIStore.getState().projectExplorerTab.p2).toBe('agents');
  });

  it('collapses one project, then all, then expands all', async () => {
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.click(screen.getByLabelText('Collapse Clubhouse')); });
    expect(screen.queryByTestId('agent-item-a1')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('project-collapse-all')); });
    expect(new Set(useChromeStore.getState().collapsedProjectIds)).toEqual(new Set(['p1', 'p2', 'p3']));
    await act(async () => { fireEvent.click(screen.getByTestId('project-collapse-all')); });
    expect(useChromeStore.getState().collapsedProjectIds).toEqual([]);
  });

  it('puts pinned projects first', async () => {
    act(() => { useChromeStore.setState({ pinnedProjectIds: ['p3'] }); });
    await renderSidebar(<ChromeSidebar />);
    const tree = screen.getByTestId('project-tree');
    const order = within(tree).getAllByTestId(/^project-group-/).map((el) => el.getAttribute('data-testid'));
    expect(order).toEqual(['project-group-p3', 'project-group-p1', 'project-group-p2']);
  });

  it('lists agents waiting on the user in Needs you', async () => {
    await renderSidebar(<ChromeSidebar />);
    const row = screen.getByTestId('needs-you-row-b1');
    expect(row.textContent).toContain('Wants to run: npm test');
    expect(row.textContent).toContain('Goobers');
    await act(async () => { fireEvent.click(row); });
    expect(useAgentStore.getState().activeAgentId).toBe('b1');
  });

  it('lists an orchestrator waiting to start a helper and opens its Helpers card (#2234)', async () => {
    useHelperStartRequestStore.getState().add({
      requestId: 'hstart_1', projectPath: '/tmp/ch', orchestratorId: 'a1', orchestratorName: 'a1',
      args: { name: 'impl-api', task: 'Build the API' },
      createdAt: '2026-10-18T10:00:00.000Z', expiresAt: '2026-10-19T10:00:00.000Z',
    });
    act(() => { useAgentStore.setState({ activeAgentId: 'b1' }); });
    try {
      await renderSidebar(<ChromeSidebar />);
      const row = screen.getByTestId('needs-you-row-a1');
      expect(row.textContent).toContain('Wants to start the helper impl-api');
      await act(async () => { fireEvent.click(row); });
      expect(useAgentStore.getState().activeAgentId).toBe('a1');
      expect(useAgentDetailsStore.getState().focus).toMatchObject({ agentId: 'a1', card: 'helpers' });
    } finally {
      act(() => { useHelperStartRequestStore.setState({ requests: {} }); });
    }
  });

  it('hides Needs you when nothing is waiting', async () => {
    act(() => { useAgentStore.setState({ agentDetailedStatus: {} }); });
    await renderSidebar(<ChromeSidebar />);
    expect(screen.queryByTestId('needs-you')).toBeNull();
  });

  it('folds finished quick agents, with Dismiss and Clear all', async () => {
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.click(screen.getByTestId('finished-quick-p1')); });
    expect(screen.getByTestId('finished-quick-row-q1')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByLabelText('Dismiss fix-flaky')); });
    expect(useQuickAgentStore.getState().completedAgents.p1.map((c) => c.id)).toEqual(['q2']);
    await act(async () => { fireEvent.click(screen.getByText('Clear all')); });
    expect(useQuickAgentStore.getState().completedAgents.p1 ?? []).toEqual([]);
  });

  it('shows Canvas inline and other app items in the overflow menu', async () => {
    registerAppPlugin('canvas', 'Canvas');
    registerAppPlugin('goobers', 'Goobers');
    act(() => { usePluginStore.setState({ appEnabled: ['canvas', 'goobers'] }); });
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.click(screen.getByTestId('app-row-canvas')); });
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:canvas-hub');
    expect(screen.queryByText('Goobers', { selector: '[role=menuitem]' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByLabelText('More app views')); });
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /Goobers/ })); });
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:goobers');
  });

  describe('New agent page', () => {
    beforeEach(() => { useChromeStore.setState({ newAgent: null }); });
    afterEach(() => { cleanup(); });

    it("opens from a project header's + with that project", async () => {
      await renderSidebar(<ChromeSidebar />);
      const header = screen.getByTestId('project-p2').parentElement!;
      await act(async () => { fireEvent.mouseEnter(header); });
      await act(async () => { fireEvent.click(screen.getByLabelText('New agent in Goobers')); });
      expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: 'p2' });
    });

    it('opens from each New menu item with that kind chosen', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('chrome-new')); });
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /Quick agent/ })); });
      expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'quick' });
      await act(async () => { fireEvent.click(screen.getByTestId('chrome-new')); });
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /Durable agent/ })); });
      expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable' });
    });

    it('leaves out Agent from a template: New agent offers templates (#2901)', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('chrome-new')); });
      expect(screen.getByRole('menuitem', { name: /Durable agent/ })).toBeTruthy();
      expect(screen.queryByRole('menuitem', { name: /Agent from a template/ })).toBeNull();
    });

    it("shows the New agent shortcut the platform's way", async () => {
      const platform = window.clubhouse.platform;
      act(() => { useKeyboardShortcutsStore.setState({ shortcuts: { 'new-quick-agent': { id: 'new-quick-agent', label: 'New Agent', category: 'Agents', defaultBinding: 'Meta+Shift+N', currentBinding: 'Meta+Shift+N' } } as never }); });
      try {
        (window.clubhouse as { platform: string }).platform = 'darwin';
        await renderSidebar(<ChromeSidebar />);
        await act(async () => { fireEvent.click(screen.getByTestId('chrome-new')); });
        expect(screen.getByRole('menuitem', { name: /Durable agent/ }).textContent).toBe('Durable agent…⇧⌘N');
      } finally {
        (window.clubhouse as { platform: string }).platform = platform;
      }
    });

    it('closes when an agent is opened from the tree', async () => {
      useChromeStore.getState().openNewAgent('durable');
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('agent-item-a1')); });
      expect(useChromeStore.getState().newAgent).toBeNull();
    });
  });

  it('puts the app-wide notices slot above the footer', async () => {
    await renderSidebar(<ChromeSidebar />);
    const slot = screen.getByTestId('sidebar-notices');
    expect(slot.nextElementSibling).toContainElement(screen.getByTestId('nav-settings'));
  });

  it('labels footer icon buttons with a Tooltip instead of title=', async () => {
    await renderSidebar(<ChromeSidebar />);
    const settings = screen.getByTestId('nav-settings');
    expect(settings).not.toHaveAttribute('title');
    await act(async () => { fireEvent.keyDown(document, { key: 'Tab' }); });
    act(() => { settings.focus(); });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Settings');
  });

  it('keeps the footer test ids', async () => {
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.click(screen.getByTestId('nav-settings')); });
    expect(useUIStore.getState().explorerTab).toBe('settings');
    await act(async () => { fireEvent.click(screen.getByTestId('nav-help')); });
    expect(useUIStore.getState().explorerTab).toBe('help');
    expect(screen.getByTestId('nav-add-project')).toBeTruthy();
  });

  describe('footer Add project (#4941)', () => {
    const realPick = useProjectStore.getState().pickAndAddProject;
    const pick = vi.fn(async () => null);
    beforeEach(() => { pick.mockClear(); useProjectStore.setState({ pickAndAddProject: pick }); });
    afterEach(() => { useProjectStore.setState({ pickAndAddProject: realPick }); });
    const pair = () => useAnnexClientStore.setState({
      satellites: [{ id: 's1', alias: 'Studio', state: 'connected', fingerprint: 'fp1', icon: '', color: 'blue', host: 'h', mainPort: 1, pairingPort: 2, snapshot: null, lastError: null }],
    });
    const more = () => screen.getByRole('button', { name: 'More add project options' });
    const openMenu = async () => {
      act(() => { more().focus(); });
      await act(async () => { fireEvent.click(more()); });
    };

    it('is a single button with no menu when no computer is paired', async () => {
      await renderSidebar(<ChromeSidebar />);
      fireEvent.click(screen.getByTestId('nav-add-project'));
      expect(pick).toHaveBeenCalledOnce();
      expect(screen.queryByRole('button', { name: 'More add project options' })).toBeNull();
      expect(screen.queryByText(/another computer/)).toBeNull();
    });

    it('keeps local add one click and puts remote add in the menu when paired', async () => {
      pair();
      await renderSidebar(<ChromeSidebar />);
      fireEvent.click(screen.getByTestId('nav-add-project'));
      expect(pick).toHaveBeenCalledOnce();
      expect(screen.queryByText(/another computer/)).toBeNull();
      expect(more()).toHaveAttribute('aria-haspopup', 'menu');
      expect(more()).toHaveAttribute('aria-expanded', 'false');

      await openMenu();
      expect(more()).toHaveAttribute('aria-expanded', 'true');
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'On another computer…' })); });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(screen.getByRole('dialog', { name: 'Add project on Studio' })).toBeInTheDocument();
      expect(pick).toHaveBeenCalledOnce();
    });

    it('offers local add in the menu too', async () => {
      pair();
      await renderSidebar(<ChromeSidebar />);
      await openMenu();
      await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'On this computer…' })); });
      expect(pick).toHaveBeenCalledOnce();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('closes the menu on Esc, returning focus, and on a second press of the chevron', async () => {
      pair();
      await renderSidebar(<ChromeSidebar />);
      await openMenu();
      await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(more()).toHaveFocus();

      await openMenu();
      // Separate acts, as a real press re-renders between mousedown and click.
      await act(async () => { fireEvent.mouseDown(more()); });
      await act(async () => { fireEvent.click(more()); });
      expect(screen.queryByRole('menu')).toBeNull();
    });
  });

  it('marks rows with data-agent-id for E2E', async () => {
    await renderSidebar(<ChromeSidebar />);
    expect(screen.getByTestId('agent-item-a1').getAttribute('data-agent-id')).toBe('a1');
    expect(screen.getByTestId('needs-you-row-b1').getAttribute('data-agent-id')).toBe('b1');
  });

  it('gives the Canvas and Group Projects buttons the app-row test ids', async () => {
    registerAppPlugin('canvas', 'Canvas');
    act(() => { usePluginStore.setState({ appEnabled: ['canvas'] }); });
    await renderSidebar(<ChromeSidebar />);
    expect(screen.getByTestId('app-row-canvas')).toBeTruthy();
    expect(screen.getByTestId('app-row-group-projects')).toBeTruthy();
  });

  describe('app row (#3544)', () => {
    const row = () => within(screen.getByRole('navigation', { name: 'App views' }));
    const withCanvas = () => {
      registerAppPlugin('canvas', 'Canvas');
      usePluginStore.setState({ appEnabled: ['canvas'] });
    };
    const entries = () => ['canvas', 'group-projects'].map((id) => screen.getByTestId(`app-row-${id}`));

    it('keeps Group Projects with no plugin at all', async () => {
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('app-row-group-projects')).toBeTruthy();
      expect(screen.queryByLabelText('More app views')).toBeNull();
    });

    it('keeps Canvas and Group Projects in that tab order, then More', async () => {
      withCanvas();
      registerAppPlugin('goobers', 'Goobers');
      act(() => { usePluginStore.setState({ appEnabled: ['canvas', 'goobers'] }); });
      await renderSidebar(<ChromeSidebar />);
      const buttons = row().getAllByRole('button');
      expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Canvas', 'Group Projects', 'More app views']);
    });

    it('never offers Group Projects in More app views', async () => {
      withCanvas();
      registerAppPlugin('goobers', 'Goobers');
      act(() => { usePluginStore.setState({ appEnabled: ['canvas', 'goobers'] }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByLabelText('More app views')); });
      const items = screen.getAllByRole('menuitem').map((i) => i.textContent);
      expect(items).toEqual(['Goobers']);
    });

    it('keeps both core items when no app plugins are enabled', async () => {
      act(() => { usePluginStore.setState({ appEnabled: [] }); });
      await renderSidebar(<ChromeSidebar />);
      expect(row().getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Canvas', 'Group Projects']);
    });

    describe('collapse rule', () => {
      it('is tied to one constant: the sidebar minus its 17px of inset is the row, and every label shows from 352px of row', () => {
        expect(APP_ROW_SIDEBAR_INSET).toBe(17);
        expect(APP_ROW_LABELS_MIN_INNER).toBe(352);
        expect(APP_ROW_LABELS_MIN_SIDEBAR).toBe(369);
        expect(appRowShowsLabels(APP_ROW_LABELS_MIN_SIDEBAR - 1)).toBe(false);
        expect(appRowShowsLabels(APP_ROW_LABELS_MIN_SIDEBAR)).toBe(true);
      });

      it('shows every label only from the threshold up: not at the minimum or default width, yes at the maximum', () => {
        expect(appRowShowsLabels(SIDEBAR_MIN)).toBe(false);
        expect(appRowShowsLabels(SIDEBAR_DEFAULT)).toBe(false);
        expect(appRowShowsLabels(SIDEBAR_MAX)).toBe(true);
      });

      // 2px border + 16px padding + 15px icon + 6px gap per labelled button, ~7px a character at 13px medium,
      // the 30px More button and a 6px gap between items. (jsdom has no layout to measure.)
      const BUTTON_CHROME = 2 + 16 + 15 + 6;
      const CHAR = 7;
      const MORE = 30;
      const GAP = 6;
      const labelled = (label: string) => BUTTON_CHROME + label.length * CHAR;
      const rowNeeds = (labels: string[], selected: string | null, more: boolean) => {
        const entries = labels.reduce((sum, l) => sum + (selected === null ? 0 : l === selected ? labelled(l) : APP_ROW_ICON_BUTTON_PX), 0);
        const items = labels.length + (more ? 1 : 0);
        return entries + (more ? MORE : 0) + (items - 1) * GAP;
      };
      const ROW = ['Canvas', 'Group Projects'];

      it('has room for every label and More at its threshold', () => {
        const need = ROW.reduce((sum, l) => sum + labelled(l), 0) + MORE + ROW.length * GAP;
        expect(need).toBeLessThanOrEqual(APP_ROW_LABELS_MIN_INNER);
      });

      it('fits an icon, the selected Canvas label and More at the minimum width', () => {
        const inner = SIDEBAR_MIN - APP_ROW_SIDEBAR_INSET;
        expect(rowNeeds(ROW, 'Canvas', true)).toBeLessThanOrEqual(inner);
      });

      it('fits Group Projects selected at the minimum width with no More, and cuts its label (with a tooltip) when More is there', () => {
        const inner = SIDEBAR_MIN - APP_ROW_SIDEBAR_INSET;
        expect(rowNeeds(ROW, 'Group Projects', false)).toBeLessThanOrEqual(inner);
        expect(rowNeeds(ROW, 'Group Projects', true)).toBeGreaterThan(inner);
      });
    });

    describe.each([
      ['the default width', SIDEBAR_DEFAULT],
      ['the minimum width', SIDEBAR_MIN],
      ['one pixel under the threshold', APP_ROW_LABELS_MIN_SIDEBAR - 1],
    ])('at %s (narrow: only the selected entry has its label)', (_name, width) => {
      beforeEach(() => { useChromeStore.setState({ sidebarWidth: width }); withCanvas(); });
      const LABELS = { canvas: 'Canvas', 'group-projects': 'Group Projects' } as const;
      const IDS = ['canvas', 'group-projects'] as const;

      it('shows only icons when nothing in the row is selected, and every entry keeps its aria-label', async () => {
        await renderSidebar(<ChromeSidebar />);
        for (const id of IDS) {
          const button = screen.getByTestId(`app-row-${id}`);
          expect(button).toHaveAttribute('aria-label', LABELS[id]);
          expect(button.textContent).toBe('');
          expect(button.querySelector('svg')).toBeTruthy();
          expect(button).toHaveAttribute('data-active', 'false');
        }
      });

      it.each(IDS)('with %s selected shows its own label and no other', async (selected) => {
        act(() => { useUIStore.setState({ explorerTab: `plugin:app:${selected}` }); });
        await renderSidebar(<ChromeSidebar />);
        for (const id of IDS) {
          const button = screen.getByTestId(`app-row-${id}`);
          expect(button).toHaveAttribute('aria-label', LABELS[id]);
          expect(button.querySelector('svg')).toBeTruthy();
          expect(button.textContent).toBe(id === selected ? LABELS[id] : '');
          expect(button).toHaveAttribute('data-active', id === selected ? 'true' : 'false');
          if (id === selected) expect(button).toHaveAttribute('aria-current', 'page');
          else expect(button).not.toHaveAttribute('aria-current');
        }
      });

      it.each(IDS)('with %s selected, shows a tooltip naming each of the others on keyboard focus, and none on the selected', async (selected) => {
        act(() => { useUIStore.setState({ explorerTab: `plugin:app:${selected}` }); });
        await renderSidebar(<ChromeSidebar />);
        await act(async () => { fireEvent.keyDown(document, { key: 'Tab' }); });
        for (const id of IDS.filter((i) => i !== selected)) {
          act(() => { screen.getByTestId(`app-row-${id}`).focus(); });
          expect(screen.getByRole('tooltip')).toHaveTextContent(LABELS[id]);
        }
        act(() => { screen.getByTestId(`app-row-${selected}`).focus(); });
        expect(screen.queryByRole('tooltip')).toBeNull();
      });

      it('keeps the icon-only entries at the shared icon width, and the selected one flexible', async () => {
        act(() => { useUIStore.setState({ explorerTab: 'plugin:app:canvas-hub' }); });
        await renderSidebar(<ChromeSidebar />);
        expect(screen.getByTestId('app-row-group-projects').style.width).toBe(`${APP_ROW_ICON_BUTTON_PX}px`);
        expect(screen.getByTestId('app-row-canvas').style.width).toBe('');
      });

      it('keeps a selection elsewhere (Settings, the tree) out of the row: all icons', async () => {
        act(() => { useUIStore.setState({ explorerTab: 'settings' }); });
        await renderSidebar(<ChromeSidebar />);
        for (const id of IDS) expect(screen.getByTestId(`app-row-${id}`).textContent).toBe('');
      });
    });

    describe.each([
      ['the threshold', APP_ROW_LABELS_MIN_SIDEBAR],
      ['the maximum width', SIDEBAR_MAX],
    ])('at %s (wide: every entry has its label)', (_name, width) => {
      beforeEach(() => { useChromeStore.setState({ sidebarWidth: width }); withCanvas(); });

      it('shows each label as text that matches its aria-label, selected or not', async () => {
        for (const explorerTab of ['agents', 'plugin:app:canvas-hub', 'plugin:app:group-projects']) {
          act(() => { useUIStore.setState({ explorerTab }); });
          const { unmount } = await renderSidebar(<ChromeSidebar />);
          entries().forEach((button, i) => {
            const label = ['Canvas', 'Group Projects'][i];
            expect(button).toHaveAttribute('aria-label', label);
            expect(button.textContent).toBe(label);
            expect(button.style.width).toBe('');
          });
          unmount();
        }
      });

      it('opens no tooltip on focus while the labels are whole', async () => {
        await renderSidebar(<ChromeSidebar />);
        await act(async () => { fireEvent.keyDown(document, { key: 'Tab' }); });
        act(() => { screen.getByTestId('app-row-group-projects').focus(); });
        expect(screen.queryByRole('tooltip')).toBeNull();
      });

      it('marks the selected entry', async () => {
        act(() => { useUIStore.setState({ explorerTab: 'plugin:app:canvas-hub' }); });
        await renderSidebar(<ChromeSidebar />);
        expect(screen.getByTestId('app-row-canvas')).toHaveAttribute('aria-current', 'page');
        expect(screen.getByTestId('app-row-group-projects')).toHaveAttribute('data-active', 'false');
      });
    });

    it('opens the hub in the main pane from Group Projects, closing a group that was open', async () => {
      act(() => { useGroupProjectsNavStore.setState({ route: { groupId: 'gp_1' }, view: { kind: 'project', projectId: 'p1' } }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('app-row-group-projects')); });
      expect(useUIStore.getState().explorerTab).toBe('plugin:app:group-projects');
      expect(useGroupProjectsNavStore.getState().route).toBeNull();
      expect(useGroupProjectsNavStore.getState().view).toEqual({ kind: 'all' });
    });

    it('leaves a satellite for this machine, as every app view does', async () => {
      act(() => { useUIStore.setState({ activeHostId: 'sat-1' }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('app-row-group-projects')); });
      expect(useUIStore.getState().activeHostId).toBeNull();
    });

    describe('More app views keyboard', () => {
      beforeEach(() => {
        registerAppPlugin('goobers', 'Goobers');
        registerAppPlugin('extra', 'Extra');
        usePluginStore.setState({ appEnabled: ['goobers', 'extra'] });
      });

      it('opens on ArrowDown and focuses the first item, then moves with ArrowDown and ArrowUp', async () => {
        await renderSidebar(<ChromeSidebar />);
        const more = screen.getByLabelText('More app views');
        act(() => more.focus());
        await act(async () => { fireEvent.keyDown(more, { key: 'ArrowDown' }); });
        await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Goobers' })).toHaveFocus());
        await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' }); });
        expect(screen.getByRole('menuitem', { name: 'Extra' })).toHaveFocus();
        await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' }); });
        expect(screen.getByRole('menuitem', { name: 'Goobers' })).toHaveFocus();
        await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' }); });
        expect(screen.getByRole('menuitem', { name: 'Extra' })).toHaveFocus();
      });

      it('closes on Escape and returns focus to the button', async () => {
        await renderSidebar(<ChromeSidebar />);
        const more = screen.getByLabelText('More app views');
        await act(async () => { fireEvent.click(more); });
        act(() => screen.getByRole('menuitem', { name: 'Goobers' }).focus());
        await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
        expect(screen.queryByRole('menu')).toBeNull();
        expect(more).toHaveFocus();
      });
    });
  });

  describe('a profile saved with Review (#5495)', () => {
    it('shows no Review entry, no Needs you button and no More menu for it', async () => {
      act(() => { usePluginStore.setState({ appEnabled: ['review'] }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.queryByTestId('app-row-review')).toBeNull();
      expect(screen.queryByLabelText('More app views')).toBeNull();
      const needs = within(screen.getByTestId('needs-you'));
      expect(needs.queryByRole('button', { name: 'Review' })).toBeNull();
      expect(needs.getByTestId('needs-you-row-b1')).toBeTruthy();
    });

    it('selects no tree row while an app view is open', async () => {
      act(() => {
        useAgentStore.setState({ activeAgentId: 'a1' });
        useUIStore.setState({ explorerTab: 'plugin:app:canvas-hub' });
      });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('agent-item-a1').getAttribute('data-active')).toBe('false');
    });
  });

  // What Needs you > Review used to step through, for agents with no owner: each is listed here.
  it('lists every unowned agent the removed Review entry showed: waits, failed tools and errors (#5495)', async () => {
    const agent = (id: string, status: Agent['status']) => ({ id, projectId: 'p1', name: id, kind: 'durable', status, color: 'indigo' } as Agent);
    const detailed = (state: AgentDetailedStatus['state'], toolName?: string) => ({ state, toolName, message: state, timestamp: 1 } as AgentDetailedStatus);
    act(() => {
      useAgentStore.setState({
        agents: {
          perm: agent('perm', 'running'), input: agent('input', 'running'), toolfail: agent('toolfail', 'running'),
          asleepfail: agent('asleepfail', 'sleeping'), crashed: agent('crashed', 'error'), calm: agent('calm', 'running'),
        },
        agentDetailedStatus: {
          perm: detailed('needs_permission', 'Bash'), input: detailed('waiting_input'), toolfail: detailed('tool_error', 'Bash'),
          asleepfail: detailed('tool_error', 'Bash'), calm: detailed('idle'),
        },
      });
    });
    await renderSidebar(<ChromeSidebar />);
    const listed = within(screen.getByTestId('needs-you')).getAllByTestId(/^needs-you-row-/).map((row) => row.getAttribute('data-agent-id'));
    expect(listed.sort()).toEqual(['asleepfail', 'crashed', 'input', 'perm', 'toolfail']);
  });

  describe('filter and palette button', () => {
    afterEach(() => {
      cleanup(); useCommandPaletteStore.setState({ isOpen: false, query: '', mode: 'all' }); });

    it('narrows the tree in place, sleeping matches included, with the match marked', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.change(screen.getByTestId('chrome-filter'), { target: { value: 'a' } }); });
      const results = screen.getByTestId('filter-results');
      expect(within(results).getByTestId('agent-item-a1')).toBeTruthy();
      expect(within(results).getByTestId('agent-item-a2')).toBeTruthy();
      expect(within(results).queryByTestId('agent-item-b1')).toBeNull();
      expect(screen.queryByTestId('project-tree')?.closest('.hidden')).toBeTruthy();
      expect(within(results).getByTestId('agent-item-a3').querySelector('mark')?.textContent).toBe('a');
      expect(results.textContent).toContain('3 matches');
    });

    it('clears on Esc', async () => {
      await renderSidebar(<ChromeSidebar />);
      const field = screen.getByTestId('chrome-filter') as HTMLInputElement;
      await act(async () => { fireEvent.change(field, { target: { value: 'b1' } }); });
      await act(async () => { fireEvent.keyDown(field, { key: 'Escape' }); });
      expect(field.value).toBe('');
      expect(screen.queryByTestId('filter-results')).toBeNull();
    });

    it('opens the first match on Enter', async () => {
      await renderSidebar(<ChromeSidebar />);
      const field = screen.getByTestId('chrome-filter');
      await act(async () => { fireEvent.change(field, { target: { value: 'b1' } }); });
      await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
      expect(useAgentStore.getState().activeAgentId).toBe('b1');
    });

    it('hands the query to the palette when nothing matches', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.change(screen.getByTestId('chrome-filter'), { target: { value: 'deploy' } }); });
      expect(screen.getByTestId('filter-results').textContent).toContain('No matches');
      await act(async () => { fireEvent.click(screen.getByTestId('filter-search-everything')); });
      expect(useCommandPaletteStore.getState()).toMatchObject({ isOpen: true, query: 'deploy' });
    });

    it('shows the ⌘ glyph on macOS and a Ctrl K keycap elsewhere', async () => {
      const platform = window.clubhouse.platform;
      act(() => { useKeyboardShortcutsStore.setState({ shortcuts: { 'command-palette': { id: 'command-palette', label: 'Command Palette', category: 'General', defaultBinding: 'Meta+K', currentBinding: 'Meta+K' } } as never }); });
      try {
        (window.clubhouse as { platform: string }).platform = 'darwin';
        const { unmount } = await renderSidebar(<ChromeSidebar />);
        expect(screen.getByTestId('chrome-palette-button').textContent).toBe('');
        unmount();
        (window.clubhouse as { platform: string }).platform = 'win32';
        await renderSidebar(<ChromeSidebar />);
        expect(screen.getByTestId('chrome-palette-button').textContent).toBe('Ctrl K');
        await act(async () => { fireEvent.click(screen.getByTestId('chrome-palette-button')); });
        expect(useCommandPaletteStore.getState().isOpen).toBe(true);
        expect(screen.getByTestId('chrome-palette-button').getAttribute('aria-pressed')).toBe('true');
      } finally {
        (window.clubhouse as { platform: string }).platform = platform;
      }
    });
  });

  describe('drag to reorder', () => {
    const dataTransfer = { setData: () => {}, effectAllowed: '', dropEffect: '' };
    const drag = async (fromId: string, toId: string) => {
      const from = screen.getByTestId(`project-${fromId}`).parentElement!;
      const to = screen.getByTestId(`project-group-${toId}`);
      await act(async () => { fireEvent.dragStart(from, { dataTransfer }); });
      await act(async () => { fireEvent.dragOver(to, { dataTransfer }); });
      await act(async () => { fireEvent.drop(to, { dataTransfer }); });
    };

    it('reorders in display order, so a drop lands where it is shown', async () => {
      const reorder = vi.fn(async () => {});
      act(() => { useProjectStore.setState({ reorderProjects: reorder } as never); });
      act(() => { useChromeStore.setState({ pinnedProjectIds: ['p3'] }); });
      await renderSidebar(<ChromeSidebar />);
      // Shown: p3 (pinned) | p1, p2. Dropping p2 on p1 puts it first among the rest.
      await drag('p2', 'p1');
      expect(reorder).toHaveBeenCalledWith(['p3', 'p2', 'p1']);
    });

    it('drags an agent in the tree and persists the order through reorderAgents (#2115)', async () => {
      const reorderDurable = vi.fn(async () => {});
      (window.clubhouse.agent as unknown as { reorderDurable: typeof reorderDurable }).reorderDurable = reorderDurable;
      act(() => { useChromeStore.setState({ expandedFolds: ['p1:sleeping'] }); });
      await renderSidebar(<ChromeSidebar />);
      // Saved order a1, a2, a3; a2 and a3 sleep. Drop a3 on a2: it goes first among the sleeping.
      await act(async () => { fireEvent.dragStart(screen.getByTestId('agent-item-a3'), { dataTransfer }); });
      await act(async () => { fireEvent.dragOver(screen.getByTestId('agent-item-a2'), { dataTransfer }); });
      await act(async () => { fireEvent.drop(screen.getByTestId('agent-item-a2'), { dataTransfer }); });
      expect(reorderDurable).toHaveBeenCalledWith('/tmp/ch', ['a1', 'a3', 'a2']);
      await act(async () => {});
      expect(Object.keys(useAgentStore.getState().agents).filter((id) => id.startsWith('a'))).toEqual(['a1', 'a3', 'a2']);
    });

    it('ignores drops across the pinned and unpinned sections', async () => {
      const reorder = vi.fn(async () => {});
      act(() => { useProjectStore.setState({ reorderProjects: reorder } as never); });
      act(() => { useChromeStore.setState({ pinnedProjectIds: ['p3'] }); });
      await renderSidebar(<ChromeSidebar />);
      await drag('p1', 'p3');
      expect(reorder).not.toHaveBeenCalled();
    });
  });

  it('orders the tree and the filter results most recent first in Recent mode (#2116)', async () => {
    const now = Date.now();
    act(() => { useChromeStore.setState({
      projectSort: 'recent', agentSort: 'recent',
      projectActivity: { p1: now - 3_000, p2: now - 1_000, p3: now - 2_000 },
      agentActivity: { a1: 1, a3: 5 },
      expandedFolds: ['p1:sleeping'],
    }); });
    try {
      await renderSidebar(<ChromeSidebar />);
      const projectOrder = () => [...document.querySelectorAll<HTMLElement>('[data-testid^="project-group-"]')].map((el) => el.dataset.testid!.slice(14));
      // p1 and p2 have running agents, so they come first (#3542), each tier by activity.
      expect(projectOrder()).toEqual(['p2', 'p1', 'p3']);
      // Sleeping a2, a3: a3 woke last.
      const sleeping = [...document.querySelectorAll<HTMLElement>('[data-agent-id]')].map((el) => el.dataset.agentId).filter((id) => id === 'a2' || id === 'a3');
      expect(sleeping).toEqual(['a3', 'a2']);

      // The filter results use the same order.
      await act(async () => { fireEvent.change(screen.getByTestId('chrome-filter'), { target: { value: 'a' } }); });
      const results = screen.getByTestId('filter-results');
      const matched = [...results.querySelectorAll<HTMLElement>('[data-agent-id]')].map((el) => el.dataset.agentId);
      expect(matched.indexOf('a3')).toBeLessThan(matched.indexOf('a2'));
    } finally {
      act(() => { useChromeStore.setState({ projectSort: 'manual', agentSort: 'manual', projectActivity: {}, agentActivity: {} }); });
    }
  });

  it('forgets pins, collapsed state and folds for a removed project', async () => {
    act(() => { useChromeStore.setState({ pinnedProjectIds: ['p3'], collapsedProjectIds: ['p3'], expandedFolds: ['p3:sleeping'] }); });
    await renderSidebar(<ChromeSidebar />);
    act(() => { useProjectStore.setState({ projects: projects.slice(0, 2) as never }); });
    expect(useChromeStore.getState()).toMatchObject({ pinnedProjectIds: [], collapsedProjectIds: [], expandedFolds: [] });
  });

  describe('scope and sidebar modes', () => {
    // ChromeBody starts this in the app.
    let stopSync: () => void;
    beforeEach(() => { stopSync = syncProjectScopeWithActiveAgent(); });
    afterEach(() => { cleanup(); stopSync(); });

    function registerTab(id: string, label: string, layout?: 'full' | 'sidebar-content') {
      usePluginStore.getState().registerPlugin(
        { id, version: '0.1.0', apiVersion: 0.8, name: label, scope: 'project', contributes: { tab: { label, ...(layout ? { layout } : {}) } } } as unknown as PluginManifest,
        'builtin' as PluginSource,
        `/plugins/${id}`,
      );
    }

    it('selecting a project header makes the project root the scope; selecting an agent clears it', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('project-p1')); });
      expect(useChromeStore.getState().projectScopeId).toBe('p1');
      expect(screen.getByTestId('project-p1').getAttribute('aria-current')).toBe('true');
      expect(screen.getByTestId('agent-item-a1').getAttribute('aria-current')).toBeNull();
      await act(async () => { fireEvent.click(screen.getByTestId('agent-item-a1')); });
      expect(useChromeStore.getState().projectScopeId).toBeNull();
    });

    it.each(['p2', 'p3'])('leaves an intentional project Canvas when header %s is clicked', async (target) => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => {
        useProjectStore.getState().setActiveProject('p2');
        useUIStore.getState().setExplorerTab('plugin:canvas', 'p2', { canvasNavigation: true });
      });
      expect(useUIStore.getState()).toMatchObject({ explorerTab: 'plugin:canvas', canvasNavigationProjectId: 'p2' });
      await act(async () => { fireEvent.click(screen.getByTestId(`project-${target}`)); });
      expect(useProjectStore.getState().activeProjectId).toBe(target);
      expect(useUIStore.getState()).toMatchObject({ explorerTab: 'agents', canvasNavigation: false, canvasNavigationProjectId: null });
      expect(useChromeStore.getState().projectScopeId).toBe(target);
    });

    it('keeps the project scope through the project-switch restore of a remembered agent', async () => {
      act(() => { useAgentStore.setState({ projectActiveAgent: { p2: 'b1' } }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('project-p2')); });
      // App.tsx runs restoreProjectAgent after the project changes.
      act(() => useAgentStore.getState().restoreProjectAgent('p2'));
      expect(useAgentStore.getState().activeAgentId).toBeNull();
      expect(useChromeStore.getState().projectScopeId).toBe('p2');
    });

    it('ends the project scope when anything else makes an agent active', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('project-p1')); });
      expect(useChromeStore.getState().projectScopeId).toBe('p1');
      // A notification click, the palette, switch-agent-N or a spawn.
      act(() => useAgentStore.getState().setActiveAgent('a1', 'p1'));
      expect(useChromeStore.getState().projectScopeId).toBeNull();
      expect(screen.getByTestId('project-p1').getAttribute('aria-current')).toBeNull();
    });

    it('opens the agent from a tab that does not follow the scope', async () => {
      registerTab('canvas', 'Canvas', 'full');
      act(() => { useUIStore.setState({ explorerTab: 'plugin:canvas' }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('agent-item-a1')); });
      expect(useUIStore.getState().explorerTab).toBe('agents');
    });

    it('returns to Agents on Esc from Settings when the return tab was retired', async () => {
      act(() => { useUIStore.setState({ explorerTab: 'settings', previousExplorerTab: 'plugin:git', settingsContext: 'app', settingsSubPage: 'about' }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.keyDown(screen.getByTestId('settings-nav-app-about'), { key: 'Escape' }); });
      expect(useUIStore.getState().explorerTab).toBe('agents');
    });

    it('returns to agent chat when selecting an agent from a retired Terminal route', async () => {
      act(() => { useUIStore.setState({ explorerTab: 'plugin:terminal' }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('sleeping-fold-p1')); });
      await act(async () => { fireEvent.click(screen.getByTestId('agent-item-a2')); });
      expect(useUIStore.getState().explorerTab).toBe('agents');
      expect(useAgentStore.getState().activeAgentId).toBe('a2');
    });

    it('keeps the tree and Needs you when a retired project tab is encountered', async () => {
      registerTab('files', 'Files');
      act(() => { useUIStore.setState({ explorerTab: 'plugin:files' }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('project-tree')).toBeTruthy();
      expect(screen.getByTestId('needs-you')).toBeTruthy();
    });

    it('keeps the tree for full-layout tabs', async () => {
      registerTab('canvas', 'Canvas', 'full');
      act(() => { useUIStore.setState({ explorerTab: 'plugin:canvas' }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('project-tree')).toBeTruthy();
      expect(screen.getByTestId('needs-you')).toBeTruthy();
    });

    it('swaps the tree for the agent settings pages, named in the breadcrumb', async () => {
      act(() => { useAgentStore.setState({ agentSettingsOpenFor: 'a1', activeAgentId: 'a1' }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('agent-settings-nav')).toBeTruthy();
      expect(screen.getByTestId('list-breadcrumb').textContent).toContain('a1');
      expect(screen.queryByTestId('agent-item-a2')).toBeNull();
      await act(async () => { fireEvent.click(screen.getByText('Agents')); });
      expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
      expect(screen.queryByTestId('agent-settings-nav')).toBeNull();
    });

    it('closes agent settings on Esc', async () => {
      act(() => { useAgentStore.setState({ agentSettingsOpenFor: 'a1', activeAgentId: 'a1' }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.keyDown(screen.getByTestId('agent-settings-nav-general'), { key: 'Escape' }); });
      expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
    });

    it('asks before opening another agent while settings edits are unsaved', async () => {
      act(() => { useAgentStore.setState({ agentSettingsOpenFor: 'a1', activeAgentId: 'a1' }); });
      useAgentSettingsPages.getState().setDirtyPages(['instructions']);
      await renderSidebar(<ChromeSidebar />);
      // The tree is hidden in agent settings; the Needs you strip opens b1.
      await act(async () => { fireEvent.click(within(screen.getByTestId('needs-you-strip')).getAllByRole('button')[0]); });
      const pending = useAgentSettingsPages.getState().pendingLeave;
      expect(pending).not.toBeNull();
      expect(useAgentStore.getState().activeAgentId).toBe('a1');
      expect(useAgentStore.getState().agentSettingsOpenFor).toBe('a1');

      // What the view's confirm does.
      act(() => {
        useAgentSettingsPages.getState().setPendingLeave(null);
        useAgentStore.getState().closeAgentSettings();
        pending!();
      });
      expect(useAgentStore.getState().activeAgentId).toBe('b1');
      useAgentSettingsPages.getState().reset();
    });

    it('opens another agent at once when nothing is unsaved', async () => {
      act(() => { useAgentStore.setState({ agentSettingsOpenFor: 'a1', activeAgentId: 'a1' }); });
      useAgentSettingsPages.getState().reset();
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(within(screen.getByTestId('needs-you-strip')).getAllByRole('button')[0]); });
      expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
      expect(useAgentStore.getState().activeAgentId).toBe('b1');
      expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
    });

    it('keeps the tree when settings are open for an agent outside the active project', async () => {
      act(() => { useAgentStore.setState({ agentSettingsOpenFor: 'b1', activeAgentId: 'b1' }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.queryByTestId('agent-settings-nav')).toBeNull();
    });

    it('shows the settings navigator in Settings', async () => {
      act(() => { useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'about' }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('settings-nav')).toBeTruthy();
      expect(screen.getByTestId('list-breadcrumb').textContent).toContain('Settings');
    });
  });

  describe('hosts', () => {
    const rp = namespacedProjectId('s1', 'site');
    const ra = namespacedAgentId('s1', 'bold-owl');
    beforeEach(() => {
      useAnnexClientStore.setState({
        satellites: [{ id: 's1', alias: 'Studio', state: 'connected', fingerprint: 'fp1', icon: '', color: 'blue', host: 'h', mainPort: 1, pairingPort: 2, snapshot: null, lastError: null }],
      });
      useRemoteProjectStore.setState({
        satelliteProjects: { s1: [{ id: rp, name: 'Site', path: '/srv/site', remote: true, satelliteId: 's1', satelliteName: 'Studio' }] as never },
        remoteAgents: { [ra]: agent(ra, rp) },
        remoteAgentDetailedStatus: { [ra]: { state: 'needs_permission', message: 'Wants to deploy', timestamp: 2 } },
      });
    });

    it.each([true, false])('offers remote Open terminal only with an Annex-enabled matched plugin: %s', async (enabled) => {
      vi.useFakeTimers();
      try {
        act(() => { useRemoteProjectStore.setState({ pluginMatchState: { s1: [{ id: 'terminal', name: 'Terminal', status: 'matched', annexEnabled: enabled }] } }); });
        await renderSidebar(<ChromeSidebar />);
        await act(async () => { fireEvent.mouseEnter(screen.getByTestId(`agent-item-${ra}`)); });
        act(() => { vi.advanceTimersByTime(600); });
        if (enabled) {
          await act(async () => { fireEvent.click(screen.getByText('Open terminal')); });
          expect(useUIStore.getState().activeHostId).toBe('s1');
          expect(useUIStore.getState().explorerTab).toBe('agents');
          expect(useAgentPanelStore.getState().panels[panelScopeKey({ hostId: 'remote:fp1', projectId: 'site', agentId: 'bold-owl' })]).toMatchObject({ open: true, surface: 'terminal' });
          expect(useAgentStore.getState().activeAgentId).toBe(ra);
          expect(useProjectStore.getState().activeProjectId).toBe(rp);
        } else expect(screen.queryByText('Open terminal')).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    it.each([false, true])('routes remote reorder to the selected host and reports failure=%s', async (fails) => {
      const second = namespacedAgentId('s1', 'second');
      act(() => { useRemoteProjectStore.setState({ remoteAgents: { [ra]: agent(ra, rp), [second]: agent(second, rp) } }); });
      act(() => { useToastStore.setState({ toasts: [] }); });
      window.clubhouse.annexClient.agentReorder = fails
        ? vi.fn().mockRejectedValue(new Error('Disconnected'))
        : vi.fn().mockResolvedValue(undefined);
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.contextMenu(screen.getByTestId(`agent-item-${ra}`)); });
      await act(async () => { fireEvent.click(screen.getByTestId('ctx-move-down')); });
      await waitFor(() => expect(window.clubhouse.annexClient.agentReorder).toHaveBeenCalledWith('s1', 'site', ['second', 'bold-owl']));
      if (fails) await waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toContain('Disconnected'));
      else expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it('keeps the selected remote agent through the App project-switch restore', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId(`agent-item-${ra}`)); });
      expect(useProjectStore.getState().activeProjectId).toBe(rp);
      expect(useAgentStore.getState().activeAgentId).toBe(ra);
      // App.tsx runs this effect after the row switches the active project.
      act(() => useAgentStore.getState().restoreProjectAgent(rp));
      expect(useAgentStore.getState().activeAgentId).toBe(ra);
      expect(screen.getByTestId(`agent-item-${ra}`)).toHaveAttribute('aria-current', 'true');
    });

    it('lists every machine\'s projects and agents together, a remote agent with its machine and this machine\'s with none (#3065)', async () => {
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('project-p1')).toBeTruthy();
      expect(screen.getByTestId(`project-${rp}`)).toBeTruthy();
      expect(within(screen.getByTestId(`agent-item-${ra}`)).getByTestId('agent-row-machine').textContent).toBe('Studio');
      expect(within(screen.getByTestId('agent-item-a1')).queryByTestId('agent-row-machine')).toBeNull();
      expect(screen.queryByTestId('host-switcher')).toBeNull();
    });

    it.each([
      ['Mason-Studio', 'Mason-Studio'], // 12, under the cut
      ['Studio-Mac-Pro1', 'Studio-Mac-Pro1'], // 15 > 14
      ['', 'Unknown computer'],
    ])('names a remote agent\'s row with the computer\'s full alias %j (#3607)', async (alias, full) => {
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, alias })) })); });
      await renderSidebar(<ChromeSidebar />);
      const row = screen.getByTestId(`agent-item-${ra}`);
      expect(row.firstElementChild).toHaveAccessibleName(`${agent(ra, rp).name} on ${full}`);
    });

    it('keeps a long alias whole in the row\'s name while the visible label is short (#3607)', async () => {
      const alias = 'Studio-Mac-Pro-Upstairs-2';
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, alias })) })); });
      await renderSidebar(<ChromeSidebar />);
      const row = screen.getByTestId(`agent-item-${ra}`);
      expect(within(row).getByTestId('agent-row-machine').textContent).toBe('Studio-Mac-Pr…');
      expect(row.firstElementChild).toHaveAccessibleName(`${agent(ra, rp).name} on ${alias}`);
    });

    const sat = (id: string, alias: string, fingerprint: string, state: 'connected' | 'disconnected' = 'connected') =>
      ({ id, alias, state, fingerprint, icon: '', color: 'blue', host: 'h', mainPort: 1, pairingPort: 2, snapshot: null, lastError: null }) as never;
    const addSecondComputer = (alias: string, fingerprint: string) => {
      const rp2 = namespacedProjectId('s2', 'site');
      const ra2 = namespacedAgentId('s2', 'bold-owl');
      useAnnexClientStore.setState((st) => ({ satellites: [...st.satellites, sat('s2', alias, fingerprint)] }));
      useRemoteProjectStore.setState((st) => ({
        satelliteProjects: { ...st.satelliteProjects, s2: [{ id: rp2, name: 'Site', path: '/srv/site', remote: true, satelliteId: 's2', satelliteName: alias }] as never },
        remoteAgents: { ...st.remoteAgents, [ra2]: agent(ra2, rp2) },
      }));
      return { rp2, ra2 };
    };
    const nameOf = (id: string) => screen.getByTestId(`agent-item-${id}`).firstElementChild as HTMLElement;

    it('adds a fingerprint tail to the names of computers that share an alias, and only to those (#3607)', async () => {
      const { ra2 } = addSecondComputer('studio', 'AA:BB:CC:DD:EE:01:02:03');
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => (x.id === 's1' ? { ...x, fingerprint: '11:22:33:44:55:AA:BB:CC' } : x)) })); });
      await renderSidebar(<ChromeSidebar />);
      expect(nameOf(ra)).toHaveAccessibleName(`${agent(ra, rp).name} on Studio (ID BBCC)`);
      expect(nameOf(ra2)).toHaveAccessibleName(`${agent(ra2, rp).name} on studio (ID 0203)`);
      // Without hovering, the rows already differ: the label ends in the same ID.
      const row = (id: string) => within(screen.getByTestId(`agent-item-${id}`));
      expect(row(ra).getByTestId('agent-row-machine').textContent).toBe('Studio');
      expect(row(ra).getByTestId('agent-row-machine-id').textContent).toBe('BBCC');
      expect(row(ra2).getByTestId('agent-row-machine').textContent).toBe('studio');
      expect(row(ra2).getByTestId('agent-row-machine-id').textContent).toBe('0203');
      // The ID is not in the part that is cut to the width, and is not cut itself.
      expect(row(ra).getByTestId('agent-row-machine')).toHaveClass('truncate');
      expect(row(ra).getByTestId('agent-row-machine-id')).toHaveClass('flex-shrink-0');
      expect(row(ra).getByTestId('agent-row-machine-id')).not.toHaveClass('truncate');
      expect(row(ra).getByTestId('agent-row-machine-id').closest('.truncate')).toBeNull();
      // Computers with no collision have no ID.
      expect(within(screen.getByTestId('agent-item-a1')).queryByTestId('agent-row-machine-id')).toBeNull();
    });

    it('leaves differing aliases, including same-prefix ones, without a suffix (#3607)', async () => {
      const { ra2 } = addSecondComputer('Studio-Two-Upstairs', 'AA:BB:CC:DD:EE:01:02:03');
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => (x.id === 's1' ? { ...x, alias: 'Studio-Two-Downstairs' } : x)) })); });
      await renderSidebar(<ChromeSidebar />);
      expect(nameOf(ra)).toHaveAccessibleName(`${agent(ra, rp).name} on Studio-Two-Downstairs`);
      expect(nameOf(ra2)).toHaveAccessibleName(`${agent(ra2, rp).name} on Studio-Two-Upstairs`);
      // The short labels do collide: that is what the full name is for.
      expect(within(screen.getByTestId(`agent-item-${ra}`)).getByTestId('agent-row-machine').textContent).toBe('Studio-Two-Do…');
      expect(within(screen.getByTestId(`agent-item-${ra2}`)).getByTestId('agent-row-machine').textContent).toBe('Studio-Two-Up…');
    });

    it('tells same-named agents on this computer and another apart, merged or split (#3607)', async () => {
      act(() => { useAgentStore.setState((st) => ({ agents: { ...st.agents, a1: { ...st.agents.a1, name: 'bold-owl' } } })); });
      act(() => { useRemoteProjectStore.setState((st) => ({ remoteAgents: { ...st.remoteAgents, [ra]: { ...st.remoteAgents[ra], name: 'bold-owl' } } })); });
      await renderSidebar(<ChromeSidebar />);
      expect(nameOf('a1')).toHaveAccessibleName('bold-owl');
      expect(nameOf(ra)).toHaveAccessibleName('bold-owl on Studio');
      await act(async () => { fireEvent.contextMenu(screen.getByTestId('project-p3')); });
      await act(async () => { fireEvent.click(screen.getByText('Merge with…')); });
      await act(async () => { fireEvent.click(within(screen.getByTestId('project-merge-menu')).getByText('Site on Studio')); });
      expect(nameOf(ra)).toHaveAccessibleName('bold-owl on Studio');
    });

    const headerOf = (projectId: string) => screen.getByTestId(`project-group-${projectId}`).querySelector('[role="treeitem"]') as HTMLElement;

    it('tells a same-named project on another computer from this computer\'s by its header, and leaves this one\'s alone (#3607)', async () => {
      await renderSidebar(<ChromeSidebar />);
      // This computer's Site (p3) and Studio's Site share a name.
      expect(headerOf('p3')).toHaveAccessibleName('Site');
      expect(within(screen.getByTestId('project-p3')).queryByTestId('project-machine')).toBeNull();
      expect(headerOf(rp)).toHaveAccessibleName('Site on Studio');
      expect(within(screen.getByTestId(`project-${rp}`)).getByTestId('project-machine').textContent).toBe('Studio');
      expect(within(headerOf(rp)).getByLabelText('Pin Site on Studio')).toBeTruthy();
      expect(within(headerOf(rp)).getByLabelText('Menu for Site on Studio')).toBeTruthy();
    });

    it('names a remote project\'s header with a long alias whole, offline included (#3607)', async () => {
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, alias: 'Studio-Mac-Pro-Upstairs-2', state: 'disconnected' as const })) })); });
      await renderSidebar(<ChromeSidebar />);
      expect(headerOf(rp)).toHaveAccessibleName('Site on Studio-Mac-Pro-Upstairs-2, offline');
      expect(within(screen.getByTestId(`project-${rp}`)).getByTestId('project-machine').textContent).toBe('Studio-Mac-Pr…');
    });

    it('adds the ID to the headers of same-named projects on computers that share an alias, and only then (#3607)', async () => {
      const { rp2 } = addSecondComputer('studio', 'AA:BB:CC:DD:EE:01:02:03');
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => (x.id === 's1' ? { ...x, fingerprint: '11:22:33:44:55:AA:BB:CC' } : x)) })); });
      await renderSidebar(<ChromeSidebar />);
      expect(headerOf(rp)).toHaveAccessibleName('Site on Studio (ID BBCC)');
      expect(headerOf(rp2)).toHaveAccessibleName('Site on studio (ID 0203)');
      const tag = within(screen.getByTestId(`project-${rp}`));
      expect(tag.getByTestId('project-machine-label').textContent).toBe('Studio');
      expect(tag.getByTestId('project-machine-label-id').textContent).toBe('BBCC');
      expect(tag.getByTestId('project-machine-label-id')).toHaveClass('flex-shrink-0');
      expect(tag.getByTestId('project-machine-label-id').closest('.truncate')).toBeNull();
    });

    it('shows the full computer name, with offline, in a remote project header\'s tooltip (#3607)', async () => {
      vi.useFakeTimers();
      try {
        act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, alias: 'Studio-Mac-Pro-Upstairs-2', state: 'disconnected' as const })) })); });
        await renderSidebar(<ChromeSidebar />);
        await act(async () => { fireEvent.mouseEnter(screen.getByTestId(`project-${rp}`).querySelector('[data-testid="project-machine"]')!); });
        act(() => { vi.advanceTimersByTime(TOOLTIP_DELAY_MS); });
        expect(screen.getByRole('tooltip').textContent).toBe('Studio-Mac-Pro-Upstairs-2 (offline)');
      } finally { vi.useRealTimers(); }
    });

    it('keeps a long colliding alias within the label, ending in its ID, and lengthens the ID only when the short one matches (#3607)', async () => {
      const { ra2 } = addSecondComputer('Studio-Mac-Pro-Upstairs', 'AA:BB:CC:DD:EE:01:02:03');
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => (x.id === 's1' ? { ...x, alias: 'Studio-Mac-Pro-Upstairs', fingerprint: '11:22:33:44:55:66:02:03' } : x)) })); });
      await renderSidebar(<ChromeSidebar />);
      // Both end in 0203, so the ID grows to 6 for this pair.
      const label = (id: string) => {
        const row = within(screen.getByTestId(`agent-item-${id}`));
        return `${row.getByTestId('agent-row-machine').textContent} ${row.getByTestId('agent-row-machine-id').textContent}`;
      };
      expect(label(ra)).toBe('Studio… 660203');
      expect(label(ra2)).toBe('Studio… 010203');
      expect(label(ra).length).toBeLessThanOrEqual(15);
      expect(nameOf(ra)).toHaveAccessibleName(`${agent(ra, rp).name} on Studio-Mac-Pro-Upstairs (ID 660203)`);
    });

    it('names every computer of a remote-only linked group in its header, each with its own offline state (#3607)', async () => {
      const { rp2 } = addSecondComputer('Zed', 'AA:BB:CC:DD:EE:01:02:03');
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => (x.id === 's2' ? { ...x, state: 'disconnected' as const } : x)) })); });
      act(() => { useNetworkSidebarStore.setState({ links: [[rp, rp2]] }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.queryByTestId(`project-${rp2}`)).toBeNull();
      expect(headerOf(rp)).toHaveAccessibleName('Site on Studio and Zed (offline)');
      expect(within(screen.getByTestId(`project-${rp}`)).getByTestId('project-machine').textContent).toBe('Studio+1');
      expect(within(headerOf(rp)).getByLabelText('Pin Site on Studio and Zed (offline)')).toBeTruthy();
    });

    it('lists three computers with commas and "and", and one computer once (#3607)', async () => {
      const { rp2 } = addSecondComputer('Zed', 'AA:BB:CC:DD:EE:01:02:03');
      const rp3 = namespacedProjectId('s3', 'site');
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: [...st.satellites, sat('s3', 'Zulu', 'AA:BB:CC:DD:EE:04:05:06')] })); });
      act(() => { useRemoteProjectStore.setState((st) => ({ satelliteProjects: { ...st.satelliteProjects, s3: [{ id: rp3, name: 'Site', path: '/srv/site', remote: true, satelliteId: 's3', satelliteName: 'Zulu' }] as never } })); });
      act(() => { useNetworkSidebarStore.setState({ links: [[rp, rp2, rp3]] }); });
      await renderSidebar(<ChromeSidebar />);
      expect(headerOf(rp)).toHaveAccessibleName('Site on Studio, Zed and Zulu');
    });

    it('keeps a linked group headed by this computer\'s project plain, whatever it is linked to (#3607)', async () => {
      const { rp2 } = addSecondComputer('Desk', 'AA:BB:CC:DD:EE:01:02:03');
      act(() => { useNetworkSidebarStore.setState({ links: [['p3', rp, rp2]] }); });
      await renderSidebar(<ChromeSidebar />);
      expect(headerOf('p3')).toHaveAccessibleName('Site');
      expect(within(screen.getByTestId('project-p3')).queryByTestId('project-machine')).toBeNull();
    });

    it('reads Unknown on the row and Unknown computer in the names for a computer with no alias (#3607)', async () => {
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, alias: '  ' })) })); });
      await renderSidebar(<ChromeSidebar />);
      expect(within(screen.getByTestId(`agent-item-${ra}`)).getByTestId('agent-row-machine').textContent).toBe('Unknown');
      expect(nameOf(ra)).toHaveAccessibleName(`${agent(ra, rp).name} on Unknown computer`);
      expect(headerOf(rp)).toHaveAccessibleName('Site on Unknown computer');
    });

    it('names the More actions button of a remote row with its computer, and a local one plainly (#3607)', async () => {
      await renderSidebar(<ChromeSidebar />);
      expect(within(screen.getByTestId(`agent-item-${ra}`)).getByTestId('action-overflow')).toHaveAccessibleName(`More actions for ${agent(ra, rp).name} on Studio`);
      expect(within(screen.getByTestId('agent-item-a1')).getByTestId('action-overflow')).toHaveAccessibleName('More actions for a1');
    });

    it('keeps this computer\'s header plain when its project is merged with another computer\'s (#3607)', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.contextMenu(screen.getByTestId('project-p3')); });
      await act(async () => { fireEvent.click(screen.getByText('Merge with…')); });
      await act(async () => { fireEvent.click(within(screen.getByTestId('project-merge-menu')).getByText('Site on Studio')); });
      expect(headerOf('p3')).toHaveAccessibleName('Site');
    });

    it('gives a filtered remote project header the same name and label, and a local one neither (#3607)', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.change(screen.getByTestId('chrome-filter'), { target: { value: 'Site' } }); });
      const results = screen.getByTestId('filter-results');
      const remote = within(results).getByTestId(`filter-project-${rp}`);
      expect(remote).toHaveAccessibleName('Site on Studio');
      expect(within(remote).getByTestId('project-machine').textContent).toBe('Studio');
      const local = within(results).getByTestId('filter-project-p3');
      expect(local).toHaveAccessibleName('Site');
      expect(within(local).queryByTestId('project-machine')).toBeNull();
    });

    it('gives a filtered remote row the same label, name and offline state as the tree (#3607)', async () => {
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, alias: 'Studio-Mac-Pro-Upstairs-2', state: 'disconnected' as const })) })); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.change(screen.getByTestId('chrome-filter'), { target: { value: 'bold' } }); });
      const results = screen.getByTestId('filter-results');
      const row = within(results).getByTestId(`agent-item-${ra}`);
      expect(within(row).getByTestId('agent-row-machine').textContent).toBe('Studio-Mac-Pr…');
      expect(within(row).getByTestId('agent-row-offline').textContent).toBe('offline');
      expect(row.firstElementChild).toHaveAccessibleName(`${agent(ra, rp).name} on Studio-Mac-Pro-Upstairs-2, offline`);
    });

    it('leaves a filtered local row without a machine (#3607)', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.change(screen.getByTestId('chrome-filter'), { target: { value: 'a1' } }); });
      const row = within(screen.getByTestId('filter-results')).getByTestId('agent-item-a1');
      expect(within(row).queryByTestId('agent-row-machine')).toBeNull();
      expect(row.firstElementChild).toHaveAccessibleName('a1');
    });

    it('shows the same terminal input row locally and remotely and opens the terminal agent', async () => {
      const status = { state: 'waiting_input' as const, message: 'Sign in required in terminal', timestamp: 10,
        terminalPrompt: { state: 'waiting_input' as const, kind: 'login' as const, label: 'Sign in required in terminal' } };
      act(() => { useAgentStore.setState((s) => ({ agentDetailedStatus: { ...s.agentDetailedStatus, b1: status } })); });
      act(() => { useRemoteProjectStore.setState({ remoteAgentDetailedStatus: { [ra]: status } }); });
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('needs-you-row-b1')).toHaveTextContent('Waiting for input in terminal');
      const remote = screen.getByTestId(`needs-you-row-${ra}`);
      expect(remote).toHaveTextContent('Waiting for input on Studio');
      expect(remote).toHaveTextContent('Sign in required in terminal');
      await act(async () => { fireEvent.click(remote); });
      expect(useUIStore.getState().activeHostId).toBe('s1');
      expect(useAgentStore.getState().activeAgentId).toBe(ra);
    });

    it('lists blocked agents from every host, tagged with the host', async () => {
      await renderSidebar(<ChromeSidebar />);
      const section = screen.getByTestId('needs-you');
      expect(within(section).getByTestId('needs-you-row-b1')).toBeTruthy();
      expect(within(section).getByTestId(`needs-you-row-${ra}`).textContent).toContain('Site on Studio');
    });

    it('a remote Needs you row switches host and opens the agent', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId(`needs-you-row-${ra}`)); });
      expect(useUIStore.getState().activeHostId).toBe('s1');
      expect(useProjectStore.getState().activeProjectId).toBe(rp);
      expect(useAgentStore.getState().activeAgentId).toBe(ra);
      expect(useUIStore.getState().explorerTab).toBe('agents');
    });

    it('opens New and project Settings on the selected project computer', async () => {
      const manage = vi.spyOn(window.clubhouse.annexClient, 'projectManagement').mockResolvedValue({ status: 'completed', computer: 'Studio', project: { id: 'site', name: 'Site', path: '/srv/site' } });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(within(screen.getByTestId(`project-group-${rp}`)).getByLabelText('New agent in Site')); });
      expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: rp });
      expect(useUIStore.getState().activeHostId).toBe('s1');
      await act(async () => { fireEvent.click(within(screen.getByTestId('project-group-p3')).getByLabelText('New agent in Site')); });
      expect(useChromeStore.getState().newAgent).toMatchObject({ kind: 'durable', projectId: 'p3' });
      expect(useUIStore.getState().activeHostId).toBeNull();
      expect((screen.getByTestId('chrome-new') as HTMLButtonElement).disabled).toBe(false);
      await act(async () => { fireEvent.contextMenu(screen.getByTestId(`project-${rp}`)); });
      await act(async () => { fireEvent.click(screen.getByTestId('project-menu-settings')); });
      await waitFor(() => expect(manage).toHaveBeenCalledWith('s1', 'settings', { projectId: 'site' }));
      expect(screen.getByRole('dialog', { name: 'Project settings on Studio' })).toBeTruthy();
    });

    it('narrows to one computer with Show, and back to all', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('show-menu')); });
      await act(async () => { fireEvent.click(screen.getByTestId('show-s1')); });
      expect(screen.queryByTestId('project-p1')).toBeNull();
      expect(screen.getByTestId(`project-${rp}`)).toBeTruthy();
      expect(screen.getByTestId('show-menu').textContent).toContain('Studio');
      await act(async () => { fireEvent.click(screen.getByTestId('show-menu')); });
      await act(async () => { fireEvent.click(screen.getByTestId('show-local')); });
      expect(screen.getByTestId('project-p1')).toBeTruthy();
      expect(screen.queryByTestId(`project-${rp}`)).toBeNull();
      await act(async () => { fireEvent.click(screen.getByTestId('show-menu')); });
      await act(async () => { fireEvent.click(screen.getByTestId('show-all')); });
      expect(screen.getByTestId('project-p1')).toBeTruthy();
      expect(screen.getByTestId(`project-${rp}`)).toBeTruthy();
    });

    it('merges a project with another machine\'s into one group, and splits it again; only the sidebar changes', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.contextMenu(screen.getByTestId('project-p3')); });
      await act(async () => { fireEvent.click(screen.getByText('Merge with…')); });
      await act(async () => { fireEvent.click(within(screen.getByTestId('project-merge-menu')).getByText('Site on Studio')); });
      // One group, under this machine's project, with both machines' agents.
      expect(screen.queryByTestId(`project-${rp}`)).toBeNull();
      expect(within(screen.getByTestId('project-group-p3')).getByTestId(`agent-item-${ra}`)).toBeTruthy();
      expect(useNetworkSidebarStore.getState().links).toEqual([['p3', rp]]);
      expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
      await act(async () => { fireEvent.contextMenu(screen.getByTestId('project-p3')); });
      await act(async () => { fireEvent.click(screen.getByText('Split per computer')); });
      expect(screen.getByTestId(`project-${rp}`)).toBeTruthy();
      expect(useNetworkSidebarStore.getState().links).toEqual([]);
    });

    it('hides unpaired satellite links locally and restores them on re-pair without unlinking the shared set', async () => {
      const satellites = useAnnexClientStore.getState().satellites;
      const shared = [['p3', rp]];
      act(() => { useNetworkSidebarStore.setState({ links: shared }); });
      await renderSidebar(<ChromeSidebar />);
      expect(within(screen.getByTestId('project-group-p3')).getByTestId(`agent-item-${ra}`)).toBeTruthy();
      act(() => useAnnexClientStore.setState({ satellites: [] }));
      expect(screen.queryByTestId(`agent-item-${ra}`)).toBeNull();
      expect(useNetworkSidebarStore.getState().links).toEqual(shared);
      await act(async () => useAnnexClientStore.setState({ satellites }));
      expect(within(screen.getByTestId('project-group-p3')).getByTestId(`agent-item-${ra}`)).toBeTruthy();
      expect(useNetworkSidebarStore.getState().links).toEqual(shared);
    });

    it('keeps an offline machine\'s agents listed, dimmed, saying offline instead of a time', async () => {
      act(() => { useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, state: 'disconnected' as const })) })); });
      await renderSidebar(<ChromeSidebar />);
      const row = screen.getByTestId(`agent-item-${ra}`);
      expect(row.getAttribute('data-offline')).toBe('true');
      expect(within(row).getByTestId('agent-row-offline').textContent).toBe('offline');
      expect(screen.getByTestId('agent-item-a1').getAttribute('data-offline')).toBeNull();
    });

    it('selecting another machine\'s project shows that machine, and this machine\'s brings it back', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId(`project-${rp}`)); });
      expect(useUIStore.getState().activeHostId).toBe('s1');
      await act(async () => { fireEvent.click(screen.getByTestId('project-p2')); });
      expect(useUIStore.getState().activeHostId).toBeNull();
      expect(useProjectStore.getState().activeProjectId).toBe('p2');
    });

    it('forgets an unpaired satellite’s pins, but keeps them while it is only offline', async () => {
      act(() => { useChromeStore.setState({ pinnedProjectIds: ['p1', rp] }); });
      const { rerender } = await renderSidebar(<ChromeSidebar />);
      act(() => useAnnexClientStore.setState((st) => ({ satellites: st.satellites.map((x) => ({ ...x, state: 'disconnected' as const })) })));
      await act(async () => { rerender(<ChromeSidebar />); });
      expect(useChromeStore.getState().pinnedProjectIds).toEqual(['p1', rp]);
      act(() => useAnnexClientStore.setState({ satellites: [] }));
      await act(async () => { rerender(<ChromeSidebar />); });
      expect(useChromeStore.getState().pinnedProjectIds).toEqual(['p1']);
    });

    it('the + on this computer\'s project, with another computer\'s agent selected, comes back and selects that project first', async () => {
      act(() => { useUIStore.setState({ activeHostId: 's1' }); });
      act(() => { useProjectStore.setState({ activeProjectId: rp }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(within(screen.getByTestId('project-group-p2')).getByLabelText('New agent in Goobers')); });
      expect(useUIStore.getState().activeHostId).toBeNull();
      expect(useProjectStore.getState().activeProjectId).toBe('p2');
      expect(useChromeStore.getState().newAgent).toMatchObject({ projectId: 'p2' });
      act(() => useChromeStore.getState().closeNewAgent());
    });

    it('an app view is this computer\'s: opening one comes back from another computer', async () => {
      registerAppPlugin('canvas', 'Canvas');
      act(() => { usePluginStore.setState({ appEnabled: ['canvas'] }); });
      act(() => { useUIStore.setState({ activeHostId: 's1' }); });
      act(() => { useProjectStore.setState({ activeProjectId: rp }); });
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('app-row-canvas')); });
      expect(useUIStore.getState().activeHostId).toBeNull();
    });

    it('keeps a saved Show choice through startup, before the paired list arrives', async () => {
      useNetworkSidebarStore.getState().setShow('s1');
      act(() => { useAnnexClientStore.setState({ satellites: [] }); });
      const { rerender } = await renderSidebar(<ChromeSidebar />);
      // Nothing paired yet: everything shows, and the choice is kept.
      expect(screen.getByTestId('project-p1')).toBeTruthy();
      expect(useNetworkSidebarStore.getState().show).toBe('s1');
      act(() => useAnnexClientStore.setState({ satellites: [{ id: 's1', alias: 'Studio', state: 'connected', fingerprint: 'fp1', icon: '', color: 'blue', host: 'h', mainPort: 1, pairingPort: 2, snapshot: null, lastError: null }] }));
      await act(async () => { rerender(<ChromeSidebar />); });
      expect(screen.queryByTestId('project-p1')).toBeNull();
      expect(screen.getByTestId(`project-${rp}`)).toBeTruthy();
    });

    it('opens Annex Network settings from Show', async () => {
      await renderSidebar(<ChromeSidebar />);
      await act(async () => { fireEvent.click(screen.getByTestId('show-menu')); });
      await act(async () => { fireEvent.click(screen.getByText('Annex Network settings')); });
      expect(useUIStore.getState()).toMatchObject({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'annex' });
    });
  });
});

describe('ChromeSidebar Dispatcher (#2538)', () => {
  const dispatcher = agent('disp', DISPATCHER_PROJECT_ID, { name: 'Dispatcher', status: 'sleeping' });
  const turnOn = () => {
    useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, savedOn: true, offReason: null, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir', config: null });
    useAgentStore.setState((s) => ({ agents: { ...s.agents, disp: dispatcher } }));
  };
  beforeEach(() => {
    useUIStore.setState({ dispatcherOpen: false });
    useRemoteDispatcherSelection.getState().select(null);
    useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  });
  afterEach(() => {
      cleanup(); useDispatcherStore.getState().setState(DISPATCHER_OFF);
      useDispatcherHelpersStore.setState({ helpers: [], selected: null });
      _resetRemoteApprovalsForTesting(); });

  it('has no row while the Dispatcher is off', async () => {
    act(() => { useAgentStore.setState((s) => ({ agents: { ...s.agents, disp: dispatcher } })); });
    await renderSidebar(<ChromeSidebar />);
    expect(screen.queryByTestId('dispatcher-row')).toBeNull();
  });

  it('shows the row with no projects, and opens its view', async () => {
    act(() => { useProjectStore.setState({ projects: [], activeProjectId: null }); });
    act(() => { useAgentStore.setState({ agents: {}, agentDetailedStatus: {}, activeAgentId: null }); });
    turnOn();
    await renderSidebar(<ChromeSidebar />);
    const row = within(screen.getByTestId('dispatcher-row')).getByTestId('agent-item-disp');
    expect(row.textContent).toContain('Dispatcher');
    expect(row.getAttribute('data-active')).toBe('false');
    await act(async () => { fireEvent.click(row); });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(row.getAttribute('data-active')).toBe('true');
    // It's in no project: nothing becomes the active project.
    expect(useProjectStore.getState().activeProjectId).toBeNull();
  });

  it('pins the row above Needs you and the projects, and keeps it out of the tree', async () => {
    turnOn();
    await renderSidebar(<ChromeSidebar />);
    const row = screen.getByTestId('dispatcher-row');
    const following = (el: Element) => !!(row.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(following(screen.getByTestId('needs-you'))).toBe(true);
    expect(following(screen.getByTestId('agent-list'))).toBe(true);
    expect(within(screen.getByTestId('agent-list')).queryByTestId('agent-item-disp')).toBeNull();
  });

  const remotePresence = (over: Record<string, unknown> = {}) => ({ machineId: 'fp1', machineName: 'Mini', address: 'work@fp1', dispatcherName: 'Tael', label: 'Tael on Mini', state: 'online', link: { state: 'active' }, ...over });
  const satelliteFor = (chat: Agent | null, over: Record<string, unknown> = {}) => ({ id: 's1', alias: 'Mini', state: 'connected', fingerprint: 'fp1', icon: '', color: 'blue', host: 'h', mainPort: 1, pairingPort: 2, snapshot: chat ? { dispatcher: { agent: chat } } : null, lastError: null, ...over } as never);
  const levelOf = (row: HTMLElement) => ({ level: row.getAttribute('aria-level'), pad: row.style.paddingLeft });

  it.each([false, true])('opens the actual remote Dispatcher from Needs you with local enabled=%s', async (enabled) => {
    if (enabled) turnOn();
    act(() => { useProjectStore.setState({ projects: [], activeProjectId: null }); });
    const chat = agent('remote-chat', DISPATCHER_PROJECT_ID, { name: 'Tael', executionMode: 'chat' });
    const remoteId = namespacedAgentId('s1', chat.id);
    act(() => { useAnnexClientStore.setState({ satellites: [satelliteFor(chat)] }); });
    act(() => { useRemoteProjectStore.setState({
      satelliteProjects: { s1: [] },
      remoteAgents: { [remoteId]: { ...chat, id: remoteId, projectId: namespacedProjectId('s1', DISPATCHER_PROJECT_ID) } },
      remoteAgentDetailedStatus: { [remoteId]: { state: 'needs_permission', message: 'Needs permission', timestamp: 5 } },
    }); });
    await renderSidebar(<ChromeSidebar />);

    await act(async () => { fireEvent.click(screen.getByTestId(`needs-you-row-${remoteId}`)); });

    expect(useRemoteDispatcherSelection.getState().machine).toBe('fp1');
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(useProjectStore.getState().activeProjectId).toBeNull();
    expect(useDispatcherStore.getState().state?.enabled).toBe(enabled);
  });

  it('shows another computer’s Dispatcher as a peer of this one and opens its chat', async () => {
    turnOn();
    const chat = agent('remote-chat', DISPATCHER_PROJECT_ID, { name: 'Tael', executionMode: 'chat' });
    const remoteId = namespacedAgentId('s1', chat.id);
    act(() => { useAnnexClientStore.setState({ satellites: [satelliteFor(chat)] }); });
    act(() => { useRemoteProjectStore.setState({ remoteAgents: { [remoteId]: { ...chat, id: remoteId, projectId: namespacedProjectId('s1', DISPATCHER_PROJECT_ID) } } }); });
    const presence = vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({ remotes: [remotePresence()] } as never);
    await renderSidebar(<ChromeSidebar />);
    const row = await screen.findByRole('treeitem', { name: 'Tael on Mini' });
    expect(screen.getByTestId('dispatcher-group')).toContainElement(row);
    expect(screen.getByTestId('remote-dispatcher-controller')).toBeInTheDocument();
    // The same level and indent as this computer's own Dispatcher.
    expect(levelOf(row)).toEqual(levelOf(within(screen.getByTestId('dispatcher-row')).getByRole('treeitem')));
    const target = screen.getByTestId('remote-dispatcher-row');
    expect(target).not.toHaveClass('bg-surface-0');
    await act(async () => { fireEvent.click(target); });
    expect(target).toHaveAttribute('aria-current', 'true');
    expect(target).toHaveClass('bg-surface-0', 'text-ctp-text');
    expect(useRemoteDispatcherSelection.getState().machine).toBe('fp1');
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    presence.mockRestore();
  });

  it('opens the remote controller without Debug, keeping the local controller gated', async () => {
    turnOn();
    act(() => { useAnnexClientStore.setState({ satellites: [satelliteFor(null)] }); });
    vi.mocked(window.clubhouse.annexClient.controllerChatPage).mockResolvedValue({ status: 'unavailable' });
    const presence = vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({ remotes: [remotePresence()] } as never);
    await renderSidebar(<><ChromeSidebar /><DispatcherView /></>);
    const remote = await screen.findByRole('treeitem', { name: 'Tael on Mini' });
    const remoteControllerWithoutDebug = within(screen.getByTestId('remote-dispatcher-controller')).getByRole('treeitem');
    expect(remoteControllerWithoutDebug).toHaveAttribute('tabindex', '0');
    await act(async () => { fireEvent.keyDown(remoteControllerWithoutDebug, { key: 'Enter' }); });
    expect(useRemoteDispatcherSelection.getState()).toMatchObject({ machine: 'fp1', controller: true });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(await screen.findByTestId('remote-controller-chat')).toBeInTheDocument();
    expect(await screen.findByText(/not available on that computer’s version/)).toBeInTheDocument();
    expect(screen.queryByTestId('dispatcher-work-row')).toBeNull();
    act(() => useDispatcherDebugStore.setState({ on: true }));
    const remoteController = within(screen.getByTestId('remote-dispatcher-controller')).getByRole('treeitem');
    const localController = within(screen.getByTestId('dispatcher-work-row')).getByRole('treeitem');
    expect(levelOf(remoteController)).toEqual({ level: '2', pad: '28px' });
    expect(levelOf(localController)).toEqual(levelOf(remoteController));
    expect(levelOf(remote)).toEqual({ level: '1', pad: '8px' });
    expect(screen.getByTestId('remote-dispatcher-controller')).toHaveTextContent('Dispatcher controller');
    // Neither controller shows an empty circle.
    expect(within(screen.getByTestId('remote-dispatcher-controller')).getByTestId('dispatcher-avatar-fallback')).toHaveTextContent('D');
    expect(within(screen.getByTestId('dispatcher-work-row')).getByTestId('dispatcher-avatar-fallback')).toHaveTextContent('D');
    presence.mockRestore();
    act(() => { useDispatcherDebugStore.setState({ on: false }); });
  });

  it('gives a remote Dispatcher its published icon, or the fallback while this computer has no chat for it', async () => {
    turnOn();
    const chat = agent('remote-chat', DISPATCHER_PROJECT_ID, { name: 'Tael', executionMode: 'chat', icon: 'tael.png' });
    const remoteId = namespacedAgentId('s1', chat.id);
    act(() => { useAnnexClientStore.setState({ satellites: [satelliteFor(chat)] }); });
    act(() => { useRemoteProjectStore.setState({ remoteAgentIcons: { [remoteId]: 'data:image/png;base64,AAAA' } }); });
    const presence = vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({ remotes: [remotePresence()] } as never);
    await renderSidebar(<ChromeSidebar />);
    const avatar = await screen.findByTestId('remote-dispatcher-avatar');
    expect(avatar.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,AAAA');
    act(() => useAnnexClientStore.setState({ satellites: [] }));
    expect(screen.queryByTestId('remote-dispatcher-avatar')).toBeNull();
    expect(within(screen.getByTestId('remote-dispatcher-row')).getByTestId('dispatcher-avatar-fallback')).toHaveTextContent('T');
    presence.mockRestore();
    act(() => { useRemoteProjectStore.setState({ remoteAgentIcons: {} }); });
  });

  it('opens the chat from the side that has its snapshot, and the status from the side that has none', async () => {
    turnOn();
    const wake = vi.spyOn(window.clubhouse.dispatcher, 'wake').mockResolvedValue();
    const presence = vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({ remotes: [remotePresence()] } as never);
    // This computer holds no connection to Mini: the row is still a target, and opens what is known.
    act(() => { useAnnexClientStore.setState({ satellites: [] }); });
    await renderSidebar(<><ChromeSidebar /><DispatcherView /></>);
    const target = await screen.findByTestId('remote-dispatcher-row');
    wake.mockClear();
    await act(async () => { fireEvent.click(target); });
    expect(target).toHaveAttribute('aria-current', 'true');
    expect(await screen.findByTestId('remote-dispatcher-details')).toHaveTextContent('Tael on Mini');
    expect(wake).not.toHaveBeenCalled();
    // The connection comes up: the same selection now shows its chat.
    const chat = agent('remote-chat', DISPATCHER_PROJECT_ID, { name: 'Tael', executionMode: 'chat' });
    await act(async () => useAnnexClientStore.setState({ satellites: [satelliteFor(chat)] }));
    expect(screen.queryByTestId('remote-dispatcher-details')).toBeNull();
    expect(target).toHaveAttribute('aria-current', 'true');
    presence.mockRestore(); wake.mockRestore();
  });

  it('keeps another computer’s Dispatcher icon on its row', async () => {
    turnOn();
    const chat = agent('remote-chat', DISPATCHER_PROJECT_ID, { name: 'Tael', icon: 'tael.png' });
    act(() => { useAnnexClientStore.setState({ satellites: [satelliteFor(chat)] }); });
    act(() => { useRemoteProjectStore.setState({ remoteAgentIcons: { [namespacedAgentId('s1', chat.id)]: 'data:image/png;base64,BBBB' } }); });
    const presence = vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({ remotes: [remotePresence()] } as never);
    await renderSidebar(<ChromeSidebar />);
    const avatar = await screen.findByTestId('remote-dispatcher-avatar');
    expect(avatar.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,BBBB');
    expect(within(screen.getByTestId('remote-dispatcher-row')).queryByTestId('dispatcher-avatar-fallback')).toBeNull();
    presence.mockRestore();
    act(() => { useRemoteProjectStore.setState({ remoteAgentIcons: {} }); });
  });

  describe('debug view (#3188)', () => {
    afterEach(() => {
      cleanup();
      vi.restoreAllMocks();
      useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [] });
    });

    it('shows no controller row with an empty helper list while debug is off', async () => {
      const helpersSpy = vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers');
      turnOn();
      await renderSidebar(<ChromeSidebar />);
      expect(screen.getByTestId('dispatcher-row')).toBeTruthy();
      expect(screen.queryByTestId('dispatcher-work-row')).toBeNull();
      expect(helpersSpy).not.toHaveBeenCalled();
    });

    it('shows the controller row under the Dispatcher\'s, which opens its chat in the Dispatcher\'s view', async () => {
      turnOn();
      act(() => { useDispatcherDebugStore.setState({ on: true }); });
      await renderSidebar(<ChromeSidebar />);
      const work = screen.getByTestId('dispatcher-work-row');
      expect(!!(screen.getByTestId('dispatcher-row').compareDocumentPosition(work) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      expect(work.textContent).toContain('Dispatcher controller');
      const item = within(work).getByRole('treeitem', { name: 'Dispatcher controller' });
      expect(within(item).getByRole('img', { name: 'Sleeping' })).toBeTruthy();
      await act(async () => { fireEvent.click(item); });
      expect(useUIStore.getState().dispatcherOpen).toBe(true);
      expect(useDispatcherDebugStore.getState().workOpen).toBe(true);
      expect(item.getAttribute('aria-selected')).toBe('true');
      expect(item.getAttribute('aria-level')).toBe('2');
      const chat = within(screen.getByTestId('dispatcher-row')).getByTestId('agent-item-disp');
      expect(chat.getAttribute('data-active')).toBe('false');
      // The Dispatcher's own row goes back to its chat.
      await act(async () => { fireEvent.click(chat); });
      expect(useDispatcherDebugStore.getState().workOpen).toBe(false);
      expect(chat.getAttribute('data-active')).toBe('true');
      expect(item.getAttribute('aria-selected')).toBe('false');
    });

    it('keeps a live inspector-only generic helper under the controller in debug, then hides it outside debug', async () => {
      turnOn();
      vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([]);
      vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({ helpers: [{
        agentId: 'generic-audit', name: 'scribe-audit-p1', status: 'running', provider: 'codex-cli', model: null, effort: null,
        createdAt: '2026-12-08T00:00:00Z', startedAt: null,
      }] });
      act(() => { useDispatcherDebugStore.getState().setOn(true); });
      await renderSidebar(<ChromeSidebar />);
      const group = screen.getByTestId('dispatcher-group');
      expect(within(group).getAllByRole('treeitem', { name: 'Dispatcher controller' })).toHaveLength(1);
      const row = screen.getByTestId('dispatcher-debug-helper-generic-audit');
      expect(within(group).getAllByText('scribe-audit-p1')).toHaveLength(1);
      expect(screen.queryByTestId('dispatcher-helpers-row')).toBeNull();
      await act(async () => { fireEvent.click(row); });
      expect(useDispatcherDebugStore.getState().debugTarget).toEqual({ kind: 'helper', agentId: 'generic-audit' });
      expect(useDispatcherHelpersStore.getState().selected).toBeNull();
      act(() => { useDispatcherDebugStore.getState().setOn(false); });
      expect(screen.queryByTestId('dispatcher-debug-helper-generic-audit')).toBeNull();
      expect(screen.queryByTestId('dispatcher-work-row')).toBeNull();
    });

    it('lists overlapping helpers once across debug toggles, selection and disposal (#4757)', async () => {
      turnOn();
      const helpers: DispatcherHelperSummary[] = [
        { agentId: 'ctrl_h1', name: 'ci-triage', task: 'Fix the flaky test', status: { state: 'working', since: Date.now() - 12 * 60_000, taps: 0, pendingTaps: 0 } },
        { agentId: 'ctrl_h2', name: 'Writer', task: 'Write the notes', status: { state: 'asleep', since: null, taps: 0, pendingTaps: 0 } },
      ];
      const summaries = vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue(helpers);
      const inspector = vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({
        helpers: [{
          agentId: 'ctrl_h1',
          name: 'ci-triage',
          status: 'running',
          provider: 'claude-code',
          model: 'sonnet',
          effort: 'high',
          createdAt: '2026-12-05T10:00:00.000Z',
          startedAt: 1000,
        }],
      });

      act(() => { useDispatcherDebugStore.setState({ on: true }); });
      await renderSidebar(<ChromeSidebar />);

      const helperRow = await screen.findByTestId('dispatcher-helper-ctrl_h1');
      await within(helperRow).findByTestId('debug-row-model-badge');
      const work = screen.getByTestId('dispatcher-work-row');
      const group = screen.getByTestId('dispatcher-group');
      expect(within(group).getAllByRole('treeitem', { name: 'Dispatcher controller' })).toHaveLength(1);
      expect(within(group).getAllByText('ci-triage')).toHaveLength(1);
      expect(screen.queryByTestId('dispatcher-helpers-row')).toBeNull();
      expect(screen.queryByTestId('dispatcher-debug-helper-ctrl_h1')).toBeNull();
      expect(within(screen.getByTestId('dispatcher-helpers')).getAllByRole('treeitem')).toHaveLength(2);
      expect(!!(work.compareDocumentPosition(helperRow) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      expect(within(helperRow).getByTestId('dispatcher-helper-status')).toHaveTextContent('Working for 12 min');
      expect(within(helperRow).getByTestId('dispatcher-helper-task')).toHaveTextContent('Fix the flaky test');
      expect(within(helperRow).getByTestId('debug-row-model-badge').textContent).toContain('sonnet');
      expect(within(helperRow).getByRole('treeitem')).toHaveAttribute('aria-level', '3');

      // An existing inspector selection also highlights the sole helper row.
      act(() => {
        useDispatcherDebugStore.getState().setDebugTarget({ kind: 'helper', agentId: 'ctrl_h1' });
        useUIStore.getState().setDispatcherOpen(true);
      });
      expect(helperRow).toHaveAttribute('data-active', 'true');
      // Clicking a helper keeps the normal helper-view callback without touching agentStore.
      await act(async () => { fireEvent.click(helperRow); });
      expect(useUIStore.getState().dispatcherOpen).toBe(true);
      expect(useDispatcherHelpersStore.getState().selected).toBe('ctrl_h1');
      expect(useDispatcherDebugStore.getState().debugTarget).toBeNull();
      expect(helperRow).toHaveAttribute('data-active', 'true');
      expect(useAgentStore.getState().agents['ctrl_h1']).toBeUndefined();

      // A selected normal helper and its callback survive the debug switch.
      act(() => { useDispatcherDebugStore.getState().setOn(false); });
      expect(useDispatcherDebugStore.getState().helpers).toEqual([]);
      expect(within(group).getAllByRole('treeitem', { name: 'Dispatcher controller' })).toHaveLength(1);
      expect(screen.getAllByTestId('dispatcher-helper-ctrl_h1')).toHaveLength(1);
      expect(helperRow).toHaveAttribute('data-active', 'true');
      expect(within(helperRow).queryByTestId('debug-row-model-badge')).toBeNull();
      const heading = within(work).getByRole('treeitem');
      expect(heading).toHaveAttribute('tabindex', '-1');
      await act(async () => { fireEvent.click(heading); fireEvent.keyDown(heading, { key: 'Enter' }); });
      expect(useDispatcherHelpersStore.getState().selected).toBe('ctrl_h1');
      expect(useDispatcherDebugStore.getState().workOpen).toBe(false);

      const second = within(screen.getByTestId('dispatcher-helper-ctrl_h2')).getByRole('treeitem');
      await act(async () => { fireEvent.keyDown(second, { key: ' ' }); });
      expect(useDispatcherHelpersStore.getState().selected).toBe('ctrl_h2');
      await act(async () => { useDispatcherDebugStore.getState().setOn(true); });
      expect(screen.getAllByTestId('dispatcher-helper-ctrl_h1')).toHaveLength(1);
      expect(screen.getByTestId('dispatcher-helper-ctrl_h2')).toHaveAttribute('data-active', 'true');
      await act(async () => { fireEvent.keyDown(within(helperRow).getByRole('treeitem'), { key: 'Enter' }); });
      expect(useDispatcherHelpersStore.getState().selected).toBe('ctrl_h1');

      // A disposed helper leaves both inventories, including a retained inspector history entry.
      const debugState = useDispatcherDebugStore.getState();
      inspector.mockResolvedValue({
        helpers: debugState.helpers.map((helper) => ({ ...helper, disposedAt: '2026-12-08T01:00:00Z' })),
      });
      summaries.mockResolvedValue([helpers[1]]);
      await act(async () => { await refreshDispatcherHelpers(); await refreshDispatcherDebugHelpers(); });
      expect(screen.queryByTestId('dispatcher-helper-ctrl_h1')).toBeNull();
      expect(screen.queryByTestId('dispatcher-debug-helper-ctrl_h1')).toBeNull();
      expect(screen.getAllByTestId('dispatcher-helper-ctrl_h2')).toHaveLength(1);
      summaries.mockResolvedValue([]);
      await act(async () => { await refreshDispatcherHelpers(); });
      expect(screen.queryByTestId('dispatcher-helpers')).toBeNull();
      expect(screen.queryByText('ci-triage')).toBeNull();
      expect(screen.getAllByTestId('dispatcher-work-row')).toHaveLength(1);
      act(() => { useDispatcherDebugStore.getState().setOn(false); });
      expect(screen.queryByTestId('dispatcher-work-row')).toBeNull();
    });
  });

  it('takes the selection while its view is open, and a project click closes it', async () => {
    turnOn();
    act(() => { useUIStore.setState({ dispatcherOpen: true }); });
    await renderSidebar(<ChromeSidebar />);
    expect(screen.getByTestId('agent-item-disp').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('agent-item-a1').getAttribute('data-active')).toBe('false');
    await act(async () => { fireEvent.click(within(screen.getByTestId('project-p1')).getByText('Clubhouse')); });
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
  });

  it('shows the Dispatcher\'s Ask-first request on its own row, and opens that request (#3036)', async () => {
    turnOn();
    act(() => { useGrantRequestStore.setState({ requests: { r1: {
      requestId: 'r1', kind: 'call', agentId: 'disp-work', agentName: 'Dispatcher', projectPath: 'dispatcher-work-dir', actions: ['settings.app.write'],
      where: 'the app', toolName: 'set_helper_presets', createdAt: '2026-11-08T00:00:00.000Z', expiresAt: '2026-11-09T00:00:00.000Z',
    } }, reviewing: null }); });
    try {
      await renderSidebar(<ChromeSidebar />);
      const section = screen.getByTestId('needs-you');
      expect(within(section).queryByTestId('needs-you-row-disp-work')).toBeNull();
      const row = within(section).getByTestId('needs-you-row-disp');
      expect(row.textContent).toContain('Change app settings');
      await act(async () => { fireEvent.click(row); });
      expect(useGrantRequestStore.getState().reviewing).toBe('disp-work');
      expect(useUIStore.getState().dispatcherOpen).toBe(true);
      act(() => useGrantRequestStore.getState().add({
        ...useGrantRequestStore.getState().requests.r1, requestId: 'r2', agentId: 'disp',
        createdAt: '2026-11-08T00:00:01.000Z',
      }));
      expect(row).toHaveTextContent('2 requests');
      act(() => useGrantRequestStore.getState().remove(['r1']));
      expect(row).not.toHaveTextContent('2 requests');
      await act(async () => { fireEvent.click(row); });
      expect(useGrantRequestStore.getState().reviewing).toBe('disp');
      act(() => useGrantRequestStore.getState().remove(['r2']));
      expect(screen.queryByTestId('needs-you-row-disp')).not.toBeInTheDocument();
      expect(useGrantRequestStore.getState().reviewing).toBeNull();
    } finally {
      act(() => { useGrantRequestStore.setState({ requests: {}, reviewing: null }); });
    }
  });

  it('lists the Dispatcher in Needs you despite its synthetic project id, and opens its view', async () => {
    turnOn();
    act(() => { useAgentStore.setState((s) => ({
      agents: { ...s.agents, disp: { ...s.agents.disp, status: 'running' } },
      agentDetailedStatus: { ...s.agentDetailedStatus, disp: { state: 'needs_permission', message: 'Wants to run: gh pr list', timestamp: 2 } },
    })); });
    await renderSidebar(<ChromeSidebar />);
    const section = screen.getByTestId('needs-you');
    const row = within(section).getByTestId('needs-you-row-disp');
    expect(row.textContent).toContain('Wants to run: gh pr list');
    expect(within(section).getByTestId('needs-you-row-b1')).toBeTruthy();
    await act(async () => { fireEvent.click(row); });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    // The project and its agent stay as they were.
    expect(useProjectStore.getState().activeProjectId).toBe('p1');
    expect(useAgentStore.getState().activeAgentId).toBe('a1');
  });

  it('puts an involved member’s remote request in Needs you, attributed to its origin (#3654)', async () => {
    turnOn();
    const machine = Array(16).fill('ab').join(':');
    const request = { requestId: 'gr_connection', kind: 'call', agent: { agentId: 'd', name: 'Dispatcher B' }, actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify({ from: 'd', to: `a@${machine}` }), summary: 'Wants to connect agents.', requestedAt: '2026-11-17T10:00:00Z', answers: ['allow_once', 'decline'] };
    act(() => { useAnnexClientStore.setState({ satellites: [satelliteFor(null, { snapshotReceipt: 'receipt-1', snapshot: { grantRequests: [request] } })] }); });
    await renderSidebar(<ChromeSidebar />);
    const row = await screen.findByTestId('needs-you-row-disp');
    expect(row).toHaveTextContent('Mini: Dispatcher B wants to connect agents.');
    await act(async () => { fireEvent.click(row); });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    act(() => useAnnexClientStore.setState({ satellites: [satelliteFor(null, { snapshot: { grantRequests: [] } })] }));
    expect(screen.queryByTestId('needs-you-row-disp')).toBeNull();
  });

  it('leaves the Dispatcher out of Needs you once it is off', async () => {
    turnOn();
    act(() => { useAgentStore.setState((s) => ({
      agents: { ...s.agents, disp: { ...s.agents.disp, status: 'running' } },
      agentDetailedStatus: { ...s.agentDetailedStatus, disp: { state: 'needs_permission', message: 'Wants to run: gh pr list', timestamp: 2 } },
    })); });
    act(() => { useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir' }); });
    await renderSidebar(<ChromeSidebar />);
    expect(screen.queryByTestId('needs-you-row-disp')).toBeNull();
  });

  it('opens answer controls for remote grants even while this computer’s Dispatcher chat is sleeping', async () => {
    turnOn();
    act(() => { useGrantRequestStore.setState({ requests: {}, reviewing: null }); });
    const request = {
      requestId: 'sleeping-remote-grant', kind: 'call', projectId: 'remote-project',
      agent: { agentId: 'remote-requester', name: 'Remote requester' },
      actions: ['group_project.admin'], actionLabels: ['Manage group projects'],
      toolName: 'get_group_project_management', arguments: '{}', summary: 'Wants to manage a group project.',
      requestedAt: '2026-11-18T10:00:00Z', expiresAt: '2026-11-19T10:00:00Z',
      answers: ['allow_once', 'decline'],
    };
    act(() => { useAnnexClientStore.setState({ satellites: [satelliteFor(null, { snapshotReceipt: 'receipt-1', snapshot: { grantRequests: [request] } })] }); });
    const wake = vi.spyOn(window.clubhouse.dispatcher, 'wake').mockResolvedValue();
    function ApprovalShell() {
      const open = useUIStore((s) => s.dispatcherOpen);
      return <><ChromeSidebar />{open && <DispatcherView />}</>;
    }
    await renderSidebar(<ApprovalShell />);
    expect(await screen.findAllByTestId('dispatcher-remote-approval-allow_once')).toHaveLength(1);
    await act(async () => { fireEvent.click(await screen.findByTestId('needs-you-row-disp')); });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(screen.getAllByTestId('dispatcher-remote-approval-allow_once')).toHaveLength(1);
    expect(useAgentStore.getState().agents.disp.status).toBe('sleeping');
    expect(screen.queryByTestId('dispatcher-remote-approval-allow_once')).toBeInTheDocument();
    expect(screen.queryByTestId('dispatcher-remote-approval-decline')).toBeInTheDocument();
    expect(wake).not.toHaveBeenCalled();
    act(() => useAnnexClientStore.setState({ satellites: [satelliteFor(null, { snapshot: { grantRequests: [] } })] }));
    expect(wake).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(screen.getByTestId('dispatcher-row')).getByTestId('agent-item-disp')); });
    // Opening chat after reviewing grants remains a UI-only action.
    expect(wake).not.toHaveBeenCalled();
  });

  describe('when its agent fails to load (#2572)', () => {
    const config = { id: 'disp', name: 'Dispatcher', color: 'indigo', createdAt: '2026-10-31T00:00:00.000Z' } as DurableAgentConfig;
    const ON: DispatcherState = { ...DISPATCHER_OFF, enabled: true, savedOn: true, offReason: null, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir', config };
    const originals = { get: window.clubhouse.dispatcher.get, listDurable: window.clubhouse.agent.listDurable };
    /** The shell's pieces: the sync hook, the sidebar, and the view while it's open. */
    function Shell() {
      useDispatcherSync();
      const open = useUIStore((s) => s.dispatcherOpen);
      return <><ChromeSidebar />{open && <DispatcherView />}</>;
    }
    beforeEach(() => {
      useAgentStore.setState((s) => {
        const { disp: _gone, ...agents } = s.agents;
        return { agents };
      });
      window.clubhouse.dispatcher.get = vi.fn().mockResolvedValue(ON);
    });
    afterEach(() => {
      cleanup();
      window.clubhouse.dispatcher.get = originals.get;
      window.clubhouse.agent.listDurable = originals.listDurable;
      useDispatcherStore.setState({ loadError: null });
    });

    it('still shows the row, which opens the view with the error and Retry, and Retry recovers', async () => {
      window.clubhouse.agent.listDurable = vi.fn()
        .mockRejectedValueOnce(new Error('disk unavailable'))
        .mockResolvedValue([config]);
      await renderSidebar(<Shell />);
      await waitFor(() => expect(useDispatcherStore.getState().loadError).toBe('disk unavailable'));

      const row = within(screen.getByTestId('dispatcher-row')).getByTestId('dispatcher-row-pending');
      const item = within(row).getByRole('treeitem', { name: 'Dispatcher' });
      expect(item.tabIndex).toBe(0);
      expect(item.getAttribute('aria-selected')).toBe('false');
      expect(within(item).getByRole('img', { name: 'Error' })).toBeTruthy();
      expect(item.getAttribute('aria-describedby')).toBeTruthy();
      expect(document.getElementById(item.getAttribute('aria-describedby')!)!.textContent).toBe('couldn’t load');

      await act(async () => { fireEvent.keyDown(item, { key: 'Enter' }); });
      expect(useUIStore.getState().dispatcherOpen).toBe(true);
      expect(item.getAttribute('aria-selected')).toBe('true');
      expect(screen.getByRole('alert').textContent).toBe('Couldn’t load the Dispatcher. disk unavailable');

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
      await waitFor(() => expect(screen.getByTestId('agent-item-disp')).toBeTruthy());
      expect(screen.queryByTestId('dispatcher-row-pending')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByTestId('dispatcher-view').getAttribute('data-agent-id')).toBe('disp');
    });

    it('shows a neutral loading status while the load is pending', async () => {
      window.clubhouse.agent.listDurable = vi.fn(() => new Promise<never>(() => {}));
      act(() => { useDispatcherStore.getState().setState(ON); });
      await renderSidebar(<ChromeSidebar />);
      const item = within(screen.getByTestId('dispatcher-row-pending')).getByRole('treeitem', { name: 'Dispatcher' });
      expect(within(item).getByRole('img', { name: 'Starting' })).toBeTruthy();
      expect(item.textContent).toContain('loading');
    });

    it('shows no row while the Dispatcher is off, even with an agent id', async () => {
      act(() => { useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir' }); });
      useDispatcherStore.getState().setLoadError('disk unavailable');
      await renderSidebar(<ChromeSidebar />);
      expect(screen.queryByTestId('dispatcher-row')).toBeNull();
    });
  });

  it('offers Pop Out in its menu, which opens its chat in its own window (#3235)', async () => {
    turnOn();
    const createPopout = vi.spyOn(window.clubhouse.window, 'createPopout').mockResolvedValue(1);
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.contextMenu(screen.getByTestId('agent-item-disp')); });
    await act(async () => { fireEvent.click(within(screen.getByTestId('agent-context-menu')).getByTestId('ctx-popout')); });
    expect(createPopout).toHaveBeenCalledWith({ type: 'agent', agentId: 'disp', projectId: DISPATCHER_PROJECT_ID, title: 'Dispatcher' });
    createPopout.mockRestore();
  });

  it('offers no delete, duplicate or persona in its menu, and Settings opens Settings > Dispatcher', async () => {
    turnOn();
    await renderSidebar(<ChromeSidebar />);
    await act(async () => { fireEvent.contextMenu(screen.getByTestId('agent-item-disp')); });
    const menu = screen.getByTestId('agent-context-menu');
    for (const id of ['delete', 'remove', 'apply-persona', 'extract-persona', 'duplicate']) {
      expect(within(menu).queryByTestId(`ctx-${id}`)).toBeNull();
    }
    expect(within(menu).getByTestId('ctx-wake')).toBeTruthy();
    await act(async () => { fireEvent.click(within(menu).getByTestId('ctx-settings')); });
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'dispatcher', dispatcherOpen: false });
    expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
  });
});

describe('ChromeSidebar feedback button', () => {
  it('shows Feedback in the footer before Help and Settings when it can capture', async () => {
    setFeedback(true);
    await renderSidebar(<ChromeSidebar />);
    expect(screen.getByTestId('nav-feedback').nextElementSibling).toBe(screen.getByTestId('nav-help'));
  });

  it('hides it with the switch off or without capture', async () => {
    setFeedback(false);
    const { unmount } = await renderSidebar(<ChromeSidebar />);
    expect(screen.queryByTestId('nav-feedback')).toBeNull();
    unmount();
    setFeedback(true, feedbackStatus({ canCapture: false }));
    await renderSidebar(<ChromeSidebar />);
    expect(screen.queryByTestId('nav-feedback')).toBeNull();
  });
});


describe('legacy full plugin navigation', () => {
  it('omits an empty navigation landmark, including after the last plugin unloads', async () => {
    const { id } = fullPlugin('project');
    await renderSidebar(<ChromeSidebar />);
    const views = () => screen.queryByRole('navigation', { name: 'Plugin views' });
    expect(views()).toBeNull();
    act(() => usePluginStore.getState().enableForProject('p1', id));
    expect(views()).toBeVisible();
    act(() => useProjectStore.setState({ activeProjectId: 'p2' }));
    expect(views()).toBeNull();
    act(() => usePluginStore.getState().enableForProject('p2', id));
    expect(views()).toBeVisible();
    act(() => usePluginStore.getState().removePluginModule(id));
    expect(views()).toBeNull();
  });

  it('clears the Needs you highlight while a full tab covers a waiting agent', async () => {
    fullPlugin('dual');
    useProjectStore.setState({ activeProjectId: 'p2' });
    useAgentStore.setState({ activeAgentId: 'b1' });
    await renderSidebar(<ChromeSidebar />);
    const waiting = screen.getByTestId('needs-you-row-b1');
    expect(waiting).toHaveClass('bg-surface-0');
    fireEvent.click(screen.getByTestId('chrome-plugin-row-legacy-full'));
    expect(waiting).not.toHaveClass('bg-surface-0');
    expect(useAgentStore.getState().activeAgentId).toBe('b1');
  });

  it('shows one labelled, keyboard-accessible destination at minimum width and records its project route', async () => {
    const label = 'A very long title for a full layout plugin that cannot fit in the sidebar';
    const plugin = fullPlugin('dual', 'legacy-full', label);
    usePluginStore.getState().registerPlugin({ ...plugin, contributes: { ...plugin.contributes, railItem: { label } } }, 'community', '/legacy', 'activated');
    usePluginStore.getState().enableForProject('p1', plugin.id);
    useChromeStore.setState({ sidebarWidth: SIDEBAR_MIN });
    await renderSidebar(<ChromeSidebar />);
    const row = screen.getByRole('button', { name: label });
    expect(row).toHaveClass('min-w-0', 'focus-ring-inset');
    expect(within(row).getByText(label)).toHaveClass('truncate');
    expect(row.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(row).not.toHaveAttribute('aria-current');
    expect(screen.queryByLabelText('More app views')).toBeNull();
    expect(screen.queryByTestId('chrome-plugin-row-canvas')).toBeNull();
    fireEvent.keyDown(document, { key: 'Tab' });
    act(() => row.focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent(label);
    fireEvent.click(row);
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'plugin:legacy-full', projectExplorerTab: { p1: 'plugin:legacy-full' } });
    expect(row).toHaveAttribute('aria-current', 'page');
    expect(row).toHaveClass('bg-surface-1', 'text-ctp-text');
    expect(screen.getByTestId('agent-item-a1')).toHaveAttribute('data-active', 'false');
    expect(screen.getByTestId('project-tree')).toBeVisible();
  });

  it.each(['settings', 'help', 'new', 'dispatcher', 'tour'])('leaves %s even when reselecting the underlying tab', async overlay => {
    const { id } = fullPlugin('project');
    usePluginStore.getState().enableForProject('p1', id);
    useUIStore.setState({ explorerTab: `plugin:${id}` });
    if (overlay === 'new') useChromeStore.getState().openNewAgent('durable');
    else if (overlay === 'dispatcher') useUIStore.setState({ dispatcherOpen: true });
    else if (overlay === 'tour') useWelcomeTourStore.setState({ open: true });
    else useUIStore.getState().setExplorerTab(overlay);
    await renderSidebar(<ChromeSidebar />);
    const row = screen.getByTestId('chrome-plugin-row-legacy-full');
    expect(row).not.toHaveAttribute('aria-current');
    fireEvent.click(row);
    expect(useUIStore.getState()).toMatchObject({ dispatcherOpen: false, explorerTab: `plugin:${id}` });
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(useWelcomeTourStore.getState().open).toBe(false);
    expect(row).toHaveAttribute('aria-current', 'page');
  });

  it('respects the unsaved agent settings guard before opening a plugin', async () => {
    fullPlugin('app');
    useAgentStore.setState({ agentSettingsOpenFor: 'a1' });
    useAgentSettingsPages.getState().setDirtyPages(['instructions']);
    try {
      await renderSidebar(<ChromeSidebar />);
      fireEvent.click(screen.getByTestId('chrome-plugin-row-legacy-full'));
      expect(useUIStore.getState().explorerTab).toBe('agents');
      expect(useAgentSettingsPages.getState().pendingLeave).toBeTypeOf('function');
      act(() => useAgentSettingsPages.getState().setDirtyPages([]));
      expect(useUIStore.getState().explorerTab).toBe('plugin:app:legacy-full');
      expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
    } finally {
      act(() => useAgentSettingsPages.getState().reset());
    }
  });

  it('only offers a matched app tab on a satellite with no project and opens the local app view', async () => {
    const plugin = fullPlugin('dual');
    useAnnexClientStore.setState({ satellites: [pluginSatellite(plugin)] });
    useProjectStore.setState({ activeProjectId: null });
    useUIStore.setState({ activeHostId: 'sat' });
    await renderSidebar(<ChromeSidebar />);
    expect(screen.queryByTestId('chrome-plugin-row-legacy-full')).toBeNull();
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id: plugin.id, name: plugin.name, status: 'matched', annexEnabled: true }] } }));
    fireEvent.click(screen.getByTestId('chrome-plugin-row-legacy-full'));
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'plugin:app:legacy-full', activeHostId: null, projectExplorerTab: {} });
    expect(useProjectStore.getState().activeProjectId).toBeNull();
  });

  it('isolates AppRow, PluginTabRows, LinkSuggestionLine, and DispatcherRow from unrelated agent status ticks', async () => {
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'P1', path: '/p1' }] as never, activeProjectId: 'p1' });
    useDispatcherStore.setState({
      state: { ...DISPATCHER_OFF, enabled: true, chatAgentId: 'disp-chat', agentId: 'disp-work' } as never,
      project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: '/disp' },
    });
    useAgentStore.setState({
      agents: {
        a1: { id: 'a1', projectId: 'p1', name: 'A1', kind: 'durable', status: 'running', color: 'teal' },
        'disp-chat': { id: 'disp-chat', projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher', kind: 'durable', status: 'running', color: 'indigo' },
      },
      agentDetailedStatus: {},
    });

    const appRowSpy = vi.spyOn(chromeStoreMod, 'appRowShowsLabels');
    const pluginTabsSpy = vi.spyOn(pluginTabSurfacesMod, 'useLegacyPluginTabs');
    const linkSuggestionsSpy = vi.spyOn(projectLinksMod, 'useLinkSuggestions');
    const controllerWaitingSpy = vi.spyOn(needsAttentionMod, 'useControllerWaiting');
    try {
      await renderSidebar(<ChromeSidebar />);
      appRowSpy.mockClear();
      pluginTabsSpy.mockClear();
      linkSuggestionsSpy.mockClear();
      controllerWaitingSpy.mockClear();

      for (let i = 0; i < 5; i++) {
        act(() => {
          useAgentStore.setState({
            agentDetailedStatus: {
              a1: { state: 'working', message: `Step ${i}`, toolName: 'Bash', timestamp: Date.now() + i },
            },
          });
        });
      }

      expect(appRowSpy).not.toHaveBeenCalled();
      expect(pluginTabsSpy).not.toHaveBeenCalled();
      expect(linkSuggestionsSpy).not.toHaveBeenCalled();
      expect(controllerWaitingSpy).not.toHaveBeenCalled();
    } finally {
      appRowSpy.mockRestore();
      pluginTabsSpy.mockRestore();
      linkSuggestionsSpy.mockRestore();
      controllerWaitingSpy.mockRestore();
    }
  });
});
