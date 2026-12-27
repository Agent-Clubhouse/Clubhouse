import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatSessionState, RuntimeSendOptions } from '../../../../shared/chat';
import { captureFederationInputs, withFederationInputs } from '../../dispatcher-federation-context';
import type { FederatedRequest } from '../../../../shared/dispatcher-federation-requests';
import { AgentStoppingError } from '../../agent-runtime/agent-stopping';

interface FakeRuntime {
  kind: 'chat' | 'pty';
  state: ChatSessionState;
  caps?: { steer: boolean; queue: 'client' | 'native' | 'none' };
  running: boolean;
  sent: string[];
  routed: unknown[];
  refuse: boolean;
  attempts: number;
  options: RuntimeSendOptions[];
  inputs: Array<readonly FederatedRequest[]>;
  error?: Error;
  listeners: Set<(s: ChatSessionState) => void>;
  setState(s: ChatSessionState): void;
}

const runtimes = new Map<string, FakeRuntime>();

function addRuntime(id: string, kind: 'chat' | 'pty', state: ChatSessionState = 'idle'): FakeRuntime {
  const rt: FakeRuntime = {
    kind, state, attempts: 0, options: [], inputs: [], sent: [], routed: [], refuse: false, listeners: new Set(), running: true,
    setState(s) { rt.state = s; for (const l of [...rt.listeners]) l(s); },
  };
  runtimes.set(id, rt);
  return rt;
}

vi.mock('../../agent-runtime/registry', () => ({
  getAgentRuntime: (id: string) => {
    const rt = runtimes.get(id);
    if (!rt) return undefined;
    return {
      kind: rt.kind,
      agentId: id,
      isRunning: () => rt.running,
      getState: () => (rt.kind === 'chat' ? rt.state : 'idle'),
      getCapabilities: rt.kind === 'chat' ? () => rt.caps ?? { steer: true, queue: 'native' } : undefined,
      onStateChange: (l: (s: ChatSessionState) => void) => { rt.listeners.add(l); return () => { rt.listeners.delete(l); }; },
      sendMessage: async (text: string, opts: RuntimeSendOptions) => {
        rt.inputs.push(captureFederationInputs());
        rt.attempts++;
        rt.options.push(opts);
        if (rt.error) throw rt.error;
        if (rt.refuse) throw new AgentStoppingError(id);
        rt.sent.push(text);
        rt.routed.push(opts.routed);
        return { delivery: 'prompt' };
      },
    };
  },
}));

import {
  HELPER_UPDATE_WINDOW_MS, _resetHelperDeliveryForTesting, deliverHelperUpdate, deliverNow, flushHelperUpdates,
} from './helper-delivery';

beforeEach(() => {
  vi.useFakeTimers();
  runtimes.clear();
  _resetHelperDeliveryForTesting();
});

afterEach(() => {
  _resetHelperDeliveryForTesting();
  vi.useRealTimers();
});

describe('deliverHelperUpdate (#2414)', () => {
  it('delivers to an idle chat parent at once', async () => {
    const rt = addRuntime('p', 'chat', 'idle');
    await expect(deliverHelperUpdate('p', 'one')).resolves.toBe('delivered');
    expect(rt.sent).toEqual(['one']);
  });

  it('reports a parent with no runtime as not running', async () => {
    await expect(deliverHelperUpdate('gone', 'one')).resolves.toBe('not_running');
  });

  it('batches a burst to a steering parent mid-turn into one message after the window', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    const results = ['a', 'b', 'c'].map((t) => deliverHelperUpdate('p', `[FROM HELPER:${t} (${t})] hi`));
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS - 1);
    expect(rt.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(Promise.all(results)).resolves.toEqual(['delivered', 'delivered', 'delivered']);
    expect(rt.sent).toEqual([
      '3 updates, oldest first:\n\n' +
      '--- 1 of 3 ---\n[FROM HELPER:a (a)] hi\n\n--- 2 of 3 ---\n[FROM HELPER:b (b)] hi\n\n--- 3 of 3 ---\n[FROM HELPER:c (c)] hi',
    ]);
  });

  it('sends who sent each update beside the text, parsing one that has no part', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    const results = [
      deliverHelperUpdate('p', '[FROM HELPER:a (a)] hi', { sender: { agentId: 'a', name: 'a' }, text: 'hi' }),
      deliverHelperUpdate('p', '[Clubhouse] ready'),
    ];
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    await Promise.all(results);
    expect(rt.sent).toEqual(['2 updates, oldest first:\n\n--- 1 of 2 ---\n[FROM HELPER:a (a)] hi\n\n--- 2 of 2 ---\n[Clubhouse] ready']);
    expect(rt.routed).toEqual([[{ sender: { agentId: 'a', name: 'a' }, text: 'hi' }, { fromClubhouse: true, text: 'ready' }]]);
  });

  it('sends an idle parent\'s update with its sender', async () => {
    const rt = addRuntime('p', 'chat', 'idle');
    await deliverHelperUpdate('p', '[FROM HELPER:a (a)] hi', { sender: { agentId: 'a', name: 'a' }, text: 'hi' });
    expect(rt.routed).toEqual([[{ sender: { agentId: 'a', name: 'a' }, text: 'hi' }]]);
  });

  it('keeps the window fixed from the first update', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    void deliverHelperUpdate('p', 'one');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS - 10);
    void deliverHelperUpdate('p', 'two');
    await vi.advanceTimersByTimeAsync(10);
    expect(rt.sent).toHaveLength(1);
  });

  it('sends a lone update unchanged', async () => {
    const rt = addRuntime('p', 'chat', 'waiting_permission');
    const result = deliverHelperUpdate('p', '[Clubhouse] Helper "a" is ready.');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    await expect(result).resolves.toBe('delivered');
    expect(rt.sent).toEqual(['[Clubhouse] Helper "a" is ready.']);
  });

  it('flushes early when a chat parent goes idle, and stops listening', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    const results = [deliverHelperUpdate('p', 'one'), deliverHelperUpdate('p', 'two')];
    rt.setState('starting');
    await vi.advanceTimersByTimeAsync(0);
    expect(rt.sent).toEqual([]);
    rt.setState('idle');
    await expect(Promise.all(results)).resolves.toEqual(['delivered', 'delivered']);
    expect(rt.sent).toHaveLength(1);
    expect(rt.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(rt.sent).toHaveLength(1);
  });

  it('adds to a pending batch even when the parent looks idle, keeping the order', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    void deliverHelperUpdate('p', 'one');
    rt.state = 'idle';
    void deliverHelperUpdate('p', 'two');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(rt.sent).toHaveLength(1);
    expect(rt.sent[0]).toMatch(/one[\s\S]*two/);
  });

  it('batches per parent', async () => {
    const a = addRuntime('a', 'chat', 'running');
    const b = addRuntime('b', 'chat', 'running');
    void deliverHelperUpdate('a', 'to a');
    void deliverHelperUpdate('b', 'to b');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(a.sent).toEqual(['to a']);
    expect(b.sent).toEqual(['to b']);
  });

  it('always batches for a terminal parent, whose turn state main cannot see', async () => {
    const rt = addRuntime('t', 'pty');
    const results = [deliverHelperUpdate('t', 'one'), deliverHelperUpdate('t', 'two')];
    await vi.advanceTimersByTimeAsync(0);
    expect(rt.sent).toEqual([]);
    expect(rt.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    await expect(Promise.all(results)).resolves.toEqual(['delivered', 'delivered']);
    expect(rt.sent).toEqual(['2 updates, oldest first:\n\n--- 1 of 2 ---\none\n\n--- 2 of 2 ---\ntwo']);
  });

  it('reports a terminal that is shutting down as stopping, for every update in the batch', async () => {
    const rt = addRuntime('t', 'pty');
    const results = [deliverHelperUpdate('t', 'one'), deliverHelperUpdate('t', 'two')];
    rt.refuse = true;
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    await expect(Promise.all(results)).resolves.toEqual(['stopping', 'stopping']);
  });

  it('skips the window for a chat parent that merges its own queue (no steer, client queue)', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    rt.caps = { steer: false, queue: 'client' };
    await expect(deliverHelperUpdate('p', 'one')).resolves.toBe('delivered');
    await expect(deliverHelperUpdate('p', 'two')).resolves.toBe('delivered');
    expect(rt.sent).toEqual(['one', 'two']);
  });

  it('reports a parent that stops during the window as not running', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    const result = deliverHelperUpdate('p', 'one');
    rt.running = false;
    rt.setState('sleeping');
    await expect(result).resolves.toBe('not_running');
    expect(rt.sent).toEqual([]);
  });

  it('reports a parent that exits during the window as not running', async () => {
    addRuntime('p', 'chat', 'running');
    const result = deliverHelperUpdate('p', 'one');
    runtimes.delete('p');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    await expect(result).resolves.toBe('not_running');
  });

  it('flushHelperUpdates sends the pending batch at once, so a question that follows keeps its place', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    const result = deliverHelperUpdate('p', 'progress');
    await flushHelperUpdates('p');
    await deliverNow('p', '[QUESTION FROM HELPER:a (a)] ?');
    await expect(result).resolves.toBe('delivered');
    expect(rt.sent).toEqual(['progress', '[QUESTION FROM HELPER:a (a)] ?']);
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(rt.sent).toHaveLength(2);
  });
});


describe('helper delivery characterization (#5466)', () => {
  it.each(['idle', 'starting'] as const)('sends %s chat updates immediately with exact metadata', async (state) => {
    vi.setSystemTime(123456);
    const rt = addRuntime('p', 'chat', state);
    const part = { sender: { agentId: 'h', name: 'Helper' }, text: 'one' };
    await expect(deliverHelperUpdate('p', 'one', part)).resolves.toBe('delivered');
    expect(rt.options).toEqual([{ source: 'mcp', taskId: `helper_${(123456).toString(36)}`, routed: [part] }]);
    expect(rt.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(rt.attempts).toBe(1);
  });

  it('preserves explicit direct-send options and the input fence', async () => {
    const rt = addRuntime('p', 'chat');
    const beforeInput = vi.fn();
    await expect(deliverNow('p', 'one', [], 'task', beforeInput)).resolves.toBe('delivered');
    expect(beforeInput).toHaveBeenCalledTimes(1);
    expect(rt.options).toEqual([{ source: 'mcp', taskId: 'task', routed: [], beforeInput }]);
    await deliverNow('p', 'two', undefined, 'plain');
    expect(rt.options[1]).toEqual({ source: 'mcp', taskId: 'plain' });
  });

  it.each(['running', 'waiting_permission', 'waiting_input'] as const)('flushes %s on idle without replay', async (state) => {
    const rt = addRuntime('p', 'chat', state);
    const result = deliverHelperUpdate('p', 'one');
    expect(rt.attempts).toBe(0);
    rt.setState('idle');
    await expect(result).resolves.toBe('delivered');
    await flushHelperUpdates('p');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(rt.sent).toEqual(['one']);
    expect(rt.listeners.size).toBe(0);
  });

  it.each(['chat', 'pty'] as const)('explicitly flushes busy %s once', async (kind) => {
    const rt = addRuntime('p', kind, 'waiting_input');
    const result = deliverHelperUpdate('p', 'one');
    await flushHelperUpdates('p');
    await expect(result).resolves.toBe('delivered');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(rt.sent).toEqual(['one']);
  });

  it.each(['chat', 'pty'] as const)('refuses an asleep %s without input', async (kind) => {
    const rt = addRuntime('p', kind, 'sleeping');
    rt.running = false;
    await expect(deliverHelperUpdate('p', 'one')).resolves.toBe('not_running');
    await expect(deliverNow('p', 'two')).resolves.toBe('not_running');
    expect(rt.attempts).toBe(0);
    expect(rt.listeners.size).toBe(0);
  });

  it('does not retry a stopping direct send against a replacement runtime', async () => {
    const old = addRuntime('p', 'chat');
    old.refuse = true;
    const result = deliverNow('p', 'one');
    const replacement = addRuntime('p', 'chat');
    await expect(result).resolves.toBe('stopping');
    expect(old.attempts).toBe(1);
    expect(replacement.attempts).toBe(0);
  });

  it('selects the replacement once when a batch expires after restart', async () => {
    const old = addRuntime('p', 'chat', 'running');
    const result = deliverHelperUpdate('p', 'one');
    const replacement = addRuntime('p', 'chat');
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    await expect(result).resolves.toBe('delivered');
    old.setState('idle');
    await flushHelperUpdates('p');
    expect(old.attempts).toBe(0);
    expect(replacement.sent).toEqual(['one']);
    expect(old.listeners.size).toBe(0);
  });

  it('reports ordinary direct errors and rejects all batch waiters while flush never throws', async () => {
    const rt = addRuntime('p', 'chat', 'running');
    const error = new Error('input lost');
    rt.error = error;
    await expect(deliverNow('p', 'direct')).rejects.toBe(error);
    const results = [deliverHelperUpdate('p', 'one'), deliverHelperUpdate('p', 'two')];
    const rejected = results.map(result => expect(result).rejects.toBe(error));
    await expect(flushHelperUpdates('p')).resolves.toBeUndefined();
    await Promise.all(rejected);
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS);
    expect(rt.attempts).toBe(2);
    expect(rt.listeners.size).toBe(0);
  });
});


it.each(['idle', 'running'] as const)('preserves federation inputs for %s delivery', async (state) => {
  const rt = addRuntime('p', 'chat', state);
  const request: FederatedRequest = {
    id: 'request', direction: 'incoming', callerId: 'helper', targetId: 'p', machineId: 'other',
    origin: { machineId: 'other', machineName: 'Other', agentId: 'remote', agentName: 'Remote' },
    originRequestId: 'origin', localRequestId: 'local', text: 'work',
    epoch: { sender: 'local-pair', receiver: 'remote-pair' }, cause: { rootId: 'root', depth: 1 },
    createdAt: 0, expiresAt: 999999999, delivery: 'delivered', outcome: 'under_way',
    revision: 0, receivedRevision: 0, duplicates: 0,
  };
  const result = withFederationInputs([request], () => deliverHelperUpdate('p', 'one'));
  await flushHelperUpdates('p');
  await expect(result).resolves.toBe('delivered');
  expect(rt.inputs).toEqual([[request]]);
});
