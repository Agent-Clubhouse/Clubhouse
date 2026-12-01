import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderRecoveryNotice } from './ProviderRecoveryNotice';
import { useAgentStore } from '../../../stores/agentStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import type { Agent } from '../../../../shared/types';
const attemptId = '00000000-0000-4000-8000-000000000001';
const agent = { id: 'remote||host||agent', projectId: 'remote||host||project', kind: 'durable', status: 'running', executionMode: 'pty', providerRecovery: { version: 1, attemptId, providerId: 'claude-code', state: 'terminal_ready', observedAt: 1 } } as Agent;
beforeEach(() => {
  useAgentStore.setState({ activeAgentId: agent.id });
  useRemoteProjectStore.setState({ remoteAgents: { [agent.id]: agent } });
  useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Fixture Host', state: 'connected' } as never] });
});
describe('selected-host recovery terminal notice', () => {
  it('names host/provider, states availability truthfully and selects only the existing terminal control', () => {
    const open = vi.fn(); render(<ProviderRecoveryNotice agent={agent} onOpenTerminal={open} />);
    expect(screen.getByRole('status')).toHaveTextContent('Claude Code on Fixture Host');
    expect(screen.getByRole('status')).toHaveTextContent('Chat has not started');
    fireEvent.click(screen.getByRole('button')); expect(open).toHaveBeenCalledOnce();
  });
  it.each(['host', 'agent', 'restart'])('refuses a stale terminal action after %s selection/state changes', (change) => {
    const open = vi.fn(); render(<ProviderRecoveryNotice agent={agent} onOpenTerminal={open} />);
    act(() => {
      if (change === 'host') useAnnexClientStore.setState({ satellites: [{ id: 'host', state: 'disconnected' } as never] });
      if (change === 'agent') useAgentStore.setState({ activeAgentId: 'remote||other||agent' });
      if (change === 'restart') useRemoteProjectStore.setState({ remoteAgents: { [agent.id]: { ...agent, providerRecovery: { ...agent.providerRecovery!, attemptId: '00000000-0000-4000-8000-000000000002' } } } });
    });
    fireEvent.click(screen.getByRole('button')); expect(open).not.toHaveBeenCalled();
  });
  it('explains a disconnected host without inferring recovery', () => {
    useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Fixture Host', state: 'disconnected' } as never] });
    render(<ProviderRecoveryNotice agent={agent} onOpenTerminal={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('last reported status'); expect(screen.getByRole('button')).toBeDisabled();
  });
  it('keeps legacy missing-field and cross-host records from creating a login action', () => {
    const view = render(<ProviderRecoveryNotice agent={{ ...agent, providerRecovery: undefined }} />);
    expect(screen.queryByRole('status')).toBeNull();
    view.rerender(<ProviderRecoveryNotice agent={{ ...agent, projectId: 'remote||other||project' }} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
