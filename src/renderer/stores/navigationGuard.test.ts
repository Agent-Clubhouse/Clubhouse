import { afterEach, describe, expect, it, vi } from 'vitest';
import { guarded, registerNavigationGuard, runUnguarded } from './navigationGuard';

describe('navigationGuard', () => {
  const removers: Array<() => void> = [];
  afterEach(() => { while (removers.length) removers.pop()!(); });

  it('runs the action when nothing is registered', () => {
    const action = vi.fn();
    guarded(action);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('runs the action when no guard blocks, without asking', () => {
    const ask = vi.fn();
    removers.push(registerNavigationGuard({ blocks: () => false, ask }));
    const action = vi.fn();
    guarded(action);
    expect(action).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it('hands the action to a blocking guard and runs it only on proceed', () => {
    let proceed: (() => void) | null = null;
    removers.push(registerNavigationGuard({ blocks: () => true, ask: (p) => { proceed = p; } }));
    const action = vi.fn();
    guarded(action);
    expect(action).not.toHaveBeenCalled();
    proceed!();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('lets what the action does run unguarded once the person agreed', () => {
    let proceed: (() => void) | null = null;
    removers.push(registerNavigationGuard({ blocks: () => true, ask: (p) => { proceed = p; } }));
    const inner = vi.fn();
    guarded(() => guarded(inner));
    proceed!();
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('runUnguarded skips the guards and restores them afterwards, even when it throws', () => {
    const ask = vi.fn();
    removers.push(registerNavigationGuard({ blocks: () => true, ask }));
    const action = vi.fn();
    runUnguarded(() => guarded(action));
    expect(action).toHaveBeenCalledTimes(1);
    expect(() => runUnguarded(() => { throw new Error('boom'); })).toThrow('boom');
    guarded(vi.fn());
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('asks a project guard only about opening another project', () => {
    const ask = vi.fn();
    removers.push(registerNavigationGuard({ scope: 'project', blocks: () => true, ask }));
    const action = vi.fn();
    guarded(action);
    expect(action).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
    const leave = vi.fn();
    guarded(leave, undefined, 'project');
    expect(leave).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('queues follow-up calls behind a project guard while its question is open', () => {
    const queue: Array<() => void> = [];
    removers.push(registerNavigationGuard({
      scope: 'project', blocks: () => true, pending: () => queue.length > 0, ask: (p) => { queue.push(p); },
    }));
    const order: string[] = [];
    guarded(() => order.push('project'), undefined, 'project');
    guarded(() => order.push('tab'));
    expect(order).toEqual([]);
    queue.forEach((p) => p());
    expect(order).toEqual(['project', 'tab']);
  });

  it('asks the next blocking guard after the first says leave', () => {
    let first: (() => void) | null = null;
    let second: (() => void) | null = null;
    removers.push(registerNavigationGuard({ blocks: () => true, ask: (p) => { first = p; } }));
    removers.push(registerNavigationGuard({ scope: 'project', blocks: () => true, ask: (p) => { second = p; } }));
    const action = vi.fn();
    guarded(action, undefined, 'project');
    expect(second).toBeNull();
    first!();
    expect(action).not.toHaveBeenCalled();
    second!();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('stops asking once the guard is removed', () => {
    const ask = vi.fn();
    const remove = registerNavigationGuard({ blocks: () => true, ask });
    remove();
    const action = vi.fn();
    guarded(action);
    expect(action).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it('runs a no-op at once, but queues it behind a pending question so the latest request wins', () => {
    const queue: Array<() => void> = [];
    removers.push(registerNavigationGuard({ blocks: () => true, pending: () => queue.length > 0, ask: (p) => { queue.push(p); } }));
    const order: string[] = [];
    guarded(() => order.push('noop-first'), () => true);
    expect(order).toEqual(['noop-first']);
    guarded(() => order.push('move'));
    guarded(() => order.push('noop-after'), () => true);
    expect(order).toEqual(['noop-first']);
    queue.forEach((p) => p());
    expect(order).toEqual(['noop-first', 'move', 'noop-after']);
  });
});
