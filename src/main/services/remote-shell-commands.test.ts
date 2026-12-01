import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receiveRemoteShellReply, requestRemoteShell, retireRemoteShellRequests } from './remote-shell-commands';

describe('remote shell acknowledgements', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('waits for a matching host acknowledgement, ignoring another host or session', async () => {
    const send = vi.fn().mockReturnValue({ sent: true });
    const result = requestRemoteShell('sat', 'pty:spawn-shell', { sessionId: 's', projectId: 'p' }, send);
    const settled = vi.fn();
    void result.then(settled);
    receiveRemoteShellReply('other', 'pty:spawn-shell:ack', { sessionId: 's' });
    receiveRemoteShellReply('sat', 'pty:spawn-shell:ack', { sessionId: 'other' });
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    receiveRemoteShellReply('sat', 'pty:spawn-shell:ack', { sessionId: 's', cwd: '/project' });
    await expect(result).resolves.toMatchObject({ cwd: '/project' });
    expect(send).toHaveBeenCalledWith('sat', { type: 'pty:spawn-shell', payload: { sessionId: 's', projectId: 'p' } });
  });

  it('rejects the host failure with its error code for reattach fallback', async () => {
    const result = requestRemoteShell('sat', 'pty:reattach-shell', { sessionId: 'missing' }, () => ({ sent: true }));
    receiveRemoteShellReply('sat', 'error', { op: 'pty:reattach-shell', sessionId: 'missing', code: 'session_not_found', message: 'No shell' });
    await expect(result).rejects.toMatchObject({ message: 'No shell', code: 'session_not_found' });
  });

  it('rejects a send failure without waiting for a receipt', async () => {
    await expect(requestRemoteShell('sat', 'pty:close', { sessionId: 'offline' }, () => ({ sent: false, error: 'Disconnected' }))).rejects.toThrow('Disconnected');
  });

  it('reports an unconfirmed outcome after timeout', async () => {
    const result = requestRemoteShell('sat', 'pty:close', { sessionId: 'timeout' }, () => ({ sent: true }));
    const assertion = expect(result).rejects.toThrow('did not confirm');
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    receiveRemoteShellReply('sat', 'pty:close:ack', { sessionId: 'timeout' });
    await expect(requestRemoteShell('sat', 'pty:close', { sessionId: 'timeout' }, () => ({ sent: true }))).rejects.toThrow('unconfirmed');
    retireRemoteShellRequests('sat');
    const retry = requestRemoteShell('sat', 'pty:close', { sessionId: 'timeout' }, () => ({ sent: true }));
    receiveRemoteShellReply('sat', 'pty:close:ack', { sessionId: 'timeout' });
    await expect(retry).resolves.toMatchObject({ sessionId: 'timeout' });
  });
});
