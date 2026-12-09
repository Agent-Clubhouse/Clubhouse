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

  it('stops asking once the guard is removed', () => {
    const ask = vi.fn();
    const remove = registerNavigationGuard({ blocks: () => true, ask });
    remove();
    const action = vi.fn();
    guarded(action);
    expect(action).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });
});
