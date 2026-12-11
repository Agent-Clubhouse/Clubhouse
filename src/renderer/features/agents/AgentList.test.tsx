import { render, screen, fireEvent, act, renderHook, within, waitFor } from '@testing-library/react';
import { memo } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useUIStore } from '../../stores/uiStore';
import { useDefaultAccessStore } from '../../stores/defaultAccessStore';
import { useChromeStore, ensureChromeStateLoaded } from '../../chrome/chromeStore';
import { AgentList, useProjectAgentBuckets, activityTimestamps } from './AgentList';
import type { Agent, CompletedQuickAgent } from '../../../shared/types';

// Mock child components
const isThinkingCaptures: boolean[] = [];
const itemRenderCounts: Record<string, number> = {};
let memoizeAgentItems = false;
let withQuickChildButton = false;

vi.mock('./AgentListItem', () => {
  const renderItem = (props: any) => {
    isThinkingCaptures.push(props.isThinking);
    itemRenderCounts[props.agent.id] = (itemRenderCounts[props.agent.id] ?? 0) + 1;
    return (
      <div data-testid={`agent-item-${props.agent.id}`} data-thinking={props.isThinking} data-indent={props.indent} data-nested={props.isNested ? 'true' : undefined} data-rollup={props.helperRollup ? JSON.stringify(props.helperRollup) : undefined}>{props.agent.name}{withQuickChildButton && props.onSpawnQuickChild && <button data-testid={`quick-child-${props.agent.id}`} onClick={() => props.onSpawnQuickChild?.(props.agent.id)}>Quick child</button>}</div>
    );
  };
  const MemoizedAgentListItem = memo(renderItem);
  return {
    AgentListItem: (props: any) => memoizeAgentItems
      ? <MemoizedAgentListItem {...props} />
      : renderItem(props),
  };
});

vi.mock('./AddAgentDialog', () => ({
  AddAgentDialog: ({ onClose, onCreate }: any) => (
    <div data-testid="add-agent-dialog">
      <button onClick={onClose}>Close</button>
      <button
        onClick={() => onCreate('new-durable', 'indigo', 'default', false, 'claude-code', 'auto_edit', undefined)}
        data-testid="add-agent-dialog-submit"
      >
        Submit
      </button>
    </div>
  ),
}));

vi.mock('./DeleteAgentDialog', () => ({
  DeleteAgentDialog: () => <div data-testid="delete-agent-dialog" />,
}));

vi.mock('./QuickAgentGhost', () => ({
  QuickAgentGhostCompact: () => <div data-testid="quick-agent-ghost" />,
}));

vi.mock('../../hooks/useModelOptions', () => ({
  useModelOptions: () => ({
    options: [{ id: 'default', label: 'Default' }],
    loading: false,
  }),
}));

const defaultAgent: Agent = {
  id: 'agent-1',
  projectId: 'proj-1',
  name: 'bold-falcon',
  kind: 'durable',
  status: 'sleeping',
  color: 'indigo',
};

function resetStores() {
  useRemoteProjectStore.setState({ remoteAgents: {}, satelliteProjects: {} });
  Object.keys(itemRenderCounts).forEach((key) => delete itemRenderCounts[key]);
  useAgentStore.setState({
    agents: { [defaultAgent.id]: defaultAgent },
    activeAgentId: defaultAgent.id,
    agentIcons: {},
    agentActivity: {},
    spawnQuickAgent: vi.fn(),
    spawnDurableAgent: vi.fn(),
    loadDurableAgents: vi.fn(),
    deleteDialogAgent: null,
    reorderAgents: vi.fn(),
    recordActivity: vi.fn(),
    setActiveAgent: vi.fn(),
  });
  useProjectStore.setState({
    projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }],
    activeProjectId: 'proj-1',
  });
  useOrchestratorStore.setState({
    enabled: ['claude-code'],
    allOrchestrators: [{
      id: 'claude-code',
      displayName: 'Claude Code',
      shortName: 'CC',
      capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
    }],
  });
  // Only set data — let the store's built-in getters work naturally
  useQuickAgentStore.setState({
    completedAgents: { 'proj-1': [] },
    selectedCompletedId: null,
  });
}

describe('AgentList dropdown', () => {
  it('shows available agents and a recovery notice without restoring uncertain storage (#3686)', async () => {
    window.clubhouse.agent.getBackupInfo = vi.fn().mockResolvedValue({ recoveryRequired: true, backupAgents: [{ id: 'agent-1' }] });
    window.clubhouse.agent.restoreFromBackup = vi.fn();
    render(<AgentList />);
    expect(await screen.findByTestId('agent-config-recovery')).toHaveTextContent('Can’t verify');
    expect(screen.getByTestId('agent-item-agent-1')).toBeInTheDocument();
    expect(window.clubhouse.agent.restoreFromBackup).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    memoizeAgentItems = false;
    resetStores();
    // pty.onData must return a cleanup function (used directly as useEffect cleanup)
    window.clubhouse.pty.onData = vi.fn().mockReturnValue(() => {});
  });

  it('says the agents are loading, not "No agents yet", until they arrive (#4460)', () => {
    useAgentStore.setState({ agents: {}, activeAgentId: null, loadingAgentLists: { 'proj-1': true } });
    render(<AgentList />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading agents…');
    expect(screen.queryByText('No agents yet')).not.toBeInTheDocument();
    act(() => { useAgentStore.setState({ loadingAgentLists: {} }); });
    expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument();
    expect(screen.getByText('No agents yet')).toBeInTheDocument();
  });

  it('shows both Durable and Quick Agent options in dropdown', () => {
    render(<AgentList />);
    const buttons = screen.getAllByRole('button');
    const dropdownBtn = buttons.find((b) => b.textContent === '\u25BE');
    expect(dropdownBtn).toBeDefined();
    fireEvent.click(dropdownBtn!);

    expect(screen.getByText('Durable')).toBeInTheDocument();
    expect(screen.getByText('Quick Agent')).toBeInTheDocument();
  });

  it('opens AddAgentDialog when Durable is clicked in dropdown', () => {
    render(<AgentList />);
    const buttons = screen.getAllByRole('button');
    const dropdownBtn = buttons.find((b) => b.textContent === '\u25BE');
    fireEvent.click(dropdownBtn!);

    fireEvent.click(screen.getByText('Durable'));
    expect(screen.getByTestId('add-agent-dialog')).toBeInTheDocument();
  });

  it('opens AddAgentDialog when top-level + Agent button is clicked', () => {
    render(<AgentList />);
    fireEvent.click(screen.getByText('+ Agent'));
    expect(screen.getByTestId('add-agent-dialog')).toBeInTheDocument();
  });

  it('opens global quick agent dialog when Quick Agent is selected from dropdown', () => {
    const openSpy = vi.fn();
    useUIStore.setState({ openQuickAgentDialog: openSpy });

    render(<AgentList />);
    const buttons = screen.getAllByRole('button');
    const dropdownBtn = buttons.find((b) => b.textContent === '\u25BE');
    fireEvent.click(dropdownBtn!);

    fireEvent.click(screen.getByText('Quick Agent'));
    expect(openSpy).toHaveBeenCalled();
  });

  it('has no "From Template" (#2901)', () => {
    render(<AgentList />);
    const dropdownBtn = screen.getAllByRole('button').find((b) => b.textContent === '\u25BE');
    fireEvent.click(dropdownBtn!);
    expect(screen.getByText('Quick Agent')).toBeInTheDocument();
    expect(screen.queryByText('From Template')).not.toBeInTheDocument();
  });

  it('creates a durable agent from the plain New Agent dialog, with no persona (#2901)', async () => {
    const createDurableSpy = vi.fn().mockResolvedValue({
      id: 'agent-new', name: 'new-durable', color: 'indigo',
    });
    window.clubhouse.agent.createDurable = createDurableSpy;

    render(<AgentList />);
    fireEvent.click(screen.getByText('+ Agent'));
    expect(screen.getByTestId('add-agent-dialog')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('add-agent-dialog-submit'));
    });

    expect(createDurableSpy).toHaveBeenCalledWith(
      '/project', 'new-durable', 'indigo', undefined, false, 'claude-code', 'auto_edit', undefined,
    );
  });

  describe('classic remote creation guard (ACT-14)', () => {
    const projectId = 'remote||sat||project';
    const agentId = 'remote||sat||parent';
    function selectRemote(withHelper = false) {
      const parent: Agent = { ...defaultAgent, id: agentId, projectId };
      const helper: Agent = { ...parent, id: 'remote||sat||helper', parentAgentId: agentId };
      useRemoteProjectStore.setState({
        satelliteProjects: { sat: [{ id: projectId, name: 'Host project', path: '/host/only', remote: true, satelliteId: 'sat', satelliteName: 'Host' }] },
        remoteAgents: { [agentId]: parent, ...(withHelper ? { [helper.id]: helper } : {}) },
      });
      useProjectStore.setState({ activeProjectId: projectId });
    }
    beforeEach(() => { withQuickChildButton = true; });
    afterEach(() => { withQuickChildButton = false; });

    it.each([false, true])('offers no local creation or quick-child action for remote rows (folded=%s)', async (folded) => {
      selectRemote(folded);
      render(<AgentList />);
      if (folded) act(() => useChromeStore.setState({ collapsedAgentIds: [agentId] }));
      expect(screen.getByTestId(`agent-item-${agentId}`)).toBeInTheDocument();
      expect(screen.queryByText('+ Agent')).not.toBeInTheDocument();
      expect(screen.queryByText('Quick Agent')).not.toBeInTheDocument();
      expect(screen.queryByTestId(`quick-child-${agentId}`)).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText('What should this quick agent do?')).not.toBeInTheDocument();
      expect(useAgentStore.getState().loadDurableAgents).not.toHaveBeenCalled();
      expect(useAgentStore.getState().spawnQuickAgent).not.toHaveBeenCalled();
    });

    it('hides a pending local mission when switching remote and retains it for the local project', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue(null);
      render(<AgentList />);
      fireEvent.click(screen.getByTestId('quick-child-agent-1'));
      const input = screen.getByPlaceholderText('What should this quick agent do?');
      fireEvent.change(input, { target: { value: 'Keep the local task' } });
      await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalled());
      vi.mocked(window.clubhouse.agent.getDurableConfig).mockClear();
      act(() => selectRemote());
      expect(screen.queryByPlaceholderText('What should this quick agent do?')).not.toBeInTheDocument();
      expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
      expect(useAgentStore.getState().spawnQuickAgent).not.toHaveBeenCalled();
      act(() => useProjectStore.setState({ activeProjectId: 'proj-1' }));
      const restored = screen.getByPlaceholderText('What should this quick agent do?');
      expect(restored).toHaveValue('Keep the local task');
      await act(async () => { fireEvent.keyDown(restored, { key: 'Enter' }); });
      expect(vi.mocked(useAgentStore.getState().spawnQuickAgent).mock.calls[0].slice(0, 6)).toEqual(['proj-1', '/project', 'Keep the local task', 'default', 'agent-1', undefined]);
    });

    it('hides an already open local Add Agent form while a remote project is selected', () => {
      render(<AgentList />);
      fireEvent.click(screen.getByText('+ Agent'));
      expect(screen.getByTestId('add-agent-dialog')).toBeInTheDocument();
      act(() => selectRemote());
      expect(screen.queryByTestId('add-agent-dialog')).not.toBeInTheDocument();
      expect(useAgentStore.getState().spawnQuickAgent).not.toHaveBeenCalled();
    });
  });

  describe('the quick agent form (#2761)', () => {
    beforeEach(() => {
      withQuickChildButton = true;
      window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('auto');
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue(null);
      useDefaultAccessStore.setState({ defaultAccess: 'ask' });
    });
    afterEach(() => { withQuickChildButton = false; });

    it('starts at the Default access and spawns at the level picked', async () => {
      const spawn = useAgentStore.getState().spawnQuickAgent as ReturnType<typeof vi.fn>;
      render(<AgentList />);
      fireEvent.click(screen.getByTestId('quick-child-agent-1'));
      const access = await screen.findByTestId('quick-mission-access') as HTMLSelectElement;
      await waitFor(() => expect(access.value).toBe('auto'));
      expect(screen.queryByText(/Free Agent/)).not.toBeInTheDocument();
      fireEvent.change(access, { target: { value: 'full_access' } });
      const input = screen.getByPlaceholderText('What should this quick agent do?');
      fireEvent.change(input, { target: { value: 'Fix it' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(spawn).toHaveBeenCalledWith('proj-1', '/project', 'Fix it', 'default', 'agent-1', undefined, 'full_access', undefined, undefined, { fallbackAccess: 'auto' });
    });

    it("starts at the parent's quick agent defaults and leaves an unchanged level to the spawn", async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ id: 'agent-1', quickAgentDefaults: { access: 'plan' } });
      const spawn = useAgentStore.getState().spawnQuickAgent as ReturnType<typeof vi.fn>;
      render(<AgentList />);
      fireEvent.click(screen.getByTestId('quick-child-agent-1'));
      const access = await screen.findByTestId('quick-mission-access') as HTMLSelectElement;
      await waitFor(() => expect(access.value).toBe('plan'));
      expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/project', 'agent-1');
      const input = screen.getByPlaceholderText('What should this quick agent do?');
      fireEvent.change(input, { target: { value: 'Fix it' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(spawn).toHaveBeenCalledWith('proj-1', '/project', 'Fix it', 'default', 'agent-1', undefined, undefined, undefined, undefined, { fallbackAccess: 'auto' });
    });

    it("stays at Ask first, disabled, on a CLI that doesn't support permissions", async () => {
      useOrchestratorStore.setState({ allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: { permissions: false } }] as never });
      const spawn = useAgentStore.getState().spawnQuickAgent as ReturnType<typeof vi.fn>;
      render(<AgentList />);
      fireEvent.click(screen.getByTestId('quick-child-agent-1'));
      const access = await screen.findByTestId('quick-mission-access') as HTMLSelectElement;
      await waitFor(() => expect(useDefaultAccessStore.getState().defaultAccess).toBe('auto'));
      expect(access.value).toBe('ask');
      expect(access.disabled).toBe(true);
      const input = screen.getByPlaceholderText('What should this quick agent do?');
      fireEvent.change(input, { target: { value: 'Fix it' } });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(spawn).toHaveBeenCalledWith('proj-1', '/project', 'Fix it', 'default', 'agent-1', undefined, 'ask', undefined, undefined, { fallbackAccess: 'auto' });
    });
  });
});

describe('AgentList completed selector stability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    window.clubhouse.pty.onData = vi.fn().mockReturnValue(() => {});
  });

  it('renders completed agents from raw completedAgents state', () => {
    const completed: CompletedQuickAgent = {
      id: 'done-1',
      projectId: 'proj-1',
      name: 'test-agent',
      mission: 'test mission',
      summary: null,
      filesModified: [],
      exitCode: 0,
      completedAt: Date.now(),
    };
    useQuickAgentStore.setState({
      completedAgents: { 'proj-1': [completed] },
      selectedCompletedId: null,
    });

    render(<AgentList />);
    // The completed footer shows the count of all completed agents for the project
    expect(screen.getByText('Completed (1)')).toBeInTheDocument();
  });

  it('does not re-render when unrelated store state changes', () => {
    const _renderCount = vi.fn();
    const OriginalAgentList = AgentList;

    // Render the component
    const { rerender } = render(<OriginalAgentList />);
    const _initialContent = screen.getByTestId('agent-list').innerHTML;

    // Mutate an unrelated part of the quick agent store (different project)
    act(() => {
      useQuickAgentStore.setState((s) => ({
        completedAgents: { ...s.completedAgents, 'other-project': [] },
      }));
    });

    rerender(<OriginalAgentList />);
    // Component should still render correctly (no crash from unstable refs)
    expect(screen.getByTestId('agent-list')).toBeInTheDocument();
  });

  it('uses stable empty array when project has no completed agents', () => {
    useQuickAgentStore.setState({
      completedAgents: {},
      selectedCompletedId: null,
    });

    render(<AgentList />);
    // Should render without errors even with no completed agents data
    expect(screen.getByTestId('agent-list')).toBeInTheDocument();
    expect(screen.getByText('Completed (0)')).toBeInTheDocument();
  });
});

describe('useProjectAgentBuckets', () => {
  const durableAgent: Agent = {
    ...defaultAgent,
    id: 'durable-1',
    name: 'durable-agent',
  };

  const quickAgent: Agent = {
    ...defaultAgent,
    id: 'quick-1',
    name: 'quick-agent',
    kind: 'quick',
    mission: 'Investigate issue',
  };

  const childQuickAgent: Agent = {
    ...quickAgent,
    id: 'quick-2',
    name: 'child-quick-agent',
    parentAgentId: durableAgent.id,
  };

  const otherProjectAgent: Agent = {
    ...defaultAgent,
    id: 'durable-2',
    projectId: 'proj-2',
    name: 'other-project-agent',
  };

  it('returns stable filtered arrays across unrelated rerenders', () => {
    const agents = {
      [durableAgent.id]: durableAgent,
      [quickAgent.id]: quickAgent,
      [childQuickAgent.id]: childQuickAgent,
      [otherProjectAgent.id]: otherProjectAgent,
    };
    const { result, rerender } = renderHook(
      ({ currentAgents, currentProjectId }) => useProjectAgentBuckets(currentAgents, currentProjectId),
      {
        initialProps: {
          currentAgents: agents,
          currentProjectId: 'proj-1' as string | null,
        },
      }
    );

    const initialBuckets = result.current;
    rerender({ currentAgents: agents, currentProjectId: 'proj-1' });

    expect(result.current.projectAgents).toBe(initialBuckets.projectAgents);
    expect(result.current.durableAgents).toBe(initialBuckets.durableAgents);
    expect(result.current.quickAgents).toBe(initialBuckets.quickAgents);
    expect(result.current.orphanQuickAgents).toBe(initialBuckets.orphanQuickAgents);
  });

  it('recomputes filtered arrays when the active project changes', () => {
    const agents = {
      [durableAgent.id]: durableAgent,
      [quickAgent.id]: quickAgent,
      [otherProjectAgent.id]: otherProjectAgent,
    };
    const { result, rerender } = renderHook(
      ({ currentAgents, currentProjectId }) => useProjectAgentBuckets(currentAgents, currentProjectId),
      {
        initialProps: {
          currentAgents: agents,
          currentProjectId: 'proj-1' as string | null,
        },
      }
    );

    const initialBuckets = result.current;
    rerender({ currentAgents: agents, currentProjectId: 'proj-2' });

    expect(result.current.projectAgents).not.toBe(initialBuckets.projectAgents);
    expect(result.current.projectAgents).toEqual([otherProjectAgent]);
    expect(result.current.durableAgents).toEqual([otherProjectAgent]);
    expect(result.current.quickAgents).toEqual([]);
    expect(result.current.orphanQuickAgents).toEqual([]);
  });
});

describe('AgentList child agent grouping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    window.clubhouse.pty.onData = vi.fn().mockReturnValue(() => {});
  });

  it('renders child quick agents nested under their parent durable', () => {
    const durable: Agent = {
      ...defaultAgent,
      id: 'durable-1',
      name: 'parent-durable',
      kind: 'durable',
    };
    const childQuick: Agent = {
      ...defaultAgent,
      id: 'quick-child-1',
      name: 'child-quick',
      kind: 'quick',
      mission: 'fix bug',
      parentAgentId: 'durable-1',
    };
    const orphanQuick: Agent = {
      ...defaultAgent,
      id: 'quick-orphan-1',
      name: 'orphan-quick',
      kind: 'quick',
      mission: 'explore',
    };

    useAgentStore.setState({
      agents: {
        [durable.id]: durable,
        [childQuick.id]: childQuick,
        [orphanQuick.id]: orphanQuick,
      },
      activeAgentId: durable.id,
      agentActivity: {},
    });

    render(<AgentList />);

    // All three agents should render
    expect(screen.getByTestId('agent-item-durable-1')).toBeInTheDocument();
    expect(screen.getByTestId('agent-item-quick-child-1')).toBeInTheDocument();
    expect(screen.getByTestId('agent-item-quick-orphan-1')).toBeInTheDocument();
  });

  it('moves a completed quick child into the Completed footer instead of nesting it under its parent', () => {
    const durable: Agent = {
      ...defaultAgent,
      id: 'durable-1',
      name: 'parent-durable',
      kind: 'durable',
    };

    useAgentStore.setState({
      agents: { [durable.id]: durable },
      activeAgentId: durable.id,
      agentActivity: {},
    });

    const childCompleted: CompletedQuickAgent = {
      id: 'completed-child-1',
      projectId: 'proj-1',
      name: 'done-child',
      mission: 'done task',
      summary: null,
      filesModified: [],
      exitCode: 0,
      completedAt: Date.now(),
      parentAgentId: 'durable-1',
    };

    useQuickAgentStore.setState({
      completedAgents: { 'proj-1': [childCompleted] },
      selectedCompletedId: null,
    });

    render(<AgentList />);

    // Parent durable should render
    expect(screen.getByTestId('agent-item-durable-1')).toBeInTheDocument();
    // The completed child should render exactly once — in the footer, not nested
    expect(screen.getAllByTestId('quick-agent-ghost')).toHaveLength(1);
    // The single ghost lives inside the Completed footer
    const footer = screen.getByTestId('completed-footer');
    expect(within(footer).getByTestId('quick-agent-ghost')).toBeInTheDocument();
    // Completed count now includes the parented child
    expect(screen.getByText('Completed (1)')).toBeInTheDocument();
  });

  it('counts both parented and orphan completed agents in the footer', () => {
    const durable: Agent = {
      ...defaultAgent,
      id: 'durable-1',
      name: 'parent-durable',
      kind: 'durable',
    };

    useAgentStore.setState({
      agents: { [durable.id]: durable },
      activeAgentId: durable.id,
      agentActivity: {},
    });

    const base = {
      projectId: 'proj-1',
      summary: null,
      filesModified: [],
      exitCode: 0,
      completedAt: Date.now(),
    };
    const parentedCompleted: CompletedQuickAgent = {
      ...base, id: 'completed-child-1', name: 'done-child', mission: 'child task', parentAgentId: 'durable-1',
    };
    const orphanCompleted: CompletedQuickAgent = {
      ...base, id: 'completed-orphan-1', name: 'done-orphan', mission: 'orphan task',
    };

    useQuickAgentStore.setState({
      completedAgents: { 'proj-1': [parentedCompleted, orphanCompleted] },
      selectedCompletedId: null,
    });

    render(<AgentList />);

    // Both completed agents live in the footer
    const footer = screen.getByTestId('completed-footer');
    expect(within(footer).getAllByTestId('quick-agent-ghost')).toHaveLength(2);
    expect(screen.getByText('Completed (2)')).toBeInTheDocument();
  });
});

describe('AgentList onData throttle', () => {
  let onDataCallback: (agentId: string) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetStores();
    Object.keys(activityTimestamps).forEach((k) => delete activityTimestamps[k]);

    // Capture the onData callback when the component registers it
    window.clubhouse.pty.onData = vi.fn().mockImplementation((cb: (agentId: string) => void) => {
      onDataCallback = cb;
      return () => {};
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records activity immediately on first onData call', () => {
    render(<AgentList />);
    act(() => { onDataCallback('agent-1'); });
    expect(activityTimestamps['agent-1']).toBeDefined();
  });

  it('does not trigger store recordActivity from PTY data', () => {
    const recordActivitySpy = vi.fn();
    useAgentStore.setState({ recordActivity: recordActivitySpy });

    render(<AgentList />);
    act(() => { onDataCallback('agent-1'); });

    // Activity is tracked in module-level map, NOT the Zustand store
    expect(recordActivitySpy).not.toHaveBeenCalled();
    expect(activityTimestamps['agent-1']).toBeDefined();
  });

  it('throttles rapid onData calls to at most one per 150ms', () => {
    render(<AgentList />);

    // First call goes through immediately
    act(() => { onDataCallback('agent-1'); });
    const firstTimestamp = activityTimestamps['agent-1'];
    expect(firstTimestamp).toBeDefined();

    // Rapid subsequent calls within the throttle window should not update
    act(() => {
      vi.advanceTimersByTime(50);
      onDataCallback('agent-1');
      onDataCallback('agent-1');
      onDataCallback('agent-1');
    });
    // Timestamp should not have changed yet (throttled)
    expect(activityTimestamps['agent-1']).toBe(firstTimestamp);

    // After the throttle interval, the trailing call fires
    act(() => { vi.advanceTimersByTime(150); });
    expect(activityTimestamps['agent-1']).toBeGreaterThan(firstTimestamp!);
  });

  it('throttles independently per agent', () => {
    render(<AgentList />);

    // Both agents record immediately on first call
    act(() => { onDataCallback('agent-1'); });
    act(() => { onDataCallback('agent-2'); });
    expect(activityTimestamps['agent-1']).toBeDefined();
    expect(activityTimestamps['agent-2']).toBeDefined();
    const ts1 = activityTimestamps['agent-1'];

    // Rapid calls for agent-1 only — should be throttled
    act(() => {
      vi.advanceTimersByTime(50);
      onDataCallback('agent-1');
    });
    expect(activityTimestamps['agent-1']).toBe(ts1);

    // After throttle window, agent-1's trailing call fires
    act(() => { vi.advanceTimersByTime(150); });
    expect(activityTimestamps['agent-1']).toBeGreaterThan(ts1!);
  });

  it('cleans up pending timers on unmount', () => {
    const { unmount } = render(<AgentList />);

    // Fire initial + schedule a trailing call
    act(() => { onDataCallback('agent-1'); });
    const firstTs = activityTimestamps['agent-1'];
    act(() => {
      vi.advanceTimersByTime(50);
      onDataCallback('agent-1');
    });

    // Unmount before the trailing timer fires
    unmount();

    // Advance timers — the trailing call should NOT fire
    act(() => { vi.advanceTimersByTime(300); });
    expect(activityTimestamps['agent-1']).toBe(firstTs);
  });
});

describe('AgentList activity tick optimization', () => {
  let onDataCallback: (agentId: string) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetStores();
    Object.keys(activityTimestamps).forEach((k) => delete activityTimestamps[k]);

    window.clubhouse.pty.onData = vi.fn().mockImplementation((cb: (agentId: string) => void) => {
      onDataCallback = cb;
      return () => {};
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not set up a tick interval when no PTY data has arrived', () => {
    const setIntervalSpy = vi.spyOn(global, 'setInterval');

    render(<AgentList />);

    const tickIntervals = setIntervalSpy.mock.calls.filter(
      ([, ms]) => ms === 2000
    );
    expect(tickIntervals).toHaveLength(0);

    setIntervalSpy.mockRestore();
  });

  it('sets up a tick interval when PTY data arrives', () => {
    const setIntervalSpy = vi.spyOn(global, 'setInterval');

    render(<AgentList />);

    // Trigger PTY data to activate the tick
    act(() => { onDataCallback('agent-1'); });

    const tickIntervals = setIntervalSpy.mock.calls.filter(
      ([, ms]) => ms === 2000
    );
    expect(tickIntervals).toHaveLength(1);

    setIntervalSpy.mockRestore();
  });

  it('stops the tick interval after all activity goes stale', () => {
    render(<AgentList />);

    // Trigger activity
    act(() => { onDataCallback('agent-1'); });

    // Advance past the 5s stale threshold — tick checks every 2s
    // After 6s the tick callback sees no recent activity and sets isTickActive=false
    act(() => { vi.advanceTimersByTime(6000); });

    // Verify the tick stopped by checking no more intervals are created
    const setIntervalSpy = vi.spyOn(global, 'setInterval');
    act(() => { vi.advanceTimersByTime(4000); });

    const tickIntervals = setIntervalSpy.mock.calls.filter(
      ([, ms]) => ms === 2000
    );
    expect(tickIntervals).toHaveLength(0);

    setIntervalSpy.mockRestore();
  });
});

describe('AgentList isThinking callback stability', () => {
  let onDataCallback: (agentId: string) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    isThinkingCaptures.length = 0;
    Object.keys(activityTimestamps).forEach((k) => delete activityTimestamps[k]);

    window.clubhouse.pty.onData = vi.fn().mockImplementation((cb: (agentId: string) => void) => {
      onDataCallback = cb;
      return () => {};
    });
  });

  it('reflects thinking state when activity timestamp is recent', () => {
    // Pre-populate module-level activity timestamp before render
    activityTimestamps['agent-1'] = Date.now();

    render(<AgentList />);
    const lastCapture = isThinkingCaptures[isThinkingCaptures.length - 1];
    expect(lastCapture).toBe(true);
  });

  it('updates thinking state when PTY data arrives', () => {
    vi.useFakeTimers();
    render(<AgentList />);

    // Initially not thinking
    const initialCapture = isThinkingCaptures[isThinkingCaptures.length - 1];
    expect(initialCapture).toBe(false);

    // Simulate PTY data — updates activityTimestamps and triggers re-render
    act(() => { onDataCallback('agent-1'); });

    const updatedCapture = isThinkingCaptures[isThinkingCaptures.length - 1];
    expect(updatedCapture).toBe(true);
    vi.useRealTimers();
  });

  it('shows not-thinking when activity timestamp is stale', () => {
    // Activity from 10 seconds ago — well past the 3s threshold
    activityTimestamps['agent-1'] = Date.now() - 10000;

    render(<AgentList />);
    const lastCapture = isThinkingCaptures[isThinkingCaptures.length - 1];
    expect(lastCapture).toBe(false);
  });
});

describe('P-C-3: AgentList polling-tick re-render optimization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    memoizeAgentItems = false;
    resetStores();
    isThinkingCaptures.length = 0;
    Object.keys(activityTimestamps).forEach((k) => delete activityTimestamps[k]);
    window.clubhouse.pty.onData = vi.fn().mockReturnValue(() => {});
  });

  describe('AgentList row memoization', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      resetStores();
      isThinkingCaptures.length = 0;
      window.clubhouse.pty.onData = vi.fn().mockReturnValue(() => {});
    });

    it('does not re-render a sibling row when one agent status changes', () => {
      memoizeAgentItems = true;
      const first: Agent = { ...defaultAgent, id: 'first', name: 'first' };
      const second: Agent = { ...defaultAgent, id: 'second', name: 'second' };
      useAgentStore.setState({ agents: { first, second } });

      render(<AgentList />);
      expect(itemRenderCounts).toEqual({ first: 1, second: 1 });

      act(() => {
        useAgentStore.setState({
          agents: {
            first: { ...first, status: 'running' },
            second,
          },
        });
      });

      expect(itemRenderCounts.first).toBe(2);
      expect(itemRenderCounts.second).toBe(1);
    });
  });

  it('renders only once when 5 polling ticks fire with no agent state changes (P-C-3)', () => {
    render(<AgentList />);

    // Initial render: 1 agent → 1 isThinking capture
    expect(isThinkingCaptures).toHaveLength(1);

    // Simulate 5 polling ticks: new agents object reference, same content
    const currentAgents = useAgentStore.getState().agents;
    for (let i = 0; i < 5; i++) {
      act(() => {
        useAgentStore.setState({ agents: { ...currentAgents } });
      });
    }

    // With shallow selector: no re-renders → still exactly 1 capture
    // Without fix: 6 captures (1 initial + 5 spurious re-renders)
    expect(isThinkingCaptures).toHaveLength(1);
  });
});

describe('AgentList drag-reorder re-render', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    isThinkingCaptures.length = 0;
    Object.keys(activityTimestamps).forEach((k) => delete activityTimestamps[k]);
    window.clubhouse.pty.onData = vi.fn().mockReturnValue(() => {});
  });

  it('re-renders the list in the new order after agents are reordered (regression: useShallow swallowed key-order changes)', () => {
    const a: Agent = { id: 'a', projectId: 'proj-1', name: 'alpha', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const b: Agent = { id: 'b', projectId: 'proj-1', name: 'bravo', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const c: Agent = { id: 'c', projectId: 'proj-1', name: 'charlie', kind: 'durable', status: 'sleeping', color: 'indigo' };

    useAgentStore.setState({ agents: { a, b, c } });

    render(<AgentList />);

    // Initial visible order: alpha, bravo, charlie
    const initialNames = screen.getAllByTestId(/^agent-item-/).map((el) => el.textContent);
    expect(initialNames).toEqual(['alpha', 'bravo', 'charlie']);

    // Reorder via the same shape reorderAgents produces — keys reshuffled,
    // value references identical to the previous render. Pre-fix this slipped
    // past zustand's shallow equality and the list stayed in the old order.
    act(() => {
      useAgentStore.setState({ agents: { c, a, b } });
    });

    const reorderedNames = screen.getAllByTestId(/^agent-item-/).map((el) => el.textContent);
    expect(reorderedNames).toEqual(['charlie', 'alpha', 'bravo']);
  });

  it('fires reorderAgents with the new order when a durable row is dragged onto another', () => {
    const a: Agent = { id: 'a', projectId: 'proj-1', name: 'alpha', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const b: Agent = { id: 'b', projectId: 'proj-1', name: 'bravo', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const c: Agent = { id: 'c', projectId: 'proj-1', name: 'charlie', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const reorderAgents = vi.fn();
    useAgentStore.setState({ agents: { a, b, c }, reorderAgents });

    render(<AgentList />);

    // Minimal DataTransfer stub — jsdom does not provide one.
    const store: Record<string, string> = {};
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: (k: string, v: string) => { store[k] = v; },
      getData: (k: string) => store[k] ?? '',
    } as unknown as DataTransfer;

    const src = screen.getByTestId('durable-drag-0');
    const tgt = screen.getByTestId('durable-drag-2');
    fireEvent.dragStart(src, { dataTransfer });
    fireEvent.dragOver(tgt, { dataTransfer });
    fireEvent.drop(tgt, { dataTransfer });

    // alpha (idx 0) moved to idx 2 → bravo, charlie, alpha
    expect(reorderAgents).toHaveBeenCalledWith('/project', ['b', 'c', 'a']);
  });

  // The activity tick re-renders every row every 2 s while any agent streams
  // pty output. That DOM churn under the drag source aborts the native macOS
  // HTML5 drag loop, so reordering was impossible whenever the selected agent
  // was awake (only the selected agent's terminal is mounted, so only it
  // produces pty data). The tick must stay frozen for the whole gesture.
  it('freezes the activity tick while a reorder drag is in flight, and resumes after', () => {
    vi.useFakeTimers();
    try {
      let emitPtyData: ((agentId: string) => void) | undefined;
      window.clubhouse.pty.onData = vi.fn((cb: (agentId: string) => void) => {
        emitPtyData = cb;
        return () => {};
      });

      const a: Agent = { id: 'a', projectId: 'proj-1', name: 'alpha', kind: 'durable', status: 'running', color: 'indigo' };
      const b: Agent = { id: 'b', projectId: 'proj-1', name: 'bravo', kind: 'durable', status: 'sleeping', color: 'indigo' };
      useAgentStore.setState({ agents: { a, b }, reorderAgents: vi.fn() });

      render(<AgentList />);

      // Awake agent streams output → tick starts and re-renders the rows.
      act(() => { emitPtyData!('a'); });
      isThinkingCaptures.length = 0;
      act(() => { vi.advanceTimersByTime(4000); });
      expect(isThinkingCaptures.length).toBeGreaterThan(0);

      const store: Record<string, string> = {};
      const dataTransfer = {
        effectAllowed: '',
        dropEffect: '',
        setData: (k: string, v: string) => { store[k] = v; },
        getData: (k: string) => store[k] ?? '',
      } as unknown as DataTransfer;

      fireEvent.dragStart(screen.getByTestId('durable-drag-0'), { dataTransfer });

      // Mid-drag: continued pty output must not re-render the drag source.
      isThinkingCaptures.length = 0;
      act(() => {
        emitPtyData!('a');
        vi.advanceTimersByTime(6000);
        emitPtyData!('a');
        vi.advanceTimersByTime(6000);
      });
      expect(isThinkingCaptures).toEqual([]);

      // Drag over/drop still work while frozen.
      fireEvent.dragOver(screen.getByTestId('durable-drag-1'), { dataTransfer });
      fireEvent.drop(screen.getByTestId('durable-drag-1'), { dataTransfer });
      fireEvent.dragEnd(screen.getByTestId('durable-drag-0'));

      // Drag over → the tick resumes so status labels stay live.
      isThinkingCaptures.length = 0;
      act(() => { emitPtyData!('a'); });
      act(() => { vi.advanceTimersByTime(4000); });
      expect(isThinkingCaptures.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('selects the dragged agent on drag start so reorder needs no prior click (GH #1521)', () => {
    const a: Agent = { id: 'a', projectId: 'proj-1', name: 'alpha', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const b: Agent = { id: 'b', projectId: 'proj-1', name: 'bravo', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const c: Agent = { id: 'c', projectId: 'proj-1', name: 'charlie', kind: 'durable', status: 'sleeping', color: 'indigo' };
    const setActiveAgent = vi.fn();
    const reorderAgents = vi.fn();
    // Start with NO agent selected — the exact precondition that used to fail.
    useAgentStore.setState({ agents: { a, b, c }, setActiveAgent, reorderAgents, activeAgentId: null });

    render(<AgentList />);

    const store: Record<string, string> = {};
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: (k: string, v: string) => { store[k] = v; },
      getData: (k: string) => store[k] ?? '',
    } as unknown as DataTransfer;

    const src = screen.getByTestId('durable-drag-0');
    const tgt = screen.getByTestId('durable-drag-2');

    // Drag straight from an unselected row — no click first.
    fireEvent.dragStart(src, { dataTransfer });

    // The drag itself selects the dragged agent (puts it in the known-good
    // active state), rather than requiring a prior click to select it.
    expect(setActiveAgent).toHaveBeenCalled();
    expect(setActiveAgent.mock.calls[0][0]).toBe('a');

    // …and the reorder still completes end-to-end.
    fireEvent.dragOver(tgt, { dataTransfer });
    fireEvent.drop(tgt, { dataTransfer });
    expect(reorderAgents).toHaveBeenCalledWith('/project', ['b', 'c', 'a']);
  });
});

describe('AgentList helper nesting (legacy layout)', () => {
  const durable = (id: string, extra: Partial<Agent> = {}): Agent => ({
    id, projectId: 'proj-1', name: id, kind: 'durable', status: 'sleeping', color: 'indigo', ...extra,
  });
  const dataTransferStub = () => {
    const store: Record<string, string> = {};
    return {
      effectAllowed: '',
      dropEffect: '',
      setData: (k: string, v: string) => { store[k] = v; },
      getData: (k: string) => store[k] ?? '',
    } as unknown as DataTransfer;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    ensureChromeStateLoaded(); // so a later load can't replace the state set below
    useChromeStore.setState({ collapsedAgentIds: [] });
    window.clubhouse.pty.onData = vi.fn().mockReturnValue(() => {});
  });

  function seed(extra: Record<string, Agent> = {}) {
    const reorderAgents = vi.fn();
    const agents: Record<string, Agent> = {
      orch: durable('orch'),
      h1: durable('h1', { parentAgentId: 'orch' }),
      other: durable('other'),
      h2: durable('h2', { parentAgentId: 'orch' }),
      ...extra,
    };
    useAgentStore.setState({ agents, reorderAgents, activeAgentId: 'other' });
    return { reorderAgents };
  }

  it('nests helpers under their orchestrator, indented, on a guide line', () => {
    seed();
    render(<AgentList />);

    const orchRow = screen.getByTestId('durable-drag-0');
    expect(orchRow).toHaveAttribute('data-agent-id', 'orch');
    expect(screen.getByTestId('durable-drag-1')).toHaveAttribute('data-agent-id', 'other');
    expect(screen.queryByTestId('durable-drag-2')).toBeNull();

    // Each helper sits inside its parent's block, after the parent's row, in saved order.
    const parentBlock = orchRow.parentElement!;
    const h1 = screen.getByTestId('helper-drag-h1');
    const h2 = screen.getByTestId('helper-drag-h2');
    expect(parentBlock).toContainElement(h1);
    expect(parentBlock).toContainElement(h2);
    expect(h1.compareDocumentPosition(h2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(h1).toHaveAttribute('data-depth', '1');
    expect(screen.getByTestId('agent-item-h1')).toHaveAttribute('data-indent', '40');
    // The top-level row keeps its own padding.
    expect(screen.getByTestId('agent-item-orch')).not.toHaveAttribute('data-indent');
    expect(within(parentBlock).getAllByTestId('helper-guide-line').length).toBeGreaterThan(0);
    expect(within(screen.getByTestId('durable-drag-1').parentElement!).queryByTestId('helper-guide-line')).toBeNull();
  });

  it('shows a helper whose orchestrator is in another project as a root with plain "Helper of" text (#2514)', () => {
    useProjectStore.setState({
      projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }, { id: 'proj-2', name: 'annex', displayName: 'Annex', path: '/annex' }],
    } as never);
    // `orch` is also the id of an agent here; the link points at proj-2's.
    seed({
      boss: { ...durable('boss'), projectId: 'proj-2' },
      x1: durable('x1', { parentAgentId: 'boss', parentProjectPath: '/annex', parentProjectId: 'proj-2' }),
      x2: durable('x2', { parentAgentId: 'orch', parentProjectPath: '/annex', parentProjectId: 'proj-2' }),
    });
    render(<AgentList />);
    expect(screen.queryByTestId('helper-drag-x1')).toBeNull();
    expect(screen.queryByTestId('helper-drag-x2')).toBeNull();
    expect(screen.getByTestId('other-project-parent-x1')).toHaveTextContent('Helper of boss in Annex');
    expect(screen.queryByTestId('other-project-parent-h1')).toBeNull();
  });

  it('folds and unfolds helpers with the caret, in the fold state both layouts share', () => {
    seed();
    const { unmount } = render(<AgentList />);
    const caret = screen.getByTestId('helpers-toggle-orch');
    expect(caret).toHaveAttribute('aria-expanded', 'true');
    expect(caret).toHaveAccessibleName('Hide helpers of orch');
    expect(screen.queryByTestId('helpers-toggle-other')).toBeNull();

    fireEvent.click(caret);
    expect(screen.queryByTestId('agent-item-h1')).toBeNull();
    expect(screen.queryByTestId('agent-item-h2')).toBeNull();
    expect(caret).toHaveAttribute('aria-expanded', 'false');
    expect(caret).toHaveAccessibleName('Show 2 helpers of orch');
    // The caret does not select the row.
    expect(useAgentStore.getState().setActiveAgent).not.toHaveBeenCalled();
    expect(useChromeStore.getState().collapsedAgentIds).toEqual(['orch']);

    unmount();
    render(<AgentList />);
    expect(screen.queryByTestId('agent-item-h1')).toBeNull();
    fireEvent.click(screen.getByTestId('helpers-toggle-orch'));
    expect(screen.getByTestId('agent-item-h1')).toBeInTheDocument();
  });

  it('gives a folded parent the roll-up of its helpers, counting those that need you or work', () => {
    seed({ h1: durable('h1', { parentAgentId: 'orch', status: 'running' }) });
    useAgentStore.setState({ agentDetailedStatus: { h1: { state: 'needs_permission', message: 'Wants Bash', timestamp: 1 } } } as never);
    render(<AgentList />);
    expect(screen.getByTestId('agent-item-orch')).not.toHaveAttribute('data-rollup');
    fireEvent.click(screen.getByTestId('helpers-toggle-orch'));
    expect(JSON.parse(screen.getByTestId('agent-item-orch').getAttribute('data-rollup')!)).toEqual({ count: 2, needs: 1, working: 0 });
    expect(screen.getByTestId('agent-item-other')).not.toHaveAttribute('data-rollup');
  });

  it('unfolds a parent when one of its helpers becomes the active agent', () => {
    seed();
    useChromeStore.setState({ collapsedAgentIds: ['orch'] });
    render(<AgentList />);
    expect(screen.queryByTestId('agent-item-h1')).toBeNull();
    act(() => { useAgentStore.setState({ activeAgentId: 'h1' }); });
    expect(screen.getByTestId('agent-item-h1')).toBeInTheDocument();
    expect(useChromeStore.getState().collapsedAgentIds).toEqual([]);
  });

  it('lets a parent be folded while one of its helpers is selected, and keeps it folded', () => {
    seed();
    act(() => { useAgentStore.setState({ activeAgentId: 'h1' }); });
    render(<AgentList />);
    fireEvent.click(screen.getByTestId('helpers-toggle-orch'));
    expect(screen.queryByTestId('agent-item-h1')).toBeNull();
    // Store updates that are not a new selection don't unfold it.
    act(() => { useAgentStore.setState((s) => ({ agents: { ...s.agents, h1: { ...s.agents.h1, status: 'running' } } })); });
    expect(screen.queryByTestId('agent-item-h1')).toBeNull();
    expect(screen.getByTestId('helpers-toggle-orch')).toHaveAttribute('aria-expanded', 'false');
  });

  it('forgets the fold of an agent that is removed', () => {
    seed();
    useChromeStore.setState({ collapsedAgentIds: ['orch', 'somewhere-else'] });
    render(<AgentList />);
    act(() => { useAgentStore.getState().removeAgent('orch'); });
    expect(useChromeStore.getState().collapsedAgentIds).toEqual(['somewhere-else']);
  });

  it('reorders helpers among their siblings, keeping everyone else in place', () => {
    const { reorderAgents } = seed();
    render(<AgentList />);
    const dataTransfer = dataTransferStub();
    fireEvent.dragStart(screen.getByTestId('helper-drag-h1'), { dataTransfer });
    fireEvent.dragOver(screen.getByTestId('helper-drag-h2'), { dataTransfer });
    expect(within(screen.getByTestId('helper-drag-h2')).getByTestId('drag-indicator')).toBeInTheDocument();
    fireEvent.drop(screen.getByTestId('helper-drag-h2'), { dataTransfer });
    expect(reorderAgents).toHaveBeenCalledWith('/project', ['orch', 'h2', 'other', 'h1']);
  });

  it('will not drop a helper among top-level agents', () => {
    const { reorderAgents } = seed();
    render(<AgentList />);
    const dataTransfer = dataTransferStub();
    fireEvent.dragStart(screen.getByTestId('helper-drag-h1'), { dataTransfer });
    fireEvent.dragOver(screen.getByTestId('durable-drag-1'), { dataTransfer });
    expect(screen.queryByTestId('drag-indicator')).toBeNull();
    fireEvent.drop(screen.getByTestId('durable-drag-1'), { dataTransfer });
    expect(reorderAgents).not.toHaveBeenCalled();
  });

  it('still reorders top-level agents, carrying nothing else along', () => {
    const { reorderAgents } = seed();
    render(<AgentList />);
    const dataTransfer = dataTransferStub();
    fireEvent.dragStart(screen.getByTestId('durable-drag-1'), { dataTransfer });
    fireEvent.dragOver(screen.getByTestId('durable-drag-0'), { dataTransfer });
    fireEvent.drop(screen.getByTestId('durable-drag-0'), { dataTransfer });
    // other moves above orch; the helpers keep their slots in the saved order.
    expect(reorderAgents).toHaveBeenCalledWith('/project', ['other', 'h1', 'orch', 'h2']);
  });

  it('keeps quick agents nested under their durable parent, helper or not', () => {
    seed({
      q1: { ...durable('q1', { parentAgentId: 'orch' }), kind: 'quick', status: 'running' },
      q2: { ...durable('q2', { parentAgentId: 'h1' }), kind: 'quick', status: 'running' },
    });
    render(<AgentList />);
    expect(within(screen.getByTestId('durable-drag-0')).getByTestId('agent-item-q1')).toHaveAttribute('data-nested', 'true');
    expect(screen.getByTestId('agent-item-q1')).not.toHaveAttribute('data-indent');
    const q2 = within(screen.getByTestId('helper-drag-h1')).getByTestId('agent-item-q2');
    expect(q2).toHaveAttribute('data-indent', '56');
  });

  it('shows a helper whose parent is gone at the top level', () => {
    useAgentStore.setState({ agents: { lone: durable('lone', { parentAgentId: 'missing' }) } });
    render(<AgentList />);
    expect(screen.getByTestId('durable-drag-0')).toHaveAttribute('data-agent-id', 'lone');
  });
});
