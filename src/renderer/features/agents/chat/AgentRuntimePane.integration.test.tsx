import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
vi.mock('../AgentTerminal', () => ({ FOCUS_ACTIVE_TERMINAL_EVENT: 'fixture:focus-terminal' }));
vi.mock('./ChatView', () => ({ default: ({ onSwitchToTerminal }: { onSwitchToTerminal?: () => void }) => <div data-testid="joint-chat"><button onClick={onSwitchToTerminal} disabled={!onSwitchToTerminal}>Switch to Terminal</button></div> }));
vi.mock('../pane/AgentPaneToolbar', () => ({ TerminalPaneToolbar: ({ runtime }: { runtime?: { onChange(): void } }) => <button disabled={!runtime} onClick={runtime?.onChange}>Switch to Chat</button> }));
vi.mock('../details/AgentDetails', () => ({ AgentDetails: () => null }));
vi.mock('../helpers/HelperHeader', () => ({ HelperHeader: () => null }));
vi.mock('../../managed/SetupChangedBar', () => ({ SetupChangedBar: () => null }));
vi.mock('../details/DetailsToggle', () => ({ DetailsToggle: () => null }));
vi.mock('../review/ChangesReview', () => ({ ChangesReview: () => null }));
vi.mock('../review/useAgentReview', () => ({ useAgentReview: () => ({ active: false }) }));
import { AgentRuntimePane, resetChatFlagCache } from './AgentRuntimePane';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useChatStore } from '../../../stores/chatStore';

const id = 'remote||host||agent';
const attempt = '00000000-0000-4000-8000-000000000001';
let hostMode: 'chat' | 'terminal';
function value(mode: 'chat' | 'terminal', state: 'login_required' | 'terminal_ready' | 'chat_ready'): Agent {
  return { id, projectId: 'remote||host||project', name: 'Fixture agent', kind: 'durable', status: 'running', orchestrator: 'claude-code', color: 'blue',
    executionMode: mode === 'chat' ? 'chat' : 'pty', providerRecovery: { version: 1, attemptId: attempt, providerId: 'claude-code', state, observedAt: 1 } };
}
function Pane() { const agent = useRemoteProjectStore(s => s.remoteAgents[id]); return <AgentRuntimePane agent={agent} terminal={<div data-testid="joint-terminal" />} />; }
beforeEach(() => {
  resetChatFlagCache(); hostMode = 'chat';
  useRemoteProjectStore.setState({ remoteAgents: { [id]: value('chat', 'login_required') }, remoteAgentDetailedStatus: {} });
  useAgentStore.setState({ activeAgentId: id, agentDetailedStatus: {} });
  useChatStore.setState({ agents: {}, live: {} });
  useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Fixture Host', state: 'connected', connectionGeneration: 1 }] as never });
  window.clubhouse.app.getExperimentalSettings = vi.fn(async () => ({ chat: false }));
  window.clubhouse.app.isPreviewEligible = vi.fn(async () => false);
  Object.assign(window.clubhouse.annexClient, {
    runtimeInfo: vi.fn(async () => ({ version: 1, agentId: 'agent', running: true, chat: hostMode === 'chat', chatAvailable: true, switchAvailable: true, runtime: hostMode, nextRuntime: hostMode, sessionId: 'host-session' })),
    runtimeSwitch: vi.fn(async (_host: string, agentId: string, mode: 'chat' | 'terminal') => { hostMode = mode; return { version: 1, agentId, runtime: mode, sessionId: 'host-session', resumed: true }; }),
  });
});

describe('composed provider recovery and host runtime pane', () => {
  it('retains the recovery notice in host chat alongside the available switch and selects the existing terminal after host confirmation', async () => {
    const focus = vi.fn(); window.addEventListener('fixture:focus-terminal', focus);
    try {
      render(<Pane />);
      expect(await screen.findByTestId('joint-chat')).toBeInTheDocument();
      expect(screen.getByTestId('provider-recovery')).toHaveTextContent('Claude Code on Fixture Host');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Switch to Terminal' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Switch to Terminal' }));
      await screen.findByTestId('joint-terminal');
      expect(window.clubhouse.annexClient.runtimeSwitch).toHaveBeenCalledExactlyOnceWith('host', 'agent', 'terminal', 'chat');
      act(() => useRemoteProjectStore.setState({ remoteAgents: { [id]: value('terminal', 'terminal_ready') } }));
      fireEvent.click(screen.getByRole('button', { name: 'Open provider terminal' }));
      expect(focus).toHaveBeenCalledOnce();
      expect(screen.getByTestId('provider-recovery')).toHaveTextContent('Chat has not started');
    } finally { window.removeEventListener('fixture:focus-terminal', focus); }
  });
  it('keeps terminal recovery selection checks, then returns to host chat only on the host runtime/recovery report', async () => {
    hostMode = 'terminal'; useRemoteProjectStore.setState({ remoteAgents: { [id]: value('terminal', 'terminal_ready') } });
    const focus = vi.fn(); window.addEventListener('fixture:focus-terminal', focus);
    try {
      render(<Pane />); await screen.findByTestId('joint-terminal');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Switch to Chat' })).toBeEnabled());
      const old = screen.getByRole('button', { name: 'Open provider terminal' });
      act(() => { useAgentStore.setState({ activeAgentId: 'remote||other||agent' }); fireEvent.click(old); });
      expect(focus).not.toHaveBeenCalled();
      expect(window.clubhouse.annexClient.runtimeSwitch).not.toHaveBeenCalled();
      hostMode = 'chat';
      act(() => useRemoteProjectStore.setState({ remoteAgents: { [id]: value('chat', 'chat_ready') } }));
      await screen.findByTestId('joint-chat');
      expect(screen.queryByRole('button', { name: 'Open provider terminal' })).not.toBeInTheDocument();
      expect(window.clubhouse.annexClient.runtimeSwitch).not.toHaveBeenCalled();
    } finally { window.removeEventListener('fixture:focus-terminal', focus); }
  });
});
