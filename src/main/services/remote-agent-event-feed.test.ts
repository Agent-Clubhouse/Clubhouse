import { beforeEach, describe, expect, it, vi } from 'vitest';
import { publishRemoteAgentEvent, resetForTests, subscribe, type RemoteAgentFeedEvent } from './remote-agent-event-feed';

const logging = vi.hoisted(() => ({ log: (..._args: unknown[]): void => {} }));
vi.mock('./log-service', () => ({ appLog: (...args: unknown[]) => logging.log(...args) }));

describe('remote agent event feed', () => {
  beforeEach(() => { resetForTests(); logging.log = vi.fn<(...args: unknown[]) => void>(); });

  it('isolates throwing listeners and supports unsubscribe and reset', () => {
    const events: RemoteAgentFeedEvent[] = [];
    subscribe(() => { throw new Error('subscriber failure'); });
    const stop = subscribe(event => { events.push(event); });
    publishRemoteAgentEvent('PEER', 'agent:status', { agentId: 'a', token: 'private' });
    expect(events).toEqual([{ machineId: 'peer', kind: 'agent:status', agentId: 'a' }]);
    expect(logging.log).toHaveBeenCalledTimes(1);
    stop();
    publishRemoteAgentEvent('peer', 'connection');
    expect(events).toHaveLength(1);
    subscribe(event => { events.push(event); });
    resetForTests();
    publishRemoteAgentEvent('peer', 'snapshot');
    expect(events).toHaveLength(1);
  });

  it('does not expose raw approval input or completion payloads', () => {
    const events: RemoteAgentFeedEvent[] = [];
    subscribe(event => { events.push(event); });
    publishRemoteAgentEvent('peer', 'permission:request', { agentId: 'a', toolInput: { password: 'private' } });
    publishRemoteAgentEvent('peer', 'agent:completed', { id: 'quick', exitCode: 1 });
    expect(events.map(event => event.agentId)).toEqual(['a', 'quick']);
    expect(JSON.stringify(events)).not.toContain('private');
    expect(JSON.stringify(events)).not.toContain('exitCode');
  });
});
