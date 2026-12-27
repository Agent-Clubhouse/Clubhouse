import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferredVoid } from '../../../test/deferred';
import {
  getRunningAgentIds, inflightSpawns, isAgentRunning, isAgentStarting, isAgentStopping,
  isHeadlessAgent, whenSpawnsSettled,
} from './agent-running';

const runtime = vi.hoisted(() => ({
  isHeadless: vi.fn((id: string) => id === 'headless' || id === 'shell-headless'),
  isStopping: vi.fn((id: string) => id === 'stopping'),
  pending: vi.fn<(id: string) => unknown>(),
  supportsPending: true,
}));

vi.mock('./agent-runtime/registry', () => ({
  isChatAgent: (id: string) => id === 'chat' || id === 'shell-chat',
}));
vi.mock('./headless-session', () => ({ isHeadless: runtime.isHeadless }));
vi.mock('./pty-manager', () => ({
  isRunning: (id: string) => ['terminal', 'shell', 'shell-chat', 'shell-headless', 'stopping'].includes(id),
  isStopping: runtime.isStopping,
  get hasPendingCommand() { return runtime.supportsPending ? runtime.pending : undefined; },
}));
vi.mock('./pty-shell-sessions', () => ({
  isShellSession: (id: string) => id.startsWith('shell'),
}));

afterEach(() => {
  inflightSpawns.clear();
  runtime.supportsPending = true;
});

describe('agent runtime status', () => {
  it('checks the headless session for the given agent', () => {
    expect(isHeadlessAgent('headless')).toBe(true);
    expect(isHeadlessAgent('terminal')).toBe(false);
    expect(runtime.isHeadless.mock.calls).toEqual([['headless'], ['terminal']]);
  });

  it.each([
    ['terminal', true],
    ['shell', false],
    ['headless', true],
    ['chat', true],
    ['shell-headless', true],
    ['shell-chat', true],
    ['idle', false],
  ] as const)('reports whether %s is running', (id, running) => {
    expect(isAgentRunning(id)).toBe(running);
  });

  it('forwards the stopping query to the PTY even while the agent is running', () => {
    expect(isAgentStopping('stopping')).toBe(true);
    expect(isAgentStopping('terminal')).toBe(false);
    expect(runtime.isStopping.mock.calls).toEqual([['stopping'], ['terminal']]);
    expect(isAgentRunning('stopping')).toBe(true);
  });

  it('keeps the order and multiplicity of live candidates across runtimes', () => {
    const ids = ['terminal', 'idle', 'chat', 'shell', 'headless', 'chat'];
    expect(getRunningAgentIds(ids)).toEqual(['terminal', 'chat', 'headless', 'chat']);
    expect(getRunningAgentIds([])).toEqual([]);
  });
});

describe('isAgentStarting', () => {
  it('finds any matching spawn by agent ID and ignores unrelated spawns', () => {
    inflightSpawns.set(Promise.resolve(), 'first');
    inflightSpawns.set(Promise.resolve(), 'second');
    expect(isAgentStarting('first')).toBe(true);
    expect(isAgentStarting('second')).toBe(true);
    expect(isAgentStarting('other')).toBe(false);
  });

  it('counts only an explicit true for the requested pending command', () => {
    runtime.pending.mockImplementation(id => id === 'launching');
    expect(isAgentStarting('launching')).toBe(true);
    expect(isAgentStarting('idle')).toBe(false);
    runtime.pending.mockReturnValue(1);
    expect(isAgentStarting('launching')).toBe(false);
  });

  it('supports a PTY manager without pending command reporting', () => {
    runtime.supportsPending = false;
    expect(isAgentStarting('idle')).toBe(false);
  });
});

describe('whenSpawnsSettled', () => {
  it('resolves on the first microtask with no spawns', async () => {
    let done = false;
    const drained = whenSpawnsSettled().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(true);
    await drained;
  });

  it('waits for the entire current batch even when a spawn fails', async () => {
    const failed = deferredVoid();
    const slow = deferredVoid();
    const fast = deferredVoid();
    inflightSpawns.set(failed.promise, 'failed');
    inflightSpawns.set(slow.promise, 'slow');
    inflightSpawns.set(fast.promise, 'fast');
    // The launch owner also observes its own failure.
    void failed.promise.catch((): void => {});
    const drained = whenSpawnsSettled();

    // The registry can change after shutdown takes its snapshot.
    inflightSpawns.clear();
    failed.reject(new Error('launch failed'));
    fast.resolve();
    await expect(Promise.race([drained, setImmediate('pending')])).resolves.toBe('pending');
    slow.resolve();
    await expect(drained).resolves.toBeUndefined();
  });

  it('drains a second spawn registered while the first is settling', async () => {
    const first = deferredVoid();
    const next = deferredVoid();
    inflightSpawns.set(first.promise, 'first');
    const registered = first.promise.then(() => {
      inflightSpawns.delete(first.promise);
      inflightSpawns.set(next.promise, 'next');
    });
    let done = false;
    const drained = whenSpawnsSettled().then(() => { done = true; });
    first.resolve();
    await registered;
    // Let the first batch's completion and any drain callback run.
    await Promise.resolve();
    await Promise.resolve();
    expect(done).toBe(false);
    inflightSpawns.delete(next.promise);
    next.resolve();
    await drained;
    expect(done).toBe(true);
  });
});
