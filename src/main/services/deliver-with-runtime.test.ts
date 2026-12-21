import { expect, it, vi } from 'vitest';
import { deliverWithRuntime } from './deliver-with-runtime';
import { AgentStoppingError } from './agent-runtime/agent-stopping';
import type { DeliveryRuntime } from './deliver-to-agent';

it.each(['chat', 'pty'] as const)('preserves %s result, queue options and input fence', async kind => {
  const result = { delivery: 'queued' as const, messageId: 'message' };
  const beforeInput = vi.fn();
  const sendMessage = vi.fn<DeliveryRuntime['sendMessage']>().mockImplementation(async (_content, options) => {
    options.beforeInput?.();
    return result;
  });
  const runtime: DeliveryRuntime = { agentId: 'agent', kind, isRunning: () => true, getState: () => 'running', sendMessage };
  const options = { source: 'group_project' as const, attemptId: 'attempt', delivery: 'auto' as const };
  expect(await deliverWithRuntime(runtime, 'notice', { asleep: 'refuse', busy: 'send', options, beforeInput }, () => new Error('unavailable'))).toBe(result);
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith('notice', { ...options, beforeInput });
  expect(beforeInput).toHaveBeenCalledOnce();
});

it.each([new AgentStoppingError('agent'), new Error('ordinary failure')])('preserves the original error: %s', async error => {
  const runtime: DeliveryRuntime = { agentId: 'agent', kind: 'pty', isRunning: () => true, getState: () => 'idle', sendMessage: vi.fn().mockRejectedValue(error) };
  await expect(deliverWithRuntime(runtime, 'notice', { asleep: 'refuse', busy: 'send', options: { source: 'user' } }, () => new Error('unavailable'))).rejects.toBe(error);
});

it('refuses a stopped selected runtime without sending or selecting another', async () => {
  const sendMessage = vi.fn();
  const runtime: DeliveryRuntime = { agentId: 'agent', kind: 'chat', isRunning: () => false, getState: () => 'idle', sendMessage };
  const unavailable = new Error('unavailable');
  await expect(deliverWithRuntime(runtime, 'notice', { asleep: 'refuse', busy: 'send', options: { source: 'user' } }, () => unavailable)).rejects.toBe(unavailable);
  expect(sendMessage).not.toHaveBeenCalled();
});
