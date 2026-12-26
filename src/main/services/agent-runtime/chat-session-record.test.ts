import { describe, expect, it, vi } from 'vitest';
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
import { newSessionRecord, queuedPart, taskIdsOf, type QueuedMessage } from './chat-session-record';

describe('newSessionRecord', () => {
  it('starts idle with no driver receipts, claims or pending dispatches', () => {
    expect(newSessionRecord()).toStrictEqual({
      generation: 0, retired: false, pumping: false, unobserved: false, stoppedForRestart: false,
      terminal: { promise: expect.any(Promise), resolve: expect.any(Function) },
      submissions: { inFlight: 0, observed: new Map(), overflowed: false, pending: new Map() },
      accepted: { inputs: new Map(), ended: new Set(), progress: new Map() },
      uncertain: new Map(), drainClaimed: false, sendingQueued: false,
    });
  });

  it('retiring one session releases only its own waiters', async () => {
    const old = newSessionRecord();
    const next = newSessionRecord();
    old.submissions.pending.set(Symbol(), 'old');
    old.accepted.ended.add('turn');
    expect(next.submissions.pending.size).toBe(0);
    expect(next.accepted.ended.size).toBe(0);
    const released = vi.fn();
    void next.terminal.promise.then(released);
    old.terminal.resolve();
    await old.terminal.promise;
    expect(released).not.toHaveBeenCalled();
    next.terminal.resolve();
    await next.terminal.promise;
    expect(released).toHaveBeenCalledOnce();
  });
});

describe('held messages', () => {
  it('retains ordered checks for dispatch without running either at enqueue time', () => {
    const beforeInput = vi.fn(), stillAllowed = vi.fn();
    const part = queuedPart('m1', [{ type: 'text', text: 'hello' }], {
      source: 'mcp', taskId: 'task', beforeInput, stillAllowed,
    }, []);
    expect(part).toMatchObject({
      messageId: 'm1', content: [{ type: 'text', text: 'hello' }], source: 'mcp', taskId: 'task',
      checks: [beforeInput, stillAllowed],
    });
    expect(beforeInput).not.toHaveBeenCalled();
    expect(stillAllowed).not.toHaveBeenCalled();
    expect(queuedPart('m2', [], { source: 'mcp', stillAllowed }, []).checks).toEqual([stillAllowed]);
    expect(queuedPart('m3', [], { source: 'mcp', beforeInput }, []).checks).toEqual([beforeInput]);
    expect(part.actionQueue).toBeUndefined();
  });

  it('keeps the sender and the action associated with the original dispatch', () => {
    const request: FederatedRequest = {
      id: 'r', direction: 'incoming', callerId: 'c', machineId: 'host', targetId: 'agent',
      origin: { machineId: 'host', machineName: 'Host', agentId: 'c', agentName: 'Sender' },
      originRequestId: 'remote', localRequestId: 'local', text: 'hello', cause: { rootId: 'root', depth: 1 },
      epoch: { sender: 's', receiver: 'r' }, createdAt: 1, expiresAt: 2, delivery: 'accepted',
      outcome: 'under_way', revision: 1, receivedRevision: 1, duplicates: 0,
    };
    const actionQueue = { actionId: 'action', onSettled: vi.fn() };
    const part = queuedPart('m1', [], { source: 'action', actionQueue }, [request]);
    request.origin.agentId = 'other';
    actionQueue.actionId = 'other';
    expect(part.inputs[0].origin.agentId).toBe('c');
    expect(part.actionQueue).toEqual({ actionId: 'action', onSettled: actionQueue.onSettled });
  });

  it('collects task ids across coalesced messages in order, ignoring unassigned parts', () => {
    const item: QueuedMessage = {
      messageId: '0', source: 'mcp', queuedAt: 1, preamble: [],
      parts: ['a', undefined, '', 'b', 'a'].map((taskId, i) => queuedPart(String(i), [], { source: 'mcp', taskId }, [])),
    };
    expect(taskIdsOf(item)).toEqual(['a', 'b', 'a']);
  });
});
