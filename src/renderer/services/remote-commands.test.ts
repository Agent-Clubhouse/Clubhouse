import { beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteCommand, remoteRead } from './remote-commands';

describe('remote command receipts', () => {
  beforeEach(() => { window.clubhouse.annexClient.chatCommand = vi.fn(); });
  it('returns only the host completed result', async () => {
    vi.mocked(window.clubhouse.annexClient.chatCommand).mockResolvedValue({ status: 'completed', result: { agentId: 'host-agent' } });
    await expect(remoteCommand('host', { type: 'agent.create' })).resolves.toEqual({ agentId: 'host-agent' });
    expect(window.clubhouse.annexClient.chatCommand).toHaveBeenCalledWith('host', { type: 'agent.create' });
  });
  it.each(['failed', 'rejected', 'unknown'])('shows the host %s result as a failure', async (status) => {
    vi.mocked(window.clubhouse.annexClient.chatCommand).mockResolvedValue({ status, error: { message: 'Host refused' } });
    await expect(remoteCommand('host', { type: 'agent.update' })).rejects.toThrow('Host refused');
  });
  it('preserves transport errors and never treats a malformed receipt as success', async () => {
    vi.mocked(window.clubhouse.annexClient.chatCommand).mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(null);
    await expect(remoteCommand('host', { type: 'agent.update' })).rejects.toThrow('Disconnected');
    await expect(remoteCommand('host', { type: 'agent.update' })).rejects.toThrow('did not confirm');
  });
  it('delegates fixed reads and propagates read failures', async () => {
    window.clubhouse.annexClient.mobileRead = vi.fn().mockResolvedValueOnce({ settings: {} }).mockRejectedValueOnce(new Error('Host unavailable'));
    await expect(remoteRead('host', 'agent-settings', 'a')).resolves.toEqual({ settings: {} });
    expect(window.clubhouse.annexClient.mobileRead).toHaveBeenCalledWith('host', 'agent-settings', 'a');
    await expect(remoteRead('host', 'agent-settings', 'a')).rejects.toThrow('Host unavailable');
  });
  it('passes mobileRead options only when defined', async () => {
    const mobileRead = vi.fn().mockResolvedValue({ ok: true });
    window.clubhouse.annexClient.mobileRead = mobileRead;
    await remoteRead('host', 'create-options', 'p');
    expect(mobileRead).toHaveBeenLastCalledWith('host', 'create-options', 'p');
    expect(mobileRead.mock.calls[0]).toHaveLength(3);
    await remoteRead('host', 'helper-routing', undefined, { refresh: true });
    expect(mobileRead).toHaveBeenLastCalledWith('host', 'helper-routing', undefined, { refresh: true });
    expect(mobileRead.mock.calls[1]).toHaveLength(4);
  });
});
