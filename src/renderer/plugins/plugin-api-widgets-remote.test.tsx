import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Agent } from '../../shared/types';

vi.mock('../features/agents/AgentTerminal', () => ({
  AgentTerminal: () => <div data-testid="agent-terminal-stub" />,
}));

vi.mock('../features/agents/chat/AgentView', () => ({
  AgentView: () => <div data-testid="agent-view-stub" />,
}));

vi.mock('../features/agents/SleepingAgent', () => ({
  SleepingAgent: ({ agent }: { agent: Agent }) => (
    <div data-testid="sleeping-agent-rendered" data-agent-id={agent.id}>
      {agent.name}
    </div>
  ),
}));

vi.mock('../features/agents/AgentAvatar', () => ({
  AgentAvatar: ({ agent, size }: { agent: Agent; size?: string }) => (
    <div data-testid="agent-avatar-rendered" data-agent-id={agent.id} data-size={size ?? ''}>
      {agent.name}
    </div>
  ),
  AgentAvatarWithRing: ({ agent }: { agent: Agent }) => (
    <div data-testid="agent-avatar-ring-rendered" data-agent-id={agent.id}>
      {agent.name}
    </div>
  ),
}));

vi.mock('../features/agents/QuickAgentGhost', () => ({
  QuickAgentGhost: () => <div data-testid="quick-agent-ghost-stub" />,
}));

vi.mock('../features/popout/PoppedOutPlaceholder', () => ({
  PoppedOutPlaceholder: () => <div data-testid="popout-placeholder-stub" />,
}));

import { createWidgetsAPI } from './plugin-api-ui';
import { useAgentStore } from '../stores/agentStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';

function makeAgent(id: string, name: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    projectId: 'proj-1',
    name,
    kind: 'durable',
    status: 'sleeping',
    color: 'indigo',
    ...overrides,
  };
}

describe('createWidgetsAPI — local and remote agent resolution', () => {
  beforeEach(() => {
    useAgentStore.setState({ agents: {} });
    useRemoteProjectStore.setState({ remoteAgents: {} });
  });

  afterEach(() => {
    useAgentStore.setState({ agents: {} });
    useRemoteProjectStore.setState({ remoteAgents: {} });
  });

  describe('SleepingAgent adapter', () => {
    it('resolves a local agent from useAgentStore', () => {
      const { SleepingAgent } = createWidgetsAPI();
      useAgentStore.setState({ agents: { 'local-1': makeAgent('local-1', 'Local Alpha') } });

      render(<SleepingAgent agentId="local-1" />);

      const el = screen.getByTestId('sleeping-agent-rendered');
      expect(el).toHaveAttribute('data-agent-id', 'local-1');
      expect(el).toHaveTextContent('Local Alpha');
    });

    it('falls back to a remote agent from useRemoteProjectStore when absent locally', () => {
      const { SleepingAgent } = createWidgetsAPI();
      const remoteId = 'remote||sat-1||agent-r1';
      useRemoteProjectStore.setState({
        remoteAgents: {
          [remoteId]: makeAgent(remoteId, 'Remote Beta', { projectId: 'remote||sat-1||proj-1' }),
        },
      });

      render(<SleepingAgent agentId={remoteId} />);

      const el = screen.getByTestId('sleeping-agent-rendered');
      expect(el).toHaveAttribute('data-agent-id', remoteId);
      expect(el).toHaveTextContent('Remote Beta');
    });

    it('prefers the local agent over a remote entry with the same ID', () => {
      const { SleepingAgent } = createWidgetsAPI();
      useAgentStore.setState({ agents: { shared: makeAgent('shared', 'Local Wins') } });
      useRemoteProjectStore.setState({ remoteAgents: { shared: makeAgent('shared', 'Remote Loses') } });

      render(<SleepingAgent agentId="shared" />);

      expect(screen.getByTestId('sleeping-agent-rendered')).toHaveTextContent('Local Wins');
    });

    it('renders nothing when agentId exists in neither store', () => {
      const { SleepingAgent } = createWidgetsAPI();
      const { container } = render(<SleepingAgent agentId="missing-agent" />);

      expect(container.firstChild).toBeNull();
    });
  });

  describe('AgentAvatar adapter', () => {
    it('resolves a local agent and forwards size', () => {
      const { AgentAvatar } = createWidgetsAPI();
      useAgentStore.setState({ agents: { 'local-1': makeAgent('local-1', 'Local Alpha') } });

      render(<AgentAvatar agentId="local-1" size="sm" />);

      const el = screen.getByTestId('agent-avatar-rendered');
      expect(el).toHaveAttribute('data-agent-id', 'local-1');
      expect(el).toHaveAttribute('data-size', 'sm');
      expect(el).toHaveTextContent('Local Alpha');
    });

    it('falls back to a remote agent from useRemoteProjectStore when absent locally', () => {
      const { AgentAvatar } = createWidgetsAPI();
      const remoteId = 'remote||sat-1||agent-r2';
      useRemoteProjectStore.setState({
        remoteAgents: {
          [remoteId]: makeAgent(remoteId, 'Remote Gamma', { projectId: 'remote||sat-1||proj-1' }),
        },
      });

      render(<AgentAvatar agentId={remoteId} size="2xs" />);

      const el = screen.getByTestId('agent-avatar-rendered');
      expect(el).toHaveAttribute('data-agent-id', remoteId);
      expect(el).toHaveAttribute('data-size', '2xs');
      expect(el).toHaveTextContent('Remote Gamma');
    });

    it('renders AgentAvatarWithRing when showStatusRing is true', () => {
      const { AgentAvatar } = createWidgetsAPI();
      const remoteId = 'remote||sat-1||agent-r3';
      useRemoteProjectStore.setState({
        remoteAgents: {
          [remoteId]: makeAgent(remoteId, 'Ringed Remote', { projectId: 'remote||sat-1||proj-1' }),
        },
      });

      render(<AgentAvatar agentId={remoteId} showStatusRing />);

      const el = screen.getByTestId('agent-avatar-ring-rendered');
      expect(el).toHaveAttribute('data-agent-id', remoteId);
      expect(el).toHaveTextContent('Ringed Remote');
    });

    it('prefers the local agent over a remote entry with the same ID', () => {
      const { AgentAvatar } = createWidgetsAPI();
      useAgentStore.setState({ agents: { shared: makeAgent('shared', 'Local Avatar') } });
      useRemoteProjectStore.setState({ remoteAgents: { shared: makeAgent('shared', 'Remote Avatar') } });

      render(<AgentAvatar agentId="shared" />);

      expect(screen.getByTestId('agent-avatar-rendered')).toHaveTextContent('Local Avatar');
    });

    it('renders nothing when agentId exists in neither store', () => {
      const { AgentAvatar } = createWidgetsAPI();
      const { container } = render(<AgentAvatar agentId="missing-avatar" />);

      expect(container.firstChild).toBeNull();
    });
  });
});
