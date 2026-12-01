import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receiveRemoteReorder, requestRemoteReorder, retireRemoteReorders } from './remote-reorder-commands';

describe('existing remote reorder receipt', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { retireRemoteReorders('host'); vi.useRealTimers(); });
  it('waits for the selected host and project acknowledgement', async () => {
    const send = vi.fn(() => ({ sent: true }));
    const result = requestRemoteReorder('host', 'project', ['a'], send);
    const done = vi.fn();
    void result.then(done);
    receiveRemoteReorder('other', 'agent:reorder:ack', { projectId: 'project' });
    receiveRemoteReorder('host', 'agent:reorder:ack', { projectId: 'other' });
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    receiveRemoteReorder('host', 'agent:reorder:ack', { projectId: 'project' });
    await expect(result).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledWith('host', { type: 'agent:reorder', payload: { projectId: 'project', orderedIds: ['a'] } });
  });
  it('shows send failure, disconnect and unconfirmed timeout instead of success', async () => {
    await expect(requestRemoteReorder('host', 'project', [], () => ({ sent: false, error: 'Disconnected' }))).rejects.toThrow('Disconnected');
    const disconnected = requestRemoteReorder('host', 'project', [], () => ({ sent: true }));
    retireRemoteReorders('host');
    await expect(disconnected).rejects.toThrow('Connection closed');
    const timed = requestRemoteReorder('host', 'project', [], () => ({ sent: true }));
    const assertion = expect(timed).rejects.toThrow('did not confirm');
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    receiveRemoteReorder('host', 'agent:reorder:ack', { projectId: 'project' });
    await expect(requestRemoteReorder('host', 'project', [], () => ({ sent: true }))).rejects.toThrow('unconfirmed');
  });
});
