import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MainPanel, SidebarPanel, activate, deactivate } from './main';
import { terminalState, MAX_TERMINAL_SESSIONS } from './state';
import { createMockAPI, createMockContext } from '../../testing';
import { manifest } from './manifest';
import { createPluginAPI } from '../../plugin-api-factory';
import { usePluginStore } from '../../plugin-store';
import { _resetEnforcedViolations } from '../../plugin-api-shared';
import * as logger from '../../renderer-logger';
import type { AgentInfo } from '../../../../shared/plugin-types';

// ── Helpers ─────────────────────────────────────────────────────────────

function createTerminalAPI(bufferContent = '', busy: (sessionId: string) => boolean = () => false) {
  const onExitHandlers: ((code: number) => void)[] = [];

  return createMockAPI({
    terminal: {
      spawn: vi.fn(async () => {}),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(async () => {}),
      getBuffer: vi.fn(async () => bufferContent),
      isBusy: vi.fn(async (sessionId: string) => busy(sessionId)),
      onData: () => ({ dispose: () => {} }),
      onExit: vi.fn((_sessionId: string, cb: (code: number) => void) => {
        onExitHandlers.push(cb);
        return { dispose: () => {} };
      }),
      ShellTerminal: ({ sessionId }: { sessionId: string }) =>
        React.createElement('div', { 'data-testid': 'shell-terminal' }, `Shell: ${sessionId}`),
    },
    context: {
      mode: 'project',
      projectId: 'proj-1',
      projectPath: '/project',
    },
    _onExitHandlers: onExitHandlers,
  } as any);
}

const DURABLE_AGENT: AgentInfo = {
  id: 'agent-1',
  name: 'snazzy-fox',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
  projectId: 'proj-1',
  worktreePath: '.clubhouse/agents/snazzy-fox',
};

const SECOND_DURABLE: AgentInfo = {
  id: 'agent-2',
  name: 'brave-owl',
  kind: 'durable',
  status: 'sleeping',
  color: 'blue',
  projectId: 'proj-1',
  worktreePath: '.clubhouse/agents/brave-owl',
};

const QUICK_AGENT: AgentInfo = {
  id: 'agent-3',
  name: 'quick-scout',
  kind: 'quick',
  status: 'running',
  color: 'gray',
  projectId: 'proj-1',
};

function createSidebarAPI(agents: AgentInfo[] = []) {
  let changeCallback: (() => void) | null = null;

  const api = createMockAPI({
    agents: {
      ...createMockAPI().agents,
      list: vi.fn(() => agents),
      onAnyChange: vi.fn((cb: () => void) => {
        changeCallback = cb;
        return { dispose: () => { changeCallback = null; } };
      }),
    },
    terminal: {
      spawn: vi.fn(async () => {}),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(async () => {}),
      getBuffer: vi.fn(async () => ''),
      isBusy: vi.fn(async () => false),
      onData: () => ({ dispose: () => {} }),
      onExit: vi.fn(() => ({ dispose: () => {} })),
      ShellTerminal: ({ sessionId }: { sessionId: string }) =>
        React.createElement('div', { 'data-testid': 'shell-terminal' }, `Shell: ${sessionId}`),
    },
    context: {
      mode: 'project',
      projectId: 'proj-1',
      projectPath: '/project',
    },
  });

  return {
    api,
    triggerAgentChange: () => { changeCallback?.(); },
  };
}

// ── MainPanel component tests ───────────────────────────────────────────

describe('Terminal MainPanel', () => {
  beforeEach(() => {
    terminalState.reset();
  });

  it('shows "Starting" before spawn completes', () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);
    expect(screen.getByText('Starting terminal')).toBeInTheDocument();
    expect(screen.getByTestId('terminal-status')).toHaveTextContent('Starting');
  });

  it('shows "Running" + ShellTerminal after spawn', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByTestId('shell-terminal')).toBeInTheDocument();
      expect(screen.getByText('Running')).toBeInTheDocument();
    });
  });

  it('shows "Exited (code)" on exit', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByTestId('shell-terminal')).toBeInTheDocument();
    });

    const onExitHandlers = (api as any)._onExitHandlers;
    act(() => {
      for (const handler of onExitHandlers) {
        handler(137);
      }
    });

    await waitFor(() => {
      expect(screen.getByText('Exited (137)')).toBeInTheDocument();
    });
  });

  it('restart calls kill then re-spawn', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByTestId('shell-terminal')).toBeInTheDocument();
    });

    const restartBtn = screen.getByText('Restart');
    fireEvent.click(restartBtn);

    await waitFor(() => {
      expect(api.terminal.kill).toHaveBeenCalledWith('terminal:proj-1:project');
      expect(api.terminal.spawn).toHaveBeenCalledTimes(2); // initial + restart
    });
  });

  it('uses makeSessionId format for session ID (not raw projectId)', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByTestId('shell-terminal')).toBeInTheDocument();
    });

    // ShellTerminal renders the sessionId — verify it uses the new format
    expect(screen.getByText('Shell: terminal:proj-1:project')).toBeInTheDocument();
  });

  it('spawns with projectPath as cwd', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(api.terminal.spawn).toHaveBeenCalledWith('terminal:proj-1:project', '/project');
    });
  });

  it('shows the cwd and "project root" in the toolbar, not the breadcrumb again', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByTestId('terminal-cwd')).toHaveTextContent('/project');
    });
    expect(screen.getByTestId('terminal-root-note')).toHaveTextContent('project root');
    expect(screen.queryByText('Terminal \u2014 Project')).not.toBeInTheDocument();
  });

  it('shows the worktree cwd when an agent target is selected', async () => {
    // Pre-set an agent target before rendering
    act(() => {
      terminalState.setActiveTarget({
        sessionId: 'terminal:proj-1:agent:snazzy-fox',
        label: 'snazzy-fox',
        cwd: '/project/.clubhouse/agents/snazzy-fox',
        kind: 'agent',
      });
    });

    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByTestId('terminal-cwd')).toHaveTextContent('/project/.clubhouse/agents/snazzy-fox');
    });
    expect(screen.queryByTestId('terminal-root-note')).not.toBeInTheDocument();
  });

  async function showTargets(count: number) {
    for (let i = 0; i < count; i++) {
      act(() => {
        terminalState.setActiveTarget({ sessionId: `terminal:proj-1:agent:a${i}`, label: `a${i}`, cwd: `/wt/a${i}`, kind: 'agent' });
      });
      await waitFor(() => expect(screen.getByText(`Shell: terminal:proj-1:agent:a${i}`)).toBeInTheDocument());
    }
  }

  it('closes the least recently shown idle shell past MAX_TERMINAL_SESSIONS', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);
    await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledWith('terminal:proj-1:project', '/project'));

    await showTargets(MAX_TERMINAL_SESSIONS);

    // The project shell was shown first and is now one past the cap.
    await waitFor(() => expect(api.terminal.kill).toHaveBeenCalledWith('terminal:proj-1:project'));
    expect(api.terminal.kill).toHaveBeenCalledTimes(1);
    expect(terminalState.sessionCount('proj-1')).toBe(MAX_TERMINAL_SESSIONS);
  });

  it('never closes a shell that is running a command, and says when every one is busy', async () => {
    const projectId = 'busy-project';
    // The one-shot violation guard is module-global; clear it so a violation in this test cannot be masked.
    _resetEnforcedViolations();
    const previousStore = usePluginStore.getState();
    previousStore.registerPlugin(manifest, 'builtin', '', 'activated');
    previousStore.enableApp(manifest.id);
    const bridge = window.clubhouse.pty;
    const isBusy = vi.fn().mockResolvedValue(true);
    const kill = vi.fn().mockResolvedValue(undefined);
    window.clubhouse.pty = { ...bridge, isShellBusy: isBusy, kill };
    try {
      for (let i = 0; i < MAX_TERMINAL_SESSIONS; i++) {
        terminalState.touchSession(projectId, `existing-shell-${i}`);
      }
      const api = createPluginAPI({
        pluginId: manifest.id, scope: 'project', projectId, projectPath: '/project',
        pluginPath: '', settings: {}, subscriptions: [],
      }, 'project', manifest);
      const log = vi.spyOn(logger, 'rendererLog');
      render(<MainPanel api={api} />);
      expect(await screen.findByRole('status')).toHaveTextContent('9 terminals are open in this project and all are running commands, so none were closed.');
      expect(log).toHaveBeenCalledWith('ui:terminal:failure', 'warn', 'Terminal sessions over the cap', { meta: { action: 'cap', remote: false, failure: 'all_busy' } });
      // A permission violation records and logs synchronously, in the same call that schedules its
      // deferred disablement; neither may have happened, so no disablement timer exists to fire.
      await act(async () => {});
      expect(log).not.toHaveBeenCalledWith('core:plugins', 'error', expect.stringContaining('Permission violation'));
      const state = usePluginStore.getState();
      expect(state.permissionViolations).toEqual(previousStore.permissionViolations);
      expect(state.appEnabled).toContain(manifest.id);
      expect(state.plugins[manifest.id].status).toBe('activated');
      expect(isBusy).toHaveBeenCalledTimes(MAX_TERMINAL_SESSIONS);
      expect(kill).not.toHaveBeenCalled();
      expect(terminalState.sessionCount(projectId)).toBe(MAX_TERMINAL_SESSIONS + 1);
    } finally {
      window.clubhouse.pty = bridge;
      usePluginStore.setState(previousStore, true);
    }
  });

  it('skips a busy shell and closes the next idle one', async () => {
    const api = createTerminalAPI('', (sid) => sid === 'terminal:proj-1:project');
    render(<MainPanel api={api} />);
    await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledWith('terminal:proj-1:project', '/project'));

    await showTargets(MAX_TERMINAL_SESSIONS);

    await waitFor(() => expect(api.terminal.kill).toHaveBeenCalledWith('terminal:proj-1:agent:a0'));
    expect(api.terminal.kill).not.toHaveBeenCalledWith('terminal:proj-1:project');
  });

  it('closes the shell of an agent that was deleted', async () => {
    const { api, triggerAgentChange } = createSidebarAPI([DURABLE_AGENT, SECOND_DURABLE]);
    render(<MainPanel api={api} />);
    await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalled());

    (api.agents.list as ReturnType<typeof vi.fn>).mockReturnValue([SECOND_DURABLE]);
    act(() => { triggerAgentChange(); });

    await waitFor(() => expect(api.terminal.kill).toHaveBeenCalledWith('terminal:proj-1:agent:agent-1'));
    expect(api.terminal.kill).not.toHaveBeenCalledWith('terminal:proj-1:agent:agent-2');
  });

  describe('sidebar scope', () => {
    beforeEach(async () => {
      const { useChromeStore } = await import('../../../chrome/chromeStore');
      const { useProjectStore } = await import('../../../stores/projectStore');
      const { useAgentStore } = await import('../../../stores/agentStore');
      useChromeStore.setState({ projectScopeId: null });
      useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'proj', path: '/project' }] as never, activeProjectId: 'proj-1' });
      useAgentStore.setState({
        agents: { a1: { id: 'a1', projectId: 'proj-1', name: 'snazzy-fox', kind: 'durable', status: 'running', color: 'blue', worktreePath: '/project/.clubhouse/agents/snazzy-fox' } as never },
        activeAgentId: 'a1',
      });
    });

    afterEach(async () => {
      const { useChromeStore } = await import('../../../chrome/chromeStore');
      const { useProjectStore } = await import('../../../stores/projectStore');
      const { useAgentStore } = await import('../../../stores/agentStore');
      useChromeStore.setState({ projectScopeId: null });
      useProjectStore.setState({ projects: [], activeProjectId: null });
      useAgentStore.setState({ agents: {}, activeAgentId: null });
    });

    it('opens the selected agent worktree terminal, keyed by agent id', async () => {
      const api = createTerminalAPI();
      render(<MainPanel api={api} />);
      await waitFor(() => {
        expect(api.terminal.spawn).toHaveBeenCalledWith('terminal:proj-1:agent:a1', '/project/.clubhouse/agents/snazzy-fox');
      });
      expect(screen.queryByTestId('terminal-root-note')).not.toBeInTheDocument();
    });

    it('says an agent without a worktree fell back to the project root', async () => {
      const { useAgentStore } = await import('../../../stores/agentStore');
      useAgentStore.setState({
        agents: { a1: { id: 'a1', projectId: 'proj-1', name: 'faithful-urchin', kind: 'durable', status: 'running', color: 'blue' } as never },
        activeAgentId: 'a1',
      });
      const api = createTerminalAPI();
      render(<MainPanel api={api} />);
      await waitFor(() => {
        expect(api.terminal.spawn).toHaveBeenCalledWith('terminal:proj-1:project', '/project');
      });
      expect(screen.getByTestId('terminal-root-note')).toHaveTextContent('faithful-urchin has no worktree, so this is the project root');
    });

    it('opens the project root terminal when the project header is selected', async () => {
      const { useChromeStore } = await import('../../../chrome/chromeStore');
      useChromeStore.setState({ projectScopeId: 'proj-1' });
      const api = createTerminalAPI();
      render(<MainPanel api={api} />);
      await waitFor(() => {
        expect(api.terminal.spawn).toHaveBeenCalledWith('terminal:proj-1:project', '/project');
      });
    });
  });

  it('reconnects existing session via getBuffer instead of re-spawning', async () => {
    const api = createTerminalAPI('$ previous output\n');
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByText('Running')).toBeInTheDocument();
    });

    // getBuffer returned content, so spawn should NOT be called
    expect(api.terminal.spawn).not.toHaveBeenCalled();
    expect(api.terminal.getBuffer).toHaveBeenCalledWith('terminal:proj-1:project');
  });

  it('reacts to terminalState target changes', async () => {
    const api = createTerminalAPI();
    render(<MainPanel api={api} />);

    await waitFor(() => {
      expect(screen.getByTestId('terminal-cwd')).toHaveTextContent('/project');
    });

    // Switch to agent target
    act(() => {
      terminalState.setActiveTarget({
        sessionId: 'terminal:proj-1:agent:snazzy-fox',
        label: 'snazzy-fox',
        cwd: '/project/.clubhouse/agents/snazzy-fox',
        kind: 'agent',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('terminal-cwd')).toHaveTextContent('/project/.clubhouse/agents/snazzy-fox');
      expect(screen.getByText('Shell: terminal:proj-1:agent:snazzy-fox')).toBeInTheDocument();
    });
  });
});

// ── SidebarPanel component tests ────────────────────────────────────────

describe('Terminal SidebarPanel', () => {
  beforeEach(() => {
    terminalState.reset();
  });

  it('renders "Targets" header', () => {
    const { api } = createSidebarAPI();
    render(<SidebarPanel api={api} />);
    expect(screen.getByText('Targets')).toBeInTheDocument();
  });

  it('always shows "Project" row', () => {
    const { api } = createSidebarAPI([]);
    render(<SidebarPanel api={api} />);
    expect(screen.getByText('Project')).toBeInTheDocument();
  });

  it('shows durable agent rows with worktreePath', () => {
    const { api } = createSidebarAPI([DURABLE_AGENT, SECOND_DURABLE]);
    render(<SidebarPanel api={api} />);

    expect(screen.getByText('Project')).toBeInTheDocument();
    expect(screen.getByText('snazzy-fox')).toBeInTheDocument();
    expect(screen.getByText('brave-owl')).toBeInTheDocument();
  });

  it('filters out quick agents (no worktreePath)', () => {
    const { api } = createSidebarAPI([DURABLE_AGENT, QUICK_AGENT]);
    render(<SidebarPanel api={api} />);

    expect(screen.getByText('Project')).toBeInTheDocument();
    expect(screen.getByText('snazzy-fox')).toBeInTheDocument();
    expect(screen.queryByText('quick-scout')).not.toBeInTheDocument();
  });

  it('shows durable agents without worktreePath greyed out under "No worktree" section', () => {
    const noWorktree: AgentInfo = { ...DURABLE_AGENT, worktreePath: undefined };
    const { api } = createSidebarAPI([noWorktree]);
    render(<SidebarPanel api={api} />);

    expect(screen.getByText('Project')).toBeInTheDocument();
    expect(screen.getByText('No worktree')).toBeInTheDocument();
    expect(screen.getByText('snazzy-fox')).toBeInTheDocument();
    // Should not be a clickable target button
    const el = screen.getByText('snazzy-fox');
    expect(el.closest('button')).toBeNull();
  });

  it('auto-selects Project target on mount', () => {
    const { api } = createSidebarAPI();
    render(<SidebarPanel api={api} />);

    expect(terminalState.activeTarget).not.toBeNull();
    expect(terminalState.activeTarget!.kind).toBe('project');
    expect(terminalState.activeTarget!.sessionId).toBe('terminal:proj-1:project');
  });

  it('clicking an agent row sets it as active target', async () => {
    const { api } = createSidebarAPI([DURABLE_AGENT]);
    render(<SidebarPanel api={api} />);

    const agentRow = screen.getByText('snazzy-fox');
    fireEvent.click(agentRow);

    expect(terminalState.activeTarget).not.toBeNull();
    expect(terminalState.activeTarget!.kind).toBe('agent');
    expect(terminalState.activeTarget!.label).toBe('snazzy-fox');
    expect(terminalState.activeTarget!.cwd).toBe('.clubhouse/agents/snazzy-fox');
  });

  it('clicking Project row sets project as active target', () => {
    // Start with agent selected
    const { api } = createSidebarAPI([DURABLE_AGENT]);
    render(<SidebarPanel api={api} />);

    fireEvent.click(screen.getByText('snazzy-fox'));
    expect(terminalState.activeTarget!.kind).toBe('agent');

    fireEvent.click(screen.getByText('Project'));
    expect(terminalState.activeTarget!.kind).toBe('project');
    expect(terminalState.activeTarget!.cwd).toBe('/project');
  });

  it('subscribes to agents.onAnyChange for live updates', () => {
    const { api } = createSidebarAPI([DURABLE_AGENT]);
    render(<SidebarPanel api={api} />);

    expect(api.agents.onAnyChange).toHaveBeenCalledWith(expect.any(Function));
  });

  it('refreshes target list when agents change', () => {
    const agents = [DURABLE_AGENT];
    const { api, triggerAgentChange } = createSidebarAPI(agents);
    render(<SidebarPanel api={api} />);

    expect(screen.getByText('snazzy-fox')).toBeInTheDocument();

    // Simulate a new agent arriving
    (api.agents.list as ReturnType<typeof vi.fn>).mockReturnValue([DURABLE_AGENT, SECOND_DURABLE]);
    act(() => { triggerAgentChange(); });

    expect(screen.getByText('brave-owl')).toBeInTheDocument();
  });

  it('populates targets in terminalState on mount', () => {
    const { api } = createSidebarAPI([DURABLE_AGENT]);
    render(<SidebarPanel api={api} />);

    expect(terminalState.targets).toHaveLength(2); // Project + snazzy-fox
    expect(terminalState.targets[0].kind).toBe('project');
    expect(terminalState.targets[1].kind).toBe('agent');
  });

  it('highlights active target row', () => {
    const { api } = createSidebarAPI([DURABLE_AGENT]);
    const { container } = render(<SidebarPanel api={api} />);

    // Project is auto-selected — its row is marked current
    const buttons = container.querySelectorAll('button');
    const projectBtn = Array.from(buttons).find((b) => b.textContent?.includes('Project'))!;
    expect(projectBtn).toHaveAttribute('aria-current', 'true');

    // Agent row is not
    const agentBtn = Array.from(buttons).find((b) => b.textContent?.includes('snazzy-fox'))!;
    expect(agentBtn).not.toHaveAttribute('aria-current');
  });

  it('disposes onAnyChange subscription on unmount', () => {
    const disposeSpy = vi.fn();
    const api = createMockAPI({
      agents: {
        ...createMockAPI().agents,
        list: vi.fn(() => []),
        onAnyChange: vi.fn(() => ({ dispose: disposeSpy })),
      },
      context: { mode: 'project', projectId: 'proj-1', projectPath: '/project' },
    });

    const { unmount } = render(<SidebarPanel api={api} />);
    unmount();

    expect(disposeSpy).toHaveBeenCalled();
  });
});

// ── Cross-panel integration ─────────────────────────────────────────────

describe('Terminal cross-panel integration', () => {
  beforeEach(() => {
    terminalState.reset();
  });

  it('SidebarPanel click propagates to MainPanel via terminalState', async () => {
    const { api } = createSidebarAPI([DURABLE_AGENT]);

    // Render both panels (as the plugin host would)
    const { container: _sidebarContainer } = render(<SidebarPanel api={api} />);
    render(<MainPanel api={api} />);

    // Wait for MainPanel to spawn project terminal
    await waitFor(() => {
      expect(screen.getByText('Shell: terminal:proj-1:project')).toBeInTheDocument();
    });

    // Click agent in sidebar
    const agentRow = screen.getByText('snazzy-fox');
    fireEvent.click(agentRow);

    // MainPanel should react, keyed by the agent's id
    await waitFor(() => {
      expect(screen.getByText('Shell: terminal:proj-1:agent:agent-1')).toBeInTheDocument();
    });
  });

  it('deactivate resets terminalState used by both panels', () => {
    const { api } = createSidebarAPI([DURABLE_AGENT]);
    render(<SidebarPanel api={api} />);

    expect(terminalState.activeTarget).not.toBeNull();
    expect(terminalState.targets.length).toBeGreaterThan(0);

    deactivate();

    expect(terminalState.activeTarget).toBeNull();
    expect(terminalState.targets).toEqual([]);
  });
});

// ── activate/deactivate ─────────────────────────────────────────────────

describe('Terminal activate/deactivate', () => {
  beforeEach(() => {
    terminalState.reset();
  });

  it('activate registers the restart command', () => {
    const ctx = createMockContext();
    const api = createMockAPI();
    const registerSpy = vi.spyOn(api.commands, 'register');

    activate(ctx, api);

    expect(registerSpy).toHaveBeenCalledWith('restart', expect.any(Function));
    expect(ctx.subscriptions).toHaveLength(2); // command + canvas widget
  });

  it('deactivate does not throw', () => {
    expect(() => deactivate()).not.toThrow();
  });

  it('deactivate resets terminalState', () => {
    terminalState.setActiveTarget({
      sessionId: 'terminal:proj-1:project',
      label: 'Project',
      cwd: '/project',
      kind: 'project',
    });

    deactivate();

    expect(terminalState.activeTarget).toBeNull();
    expect(terminalState.targets).toEqual([]);
  });
});
