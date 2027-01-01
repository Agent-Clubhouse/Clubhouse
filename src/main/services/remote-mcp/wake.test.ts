import { beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({
  runtime: undefined as undefined | { kind: string; state: string; answerQuestion: () => void; respondPermission: () => void },
  questions: [] as Array<{ ownerId: string }>, hookWaiting: false, pending: [] as unknown[], dispatcher: '',
}));
const deliverToAgent = vi.hoisted(() => vi.fn());
const deliverToDispatcher = vi.hoisted(() => vi.fn());
const wakeWiredAgent = vi.hoisted(() => vi.fn());
const running = (): boolean => !!app.runtime;
vi.mock('../agent-system', () => ({ isAgentRunning: () => running() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => app.runtime && { ...app.runtime, isRunning: () => true, getState: () => app.runtime?.state } }));
vi.mock('../agent-runtime/agent-stopping', () => ({ isAgentStoppingError: () => false }));
vi.mock('../annex-permission-queue', () => ({ listPendingForAgent: () => app.pending }));
vi.mock('../app-event-bus', () => ({ isHookWaiting: () => app.hookWaiting }));
vi.mock('../app-event-sources', () => ({ peekKnownAgentName: () => 'web' }));
vi.mock('../clubhouse-mcp/tools/agent-lifecycle', () => ({ wakeWiredAgent, agentInputReadiness: () => (running() ? 'running' : 'sleeping') }));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({ deliverToDispatcher }));
vi.mock('../deliver-to-agent', () => ({ deliverToAgent }));
vi.mock('../dispatcher/dispatcher-service', () => ({ isDispatcherAgentId: (id: string) => id === app.dispatcher, dispatcherDisplayName: () => 'Dispatcher' }));
vi.mock('../helper-ownership/owner-inbox', () => ({ listRoutedQuestions: () => app.questions }));

import { activityEnvelope } from './envelope';
import { wakeForRemoteActivity } from './wake';

const message = activityEnvelope('Tracker', { value: 1 });
const wake = (allowed = () => true, agentId = 'agent-1') => wakeForRemoteActivity({ agentId, message, allowed });
const chat = (state: string) => ({ kind: 'chat', state, answerQuestion: vi.fn(), respondPermission: vi.fn() });

beforeEach(() => {
  Object.assign(app, { runtime: chat('idle'), questions: [], hookWaiting: false, pending: [], dispatcher: '' });
  deliverToAgent.mockReset().mockImplementation(async (_id, _text, policy) => { policy.beforeInput?.(); return { outcome: 'sent' }; });
  deliverToDispatcher.mockReset().mockResolvedValue({ delivered: true, woke: false });
  wakeWiredAgent.mockReset().mockImplementation(async () => { app.runtime = chat('idle'); return { content: [] }; });
});

describe('wakeForRemoteActivity', () => {
  it('delivers to that agent as Clubhouse’s own queued message, never the person’s', async () => {
    expect(await wake()).toBe('delivered');
    expect(deliverToAgent).toHaveBeenCalledTimes(1);
    const [target, text, policy] = deliverToAgent.mock.calls[0];
    expect([target, text]).toEqual(['agent-1', message.text]);
    expect(policy).toMatchObject({ asleep: 'refuse', busy: 'queue', options: { source: 'system', delivery: 'queued', routed: message.routed } });
  });

  it('wakes a sleeping agent without a first prompt, then delivers', async () => {
    app.runtime = undefined;
    expect(await wake()).toBe('delivered');
    expect(wakeWiredAgent.mock.calls[0][0]).toMatchObject({ targetId: 'agent-1' });
    expect(wakeWiredAgent.mock.calls[0][0]).not.toHaveProperty('mission');
  });

  it.each(['waiting_permission', 'waiting_input'])('holds while a chat agent is %s, and answers nothing', async (state) => {
    app.runtime = chat(state);
    expect(await wake()).toBe('held');
    expect(deliverToAgent).not.toHaveBeenCalled();
    expect(app.runtime.answerQuestion).not.toHaveBeenCalled();
    expect(app.runtime.respondPermission).not.toHaveBeenCalled();
  });

  it('holds while a terminal agent has a prompt open', async () => {
    app.runtime = { ...chat('running'), kind: 'pty' };
    app.hookWaiting = true;
    expect(await wake()).toBe('held');
    app.hookWaiting = false;
    app.pending = [{}];
    expect(await wake()).toBe('held');
    expect(deliverToAgent).not.toHaveBeenCalled();
  });

  it('holds while a helper’s question waits for this agent', async () => {
    app.questions = [{ ownerId: 'agent-1' }];
    expect(await wake()).toBe('held');
    app.questions = [{ ownerId: 'someone-else' }];
    expect(await wake()).toBe('delivered');
  });

  it('holds when a question opens just before the message goes in', async () => {
    deliverToAgent.mockImplementation(async (_id, _text, policy) => { app.runtime!.state = 'waiting_input'; policy.beforeInput(); return { outcome: 'sent' }; });
    expect(await wake()).toBe('held');
  });

  it('does nothing once checking was turned off', async () => {
    app.runtime = undefined;
    expect(await wake(() => false)).toBe('held');
    expect(wakeWiredAgent).not.toHaveBeenCalled();
  });

  it('stops waiting for an agent to start once checking was turned off', async () => {
    vi.useFakeTimers();
    try {
      app.runtime = chat('starting');
      let on = true;
      const result = wake(() => on);
      await vi.advanceTimersByTimeAsync(500);
      on = false;
      await vi.advanceTimersByTimeAsync(250);
      expect(vi.getTimerCount()).toBe(0);
      expect(await result).toBe('held');
      expect(deliverToAgent).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('reports an agent that can’t be woken', async () => {
    app.runtime = undefined;
    wakeWiredAgent.mockResolvedValue({ content: [], isError: true });
    expect(await wake()).toBe('failed');
  });

  it('reaches the Dispatcher as itself, through its one delivery path', async () => {
    app.dispatcher = 'dispatcher-1';
    app.runtime = undefined;
    expect(await wake(() => true, 'dispatcher-1')).toBe('delivered');
    expect(deliverToAgent).not.toHaveBeenCalled();
    expect(deliverToDispatcher.mock.calls[0][0]).toMatchObject({ senderId: 'dispatcher-1', targetId: 'dispatcher-1', wakeBeforeSend: true, messageOptions: { source: 'system' } });
    app.runtime = chat('waiting_permission');
    expect(deliverToDispatcher.mock.calls[0][0].admission()).toBe(false);
  });
});
