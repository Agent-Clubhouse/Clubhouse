import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen, waitFor, cleanup } from '@testing-library/react';
import type { Agent, AgentMcpConnection } from '../../../../shared/types';
import { MINIMAL_CHAT_CAPABILITIES } from '../../../../shared/chat';
import { createChatViewState } from '../../../stores/chatStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import { useProjectStore } from '../../../stores/projectStore';
import { AgentDetails } from './AgentDetails';
import { useAgentDetailsStore } from './detailsStore';
import { mcpRows, mcpSummary, useClubhouseMcpConnection } from './McpCard';
import { DISPATCHER_OFF } from '../../../../shared/dispatcher-types';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';

const SPAWNED = 1_000;

const agent: Agent = {
  id: 'a1', projectId: 'p1', name: 'faithful-urchin', kind: 'durable', status: 'running', color: 'teal',
  orchestrator: 'claude-code', worktreePath: '/work/proj/.clubhouse/agents/faithful-urchin', mcpIds: ['github'],
};

describe('mcpRows and mcpSummary', () => {
  it('counts what the CLI reported, connected first', () => {
    const live = [
      { name: 'linear', status: 'failed' as const },
      { name: 'clubhouse', status: 'connected' as const },
      { name: 'figma', status: 'needs_auth' as const },
      { name: 'github', status: 'connected' as const },
    ];
    const { rows, configuredOnly } = mcpRows(live, null, ['github', 'sentry']);
    expect(rows.map((r) => r.name)).toEqual(['clubhouse', 'github', 'figma', 'linear']);
    expect(configuredOnly).toEqual(['sentry']);
    expect(mcpSummary(rows, configuredOnly)).toBe('2 connected · 1 needs sign-in · 1 not connected · 1 configured');
  });

  it('adds the Clubhouse MCP from the bridge, with its tool count, when the CLI list is missing or stale', () => {
    expect(mcpRows(null, { connectedAt: 1, toolCount: 9 }, []).rows).toEqual([{ name: 'clubhouse', status: 'connected', toolCount: 9 }]);
    const { rows } = mcpRows([{ name: 'clubhouse', status: 'pending' }], { connectedAt: 1, toolCount: null }, []);
    expect(rows).toEqual([{ name: 'clubhouse', status: 'connected', toolCount: undefined }]);
  });

  it('says none when there is nothing at all', () => {
    expect(mcpSummary([], [])).toBe('none');
  });
});

describe('MCP servers card', () => {
  const connectionListeners = new Set<(agentId: string) => void>();
  const notifyConnection = (agentId = agent.id) => act(() => {
    for (const listener of connectionListeners) listener(agentId);
  });

  beforeEach(() => {
    useDispatcherStore.getState().setState(DISPATCHER_OFF);
    connectionListeners.clear();
    window.clubhouse.mcpBinding.onAgentConnectionChanged = vi.fn((listener) => {
      connectionListeners.add(listener);
      return () => { connectionListeners.delete(listener); };
    });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: '/work/proj' }] as never });
    useAgentDetailsStore.setState({ open: true, focus: { agentId: agent.id, card: 'mcp', nonce: 1 } });
    useAgentStore.setState({ agentSpawnedAt: { a1: SPAWNED } } as never);
    useMcpBindingStore.setState({
      bindings: [
        { agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Agent', targetName: 'curious-tapir' },
        { agentId: 'other', targetId: 'a3', targetKind: 'agent', label: 'Agent', targetName: 'not-mine' },
      ],
    });
    window.clubhouse.git.branchChanges = vi.fn(async () => ({ available: false, files: [] }));
    window.clubhouse.mcpBinding.getAgentConnection = vi.fn(async () => ({ connectedAt: SPAWNED + 5, toolCount: 9 }));
  });

  afterEach(() => {

    cleanup();
    useDispatcherStore.getState().setState(DISPATCHER_OFF);
    useProjectStore.setState({ projects: [] });
    useMcpBindingStore.setState({ bindings: [] });
  });

  it('lists a chat agent\'s live servers, not "none configured" (#2093)', async () => {
    const chat = {
      ...createChatViewState('a1'),
      mcpServers: [
        { name: 'clubhouse', status: 'connected' as const },
        { name: 'github', status: 'connected' as const },
        { name: 'slack', status: 'connected' as const },
        { name: 'linear', status: 'failed' as const },
      ],
    };
    await renderSettled(<AgentDetails agent={{ ...agent, mcpIds: [] }} chat={chat} />);
    expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('3 connected · 1 not connected');
    const card = screen.getByTestId('details-card-mcp');
    expect(card).not.toHaveTextContent('none configured');
    await waitFor(() => expect(card).toHaveTextContent('Connected · 9 tools'));
    expect(screen.getAllByTestId('details-mcp-row').map((r) => r.textContent)).toEqual([
      'ClubhouseConnected · 9 tools', 'githubConnected', 'slackConnected', 'linearFailed',
    ]);
    // The Clubhouse MCP's wires, and only this agent's.
    expect(screen.getByTestId('details-mcp-wires')).toHaveTextContent('Connected to curious-tapir');
    expect(screen.getByTestId('details-mcp-wires')).not.toHaveTextContent('not-mine');
  });

  it('leaves the Dispatcher connections to its own card and keeps ordinary target connections', async () => {
    await act(async () => { useDispatcherStore.getState().setState({
      ...DISPATCHER_OFF, agentId: 'work', chatAgentId: 'chat',
      config: { id: 'work', name: 'Rosie', color: 'indigo', createdAt: 'then' },
    }); });
    await act(async () => { useMcpBindingStore.setState({ bindings: [
      { agentId: 'a1', targetId: 'work', targetKind: 'agent', label: 'Dispatcher controller', targetName: 'Rosie' },
      { agentId: 'a1', targetId: 'chat', targetKind: 'agent', label: 'Rosie', targetName: 'Rosie' },
      { agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Agent', targetName: 'curious-tapir' },
    ] }); });
    await renderSettled(<AgentDetails agent={agent} />);
    await waitFor(() => expect(screen.getByTestId('details-mcp-wires')).toBeInTheDocument());
    expect(screen.queryByText('Connected to Rosie')).toBeNull();
    expect(screen.getByText('Connected to curious-tapir')).toBeInTheDocument();
    expect(useMcpBindingStore.getState().bindings[0].targetName).toBe('Rosie');
  });

  it('shows a terminal agent\'s Clubhouse MCP connection and keeps configured servers apart', async () => {
    await renderSettled(<AgentDetails agent={agent} />);
    await waitFor(() => expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('1 connected · 1 configured'));
    expect(screen.getAllByTestId('details-mcp-row')[0]).toHaveTextContent('ClubhouseConnected · 9 tools');
    expect(screen.getByTestId('details-mcp-configured')).toHaveTextContent('githubConfigured');
    expect(window.clubhouse.mcpBinding.getAgentConnection).toHaveBeenCalledWith('a1');
  });

  it('doesn\'t count a handshake from before the agent started', async () => {
    window.clubhouse.mcpBinding.getAgentConnection = vi.fn(async () => ({ connectedAt: SPAWNED - 1, toolCount: 9 }));
    await renderSettled(<AgentDetails agent={{ ...agent, mcpIds: [] }} />);
    await waitFor(() => expect(window.clubhouse.mcpBinding.getAgentConnection).toHaveBeenCalled());
    expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('none');
    expect(screen.getByTestId('details-card-mcp')).toHaveTextContent('isn’t connected to any MCP servers');
  });

  it('updates an open terminal card after a delayed handshake and later tool discovery (#2163)', async () => {
    const getConnection = vi.fn<() => Promise<AgentMcpConnection | null>>().mockResolvedValue(null);
    window.clubhouse.mcpBinding.getAgentConnection = getConnection;
    await renderSettled(<AgentDetails agent={{ ...agent, orchestrator: 'copilot-cli', mcpIds: [] }} />);
    await act(async () => {});
    expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('none');

    const calls = getConnection.mock.calls.length;
    notifyConnection('other-agent');
    await act(async () => {});
    expect(getConnection).toHaveBeenCalledTimes(calls);

    getConnection.mockResolvedValue({ connectedAt: SPAWNED + 4_000, toolCount: null });
    notifyConnection();
    await waitFor(() => expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('1 connected'));
    expect(screen.getByTestId('details-mcp-row')).toHaveTextContent('ClubhouseConnected');
    getConnection.mockResolvedValue({ connectedAt: SPAWNED + 4_000, toolCount: 9 });
    notifyConnection();
    await waitFor(() => expect(screen.getByTestId('details-mcp-row')).toHaveTextContent('Connected · 9 tools'));

    getConnection.mockResolvedValue(null);
    notifyConnection();
    await waitFor(() => expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('none'));
  });

  it.each(['resolve', 'reject'] as const)('ignores a stale initial read that later %ss after a connection event', async (outcome) => {
    let resolve!: (connection: AgentMcpConnection | null) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<AgentMcpConnection | null>((res, rej) => { resolve = res; reject = rej; });
    const connected = { connectedAt: SPAWNED + 4_000, toolCount: 9 };
    window.clubhouse.mcpBinding.getAgentConnection = vi.fn()
      .mockReturnValueOnce(pending).mockResolvedValue(connected);
    const { result } = await renderHookSettled(() => useClubhouseMcpConnection(agent, SPAWNED, 'unchanged'));
    await act(async () => {});
    notifyConnection();
    await waitFor(() => expect(result.current).toEqual(connected));
    await act(async () => {
      if (outcome === 'resolve') resolve(null);
      else reject(new Error('stale read failed'));
    });
    expect(result.current).toEqual(connected);
  });

  it('clears the old run on respawn, rejects old handshakes, and unsubscribes on stop and unmount', async () => {
    const { result, rerender, unmount } = await renderHookSettled(
      ({ currentAgent, spawnedAt }) => useClubhouseMcpConnection(currentAgent, spawnedAt, 'unchanged'),
      { initialProps: { currentAgent: agent, spawnedAt: SPAWNED } },
    );
    await waitFor(() => expect(result.current?.toolCount).toBe(9));
    expect(connectionListeners.size).toBe(1);
    await act(async () => { rerender({ currentAgent: agent, spawnedAt: SPAWNED + 10_000 }); });
    await act(async () => {});
    expect(result.current).toBeNull();
    notifyConnection();
    await act(async () => {});
    expect(result.current).toBeNull();
    expect(connectionListeners.size).toBe(1);

    await act(async () => { rerender({ currentAgent: { ...agent, status: 'sleeping' }, spawnedAt: SPAWNED + 10_000 }); });
    expect(connectionListeners.size).toBe(0);
    await act(async () => { rerender({ currentAgent: agent, spawnedAt: SPAWNED }); });
    await waitFor(() => expect(result.current?.toolCount).toBe(9));
    unmount();
    expect(connectionListeners.size).toBe(0);
  });

  it('ignores a pending read from the previous agent after switching agents', async () => {
    let resolve!: (connection: AgentMcpConnection | null) => void;
    window.clubhouse.mcpBinding.getAgentConnection = vi.fn()
      .mockReturnValueOnce(new Promise<AgentMcpConnection | null>((res) => { resolve = res; }))
      .mockResolvedValue(null);
    const { result, rerender } = await renderHookSettled(
      (currentAgent) => useClubhouseMcpConnection(currentAgent, SPAWNED, 'unchanged'),
      { initialProps: agent },
    );
    await act(async () => {});
    await act(async () => { rerender({ ...agent, id: 'other' }); });
    await act(async () => { resolve({ connectedAt: SPAWNED + 5, toolCount: 9 }); });
    expect(result.current).toBeNull();
    expect(connectionListeners.size).toBe(1);
  });

  it('lists no connection when the Clubhouse MCP is off and its handler is missing', async () => {
    window.clubhouse.mcpBinding.getAgentConnection = vi.fn(async () => { throw new Error('No handler registered'); });
    await renderSettled(<AgentDetails agent={agent} />);
    await waitFor(() => expect(window.clubhouse.mcpBinding.getAgentConnection).toHaveBeenCalled());
    expect(screen.getByTestId('details-card-mcp-summary')).toHaveTextContent('1 configured');
  });
});

describe('Session context window', () => {
  beforeEach(() => {
    useAgentDetailsStore.setState({ focus: null });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: '/work/proj' }] as never });
    window.clubhouse.git.branchChanges = vi.fn(async () => ({ available: false, files: [] }));
  });

  it('is left out until reported, then appears inside Session through the old focus target', async () => {
    const chat = { ...createChatViewState('a1'), capabilities: { ...MINIMAL_CHAT_CAPABILITIES, usage: 'tokens' as const } };
    const { rerender } = await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    expect(screen.queryByTestId('details-card-context')).not.toBeInTheDocument();
    await act(async () => { rerender(<AgentDetails agent={agent} chat={{ ...chat, usage: { ...chat.usage, context: { used: 62_000, size: 100_000 } } }} />); });
    await act(async () => useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'context' }));
    expect(screen.getByTestId('details-card-session')).toHaveAttribute('data-open', 'true');
    expect(screen.getByTestId('details-session-context')).toHaveTextContent('62% of 100k');
    expect(screen.queryByTestId('details-card-context')).not.toBeInTheDocument();
  });

  it('keeps input-window provenance and hides live context asleep or when unsupported', async () => {
    const chat = {
      ...createChatViewState('a1'),
      capabilities: { ...MINIMAL_CHAT_CAPABILITIES, usage: 'tokens' as const },
      usage: { ...createChatViewState('a1').usage, context: { used: 25_000, size: 100_000, window: 'input' as const } },
    };
    const { rerender } = await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    await act(async () => useAgentDetailsStore.getState().reveal({ agentId: agent.id, card: 'context' }));
    expect(screen.getByTestId('details-session-context')).toHaveTextContent('25% of 100k input');
    expect(screen.getByTestId('details-session-context')).toHaveTextContent('after its output reserve');
    await act(async () => { rerender(<AgentDetails agent={agent} chat={{ ...chat, capabilities: MINIMAL_CHAT_CAPABILITIES }} />); });
    expect(screen.queryByTestId('details-session-context')).not.toBeInTheDocument();
    await act(async () => { rerender(<AgentDetails agent={{ ...agent, status: 'sleeping' }} chat={chat} />); });
    expect(screen.getByTestId('details-card-session')).toHaveAccessibleName('Last session');
    expect(screen.queryByTestId('details-session-context')).not.toBeInTheDocument();
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

async function renderHookSettled<Result, Props>(...args: Parameters<typeof renderHook<Result, Props>>) {
  let view!: ReturnType<typeof renderHook<Result, Props>>;
  await act(async () => { view = renderHook(...args); });
  return view;
}
