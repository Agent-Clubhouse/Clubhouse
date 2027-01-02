import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within, cleanup } from '@testing-library/react';
import type { ActionView } from '../../../../shared/actions';
import type { Agent } from '../../../../shared/types';
import { DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import { useProjectStore } from '../../../stores/projectStore';
import { useAnnexClientStore, type SatelliteConnection } from '../../../stores/annexClientStore';
import { namespacedAgentId, namespacedProjectId } from '../../../stores/remoteProjectStore';
import { createChatViewState } from '../../../stores/chatStore';
import { AgentDetails, BRANCH_REFRESH_MS, relativeFolder, useBranchChanges } from './AgentDetails';
import * as SettingsCardMod from './SettingsCard';
import { useAgentStore } from '../../../stores/agentStore';
import { DetailsToggle } from './DetailsToggle';
import { useAgentDetailsStore } from './detailsStore';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import { getProjectCanvasStore, useAppCanvasStore } from '../../../plugins/builtin/canvas/main';

const agent: Agent = {
  id: 'a1', projectId: 'p1', name: 'faithful-urchin', kind: 'durable', status: 'running', color: 'teal',
  orchestrator: 'claude-code', worktreePath: '/work/proj/.clubhouse/agents/faithful-urchin', mcpIds: ['clubhouse', 'github'],
};
const branch = {
  available: true, branch: 'faithful-urchin/rows', base: 'main',
  files: [{ path: 'src/a.ts', status: 'modified' as const, additions: 5, deletions: 2, binary: false }],
};

beforeEach(() => {
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: '/work/proj' }] as never });
  useAgentDetailsStore.setState({ open: true, settingsOpen: false, focus: null });
  useMcpBindingStore.setState({ bindings: [] });
  useAnnexClientStore.setState({ satellites: [] });
  getProjectCanvasStore('p1').setState({ canvases: [], loaded: false });
  useAppCanvasStore.setState({ canvases: [], loaded: true });
  window.clubhouse.canvas.getAgentCanvases = vi.fn(async () => []);
  window.clubhouse.git.branchChanges = vi.fn(async () => branch);
});

afterEach(() => {

  cleanup();
  useProjectStore.setState({ projects: [] });
  useMcpBindingStore.setState({ bindings: [] });
  useAnnexClientStore.setState({ satellites: [] });
});

describe('AgentDetails in the terminal', () => {
  it('keeps passive skill reports and MCP evidence inside one combined card', async () => {
    const chat = {
      ...createChatViewState(agent.id), sessionId: 'shared-session', nativeSessionId: 'native-session',
      provider: 'claude-code', driver: 'claude_agent_sdk' as const,
      providerSkills: {
        provider: 'claude-code' as const, driver: 'claude_agent_sdk' as const, source: 'system/init' as const,
        nativeSessionId: 'native-session', sessionId: 'shared-session', reportedAt: 1000, names: ['review'],
      },
    };
    await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-skills-mcp-toggle')); });
    expect(screen.getByTestId('details-card-provider-skills-summary')).toHaveTextContent('1 reported');
    expect(screen.getByText('review')).toBeInTheDocument();
    expect(screen.getByTestId('details-card-skills-mcp')).toContainElement(screen.getByTestId('details-card-mcp'));
    expect(screen.getByTestId('details-card-skills-mcp')).toContainElement(screen.getByTestId('details-card-provider-skills'));
    expect(screen.queryByTestId('details-card-provider-skills-toggle')).not.toBeInTheDocument();
    expect(await screen.findByText('1 file')).toBeInTheDocument();
  });

  it('fills the cards it can and leaves out the ones the terminal can\'t fill', async () => {
    await renderSettled(<AgentDetails agent={agent} />);
    expect(await screen.findByText('1 file')).toBeInTheDocument();
    // #2094: no Subagents or Context window card the terminal can only call "not reported".
    expect(screen.queryByTestId('details-card-subagents')).not.toBeInTheDocument();
    expect(screen.queryByTestId('details-card-context')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-skills-mcp-toggle')); });
    expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('2 configured');
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-session-toggle')); });
    const session = screen.getByTestId('details-card-session');
    expect(session).toHaveTextContent('Claude Code · Terminal');
    expect(session).toHaveTextContent('.clubhouse/agents/faithful-urchin');
    expect(session).toHaveTextContent('faithful-urchin/rows');
    // The terminal has no turns: Changes offers only the branch.
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-changes-toggle')); });
    expect(screen.queryByRole('button', { name: 'Last turn' })).not.toBeInTheDocument();
    expect(window.clubhouse.git.branchChanges).toHaveBeenCalledWith(agent.worktreePath, undefined);
  });

  it('hides on Escape and gives focus back to this pane\'s toggle, not another pane\'s', async () => {
    await renderSettled(
      <>
        <div data-agent-pane="other"><DetailsToggle /></div>
        <div data-agent-pane="a1"><DetailsToggle /><AgentDetails agent={agent} /></div>
      </>,
    );
    const toggles = screen.getAllByTestId('agent-details-toggle');
    await act(async () => { fireEvent.keyDown(screen.getByTestId('agent-details'), { key: 'Escape' }); });
    expect(useAgentDetailsStore.getState().open).toBe(false);
    await waitFor(() => expect(toggles[1]).toHaveFocus());
  });

  it('opens a card asked for from elsewhere', async () => {
    await renderSettled(<AgentDetails agent={agent} />);
    expect(screen.getByTestId('details-card-skills-mcp')).not.toHaveAttribute('data-open');
    await act(async () => { useAgentDetailsStore.getState().reveal({ agentId: 'a1', card: 'mcp' }); });
    expect(screen.getByTestId('details-card-skills-mcp')).toHaveAttribute('data-open', 'true');
    expect(screen.getByTestId('details-card-mcp')).toBeInTheDocument();
  });

  it('lets Action dialogs handle Escape without hiding details or discarding edits', async () => {
    const reminder: ActionView = {
      id: 'reminder', name: 'Progress reminder', owner: { kind: 'agent', agentId: agent.id },
      trigger: { kind: 'schedule', preset: 'cron', cron: '*/30 * * * *', missed: 'skip' },
      steps: [{ kind: 'notify', text: 'Report progress' }], overlap: 'skip',
      enabled: true, running: false, createdAt: 1, updatedAt: 1,
    };
    window.clubhouse.actions.list = vi.fn(async () => [reminder]);
    window.clubhouse.actions.history = vi.fn(async () => []);
    await renderSettled(<AgentDetails agent={agent} />);
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-actions-toggle')); });
    await act(async () => { fireEvent.click(await screen.findByTestId('agent-action-row')); });
    const card = await screen.findByTestId('action-card');
    await act(async () => { fireEvent.keyDown(card, { key: 'Escape' }); });
    expect(screen.queryByTestId('action-card')).not.toBeInTheDocument();
    expect(useAgentDetailsStore.getState().open).toBe(true);

    await act(async () => { fireEvent.click(screen.getByTestId('agent-action-row')); });
    await act(async () => { fireEvent.click(within(await screen.findByTestId('action-card')).getByRole('button', { name: 'Edit' })); });
    const name = within(await screen.findByTestId('action-form')).getByLabelText('Name');
    await act(async () => { fireEvent.change(name, { target: { value: 'Keep my changes' } }); });
    await act(async () => { fireEvent.keyDown(name, { key: 'Escape' }); });
    expect(screen.getByRole('dialog', { name: 'Discard changes?' })).toBeInTheDocument();
    expect(name).toHaveValue('Keep my changes');
    expect(useAgentDetailsStore.getState().open).toBe(true);
  });

  it('starts cards collapsed, keeps Settings saved, and resets other cards on a new agent visit', async () => {
    const { rerender } = await renderSettled(<AgentDetails agent={agent} />);
    expect(screen.getAllByTestId(/^details-card-.*-toggle$/).every((c) => c.getAttribute('aria-expanded') === 'false')).toBe(true);
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-settings-toggle')); });
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-session-toggle')); });
    await act(async () => { rerender(<AgentDetails agent={{ ...agent, id: 'a2' }} />); });
    expect(screen.getByTestId('details-card-settings')).toHaveAttribute('data-open', 'true');
    expect(screen.getByTestId('details-card-session')).not.toHaveAttribute('data-open');
    expect(localStorage.getItem('clubhouse.agentDetails.settingsOpen')).toBe('1');
    await act(async () => {});
  });

  it.each(['helpers', 'subagents', 'dispatcher', 'connections'] as const)('opens applicable host cards or falls back for %s on a remote agent', async (card) => {
    const remote = { ...agent, projectId: 'remote||sat||p1' };
    await renderSettled(<AgentDetails agent={remote} />);
    await act(async () => useAgentDetailsStore.getState().reveal({ agentId: agent.id, card }));
    expect(screen.getByTestId(`details-card-${card === 'subagents' ? 'session' : card === 'helpers' ? 'orchestrate' : card}`)).toHaveAttribute('data-open', 'true');
  });

  it('offers an empty Connections card for a local durable agent before it has connections', async () => {
    await renderSettled(<AgentDetails agent={agent} />);
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-connections-toggle')); });
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeInTheDocument();
  });

  it('opens an empty Connections card from permissions settings (#3275)', async () => {
    await renderSettled(<AgentDetails agent={agent} />);
    act(() => { useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'connections' }); });
    expect(await screen.findByTestId('details-card-connections')).toHaveAttribute('data-open', 'true');
    expect(screen.getByText(/No Clubhouse MCP connections/)).toBeInTheDocument();
  });

  it('lets a quick agent edit its existing disabled tools through the canvas Connections route (#3213)', async () => {
    const quick = { ...agent, kind: 'quick' as const };
    const binding = { agentId: quick.id, targetId: 'other', targetKind: 'agent' as const, label: 'Other', disabledTools: ['read_output'] };
    await act(async () => { useMcpBindingStore.setState({ bindings: [binding] }); });
    window.clubhouse.mcpBinding.getConnectionGrants = vi.fn(async () => []);
    window.clubhouse.mcpBinding.getConnectionSources = vi.fn(async () => ({
      pairs: [{ agentId: quick.id, targetId: 'other', bound: true, sources: [{ kind: 'canvas', sourceId: 'canvas-wires' }] }],
      unreadable: [],
    }));
    window.clubhouse.mcpBinding.setDisabledTools = vi.fn(async () => {});
    await renderSettled(<AgentDetails agent={quick} />);
    act(() => { useAgentDetailsStore.getState().reveal({ agentId: quick.id, card: 'connections' }); });
    expect(await screen.findByTestId('details-card-connections')).toHaveAttribute('data-open', 'true');
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Edit' })); });
    const read = screen.getByRole('switch', { name: `Read output (${quick.name} to Other)` });
    expect(read).toHaveAttribute('aria-checked', 'false');
    await act(async () => { fireEvent.click(read); });
    await waitFor(() => expect(window.clubhouse.mcpBinding.setDisabledTools).toHaveBeenCalledWith(quick.id, 'other', []));
  });
});

describe('AgentDetails Canvases', () => {
  it('hides empty Canvases and sends its focus requests to Session', async () => {
    await renderSettled(<AgentDetails agent={agent} />);
    await act(async () => useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'canvases' }));
    expect(screen.queryByTestId('details-card-canvases')).not.toBeInTheDocument();
    expect(screen.getByTestId('details-card-session')).toHaveAttribute('data-open', 'true');
  });

  it('opens indexed memberships at the end and falls back when the last one is removed', async () => {
    window.clubhouse.canvas.getAgentCanvases = vi.fn(async () => [
      { scope: 'project', projectId: 'p1', canvasId: 'c1', name: 'Work board', viewId: 'v1' },
    ]);
    await renderSettled(<AgentDetails agent={agent} />);
    const card = await screen.findByTestId('details-card-canvases');
    await act(async () => useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'canvases' }));
    expect(card).toHaveAttribute('data-open', 'true');
    expect(screen.getByTestId('details-canvas-row')).toHaveTextContent('Work board');
    expect(card.nextElementSibling).toBeNull();
    await act(async () => getProjectCanvasStore('p1').setState({ canvases: [], loaded: true }));
    expect(screen.queryByTestId('details-card-canvases')).not.toBeInTheDocument();
    expect(screen.getByTestId('details-card-session')).toHaveAttribute('data-open', 'true');
  });
});

describe('AgentDetails for the Dispatcher', () => {
  const dispatcher: Agent = { id: 'disp', projectId: DISPATCHER_PROJECT_ID, name: 'Navi', kind: 'durable', status: 'running', color: 'indigo', orchestrator: 'claude-code' };

  it('lists its peers on other machines compactly, and only when there are any (#3349)', async () => {
    window.clubhouse.dispatcher.getPresence = vi.fn(async () => ({ remotes: [
      { machineId: 'desk', machineName: 'Desk', address: 'c@desk', dispatcherName: 'Studio', label: 'Studio on Desk', state: 'working' as const, link: { state: 'active' as const } },
      { machineId: 'laptop', machineName: 'Laptop', address: 'c@laptop', dispatcherName: 'Travel', label: 'Travel on Laptop', state: 'offline' as const, link: { state: 'paused' as const, reason: 'Offline.' } },
    ] }));
    await renderSettled(<AgentDetails agent={dispatcher} />);
    expect(await screen.findByText('1 of 2 online')).toBeTruthy();
    window.clubhouse.dispatcher.getPresence = vi.fn(async () => ({ remotes: [] }));
  });

  it('shows Settings and Actions but none of an agent\'s internals (#3184)', async () => {
    const chat = {
      ...createChatViewState(dispatcher.id), sessionId: 's1', provider: 'claude-code', driver: 'claude_agent_sdk' as const,
      capabilities: { usage: 'session', subagents: 'native', limits: false } as never,
      usage: { ...createChatViewState(dispatcher.id).usage, context: { used: 10, size: 100, window: 'total' } } as never,
      providerSkills: {
        provider: 'claude-code' as const, driver: 'claude_agent_sdk' as const, source: 'system/init' as const,
        nativeSessionId: 'n', sessionId: 's1', reportedAt: 1000, names: ['review'],
      },
    };
    await renderSettled(<AgentDetails agent={dispatcher} chat={chat} />);
    expect(screen.getByTestId('details-card-actions')).toBeInTheDocument();
    for (const card of ['changes', 'subagents', 'canvases', 'context', 'mcp', 'provider-skills', 'session']) {
      expect(screen.queryByTestId(`details-card-${card}`)).not.toBeInTheDocument();
    }
    // No Changes card, so its folder isn't read for one.
    expect(window.clubhouse.git.branchChanges).not.toHaveBeenCalled();
  });

  it('leaves out Last session while it sleeps', async () => {
    await renderSettled(<AgentDetails agent={{ ...dispatcher, status: 'sleeping' }} lastSession={null} />);
    expect(screen.queryByTestId('details-card-session')).not.toBeInTheDocument();
    expect(screen.queryByTestId('details-card-canvases')).not.toBeInTheDocument();
  });

  it('falls back from a missing Canvases target to its own Actions card', async () => {
    await renderSettled(<AgentDetails agent={dispatcher} />);
    await act(async () => useAgentDetailsStore.getState().reveal({ agentId: dispatcher.id, card: 'canvases' }));
    expect(screen.getByTestId('details-card-actions')).toHaveAttribute('data-open', 'true');
  });
});

describe('AgentDetails for a remote Dispatcher', () => {
  const hostAgent: Agent = { ...agent, id: 'remote-chat', projectId: DISPATCHER_PROJECT_ID, name: 'Navi' };
  const remote: Agent = { ...hostAgent, id: namespacedAgentId('sat', hostAgent.id), projectId: namespacedProjectId('sat', DISPATCHER_PROJECT_ID) };
  const satellite: SatelliteConnection = {
    id: 'sat', alias: 'Mini', icon: '', color: 'indigo', fingerprint: 'mini', state: 'connected',
    host: 'mini', mainPort: 1, pairingPort: 2, lastError: null,
    snapshot: {
      projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: [], pendingPermissions: [], lastSeq: 0,
      dispatcher: { agent: hostAgent },
      dispatcherPresence: { remotes: [
        { machineId: 'remote-peer', machineName: 'Desk', address: 'c@desk', dispatcherName: 'Studio', label: 'Studio on Desk', state: 'working', link: { state: 'active' } },
      ] },
    },
  };

  beforeEach(() => {
    useAnnexClientStore.setState({ satellites: [satellite] });
    Object.assign(window.clubhouse.annexClient, {
      agentDetails: vi.fn(async () => ({ status: 'unavailable' })),
    });
    vi.spyOn(window.clubhouse.agent, 'getDurableConfig');
    vi.spyOn(window.clubhouse.agent, 'updateDurable');
    vi.spyOn(window.clubhouse.annexClient, 'agentSpawn');
    vi.spyOn(window.clubhouse.annexClient, 'agentWake');
    vi.spyOn(window.clubhouse.annexClient, 'agentKill');
    window.clubhouse.actions.list = vi.fn(async () => []);
    window.clubhouse.mcpBinding.getConnectionGrants = vi.fn(async () => []);
    window.clubhouse.dispatcher.getPresence = vi.fn(async () => ({ remotes: [
      { machineId: 'local-only', machineName: 'Local peer', address: null, dispatcherName: 'Local', label: 'Local on Local peer', state: 'online' as const, link: { state: 'active' as const } },
    ] }));
  });

  afterEach(() => {

    cleanup();
    window.clubhouse.dispatcher.getPresence = vi.fn(async () => ({ remotes: [] }));
  });

  it.each([DISPATCHER_PROJECT_ID, 'ordinary-project'])('uses Dispatcher cards for its snapshot record in %s, without local controls', async (projectId) => {
    const chat = {
      ...createChatViewState(remote.id), sessionId: 's1', provider: 'claude-code', driver: 'claude_agent_sdk' as const,
      capabilities: { usage: 'session', subagents: 'native', limits: false } as never,
    };
    let finish!: (result: { status: 'unavailable' }) => void;
    const hostRead = vi.fn(() => new Promise<{ status: 'unavailable' }>((resolve) => { finish = resolve; }));
    Object.assign(window.clubhouse.annexClient, { agentDetails: hostRead });
    await renderSettled(<AgentDetails agent={{ ...remote, projectId: namespacedProjectId('sat', projectId) }} chat={chat} />);
    for (const card of ['settings', 'connections', 'other-machines', 'actions']) {
      expect(screen.getByTestId(`details-card-${card}`)).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByTestId(`details-card-${card}-toggle`)); });
    }
    for (const card of ['changes', 'subagents', 'canvases', 'context', 'skills-mcp', 'session']) {
      expect(screen.queryByTestId(`details-card-${card}`)).not.toBeInTheDocument();
    }
    expect(screen.queryByTestId('other-machine-remote-peer')).not.toBeInTheDocument();
    expect(screen.getByTestId('details-card-other-machines')).toHaveTextContent('Earlier private peers are withheld');
    // Keep the host response pending explicitly: Connections has its own loading copy.
    await waitFor(() => expect(hostRead).toHaveBeenCalledTimes(1));
    expect(hostRead).toHaveBeenCalledWith('sat', hostAgent.id);
    expect(screen.getByTestId('details-card-connections-summary')).toHaveTextContent('Loading connections from the host…');
    expect(screen.getByTestId('details-card-connections')).toHaveTextContent('Loading connections from the host…');
    expect(screen.getByTestId('details-card-actions-summary')).toHaveTextContent('Loading details from the host…');
    expect(screen.getByTestId('details-card-actions')).toHaveTextContent('Loading details from the host…');
    await act(async () => { finish({ status: 'unavailable' }); });
    for (const card of ['connections', 'actions']) {
      expect(screen.getByTestId(`details-card-${card}-summary`)).toHaveTextContent('This host does not share these details');
      expect(screen.getByTestId(`details-card-${card}`)).toHaveTextContent('host may need an update.');
      expect(screen.getByTestId(`details-card-${card}`)).not.toHaveTextContent('Loading');
    }
    expect(screen.getByTestId('details-card-settings')).toHaveTextContent('This host doesn’t share these settings.');
    expect(screen.queryByTestId('other-machine-remote-peer')).not.toBeInTheDocument();
    expect(screen.getByTestId('details-card-other-machines')).toHaveTextContent('Earlier private peers are withheld');
    expect(screen.queryByTestId('other-machine-local-only')).not.toBeInTheDocument();
    expect(screen.getByTestId('details-settings-remote')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add connection' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(window.clubhouse.actions.list).not.toHaveBeenCalled();
    expect(window.clubhouse.mcpBinding.getConnectionGrants).not.toHaveBeenCalled();
    expect(window.clubhouse.git.branchChanges).not.toHaveBeenCalled();
    expect(window.clubhouse.dispatcher.getPresence).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.updateDurable).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.agentSpawn).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.agentWake).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.agentKill).not.toHaveBeenCalled();
    expect(hostRead).toHaveBeenCalledTimes(1);
  });

  it('recognizes the namespaced Dispatcher project while its host is offline without a snapshot', async () => {
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ ...satellite, state: 'disconnected', snapshot: null }] }); });
    await renderSettled(<AgentDetails agent={remote} />);
    expect(screen.queryByTestId('details-card-session')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-other-machines-toggle')); });
    expect(screen.getByTestId('details-card-other-machines')).toHaveTextContent('Earlier private peers are withheld.');
    expect(screen.queryByTestId('other-machine-local-only')).not.toBeInTheDocument();
    expect(screen.getByTestId('details-card-actions-summary')).toHaveTextContent('Host offline');
  });

  it('keeps ordinary remote agents named Dispatcher on their normal cards', async () => {
    await renderSettled(<AgentDetails agent={{ ...agent, id: namespacedAgentId('sat', 'normal'), projectId: namespacedProjectId('sat', 'p1'), name: 'Dispatcher' }} />);
    for (const card of ['settings', 'changes', 'skills-mcp', 'session', 'actions']) {
      expect(screen.getByTestId(`details-card-${card}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('details-card-connections')).toBeInTheDocument();
    expect(screen.queryByTestId('details-card-other-machines')).not.toBeInTheDocument();
    await act(async () => {});
    expect(window.clubhouse.actions.list).not.toHaveBeenCalled();
  });
});

describe('useBranchChanges', () => {
  afterEach(() => {
    cleanup(); vi.useRealTimers(); });

  it('reads at most once per interval and never overlaps reads', async () => {
    vi.useFakeTimers();
    let resolve!: (v: typeof branch) => void;
    const calls: number[] = [];
    window.clubhouse.git.branchChanges = vi.fn(() => { calls.push(Date.now()); return new Promise((r) => { resolve = r; }); }) as never;
    const { rerender } = renderHook(({ k }) => useBranchChanges('/w', k), { initialProps: { k: 0 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(calls).toHaveLength(1);
    // Tool events while the read runs queue exactly one more read.
    await act(async () => { rerender({ k: 1 }); });
    await act(async () => { rerender({ k: 2 }); });
    await act(async () => { rerender({ k: 3 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(BRANCH_REFRESH_MS * 2); });
    expect(calls).toHaveLength(1);
    await act(async () => { resolve(branch); await vi.advanceTimersByTimeAsync(BRANCH_REFRESH_MS); });
    expect(calls).toHaveLength(2);
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(BRANCH_REFRESH_MS);
  });
});

describe('relativeFolder', () => {
  it('only treats a path as inside the project on a separator boundary', () => {
    expect(relativeFolder('/work/proj/.clubhouse/agents/x', '/work/proj')).toBe('.clubhouse/agents/x');
    expect(relativeFolder('/work/project-two/x', '/work/proj')).toBeNull();
    expect(relativeFolder('C:\\work\\proj\\agents\\x', 'C:\\work\\proj')).toBe('agents\\x');
    expect(relativeFolder(undefined, '/work/proj')).toBeNull();
  });
});

describe('detailsStore', () => {
  it('toggles, remembers the choice and reveals a card', () => {
    useAgentDetailsStore.getState().setOpen(false);
    useAgentDetailsStore.getState().toggle();
    expect(useAgentDetailsStore.getState().open).toBe(true);
    expect(localStorage.getItem('clubhouse.agentDetails.open')).toBe('1');
    useAgentDetailsStore.getState().setOpen(false);
    useAgentDetailsStore.getState().reveal({ agentId: 'a1', card: 'changes' });
    const { open, focus } = useAgentDetailsStore.getState();
    expect(open).toBe(true);
    expect(focus).toMatchObject({ agentId: 'a1', card: 'changes' });
  });

  it('doesn\'t change the main window\'s choice from a popout', () => {
    const isPopout = window.clubhouse.window.isPopout;
    window.clubhouse.window.isPopout = () => true;
    try {
      localStorage.setItem('clubhouse.agentDetails.open', '0');
      useAgentDetailsStore.getState().setOpen(true);
      expect(localStorage.getItem('clubhouse.agentDetails.open')).toBe('0');
    } finally {
      window.clubhouse.window.isPopout = isPopout;
    }
  });

  it('isolates live session duration clock ticks from sibling details cards', async () => {
    vi.useFakeTimers();
    const spawnedAt = Date.now() - 60_000;
    useAgentStore.setState({ agents: { [agent.id]: agent }, agentSpawnedAt: { [agent.id]: spawnedAt } });
    const origSettings = SettingsCardMod.SettingsCard;
    let settingsRenders = 0;
    const settingsSpy = vi.spyOn(SettingsCardMod, 'SettingsCard').mockImplementation((props) => {
      settingsRenders++;
      return origSettings(props);
    });
    try {
      await renderSettled(<AgentDetails agent={agent} />);
      await act(async () => {
        vi.advanceTimersByTime(3_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      settingsRenders = 0;
      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(settingsRenders).toBe(0);
      expect(screen.getByTestId('details-card-session-summary')).toHaveTextContent('2m');
    } finally {
      settingsSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
