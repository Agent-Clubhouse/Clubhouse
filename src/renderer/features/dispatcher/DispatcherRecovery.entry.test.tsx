import React, { useEffect } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
const terminal = vi.hoisted(() => ({ focused: [] as string[] }));
vi.mock('../agents/AgentTerminal', () => ({
  FOCUS_ACTIVE_TERMINAL_EVENT: 'clubhouse:focus-active-terminal',
  AgentTerminal: ({ agentId }: { agentId: string }) => {
    useEffect(() => { const onFocus = () => terminal.focused.push(agentId); window.addEventListener('clubhouse:focus-active-terminal', onFocus); return () => window.removeEventListener('clubhouse:focus-active-terminal', onFocus); }, [agentId]);
    return <div data-testid="recovery-pty" data-agent-id={agentId} />;
  },
}));
vi.mock('../agents/chat/AgentRuntimePane', () => ({ AgentRuntimePane: ({ agent }: { agent: Agent }) => <div data-testid="ordinary-chat" data-mode={agent.executionMode} data-agent-id={agent.id} /> }));
vi.mock('../agents/chat/ChatStream', () => ({ ChatStream: () => <div data-testid="offline-chat" /> }));
vi.mock('../agents/chat/MessageBlocks', () => ({ formatWhen: () => '' }));
vi.mock('../agents/chat/useChatSession', () => ({ CHAT_TRANSCRIPT_TAIL: 1500, useChatTranscript: () => {}, useChatState: () => undefined, useChatLoading: () => false, useEarlierHistory: () => ({ partial: false, loadAll: () => {} }), useHoldChatItems: () => {} }));
vi.mock('./DispatcherSetup', () => ({ DispatcherSetup: () => null }));
vi.mock('./SetupOffer', () => ({ SetupOffer: () => null }));
vi.mock('./DispatcherWorkView', () => ({ DispatcherWorkView: () => null }));
vi.mock('./RemoteApprovals', () => ({ RemoteApprovals: () => null }));
vi.mock('./RemoteControllerChatView', () => ({ RemoteControllerChatView: () => <div data-testid="controller-chat" /> }));
vi.mock('./RemoteDispatcherDetails', () => ({ RemoteDispatcherDetails: () => <div data-testid="dispatcher-details" /> }));
vi.mock('../agents/SleepingAgent', () => ({ SleepingAgent: () => null }));
vi.mock('../agents/HeadlessAgentView', () => ({ HeadlessAgentView: () => null }));
vi.mock('../../hooks/usePopouts', () => ({ usePopouts: () => ({ findAgentPopout: () => null }) }));
import { DispatcherView } from './DispatcherView';
import { useDispatcherStore } from './dispatcherStore';
import { useRemoteDispatcherSelection } from './remoteDispatcherSelection';
import { useLeadStore, _resetLeadStoreForTesting } from './leadStore';
import { useAgentStore } from '../../stores/agentStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import type { DispatcherLeadState } from '../../../shared/dispatcher-lead';

const id = 'remote||sat||dispatcher';
const agent = { id, projectId: 'remote||sat||__dispatcher__', name: 'Host Dispatcher', kind: 'durable', status: 'running', executionMode: 'pty', providerRecovery: { version: 1, attemptId: '00000000-0000-4000-8000-000000000001', providerId: 'claude-code', state: 'terminal_ready', observedAt: 1 } } as Agent;
const follower = { available: true, following: true, role: 'follower', lead: { machine: 'fp1', name: 'Host', online: true }, choices: [], confirmedBy: [], waitingOn: [], outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null }, localNews: { count: 0, needsUser: false } } as unknown as DispatcherLeadState;
function host(value: Agent, connected = true) {
  useRemoteProjectStore.setState({ remoteAgents: { [value.id]: value } });
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Fixture Host', fingerprint: 'FP1', state: connected ? 'connected' : 'disconnected', snapshot: { dispatcher: { agent: { ...value, id: 'dispatcher', projectId: '__dispatcher__' } } } }] as never });
}
beforeEach(() => {
  terminal.focused = []; _resetLeadStoreForTesting();
  useLeadStore.setState({ state: null });
  useRemoteDispatcherSelection.getState().select('fp1');
  useAgentStore.setState({ activeAgentId: 'unrelated-project-agent', agents: {} });
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, chatAgentId: 'local-chat' });
  window.clubhouse.dispatcher.getLead = vi.fn(async () => useLeadStore.getState().state!);
  host(agent);
});
describe('mounted remote Dispatcher recovery entry points', () => {
  it('keeps the selected controller chat route distinct from recovery PTY routing', () => {
    useRemoteDispatcherSelection.getState().select('fp1', false, true);
    render(<DispatcherView />);
    expect(screen.getByTestId('controller-chat')).toBeInTheDocument();
    expect(screen.queryByTestId('recovery-pty')).toBeNull();
  });
  for (const mode of ['selected', 'followed']) {
    const select = () => { if (mode === 'followed') { useRemoteDispatcherSelection.getState().select(null); useLeadStore.setState({ state: follower }); } };
    it(`${mode}: opens the correctly namespaced confirmed PTY despite an unrelated activeAgentId`, () => {
      select(); render(<DispatcherView />);
      expect(screen.getByTestId('recovery-pty')).toHaveAttribute('data-agent-id', id);
      expect(screen.getByTestId('provider-recovery')).toHaveTextContent('Claude Code on Fixture Host');
      fireEvent.click(screen.getByRole('button', { name: 'Open provider terminal' }));
      expect(terminal.focused).toEqual([id]);
      expect(screen.queryByTestId('ordinary-chat')).toBeNull();
    });
    it(`${mode}: retires the terminal on target change and returns to ordinary chat on actual recovery`, () => {
      select(); const view = render(<DispatcherView />);
      act(() => host({ ...agent, executionMode: 'chat', providerRecovery: { ...agent.providerRecovery!, state: 'chat_ready' } }));
      expect(screen.queryByTestId('recovery-pty')).toBeNull();
      expect(screen.getByTestId('ordinary-chat')).toHaveAttribute('data-mode', 'chat');
      view.unmount();
      host(agent); select(); render(<DispatcherView />);
      const oldButton = screen.getByRole('button', { name: 'Open provider terminal' });
      act(() => {
        if (mode === 'selected') useRemoteDispatcherSelection.getState().select('different-host'); else useLeadStore.setState({ state: { ...follower, following: false, lead: null } });
        fireEvent.click(oldButton); // The old DOM is still mounted until React flushes this act.
      });
      expect(screen.queryByTestId('recovery-pty')).toBeNull();
      expect(terminal.focused).toEqual([]);
    });
    it(`${mode}: preserves legacy and disconnected behavior without mounting an unavailable PTY`, () => {
      select(); host({ ...agent, executionMode: undefined, providerRecovery: undefined });
      const view = render(<DispatcherView />);
      expect(screen.getByTestId('ordinary-chat')).toBeInTheDocument(); expect(screen.queryByTestId('recovery-pty')).toBeNull();
      view.unmount(); select(); host(agent, false); render(<DispatcherView />);
      expect(screen.queryByTestId('recovery-pty')).toBeNull();
      expect(screen.getByTestId(mode === 'selected' ? 'ordinary-chat' : 'offline-chat')).toBeInTheDocument();
    });
  }
});
