/**
 * Widget adapters (SleepingAgent, AgentAvatar) resolve agents from both the
 * local and the remote agent stores — fixing the issue where sleeping remote
 * agents rendered as null.
 *
 * createWidgetsAPI() loads the heavy agent components with lazy `require()`
 * calls (to dodge circular imports), which `vi.mock` cannot intercept and
 * which cannot load .tsx under vitest. The loader hook below answers those
 * requests with fake components that expose the `agent` they were handed, so
 * the real adapters run and we assert what they render.
 */
import React from 'react';
import Module from 'node:module';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { createWidgetsAPI } from './plugin-api-ui';
import { useAgentStore } from '../stores/agentStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import type { Agent } from '../../shared/types';

type AgentProp = { agent: Agent; size?: string };

const FakeSleepingAgent = ({ agent }: AgentProp) =>
  React.createElement('div', { 'data-testid': 'sleeping-agent' }, agent.name);
const FakeAgentAvatar = ({ agent, size }: AgentProp) =>
  React.createElement('div', { 'data-testid': 'agent-avatar' }, `${agent.name}|${size ?? 'default'}`);
const FakeAgentAvatarWithRing = ({ agent }: AgentProp) =>
  React.createElement('div', { 'data-testid': 'agent-avatar-ring' }, agent.name);
const FakeStub = () => null;

const FAKE_MODULES: Array<[suffix: string, exports: Record<string, unknown>]> = [
  ['features/agents/AgentTerminal', { AgentTerminal: FakeStub }],
  ['features/agents/chat/AgentView', { AgentView: FakeStub }],
  ['features/agents/SleepingAgent', { SleepingAgent: FakeSleepingAgent }],
  ['features/agents/AgentAvatar', { AgentAvatar: FakeAgentAvatar, AgentAvatarWithRing: FakeAgentAvatarWithRing }],
  ['features/agents/QuickAgentGhost', { QuickAgentGhost: FakeStub }],
  ['features/popout/PoppedOutPlaceholder', { PoppedOutPlaceholder: FakeStub }],
];

type ModuleLoader = (request: string, ...rest: unknown[]) => unknown;

function makeAgent(id: string, name: string): Agent {
  return { id, name } as unknown as Agent;
}

describe('widget adapter remote agent support', () => {
  const initialAgentState = useAgentStore.getState();
  const initialRemoteState = useRemoteProjectStore.getState();

  beforeEach(() => {
    const loader = Module as unknown as { _load: ModuleLoader };
    const realLoad = loader._load;
    vi.spyOn(loader, '_load').mockImplementation(function (this: unknown, request: string, ...rest: unknown[]) {
      const fake = FAKE_MODULES.find(([suffix]) => request.endsWith(suffix));
      return fake ? fake[1] : realLoad.call(this, request, ...rest);
    });
    useAgentStore.setState({ agents: {} });
    useRemoteProjectStore.setState({ remoteAgents: {} });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAgentStore.setState(initialAgentState, true);
    useRemoteProjectStore.setState(initialRemoteState, true);
  });

  describe('SleepingAgent', () => {
    it('renders an agent that exists only in the local store', () => {
      useAgentStore.setState({ agents: { a1: makeAgent('a1', 'Local One') } });
      const { SleepingAgent } = createWidgetsAPI();

      render(React.createElement(SleepingAgent, { agentId: 'a1' }));

      expect(screen.getByTestId('sleeping-agent')).toHaveTextContent('Local One');
    });

    it('renders an agent that exists only in the remote store (not null)', () => {
      useRemoteProjectStore.setState({ remoteAgents: { 'remote||a2': makeAgent('remote||a2', 'Remote Two') } });
      const { SleepingAgent } = createWidgetsAPI();

      render(React.createElement(SleepingAgent, { agentId: 'remote||a2' }));

      expect(screen.getByTestId('sleeping-agent')).toHaveTextContent('Remote Two');
    });

    it('prefers the local agent when the id is in both stores', () => {
      useAgentStore.setState({ agents: { a3: makeAgent('a3', 'Local Three') } });
      useRemoteProjectStore.setState({ remoteAgents: { a3: makeAgent('a3', 'Remote Three') } });
      const { SleepingAgent } = createWidgetsAPI();

      render(React.createElement(SleepingAgent, { agentId: 'a3' }));

      expect(screen.getByTestId('sleeping-agent')).toHaveTextContent('Local Three');
    });

    it('renders nothing when the agent is in neither store', () => {
      const { SleepingAgent } = createWidgetsAPI();

      const { container } = render(React.createElement(SleepingAgent, { agentId: 'missing' }));

      expect(container).toBeEmptyDOMElement();
    });
  });

  describe('AgentAvatar', () => {
    it('renders an agent that exists only in the local store', () => {
      useAgentStore.setState({ agents: { a1: makeAgent('a1', 'Local One') } });
      const { AgentAvatar } = createWidgetsAPI();

      render(React.createElement(AgentAvatar, { agentId: 'a1', size: 'sm' }));

      expect(screen.getByTestId('agent-avatar')).toHaveTextContent('Local One|sm');
    });

    it('renders an agent that exists only in the remote store (not null)', () => {
      useRemoteProjectStore.setState({ remoteAgents: { 'remote||a2': makeAgent('remote||a2', 'Remote Two') } });
      const { AgentAvatar } = createWidgetsAPI();

      render(React.createElement(AgentAvatar, { agentId: 'remote||a2' }));

      expect(screen.getByTestId('agent-avatar')).toHaveTextContent('Remote Two|default');
    });

    it('uses the status-ring variant for a remote agent when showStatusRing is set', () => {
      useRemoteProjectStore.setState({ remoteAgents: { 'remote||a2': makeAgent('remote||a2', 'Remote Two') } });
      const { AgentAvatar } = createWidgetsAPI();

      render(React.createElement(AgentAvatar, { agentId: 'remote||a2', showStatusRing: true }));

      expect(screen.getByTestId('agent-avatar-ring')).toHaveTextContent('Remote Two');
    });

    it('prefers the local agent when the id is in both stores', () => {
      useAgentStore.setState({ agents: { a3: makeAgent('a3', 'Local Three') } });
      useRemoteProjectStore.setState({ remoteAgents: { a3: makeAgent('a3', 'Remote Three') } });
      const { AgentAvatar } = createWidgetsAPI();

      render(React.createElement(AgentAvatar, { agentId: 'a3' }));

      expect(screen.getByTestId('agent-avatar')).toHaveTextContent('Local Three|default');
    });

    it('renders nothing when the agent is in neither store', () => {
      const { AgentAvatar } = createWidgetsAPI();

      const { container } = render(React.createElement(AgentAvatar, { agentId: 'missing' }));

      expect(container).toBeEmptyDOMElement();
    });
  });
});
