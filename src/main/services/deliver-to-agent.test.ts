import { describe, expect, it, vi } from 'vitest';
import type { ChatSessionState, ContentBlock, RuntimeSendOptions, RuntimeSendResult } from '../../shared/chat';
import type { AgentDeliveryReceipt } from './agent-delivery-receipt';
import { AgentStoppingError, isAgentStoppingError } from './agent-runtime/agent-stopping';

// Keep the real runtime graph out of these policy tests. Each test creates its
// own dependency functions, safe under mockReset and restoreMocks.
vi.mock('./agent-runtime/registry', () => ({ getAgentRuntime: vi.fn() }));

import { getAgentRuntime } from './agent-runtime/registry';
import { deliverToAgent, type AgentDeliveryPolicy, type DeliveryRuntime } from './deliver-to-agent';

function fixture(state: ChatSessionState = 'idle', kind: DeliveryRuntime['kind'] = 'chat') {
  const input: Array<{ content: string | ContentBlock[]; options: RuntimeSendOptions }> = [];
  const result: RuntimeSendResult = { delivery: 'prompt', messageId: 'message-1' };
  const runtime: DeliveryRuntime = {
    agentId: 'target', kind,
    isRunning: vi.fn(() => true),
    getState: vi.fn(() => state),
    sendMessage: vi.fn(async (content: string | ContentBlock[], options: RuntimeSendOptions): Promise<RuntimeSendResult> => {
      options.beforeInput?.();
      input.push({ content, options });
      return result;
    }),
  };
  const dependencies = {
    getRuntime: vi.fn((_agentId: string): DeliveryRuntime | undefined => runtime),
    isStoppingError: vi.fn(isAgentStoppingError),
  };
  const policy: AgentDeliveryPolicy = { asleep: 'refuse', busy: 'send', options: { source: 'mcp' } };
  return { runtime, dependencies, policy, input, result };
}

function barrier() {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('deliverToAgent asleep policy', () => {
  for (const present of [false, true]) {
    it(`refuses a ${present ? 'registered sleeping' : 'missing'} runtime without input`, async () => {
      const f = fixture();
      if (present) vi.mocked(f.runtime.isRunning).mockReturnValue(false);
      else f.dependencies.getRuntime.mockReturnValue(undefined);
      expect(await deliverToAgent('target', 'question', f.policy, f.dependencies)).toEqual({
        outcome: 'refused', reason: 'not_running', receipt: { boundary: 'local', status: 'not_running' },
      });
      expect(f.runtime.sendMessage).not.toHaveBeenCalled();
    });

    it(`wakes a ${present ? 'registered sleeping' : 'missing'} target and sends once to its new runtime`, async () => {
      const f = fixture();
      const asleep = fixture().runtime;
      vi.mocked(asleep.isRunning).mockReturnValue(false);
      f.dependencies.getRuntime.mockReturnValueOnce(present ? asleep : undefined);
      const wake = vi.fn(async () => true);
      const outcome = await deliverToAgent('target', 'question', { ...f.policy, asleep: { mode: 'wake', wake } }, f.dependencies);
      expect(outcome.outcome).toBe('sent');
      expect(wake).toHaveBeenCalledTimes(1);
      expect(f.dependencies.getRuntime.mock.calls).toEqual([['target'], ['target']]);
      expect(asleep.sendMessage).not.toHaveBeenCalled();
      expect(f.input).toHaveLength(1);
    });

    it(`transfers a ${present ? 'registered sleeping' : 'missing'} target to hold without also sending`, async () => {
      const f = fixture();
      if (present) vi.mocked(f.runtime.isRunning).mockReturnValue(false);
      else f.dependencies.getRuntime.mockReturnValue(undefined);
      const receipt: AgentDeliveryReceipt = { boundary: 'local', status: 'queued' };
      const hold = vi.fn(async () => receipt);
      const beforeSend = vi.fn();
      expect(await deliverToAgent('target', 'question', { ...f.policy, asleep: { mode: 'hold', hold }, beforeSend }, f.dependencies))
        .toEqual({ outcome: 'held', receipt });
      expect(hold).toHaveBeenCalledTimes(1);
      expect(beforeSend).not.toHaveBeenCalled();
      expect(f.runtime.sendMessage).not.toHaveBeenCalled();
      expect(f.dependencies.getRuntime).toHaveBeenCalledTimes(1);
    });
  }

  it.each(['refuse', 'wake', 'hold'] as const)('sends to a running target without invoking asleep %s', async (mode) => {
    const f = fixture();
    const wake = vi.fn(async () => true);
    const hold = vi.fn(async (): Promise<AgentDeliveryReceipt> => ({ boundary: 'local', status: 'queued' }));
    const asleep: AgentDeliveryPolicy['asleep'] = mode === 'refuse' ? mode : mode === 'wake' ? { mode, wake } : { mode, hold };
    expect((await deliverToAgent('target', 'question', { ...f.policy, asleep }, f.dependencies)).outcome).toBe('sent');
    expect(wake).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(f.input).toHaveLength(1);
  });

  it('does not send or look up again after a failed wake', async () => {
    const f = fixture();
    f.dependencies.getRuntime.mockReturnValue(undefined);
    const wake = vi.fn(async () => false);
    expect(await deliverToAgent('target', 'question', { ...f.policy, asleep: { mode: 'wake', wake } }, f.dependencies))
      .toMatchObject({ outcome: 'refused', reason: 'wake_failed' });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(f.dependencies.getRuntime).toHaveBeenCalledTimes(1);
    expect(f.input).toEqual([]);
  });

  it.each([false, true])('reports no input when successful wake leaves a runtime present=%s but not running', async (present) => {
    const f = fixture();
    vi.mocked(f.runtime.isRunning).mockReturnValue(false);
    if (!present) f.dependencies.getRuntime.mockReturnValue(undefined);
    expect(await deliverToAgent('target', 'question', {
      ...f.policy, asleep: { mode: 'wake', wake: async () => true },
    }, f.dependencies)).toMatchObject({ outcome: 'refused', reason: 'not_running' });
    expect(f.dependencies.getRuntime).toHaveBeenCalledTimes(2);
    expect(f.input).toEqual([]);
  });
});

describe('deliverToAgent busy policy', () => {
  it.each(['send', 'steer', 'queue', 'coalesce'] as const)('applies %s only to busy chat input', async (mode) => {
    for (const state of ['idle', 'running'] as const) {
      const f = fixture(state);
      const receipt: AgentDeliveryReceipt = { boundary: 'local', status: 'queued' };
      const coalesce = vi.fn(async () => receipt);
      const beforeSend = vi.fn();
      const busy: AgentDeliveryPolicy['busy'] = mode === 'coalesce' ? { mode, coalesce } : mode;
      const outcome = await deliverToAgent('target', 'question', { ...f.policy, busy, beforeSend }, f.dependencies);
      if (state === 'running' && mode === 'coalesce') {
        expect(outcome).toEqual({ outcome: 'coalesced', receipt });
        expect(coalesce).toHaveBeenCalledTimes(1);
        expect(beforeSend).not.toHaveBeenCalled();
        expect(f.runtime.sendMessage).not.toHaveBeenCalled();
      } else {
        expect(outcome.outcome).toBe('sent');
        expect(coalesce).not.toHaveBeenCalled();
        expect(beforeSend).toHaveBeenCalledTimes(1);
        const delivery = state === 'running' && mode !== 'send' ? (mode === 'queue' ? 'queued' : 'steer') : undefined;
        expect(f.input).toEqual([{ content: 'question', options: { source: 'mcp', ...(delivery && { delivery }) } }]);
      }
    }
  });

  it.each(['starting', 'running', 'waiting_permission', 'waiting_input', 'idle', 'sleeping', 'error'] as const)(
    'uses the selected shared predicate for %s', async (state) => {
      for (const busyRule of [undefined, 'busy', 'midTurn'] as const) {
        const f = fixture(state);
        await deliverToAgent('target', 'question', { ...f.policy, busy: 'queue', busyRule }, f.dependencies);
        const busy = ['starting', 'running', 'waiting_permission', 'waiting_input'].includes(state)
          && !(state === 'starting' && busyRule === 'midTurn');
        expect(f.input[0].options.delivery).toBe(busy ? 'queued' : undefined);
      }
    },
  );

  it.each([false, true])('treats terminals as busy only with terminalBusy=%s', async (terminalBusy) => {
    const f = fixture('running', 'pty');
    const coalesce = vi.fn(async (): Promise<AgentDeliveryReceipt> => ({ boundary: 'local', status: 'delivered' }));
    const outcome = await deliverToAgent('target', 'question', { ...f.policy, terminalBusy, busy: { mode: 'coalesce', coalesce } }, f.dependencies);
    expect(outcome.outcome).toBe(terminalBusy ? 'coalesced' : 'sent');
    expect(coalesce).toHaveBeenCalledTimes(terminalBusy ? 1 : 0);
    expect(f.runtime.getState).not.toHaveBeenCalled();
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(terminalBusy ? 0 : 1);
  });
});

describe('deliverToAgent input boundary and receipts', () => {
  it('awaits beforeSend, then lets the runtime recheck authorization immediately before input', async () => {
    const f = fixture();
    const order: string[] = [];
    const gate = barrier();
    const beforeInput = vi.fn(() => { order.push('authorized'); });
    vi.mocked(f.runtime.sendMessage).mockImplementation(async (_content, options) => {
      order.push('runtime');
      options.beforeInput?.();
      order.push('input');
      return f.result;
    });
    const pending = deliverToAgent('target', 'question', {
      ...f.policy, beforeInput,
      beforeSend: async () => { order.push('flush'); await gate.promise; order.push('flushed'); },
    }, f.dependencies);
    expect(order).toEqual(['flush']);
    expect(f.runtime.sendMessage).not.toHaveBeenCalled();
    gate.release();
    await pending;
    expect(order).toEqual(['flush', 'flushed', 'runtime', 'authorized', 'input']);
    expect(vi.mocked(f.runtime.sendMessage).mock.calls[0][1].beforeInput).toBe(beforeInput);
  });

  it('aborts before input if authorization changes during the ordering barrier', async () => {
    const f = fixture();
    let allowed = true;
    const error = new Error('authorization revoked');
    const beforeInput = vi.fn(() => { if (!allowed) throw error; });
    await expect(deliverToAgent('target', 'question', {
      ...f.policy, beforeInput, beforeSend: () => { allowed = false; },
    }, f.dependencies)).rejects.toBe(error);
    expect(beforeInput).toHaveBeenCalledTimes(1);
    expect(f.input).toEqual([]);
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['prompt', 'steer', 'queued'] as const)('preserves the exact %s RuntimeSendResult and all send options', async (delivery) => {
    const f = fixture('running');
    f.result.delivery = delivery;
    const stillAllowed = vi.fn();
    const options: AgentDeliveryPolicy['options'] = {
      source: 'mcp', delivery: 'auto', taskId: 'task', submit: false,
      clientCommandId: 'command', attemptId: 'attempt', clientQueue: true, restartQueue: true, stillAllowed,
      routed: [{ sender: { agentId: 'sender', name: 'Sender' }, text: 'hello' }],
    };
    const content: ContentBlock[] = [{ type: 'text', text: 'hello' }];
    const outcome = await deliverToAgent(f.runtime, content, { ...f.policy, options }, f.dependencies);
    expect(outcome).toEqual({ outcome: 'sent', result: f.result, receipt: { boundary: 'local', status: delivery === 'queued' ? 'queued' : 'delivered' } });
    if (outcome.outcome === 'sent') expect(outcome.result).toBe(f.result);
    expect(f.input[0]).toEqual({ content, options });
    expect(f.input[0].content).toBe(content);
    expect(f.dependencies.getRuntime).not.toHaveBeenCalled();
  });

  it('passes through delegated chat receipts including their native turn evidence', async () => {
    const f = fixture('running');
    const receipt: AgentDeliveryReceipt = { boundary: 'chat', delivery: 'prompt', nativeTurn: { id: 'native', completed: false } };
    const outcome = await deliverToAgent('target', 'question', { ...f.policy, busy: { mode: 'coalesce', coalesce: async () => receipt } }, f.dependencies);
    expect(outcome.receipt).toBe(receipt);
    expect(f.input).toEqual([]);
  });

  it('preserves a hold handler receipt verbatim even when acceptance is uncertain', async () => {
    const f = fixture();
    f.dependencies.getRuntime.mockReturnValue(undefined);
    const receipt: AgentDeliveryReceipt = { boundary: 'annex', callId: 'call', state: 'indeterminate', reason: undefined };
    const outcome = await deliverToAgent('target', 'question', {
      ...f.policy, asleep: { mode: 'hold', hold: async () => receipt },
    }, f.dependencies);
    expect(outcome).toEqual({ outcome: 'held', receipt });
    expect(outcome.receipt).toBe(receipt);
    expect(f.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('uses the real default runtime lookup and stopping classifier without a namespace spy', async () => {
    const f = fixture();
    vi.mocked(getAgentRuntime).mockReturnValue(f.runtime as ReturnType<typeof getAgentRuntime>);
    vi.mocked(f.runtime.sendMessage).mockRejectedValue(new AgentStoppingError('target'));
    expect(await deliverToAgent('target', 'question', f.policy)).toEqual({ outcome: 'stopping', receipt: { boundary: 'local', status: 'stopping' } });
    expect(getAgentRuntime).toHaveBeenCalledWith('target');
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('deliverToAgent stop/restart and error safety', () => {
  it.each(['send', 'barrier', 'wake', 'hold', 'coalesce'] as const)('reports stopping at %s without retrying or double delivery', async (boundary) => {
    const f = fixture(boundary === 'coalesce' ? 'running' : 'idle');
    const fail = vi.fn(async (): Promise<never> => { throw new AgentStoppingError('target'); });
    const policy = { ...f.policy };
    if (boundary === 'send') vi.mocked(f.runtime.sendMessage).mockImplementation(fail);
    if (boundary === 'barrier') policy.beforeSend = fail;
    if (boundary === 'wake' || boundary === 'hold') {
      f.dependencies.getRuntime.mockReturnValue(undefined);
      policy.asleep = boundary === 'wake' ? { mode: 'wake', wake: fail } : { mode: 'hold', hold: fail };
    }
    if (boundary === 'coalesce') policy.busy = { mode: 'coalesce', coalesce: fail };
    expect(await deliverToAgent('target', 'question', policy, f.dependencies)).toEqual({ outcome: 'stopping', receipt: { boundary: 'local', status: 'stopping' } });
    expect(fail).toHaveBeenCalledTimes(1);
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(boundary === 'send' ? 1 : 0);
    expect(f.dependencies.getRuntime).toHaveBeenCalledTimes(1);
    expect(f.input).toEqual([]);
  });

  it.each(['send', 'barrier', 'wake', 'hold', 'coalesce'] as const)('propagates non-stopping errors at %s without retrying', async (boundary) => {
    const f = fixture(boundary === 'coalesce' ? 'running' : 'idle');
    const error = new Error('delivery failed');
    const fail = vi.fn(async (): Promise<never> => { throw error; });
    const policy = { ...f.policy };
    if (boundary === 'send') vi.mocked(f.runtime.sendMessage).mockImplementation(fail);
    if (boundary === 'barrier') policy.beforeSend = fail;
    if (boundary === 'wake' || boundary === 'hold') {
      f.dependencies.getRuntime.mockReturnValue(undefined);
      policy.asleep = boundary === 'wake' ? { mode: 'wake', wake: fail } : { mode: 'hold', hold: fail };
    }
    if (boundary === 'coalesce') policy.busy = { mode: 'coalesce', coalesce: fail };
    await expect(deliverToAgent('target', 'question', policy, f.dependencies)).rejects.toBe(error);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(f.input).toEqual([]);
  });

  it.each(['ordinary', 'stopping'] as const)('preserves the pinned runtime\'s %s error after it stops during beforeSend', async (kind) => {
    const f = fixture();
    const replacement = fixture();
    const hold = vi.fn(async (): Promise<AgentDeliveryReceipt> => ({ boundary: 'local', status: 'queued' }));
    const error = kind === 'stopping' ? new AgentStoppingError('target') : new Error('session disappeared during flush');
    const pending = deliverToAgent('target', 'question', {
      ...f.policy, asleep: { mode: 'hold', hold },
      beforeSend: () => {
        vi.mocked(f.runtime.isRunning).mockReturnValue(false);
        vi.mocked(f.runtime.sendMessage).mockRejectedValue(error);
        f.dependencies.getRuntime.mockReturnValue(replacement.runtime);
      },
    }, f.dependencies);
    if (kind === 'stopping') {
      await expect(pending).resolves.toEqual({ outcome: 'stopping', receipt: { boundary: 'local', status: 'stopping' } });
    } else {
      await expect(pending).rejects.toBe(error);
    }
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(f.runtime.sendMessage).toHaveBeenCalledWith('question', { source: 'mcp' });
    expect(f.runtime.isRunning).toHaveBeenCalledTimes(1);
    expect(f.dependencies.getRuntime).toHaveBeenCalledTimes(1);
    expect(hold).not.toHaveBeenCalled();
    expect(f.input).toEqual([]);
    expect(replacement.input).toEqual([]);
    expect(replacement.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('does not resend a refusal to a replacement runtime during an in-flight send', async () => {
    const f = fixture();
    const replacement = fixture();
    const entered = barrier();
    const resume = barrier();
    vi.mocked(f.runtime.sendMessage).mockImplementation(async () => {
      entered.release();
      await resume.promise;
      throw new AgentStoppingError('target');
    });
    const pending = deliverToAgent('target', 'question', f.policy, f.dependencies);
    await entered.promise;
    f.dependencies.getRuntime.mockReturnValue(replacement.runtime);
    resume.release();
    expect((await pending).outcome).toBe('stopping');
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(replacement.input).toEqual([]);
    expect(f.dependencies.getRuntime).toHaveBeenCalledTimes(1);
  });

  it('retains an accepted receipt when the target stops before sendMessage resolves', async () => {
    const f = fixture();
    vi.mocked(f.runtime.sendMessage).mockImplementation(async () => {
      vi.mocked(f.runtime.isRunning).mockReturnValue(false);
      return f.result;
    });
    expect(await deliverToAgent('target', 'question', f.policy, f.dependencies)).toEqual({ outcome: 'sent', result: f.result, receipt: { boundary: 'local', status: 'delivered' } });
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(f.dependencies.getRuntime).toHaveBeenCalledTimes(1);
  });
});
