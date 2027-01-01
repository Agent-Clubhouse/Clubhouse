import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useToastStore } from '../../stores/toastStore';
import { useChatDraftStore } from '../agents/chat/useChatSession';
import { useProjectStore } from '../../stores/projectStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { PopoutAgentActions } from './PopoutAgentActions';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';

const mockAgents: Record<string, any> = {};

vi.mock('../../stores/agentStore', () => ({
  useAgentStore: (selector: (s: any) => any) => selector({
    agents: mockAgents,
    spawnDurableAgent: vi.fn(),
  }),
}));

const mockWake = vi.fn();
vi.mock('../agents/wake-durable-agent', () => ({
  wakeDurableAgent: (...args: unknown[]) => mockWake(...args),
}));

const agent = (over: Record<string, unknown> = {}) => ({
  id: 'agent-1', name: 'test-agent', status: 'running', kind: 'durable', projectId: 'proj-1', color: 'red', ...over,
});

function setWidth(w: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: w });
}

describe('PopoutAgentActions', () => {
  const width = window.innerWidth;
  beforeEach(() => {
    useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'Project', path: 'project-dir' }] });
    for (const key of Object.keys(mockAgents)) delete mockAgents[key];
    window.clubhouse.agent.killAgent = vi.fn().mockResolvedValue(undefined);
    window.clubhouse.pty.kill = vi.fn().mockResolvedValue(undefined);
    window.clubhouse.window.focusMain = vi.fn().mockResolvedValue(undefined);
    // Popping back in closes this window; jsdom would take the document with it.
    vi.spyOn(window, 'close').mockImplementation(() => {});
    setWidth(800);
  });
  afterEach(() => setWidth(width));

  it.each(['wake', 'stop'] as const)('routes remote %s to its host and shows failures', async (action) => {
    const remote = agent({ id: 'remote||sat||a', projectId: 'remote||sat||p', status: action === 'wake' ? 'sleeping' : 'running', hasSession: true });
    useRemoteProjectStore.setState({ remoteAgents: { [remote.id]: remote } } as never);
    useToastStore.setState({ toasts: [] });
    const send = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Host refused'));
    useAnnexClientStore.setState(action === 'wake' ? { sendAgentWake: send } : { sendAgentKill: send });
    render(<PopoutAgentActions agentId={remote.id} projectId={remote.projectId} />);
    fireEvent.click(screen.getByTestId(`popout-${action}-button`));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    fireEvent.click(screen.getByTestId(`popout-${action}-button`));
    await waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toContain('Host refused'));
  });

  it('shows Pop back in and Sleep while a durable agent runs', () => {
    mockAgents['agent-1'] = agent();
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    expect(screen.getByTestId('popout-view-button')).toHaveTextContent('Pop back in');
    expect(screen.getByTestId('popout-stop-button')).toHaveTextContent('Sleep');
    expect(screen.getByTestId('popout-stop-button').querySelector('path[d^="M21 12.79"]')).not.toBeNull();
    expect(screen.queryByTestId('popout-wake-button')).not.toBeInTheDocument();
  });

  it('says Stop for a running quick agent (#2764)', () => {
    mockAgents['agent-1'] = agent({ kind: 'quick' });
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    expect(screen.getByTestId('popout-stop-button')).toHaveTextContent('Stop');
    expect(screen.getByTestId('popout-stop-button')).not.toHaveTextContent('Sleep');
    expect(screen.getByTestId('popout-stop-button').querySelector('path[d^="M21 12.79"]')).toBeNull();
  });

  it('shows Wake instead of Sleep for a sleeping durable agent', () => {
    mockAgents['agent-1'] = agent({ status: 'sleeping' });
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    expect(screen.getByTestId('popout-wake-button')).toBeInTheDocument();
    expect(screen.queryByTestId('popout-stop-button')).not.toBeInTheDocument();
  });

  it('wakes by resuming the last session, like every other Wake', async () => {
    mockAgents['agent-1'] = agent({ status: 'sleeping' });
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    fireEvent.click(screen.getByTestId('popout-wake-button'));
    await waitFor(() => expect(mockWake).toHaveBeenCalledWith('proj-1', 'project-dir', 'agent-1', 'resume'));
  });

  it('offers no Wake for a sleeping quick agent', () => {
    mockAgents['agent-1'] = agent({ status: 'sleeping', kind: 'quick' });
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    expect(screen.queryByTestId('popout-wake-button')).not.toBeInTheDocument();
  });

  it('shows the agent in the main window and stops it', async () => {
    mockAgents['agent-1'] = agent();
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    fireEvent.click(screen.getByTestId('popout-view-button'));
    expect(window.clubhouse.window.focusMain).toHaveBeenCalledWith('agent-1');
    fireEvent.click(screen.getByTestId('popout-stop-button'));
    // The call takes the project's folder.
    await waitFor(() => expect(window.clubhouse.agent.killAgent).toHaveBeenCalledWith('agent-1', 'project-dir'));
  });

  it.each(['running', 'sleeping'])('loads the project before acting on a %s agent in a fresh pop-out', async (status) => {
    useProjectStore.setState({ projects: [], projectsLoaded: false });
    window.clubhouse.project.list = vi.fn().mockResolvedValue([{ id: 'proj-1', name: 'Project', path: 'project-dir' }]);
    window.clubhouse.project.checkGit = vi.fn().mockResolvedValue(false);
    mockAgents['agent-1'] = agent({ status });
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    fireEvent.click(screen.getByTestId(status === 'running' ? 'popout-stop-button' : 'popout-wake-button'));
    await waitFor(() => {
      if (status === 'running') {
        expect(window.clubhouse.agent.killAgent).toHaveBeenCalledWith('agent-1', 'project-dir');
      } else {
        expect(mockWake).toHaveBeenCalledWith('proj-1', 'project-dir', 'agent-1', 'resume');
      }
    });
    expect(window.clubhouse.project.list).toHaveBeenCalledOnce();
  });

  describe('the Dispatcher (#3235)', () => {
    beforeEach(() => {
      useDispatcherStore.getState().setState({ enabled: true, flagOn: true, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir', config: null });
    });
    afterEach(() => useDispatcherStore.getState().setState(DISPATCHER_OFF));

    it('wakes it in its folder, which is no registered project', async () => {
      mockAgents.disp = agent({ id: 'disp', name: 'Dispatcher', status: 'sleeping', projectId: DISPATCHER_PROJECT_ID });
      render(<PopoutAgentActions agentId="disp" projectId={DISPATCHER_PROJECT_ID} />);
      fireEvent.click(screen.getByTestId('popout-wake-button'));
      await waitFor(() => expect(mockWake).toHaveBeenCalledWith(DISPATCHER_PROJECT_ID, 'dispatcher-dir', 'disp', 'resume'));
    });

    it('sleeps it with its folder and shows its view in the main window', async () => {
      mockAgents.disp = agent({ id: 'disp', name: 'Dispatcher', projectId: DISPATCHER_PROJECT_ID });
      render(<PopoutAgentActions agentId="disp" projectId={DISPATCHER_PROJECT_ID} />);
      fireEvent.click(screen.getByTestId('popout-stop-button'));
      await waitFor(() => expect(window.clubhouse.agent.killAgent).toHaveBeenCalledWith('disp', 'dispatcher-dir'));
      fireEvent.click(screen.getByTestId('popout-view-button'));
      expect(window.clubhouse.window.focusMain).toHaveBeenCalledWith('disp');
    });
  });

  it.each([
    ['text', { drafts: { a1: 'half a thought' } }],
    ['an attachment', { attachments: { a1: [{} as never] } }],
  ])('keeps the pop-out open when it holds unsent %s', async (_what, held) => {
    mockAgents.a1 = agent({ id: 'a1', status: 'running' });
    useChatDraftStore.setState(held);
    window.clubhouse.window.focusMain = vi.fn().mockResolvedValue(true);
    const close = vi.mocked(window.close);
    close.mockClear();
    render(<PopoutAgentActions agentId="a1" projectId="proj-1" />);
    fireEvent.click(screen.getByTestId('popout-view-button'));
    await waitFor(() => expect(useToastStore.getState().toasts.some((t) => t.message.includes('unsent message'))).toBe(true));
    expect(window.clubhouse.window.focusMain).toHaveBeenCalledWith('a1');
    expect(close).not.toHaveBeenCalled();
    useChatDraftStore.setState({ drafts: {}, attachments: {} });
  });

  it('closes the pop-out once the main window has the agent, and stays when there is no main window', async () => {
    mockAgents['agent-1'] = agent();
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    window.clubhouse.window.focusMain = vi.fn().mockResolvedValue(false);
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    fireEvent.click(screen.getByTestId('popout-view-button'));
    await waitFor(() => expect(useToastStore.getState().toasts.some((toast) => toast.message.includes('stays here'))).toBe(true));
    expect(close).not.toHaveBeenCalled();
    window.clubhouse.window.focusMain = vi.fn().mockResolvedValue(true);
    fireEvent.click(screen.getByTestId('popout-view-button'));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    close.mockRestore();
  });

  it('toasts when Sleep fails', async () => {
    window.clubhouse.agent.killAgent = vi.fn().mockRejectedValue(new Error('gone'));
    mockAgents['agent-1'] = agent();
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    fireEvent.click(screen.getByTestId('popout-stop-button'));
    await waitFor(() => expect(useToastStore.getState().toasts.some((t) => t.message.includes("Couldn't put the agent to sleep: gone"))).toBe(true));
  });

  it('toasts when Stop fails for a quick agent', async () => {
    window.clubhouse.agent.killAgent = vi.fn().mockRejectedValue(new Error('gone'));
    mockAgents['agent-1'] = agent({ kind: 'quick' });
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    fireEvent.click(screen.getByTestId('popout-stop-button'));
    await waitFor(() => expect(useToastStore.getState().toasts.some((t) => t.message.includes("Couldn't stop the agent: gone"))).toBe(true));
  });

  it('turns into icons with tooltips below 640px wide', () => {
    mockAgents['agent-1'] = agent();
    render(<PopoutAgentActions agentId="agent-1" projectId="proj-1" />);
    act(() => { setWidth(400); window.dispatchEvent(new Event('resize')); });
    const view = screen.getByTestId('popout-view-button');
    expect(view).toHaveTextContent('');
    expect(view).toHaveAttribute('aria-label', 'Pop back in');
    expect(screen.getByTestId('popout-stop-button')).toHaveAttribute('aria-label', 'Sleep agent');
  });
});
