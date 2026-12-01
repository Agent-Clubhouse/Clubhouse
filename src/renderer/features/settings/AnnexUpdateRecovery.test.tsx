import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AnnexUpdateRecovery } from './AnnexUpdateRecovery';
import type { UpdateRecovery } from '../../../shared/annex-update-recovery';
const state: UpdateRecovery = {
  version: 1, epoch: 'epoch', machine: { fingerprint: 'host', name: 'Studio' }, snapshotVersions: { min: 99, max: 99 },
  update: { state: 'ready', currentVersion: '1', availableVersion: '2', downloadProgress: 100, reason: null, request: null },
  approval: { requestId: 'update', version: '2', workingAgents: [{ agentId: 'a', name: 'Builder' }], expiresAt: '2099-01-01', answers: ['allow_once', 'decline'] },
};
describe('incompatible host update recovery', () => {
  it('never answers on read; a human click sends the selected restart mode for that approval', async () => {
    const recover = vi.fn().mockResolvedValue(state);
    window.clubhouse.annexClient.updateRecovery = recover;
    render(<AnnexUpdateRecovery fingerprint="host" name="Studio" />);
    expect(recover).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByText('View update recovery on Studio')));
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenLastCalledWith('host', undefined);
    expect(screen.getByText(/Working agents: Builder/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByText('Restart when idle')));
    expect(recover).toHaveBeenLastCalledWith('host', { kind: 'answer', requestId: 'update', choice: 'allow_once', updateMode: 'when_idle' });
  });
  it('shows when the host has more working agents than the bounded list', async () => {
    window.clubhouse.annexClient.updateRecovery = vi.fn().mockResolvedValue({ ...state, approval: { ...state.approval!, workingAgentCount: 1000 } });
    render(<AnnexUpdateRecovery fingerprint="host" name="Studio" />);
    await act(async () => fireEvent.click(screen.getByText('View update recovery on Studio')));
    expect(screen.getByText(/Working agents: Builder \(and 999 more\)/)).toBeTruthy();
  });
  it('shows the confirmed restarting state without an error or another approval button', async () => {
    const recover = vi.fn().mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, approval: null, update: {
      ...state.update, reason: 'Update approved; host is restarting.', request: { requestId: 'update', version: '2', state: 'restarting', expiresAt: null, error: null },
    } });
    window.clubhouse.annexClient.updateRecovery = recover;
    render(<AnnexUpdateRecovery fingerprint="host" name="Studio" />);
    await act(async () => fireEvent.click(screen.getByText('View update recovery on Studio')));
    await act(async () => fireEvent.click(screen.getByText('Restart now')));
    expect(screen.getByText(/Update approved; host is restarting\./)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Restart now')).toBeNull();
    expect(screen.queryByText('Request update on Studio')).toBeNull();
    expect(recover).toHaveBeenCalledTimes(2);
  });
  it('reports refusal and clears stale approval buttons without trying another host', async () => {
    const recover = vi.fn().mockRejectedValue(new Error('Host refused access'));
    window.clubhouse.annexClient.updateRecovery = recover;
    render(<AnnexUpdateRecovery fingerprint="host" name="Studio" />);
    await act(async () => fireEvent.click(screen.getByText('View update recovery on Studio')));
    expect(screen.getByRole('alert').textContent).toContain('Host refused access');
    expect(screen.queryByText('Restart now')).toBeNull();
    expect(recover).toHaveBeenCalledTimes(1);
  });
});
