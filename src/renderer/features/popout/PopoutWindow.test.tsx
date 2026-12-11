import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { PopoutWindow } from './PopoutWindow';

const { startAnnex, stopAnnex } = vi.hoisted(() => ({ startAnnex: vi.fn(), stopAnnex: vi.fn() }));
vi.mock('../../stores/annexClientStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/annexClientStore')>(),
  initAnnexClientListener: () => { startAnnex(); return stopAnnex; },
}));

const noop = () => {};

const { mockLoadTheme } = vi.hoisted(() => ({ mockLoadTheme: vi.fn() }));
vi.mock('../../stores/themeStore', () => ({
  useThemeStore: (selector: (s: any) => any) => selector({
    loadTheme: mockLoadTheme,
  }),
}));

// Shared mock state. vi.mock factories are hoisted so we declare at module
// scope with `vi.hoisted` so the mock can safely reference it.
const { mockAgentState, mockSetState } = vi.hoisted(() => ({
  mockAgentState: {
    agents: {} as Record<string, any>,
    agentDetailedStatus: {} as Record<string, any>,
    agentIcons: {} as Record<string, string>,
  },
  mockSetState: vi.fn(),
}));

// Releasing chat state subscribes to the real stores, which these tests mock.
vi.mock('../../stores/chatRelease', () => ({ initChatRelease: () => () => {} }));
vi.mock('../../stores/agentStore', () => ({
  useAgentStore: Object.assign(
    (selector: (s: any) => any) => selector(mockAgentState),
    {
      getState: () => ({
        agents: mockAgentState.agents,
        agentDetailedStatus: mockAgentState.agentDetailedStatus,
        agentIcons: mockAgentState.agentIcons,
        handleHookEvent: vi.fn(),
        updateAgentStatus: vi.fn(),
      }),
      setState: mockSetState,
    },
  ),
}));

vi.mock('./PopoutCanvasView', () => ({
  PopoutCanvasView: () => <div data-testid="popout-canvas-view" />,
}));

vi.mock('./PopoutAgentView', () => ({
  PopoutAgentView: ({ agentId }: { agentId?: string }) => (
    <div data-testid="popout-agent-view">{agentId}</div>
  ),
}));

describe('PopoutWindow', () => {
  let getAgentStateMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockAgentState.agents = {};
    mockAgentState.agentDetailedStatus = {};
    mockAgentState.agentIcons = {};
    mockSetState.mockReset();
    getAgentStateMock = vi.fn().mockResolvedValue({
      agents: { 'a1': { id: 'a1', name: 'test', status: 'running', kind: 'durable', projectId: 'p1', color: 'red' } },
      agentDetailedStatus: { 'a1': { state: 'idle', message: 'Thinking', timestamp: 1 } },
      agentIcons: { 'a1': 'data:image/png;base64,...' },
    });
    window.clubhouse.pty.onExit = vi.fn().mockReturnValue(noop);
    window.clubhouse.pty.onData = vi.fn().mockReturnValue(noop);
    window.clubhouse.agent.onHookEvent = vi.fn().mockReturnValue(noop);
    window.clubhouse.window.getAgentState = getAgentStateMock;
    window.clubhouse.window.onAgentStateChanged = vi.fn().mockReturnValue(noop);
    window.clubhouse.window.getPopoutParams = vi.fn().mockReturnValue({
      type: 'agent',
      agentId: 'a1',
      projectId: 'proj-1',
    });
  });

  it('subscribes to remote state for a popout and cleans it up', async () => {
    startAnnex.mockClear(); stopAnnex.mockClear();
    const view = render(<PopoutWindow />);
    await waitFor(() => expect(startAnnex).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(stopAnnex).toHaveBeenCalledTimes(1);
  });

  it('re-reads the theme when main says it changed, until unmounted (#1662)', async () => {
    let notify: () => void = noop;
    const unsubscribe = vi.fn<() => void>();
    window.clubhouse.app.onThemeChanged = vi.fn((listener: () => void) => {
      notify = listener;
      return unsubscribe;
    });
    mockLoadTheme.mockClear();

    const view = render(<PopoutWindow />);
    await screen.findByTestId('popout-agent-view');
    expect(mockLoadTheme).toHaveBeenCalledTimes(1);

    act(() => notify());
    expect(mockLoadTheme).toHaveBeenCalledTimes(2);

    view.unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('has a bare title bar with the agent name in the new layout', async () => {
    const { useChromeFlagStore } = await import('../../chrome/chromeFlag');
    useChromeFlagStore.setState({ enabled: true });
    try {
      mockAgentState.agents = { a1: { id: 'a1', name: 'snazzy-fox' } } as never;
      render(<PopoutWindow />);
      expect(screen.getByTestId('popout-title').textContent).toBe('snazzy-fox');
      expect(screen.getByTestId('popout-title-bar').className).not.toContain('justify-center');
    } finally {
      useChromeFlagStore.setState({ enabled: false });
    }
  });

  it('names the agent in the legacy title bar too, with the flag off', () => {
    mockAgentState.agents = { a1: { id: 'a1', name: 'snazzy-fox' } } as never;
    render(<PopoutWindow />);
    expect(screen.getByTestId('popout-title').textContent).toBe('snazzy-fox');
    expect(screen.getByTestId('popout-agent-name').textContent).toBe('snazzy-fox');
  });

  it('puts Show in main window and Stop in the title bar once synced', async () => {
    mockAgentState.agents = { a1: { id: 'a1', name: 'snazzy-fox', status: 'running', kind: 'durable' } } as never;
    render(<PopoutWindow />);
    const bar = screen.getByTestId('popout-title-bar');
    await waitFor(() => expect(bar.querySelector('[data-testid="popout-view-button"]')).not.toBeNull());
    expect(bar.querySelector('[data-testid="popout-stop-button"]')).not.toBeNull();
  });

  it('shows the canvas name in a canvas popout', () => {
    window.clubhouse.window.getPopoutParams = vi.fn().mockReturnValue({ type: 'canvas', canvasId: 'c1', title: 'Chrome redesign' });
    render(<PopoutWindow />);
    expect(screen.getByTestId('popout-title').textContent).toBe('Chrome redesign');
    expect(screen.queryByTestId('popout-actions')).not.toBeInTheDocument();
  });

  it('listens for chat events while open and stops on close, and loads provider names', async () => {
    const unsubscribe = vi.fn();
    window.clubhouse.chat.onEvent = vi.fn(() => unsubscribe);
    const getOrchestrators = vi.fn(async () => []);
    window.clubhouse.agent.getOrchestrators = getOrchestrators as typeof window.clubhouse.agent.getOrchestrators;
    const view = render(<PopoutWindow />);
    await screen.findByTestId('popout-agent-view');
    expect(window.clubhouse.chat.onEvent).toHaveBeenCalledTimes(1);
    expect(getOrchestrators).toHaveBeenCalled();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps the Dispatcher\'s state from main, so its chat agent resolves there (#3235)', async () => {
    const { useDispatcherStore, isDispatcherAgent } = await import('../dispatcher/dispatcherStore');
    const ON = { enabled: true, flagOn: true, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir', config: null };
    let push: (state: unknown) => void = noop;
    const get = vi.spyOn(window.clubhouse.dispatcher, 'get').mockResolvedValue(ON as never);
    const onChanged = vi.spyOn(window.clubhouse.dispatcher, 'onChanged').mockImplementation(((cb: (state: unknown) => void) => { push = cb; return noop; }) as never);
    window.clubhouse.window.getPopoutParams = vi.fn().mockReturnValue({ type: 'agent', agentId: 'disp', projectId: '__dispatcher__' });
    try {
      render(<PopoutWindow />);
      expect((await screen.findByTestId('popout-agent-view')).textContent).toBe('disp');
      await waitFor(() => expect(useDispatcherStore.getState().project?.path).toBe('dispatcher-dir'));
      expect(isDispatcherAgent({ id: 'disp', projectId: 'some-folder' })).toBe(true);
      act(() => push({ ...ON, enabled: false, running: false }));
      await waitFor(() => expect(useDispatcherStore.getState().project).toBeNull());
    } finally {
      get.mockRestore();
      onChanged.mockRestore();
      useDispatcherStore.setState({ state: null, project: null });
    }
  });

  it('shows syncing message while loading state', () => {
    // Delay resolution to keep loading state visible
    getAgentStateMock.mockReturnValue(new Promise(() => {}));

    render(<PopoutWindow />);
    expect(screen.getByText('Syncing agent state...')).toBeInTheDocument();
  });

  it('requests agent state from main window on mount', async () => {
    render(<PopoutWindow />);
    expect(getAgentStateMock).toHaveBeenCalledTimes(1);
  });

  it('hydrates agent store with snapshot from main window', async () => {
    render(<PopoutWindow />);
    await waitFor(() => {
      expect(mockSetState).toHaveBeenCalled();
    });

    const setStateCall = mockSetState.mock.calls[0][0];
    expect(setStateCall.agents).toHaveProperty('a1');
    expect(setStateCall.agentDetailedStatus).toHaveProperty('a1');
    expect(setStateCall.agentIcons).toHaveProperty('a1');
  });

  it('subscribes to hook events on mount', async () => {
    render(<PopoutWindow />);
    expect(window.clubhouse.agent.onHookEvent).toHaveBeenCalled();
  });

  it('subscribes to pty exit events on mount', async () => {
    render(<PopoutWindow />);
    expect(window.clubhouse.pty.onExit).toHaveBeenCalled();
  });

  it('shows an unsupported message for the removed hub pop-out type', async () => {
    window.clubhouse.window.getPopoutParams = vi.fn().mockReturnValue({ type: 'hub', projectId: 'proj-1' });
    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByText('Unsupported pop-out type')).toBeInTheDocument();
    });
  });

  it('renders agent view when type is agent', async () => {
    (window.clubhouse.window.getPopoutParams as any).mockReturnValue({
      type: 'agent',
      agentId: 'a1',
      projectId: 'proj-1',
    });

    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByTestId('popout-agent-view')).toBeInTheDocument();
    });
  });

  it('shows invalid config message when params are null', () => {
    (window.clubhouse.window.getPopoutParams as any).mockReturnValue(null);

    render(<PopoutWindow />);
    expect(screen.getByText('Invalid pop-out configuration')).toBeInTheDocument();
  });

  it('still renders on snapshot failure', async () => {
    getAgentStateMock.mockRejectedValue(new Error('IPC failed'));

    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByTestId('popout-agent-view')).toBeInTheDocument();
    });
  });

  it('subscribes to agent state broadcasts on mount', async () => {
    render(<PopoutWindow />);
    expect(window.clubhouse.window.onAgentStateChanged).toHaveBeenCalled();
  });

  it('updates agent store when broadcast arrives', async () => {
    let stateCallback: (state: any) => void = () => {};
    (window.clubhouse.window.onAgentStateChanged as any).mockImplementation((cb: any) => {
      stateCallback = cb;
      return noop;
    });

    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByTestId('popout-agent-view')).toBeInTheDocument();
    });

    mockSetState.mockClear();

    // Simulate a broadcast
    stateCallback({
      agents: { 'a2': { id: 'a2', name: 'new-agent', status: 'running', kind: 'durable', projectId: 'p1', color: 'green' } },
      agentDetailedStatus: { 'a2': { state: 'idle' } },
      agentIcons: { 'a2': 'icon.png' },
    });

    expect(mockSetState).toHaveBeenCalledWith(expect.objectContaining({
      agents: expect.objectContaining({ 'a2': expect.any(Object) }),
    }));
  });

  it('does not regress running agent to sleeping via broadcast', async () => {
    // Simulate an agent that the popout locally detected as running via PTY data
    mockAgentState.agents = {
      'a1': { id: 'a1', name: 'agent', status: 'running', kind: 'durable', projectId: 'p1', color: 'blue' },
    };

    let stateCallback: (state: any) => void = () => {};
    (window.clubhouse.window.onAgentStateChanged as any).mockImplementation((cb: any) => {
      stateCallback = cb;
      return noop;
    });

    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByTestId('popout-agent-view')).toBeInTheDocument();
    });

    mockSetState.mockClear();

    // Main window broadcasts with stale "sleeping" status
    stateCallback({
      agents: { 'a1': { id: 'a1', name: 'agent', status: 'sleeping', kind: 'durable', projectId: 'p1', color: 'blue' } },
      agentDetailedStatus: {},
      agentIcons: {},
    });

    expect(mockSetState).toHaveBeenCalled();
    const call = mockSetState.mock.calls[0][0];
    // Should preserve the local "running" status, not regress to "sleeping"
    expect(call.agents['a1'].status).toBe('running');
  });

  it('subscribes to pty data events on mount', async () => {
    render(<PopoutWindow />);
    expect(window.clubhouse.pty.onData).toHaveBeenCalled();
  });

  it('transitions sleeping agent to running on pty data', async () => {
    // Pre-populate store with a sleeping agent
    mockAgentState.agents = {
      'a1': { id: 'a1', name: 'sleepy', status: 'sleeping', kind: 'durable', projectId: 'p1', color: 'blue' },
    };

    let dataCallback: (agentId: string, data: string) => void = () => {};
    (window.clubhouse.pty.onData as any).mockImplementation((cb: any) => {
      dataCallback = cb;
      return noop;
    });

    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByTestId('popout-agent-view')).toBeInTheDocument();
    });

    // Simulate PTY data arriving for the sleeping agent
    dataCallback('a1', 'some terminal output');

    expect(mockSetState).toHaveBeenCalledWith(expect.any(Function));
    // Find the setState call that's a function (the data listener uses functional update)
    const funcCall = mockSetState.mock.calls.find(
      (call: any[]) => typeof call[0] === 'function',
    );
    expect(funcCall).toBeDefined();

    // Invoke the functional update with sleeping agent state
    const updater = funcCall![0];
    const result = updater({
      agents: { 'a1': { id: 'a1', status: 'sleeping', kind: 'durable' } },
      agentSpawnedAt: {},
    });
    expect(result.agents['a1'].status).toBe('running');
    expect(result.agents['a1'].exitCode).toBeUndefined();
  });

  it('does not re-transition agent after first pty data event', async () => {
    mockAgentState.agents = {
      'a1': { id: 'a1', name: 'sleepy', status: 'sleeping', kind: 'durable', projectId: 'p1', color: 'blue' },
    };

    let dataCallback: (agentId: string, data: string) => void = () => {};
    (window.clubhouse.pty.onData as any).mockImplementation((cb: any) => {
      dataCallback = cb;
      return noop;
    });

    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByTestId('popout-agent-view')).toBeInTheDocument();
    });

    mockSetState.mockClear();

    // First data event triggers transition
    dataCallback('a1', 'data1');
    const callsAfterFirst = mockSetState.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    mockSetState.mockClear();

    // Second data event should be a no-op (agent already in awakened set)
    dataCallback('a1', 'data2');
    expect(mockSetState).not.toHaveBeenCalled();
  });

  it('resets pty data tracking on agent exit', async () => {
    mockAgentState.agents = {
      'a1': { id: 'a1', name: 'sleepy', status: 'sleeping', kind: 'durable', projectId: 'p1', color: 'blue' },
    };

    let dataCallback: (agentId: string, data: string) => void = () => {};
    let exitCallback: (agentId: string, exitCode: number) => void = () => {};
    (window.clubhouse.pty.onData as any).mockImplementation((cb: any) => {
      dataCallback = cb;
      return noop;
    });
    (window.clubhouse.pty.onExit as any).mockImplementation((cb: any) => {
      exitCallback = cb;
      return noop;
    });

    render(<PopoutWindow />);
    await waitFor(() => {
      expect(screen.getByTestId('popout-agent-view')).toBeInTheDocument();
    });

    // First data event → transitions
    dataCallback('a1', 'data1');

    // Agent exits → reset tracking
    exitCallback('a1', 0);

    mockSetState.mockClear();

    // Update agent back to sleeping for next cycle
    mockAgentState.agents['a1'].status = 'sleeping';

    // Data event after exit → should transition again
    dataCallback('a1', 'data-after-wake');
    expect(mockSetState).toHaveBeenCalledWith(expect.any(Function));
  });
});
