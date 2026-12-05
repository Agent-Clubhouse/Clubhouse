import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useChatStore } from '../../../stores/chatStore';
import { resetChatFlagCache } from './AgentRuntimePane';
import { AgentView } from './AgentView';
import { chatFixture, FIXTURE_AGENT_ID } from './fixtures';

vi.mock('../AgentTerminal', () => ({
  AgentTerminal: ({ agentId, zoneThemeId }: { agentId: string; zoneThemeId?: string }) => (
    <div data-testid="agent-terminal" data-agent-id={agentId} data-zone-theme={zoneThemeId} />
  ),
}));

const agent: Agent = {
  id: FIXTURE_AGENT_ID,
  projectId: 'proj-1',
  name: 'gallant-swift',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
  orchestrator: 'codex-cli',
};
let api = window.clubhouse;
// The renderer setup installs a fresh bridge before each test; follow it.
beforeEach(() => { api = window.clubhouse; });

describe('AgentView', () => {
  beforeEach(() => {
    resetChatFlagCache();
    useRemoteProjectStore.setState({ remoteAgents: {} });
    useChatStore.setState({ agents: {}, loading: {}, loaded: {} });
    useAgentStore.setState({ agents: { [agent.id]: agent } } as never);
    api.app.getExperimentalSettings = vi.fn(async () => ({ chat: true })) as typeof api.app.getExperimentalSettings;
    api.app.isPreviewEligible = vi.fn(async () => true);
    api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
  });

  it('shows chat without the runtime switch for an agent running in chat', async () => {
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, chatAvailable: true }));
    render(<AgentView agentId={agent.id} />);
    await screen.findByTestId('chat-view');
    expect(screen.queryByTestId('agent-terminal')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runtime-switch')).not.toBeInTheDocument();
  });

  it('shows the terminal, with its zone theme, for an agent in the terminal', async () => {
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: false, chatAvailable: true }));
    render(<AgentView agentId={agent.id} zoneThemeId="mocha" />);
    expect(await screen.findByTestId('agent-terminal')).toHaveAttribute('data-zone-theme', 'mocha');
    expect(screen.queryByTestId('terminal-runtime-bar')).not.toBeInTheDocument();
  });

  it('shows an unavailable message for a remote agent missing from the catalog', () => {
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, chatAvailable: true }));
    render(<AgentView agentId="remote||sat||agent-9" />);
    expect(screen.getByRole('status')).toHaveTextContent('Remote agent unavailable');
    expect(screen.queryByTestId('agent-terminal')).not.toBeInTheDocument();
    expect(api.chat.getAgentRuntime).not.toHaveBeenCalled();
  });
  it('renders the remote chat runtime on canvas cards', async () => {
    const remote = { ...agent, id: 'remote||sat||durable_chat', projectId: 'remote||sat||proj-1', executionMode: 'chat' as const };
    useRemoteProjectStore.setState({ remoteAgents: { [remote.id]: remote } });
    useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Studio' }] } as never);
    api.annexClient.chatPage = vi.fn(async () => ({ events: chatFixture('codex', 'conversation').map(e => ({ ...e, agentId: 'durable_chat' })), state: 'idle' })) as never;
    render(<AgentView agentId={remote.id} context="canvas" />);
    expect(await screen.findByTestId('chat-view')).toHaveAttribute('data-view-context', 'canvas');
    expect(screen.getByTestId('chat-remote-machine')).toHaveTextContent('On Studio');
    expect(screen.queryByTestId('agent-terminal')).not.toBeInTheDocument();
    expect(api.chat.readTranscript).not.toHaveBeenCalled();
  });

});
