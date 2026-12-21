import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRemoteAgentState, publishRemoteAgentEvent, resetForTests, subscribe, type RemoteAgentFeedEvent } from './remote-agent-event-feed';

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
  it('copies and deeply freezes only complete sanitized summaries', () => {
    const events: RemoteAgentFeedEvent[] = [];
    subscribe(event => { events.push(event); });
    const raw = { running: true, runtime: 'chat', turnState: 'waiting_input', token: 'private',
      pendingQuestions: [{ questions: [{ prompt: 'Use password=syntheticSecret?', multiSelect: false, allowFreeText: true,
        id: 'private-question', options: [{ id: 'private-option', label: 'Yes' }] }] }],
      pendingPermissions: [{ title: 'Read', detail: 'Bearer syntheticSecret123456', toolInput: { token: 'private' }, optionId: 'private-approval' }],
    };
    publishRemoteAgentEvent('PEER', 'agent:observation', { agentId: 'a', state: raw, toolInput: 'private-input' });
    const event = events[0];
    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.state?.pendingQuestions[0].questions[0].options)).toBe(true);
    raw.pendingQuestions[0].questions[0].prompt = 'changed';
    expect(event.state?.pendingQuestions[0].questions[0].prompt).not.toBe('changed');
    expect(JSON.stringify(event)).not.toMatch(/private|syntheticSecret|toolInput|optionId/);
    expect(event).toMatchObject({ machineId: 'peer', agentId: 'a', state: { runtime: 'chat', turnState: 'waiting_input' } });
  });

  it.each([
    { running: true },
    { running: true, runtime: 'chat', turnState: 'running', pendingQuestions: [] },
    { running: true, runtime: 'chat', turnState: 'running', pendingQuestions: [{ questions: [null] }], pendingPermissions: [] },
    { running: true, runtime: 'other', turnState: 'running', pendingQuestions: [], pendingPermissions: [] },
  ])('treats incomplete or malformed schemas as invalidations (%j)', state => {
    expect(parseRemoteAgentState(state)).toBeNull();
    const events: RemoteAgentFeedEvent[] = [];
    subscribe(event => { events.push(event); });
    publishRemoteAgentEvent('peer', 'agent:observation', { agentId: 'a', state });
    expect(events[0]).toEqual({ machineId: 'peer', kind: 'agent:observation', agentId: 'a' });
  });

});
