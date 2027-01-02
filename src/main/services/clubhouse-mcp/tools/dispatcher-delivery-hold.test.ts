import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  _resetDispatcherDeliveryHoldForTesting,
  dispatcherAdmissionsHeld,
  dispatcherNeedsRestart,
  dispatcherStopGeneration,
  freezeDispatcherAdmissions,
  holdDispatcherUntilRestart,
  noteDispatcherProcessStopped,
  notifyDispatcherAdmissionChange,
  onDispatcherAdmissionChange,
  releaseDispatcherAfterRestart,
  waitForDispatcherRestart,
} from './dispatcher-delivery-hold';

const subscriptions: Array<() => void> = [];

function listen(listener: (id: string) => void) {
  const unsubscribe = onDispatcherAdmissionChange(listener);
  subscriptions.push(unsubscribe);
  return unsubscribe;
}

// Let tests check both pending and completed waits without racing a wall-clock timeout.
function watchRestart(id: string) {
  let done = false;
  void waitForDispatcherRestart(id).then(() => { done = true; });
  return () => done;
}

afterEach(() => {
  for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
  _resetDispatcherDeliveryHoldForTesting();
});

describe('Dispatcher delivery holds', () => {
  it('counts process stops independently of other agents and restart holds', () => {
    expect(dispatcherStopGeneration('a')).toBe(0);
    noteDispatcherProcessStopped('a');
    expect(dispatcherStopGeneration('a')).toBe(1);
    expect(dispatcherStopGeneration('b')).toBe(0);
    noteDispatcherProcessStopped('b');
    noteDispatcherProcessStopped('a');
    holdDispatcherUntilRestart('a');
    releaseDispatcherAfterRestart('a');
    expect(dispatcherStopGeneration('a')).toBe(2);
    expect(dispatcherStopGeneration('b')).toBe(1);
  });

  it('broadcasts the affected ID and unsubscribes only the specified listener', () => {
    const first: string[] = [];
    const second: string[] = [];
    const stop = listen(id => first.push(id));
    listen(id => second.push(id));
    notifyDispatcherAdmissionChange('a');
    stop();
    notifyDispatcherAdmissionChange('b');
    expect(first).toEqual(['a']);
    expect(second).toEqual(['a', 'b']);
  });

  it('isolates throwing admission change listeners so remaining listeners still run', () => {
    const surviving: string[] = [];
    listen(() => { throw new Error('broken admission listener'); });
    listen(id => surviving.push(id));
    expect(() => holdDispatcherUntilRestart('a')).not.toThrow();
    expect(dispatcherNeedsRestart('a')).toBe(true);
    expect(surviving).toEqual(['a']);
  });

  it('announces a hold once and every release, after updating the affected agent', () => {
    const changes: Array<[string, boolean, boolean]> = [];
    listen(id => changes.push([id, dispatcherNeedsRestart(id), dispatcherAdmissionsHeld(id)]));
    holdDispatcherUntilRestart('a');
    holdDispatcherUntilRestart('a');
    expect(dispatcherAdmissionsHeld('b')).toBe(false);
    expect(dispatcherNeedsRestart('b')).toBe(false);
    holdDispatcherUntilRestart('b');
    releaseDispatcherAfterRestart('a');
    releaseDispatcherAfterRestart('a');
    expect(dispatcherNeedsRestart('b')).toBe(true);
    expect(changes).toEqual([
      ['a', true, true], ['b', true, true], ['a', false, false], ['a', false, false],
    ]);
  });

  it('keeps overlapping freezes independent and tolerates duplicate releases', () => {
    const first = freezeDispatcherAdmissions('a');
    const second = freezeDispatcherAdmissions('a');
    expect(dispatcherAdmissionsHeld('a')).toBe(true);
    expect(dispatcherNeedsRestart('a')).toBe(false);
    expect(dispatcherAdmissionsHeld('b')).toBe(false);
    const other = freezeDispatcherAdmissions('b');
    second();
    second();
    expect(dispatcherAdmissionsHeld('a')).toBe(true);
    first();
    expect(dispatcherAdmissionsHeld('a')).toBe(false);
    expect(dispatcherAdmissionsHeld('b')).toBe(true);
    other();
    expect(dispatcherAdmissionsHeld('b')).toBe(false);
  });

  it('resets stop generations, all freezes and all holds, announcing each lifted hold', () => {
    noteDispatcherProcessStopped('a');
    holdDispatcherUntilRestart('a');
    holdDispatcherUntilRestart('b');
    freezeDispatcherAdmissions('b');
    freezeDispatcherAdmissions('c');
    const released: string[] = [];
    listen(id => released.push(id));
    _resetDispatcherDeliveryHoldForTesting();
    expect(dispatcherStopGeneration('a')).toBe(0);
    expect(released.sort()).toEqual(['a', 'b']);
    for (const id of ['a', 'b', 'c']) {
      expect(dispatcherAdmissionsHeld(id)).toBe(false);
      expect(dispatcherNeedsRestart(id)).toBe(false);
    }
  });
});

describe('waitForDispatcherRestart', () => {
  it('finishes immediately for an open agent or one already held for restart, even if frozen', async () => {
    const open = watchRestart('a');
    holdDispatcherUntilRestart('b');
    const held = watchRestart('b');
    freezeDispatcherAdmissions('b');
    const both = watchRestart('b');
    await Promise.resolve();
    expect([open(), held(), both()]).toEqual([true, true, true]);
  });

  it('waits for all original gates and any added during the wait, independently of other agents', async () => {
    const first = freezeDispatcherAdmissions('a');
    const second = freezeDispatcherAdmissions('a');
    freezeDispatcherAdmissions('b');
    const done = watchRestart('a');
    first();
    await nextTurn();
    expect(done()).toBe(false);
    const third = freezeDispatcherAdmissions('a');
    second();
    await nextTurn();
    expect(done()).toBe(false);
    third();
    await nextTurn();
    expect(done()).toBe(true);
    expect(dispatcherAdmissionsHeld('b')).toBe(true);
  });

  it('ignores notifications for other agents between consecutive freezes', async () => {
    const first = freezeDispatcherAdmissions('a');
    const done = watchRestart('a');
    notifyDispatcherAdmissionChange('b');
    first();
    // A spurious wake would let the waiter finish in the gap before the next freeze.
    await Promise.resolve();
    const second = freezeDispatcherAdmissions('a');
    await nextTurn();
    expect(done()).toBe(false);
    second();
    await nextTurn();
    expect(done()).toBe(true);
  });

  it('rechecks on notification and wakes on a permanent hold without disturbing other listeners', async () => {
    const release = freezeDispatcherAdmissions('a');
    const changes: string[] = [];
    listen(id => changes.push(id));
    const done = watchRestart('a');
    holdDispatcherUntilRestart('b');
    notifyDispatcherAdmissionChange('a');
    await nextTurn();
    expect(done()).toBe(false);
    holdDispatcherUntilRestart('a');
    await nextTurn();
    expect(done()).toBe(true);
    expect(dispatcherNeedsRestart('a')).toBe(true);
    releaseDispatcherAfterRestart('a');
    expect(dispatcherNeedsRestart('a')).toBe(false);
    expect(dispatcherAdmissionsHeld('a')).toBe(true);
    release();
    expect(dispatcherAdmissionsHeld('a')).toBe(false);
    expect(changes).toEqual(['b', 'a', 'a', 'a']);
  });

  it('unblocks every temporary waiter during reset, including overlapping gates', async () => {
    freezeDispatcherAdmissions('a');
    freezeDispatcherAdmissions('a');
    freezeDispatcherAdmissions('b');
    const a = watchRestart('a');
    const b = watchRestart('b');
    await nextTurn();
    expect([a(), b()]).toEqual([false, false]);
    _resetDispatcherDeliveryHoldForTesting();
    await nextTurn();
    expect([a(), b()]).toEqual([true, true]);
  });
});
