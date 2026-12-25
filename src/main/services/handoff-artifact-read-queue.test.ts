import { expect, it, vi } from 'vitest';
import { HANDOFF_ARTIFACT_IN_FLIGHT, HANDOFF_ARTIFACT_LIMITS } from '../../shared/handoff-artifacts';
import { HandoffArtifactReadQueue } from './handoff-artifact-read-queue';

function gate() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}

it('shares four slots per peer and eight globally without blocking other peers', async () => {
  const queue = new HandoffArtifactReadQueue(), held = gate(), signal = new AbortController().signal;
  const started: string[] = [], tasks: Promise<void>[] = [];
  for (const peer of ['a', 'b', 'c']) for (let index = 0; index < 8; index++) {
    tasks.push(queue.run(peer, signal, () => {}, async () => { started.push(peer); await held.promise; }));
  }
  await Promise.resolve();
  expect(started).toHaveLength(8); expect(started.filter(peer => peer === 'a')).toHaveLength(4);
  expect(started.filter(peer => peer === 'b')).toHaveLength(4);
  held.release(); await Promise.all(tasks); expect(started).toHaveLength(24);
});

it('preserves per-peer concurrency cap when one of several active tasks for a peer finishes', async () => {
  const queue = new HandoffArtifactReadQueue(), signal = new AbortController().signal;
  const gates = Array.from({ length: 4 }, () => gate());
  const active = gates.map(g => queue.run('a', signal, () => {}, () => g.promise));
  const queuedGates = [gate(), gate()];
  let startedQueued = 0;
  const queued = queuedGates.map(g => queue.run('a', signal, () => {}, async () => { startedQueued++; await g.promise; }));
  await Promise.resolve();
  expect(startedQueued).toBe(0);
  // Finishing 1 of 4 active tasks must admit only 1 queued task, keeping peer 'a' at 4 active.
  gates[0].release();
  await active[0];
  await Promise.resolve();
  expect(startedQueued).toBe(1);
  for (const g of [...gates.slice(1), ...queuedGates]) g.release();
  await Promise.all([...active, ...queued]);
  expect(startedQueued).toBe(2);
});

it('cancels queued work without dispatch, removes its abort listener, and leaks no slots', async () => {
  const queue = new HandoffArtifactReadQueue(), held = gate();
  const active = Array.from({ length: 4 }, () => queue.run('a', new AbortController().signal, () => {}, () => held.promise));
  const c0 = new AbortController(), c1 = new AbortController();
  const removeSpy0 = vi.spyOn(c0.signal, 'removeEventListener');
  const removeSpy1 = vi.spyOn(c1.signal, 'removeEventListener');
  let dispatched0 = false, dispatched1 = false;
  const w0 = queue.run('a', c0.signal, () => {}, async () => { dispatched0 = true; });
  const w1 = queue.run('a', c1.signal, () => {}, async () => { dispatched1 = true; });

  // Cancel waiter at index 0 and verify waiter at index 1 still runs cleanly.
  const rejected = expect(w0).rejects.toMatchObject({ code: 'interrupted' });
  c0.abort();
  await rejected;
  expect(dispatched0).toBe(false);
  expect(removeSpy0).toHaveBeenCalledWith('abort', expect.any(Function));

  held.release();
  await Promise.all([...active, w1]);
  expect(dispatched1).toBe(true);
  expect(removeSpy1).toHaveBeenCalledWith('abort', expect.any(Function));

  // Verify no active/peer slot was leaked by the cancelled waiter: all 4 slots are usable concurrently.
  const afterHeld = gate();
  let concurrent = 0;
  const afterTasks = Array.from({ length: 4 }, () => queue.run('a', new AbortController().signal, () => {}, async () => {
    concurrent++;
    await afterHeld.promise;
  }));
  await Promise.resolve();
  expect(concurrent).toBe(4);
  afterHeld.release();
  await Promise.all(afterTasks);

  // Rejection in read() also releases its slot.
  await expect(queue.run('a', new AbortController().signal, () => {}, async () => { throw Error('fixture'); })).rejects.toThrow('fixture');
  let recovered = false;
  await queue.run('a', new AbortController().signal, () => {}, async () => { recovered = true; });
  expect(recovered).toBe(true);
});

it('rejects a pre-aborted signal immediately without evicting already-queued waiters', async () => {
  const queue = new HandoffArtifactReadQueue(), held = gate();
  const active = Array.from({ length: 4 }, () => queue.run('a', new AbortController().signal, () => {}, () => held.promise));
  let queuedRan = false;
  const queued = queue.run('a', new AbortController().signal, () => {}, async () => { queuedRan = true; });

  const preAborted = new AbortController();
  preAborted.abort();
  let preAbortedRan = false;
  await expect(queue.run('a', preAborted.signal, () => {}, async () => { preAbortedRan = true; })).rejects.toMatchObject({ code: 'interrupted' });
  expect(preAbortedRan).toBe(false);

  held.release();
  await Promise.all([...active, queued]);
  expect(queuedRan).toBe(true);
});

it('enforces the exact maximum waiting queue bound and rejects excess requests as busy', async () => {
  const queue = new HandoffArtifactReadQueue(), held = gate(), signal = new AbortController().signal;
  const active = Array.from({ length: 4 }, () => queue.run('a', signal, () => {}, () => held.promise));
  const maxWaiting = HANDOFF_ARTIFACT_LIMITS.active * HANDOFF_ARTIFACT_IN_FLIGHT;
  let ran = 0;
  const waiting = Array.from({ length: maxWaiting }, () => queue.run('a', signal, () => {}, async () => { ran++; }));

  // At exact capacity (waiting.length === maxWaiting), the next enqueue must fail with busy.
  let overflowRan = false;
  await expect(queue.run('a', signal, () => {}, async () => { overflowRan = true; })).rejects.toMatchObject({ code: 'busy' });
  expect(overflowRan).toBe(false);

  held.release();
  await Promise.all([...active, ...waiting]);
  expect(ran).toBe(maxWaiting);
});

it('checks current() both before queueing and after waking from the queue, releasing slots on failure', async () => {
  const queue = new HandoffArtifactReadQueue(), held = gate(), signal = new AbortController().signal;
  let readCalled = false;
  await expect(queue.run('a', signal, () => { throw new Error('retired-entry'); }, async () => { readCalled = true; })).rejects.toThrow('retired-entry');
  expect(readCalled).toBe(false);

  const active = Array.from({ length: 4 }, () => queue.run('a', signal, () => {}, () => held.promise));
  let calls = 0;
  const waking = queue.run('a', signal, () => { if (++calls === 2) throw new Error('retired-after-wait'); }, async () => { readCalled = true; });
  held.release();
  await expect(waking).rejects.toThrow('retired-after-wait');
  await Promise.all(active);
  expect(readCalled).toBe(false);

  // Verify the slot released after post-wake current() failure.
  const checkHeld = gate();
  let concurrent = 0;
  const checkTasks = Array.from({ length: 4 }, () => queue.run('a', signal, () => {}, async () => { concurrent++; await checkHeld.promise; }));
  await Promise.resolve();
  expect(concurrent).toBe(4);
  checkHeld.release();
  await Promise.all(checkTasks);
});

it('aborts cleanly if signal fires between dequeue and read execution and releases its slot', async () => {
  const queue = new HandoffArtifactReadQueue(), held = gate();
  const active = Array.from({ length: 4 }, () => queue.run('a', new AbortController().signal, () => {}, () => held.promise));
  const controller = new AbortController();
  let readCalled = false;
  const origRemove = controller.signal.removeEventListener.bind(controller.signal);
  // Once drain() dequeues the waiter (removing its abort listener before resolving), abort immediately
  // so the post-dequeue `if (signal.aborted)` check executes before read().
  vi.spyOn(controller.signal, 'removeEventListener').mockImplementationOnce((type, listener, options) => {
    origRemove(type, listener, options);
    controller.abort();
  });
  const waiting = queue.run('a', controller.signal, () => {}, async () => { readCalled = true; });

  held.release();
  await expect(waiting).rejects.toMatchObject({ code: 'interrupted' });
  await Promise.all(active);
  expect(readCalled).toBe(false);

  // Verify slot was released in finally.
  const checkHeld = gate();
  let concurrent = 0;
  const checkTasks = Array.from({ length: 4 }, () => queue.run('a', new AbortController().signal, () => {}, async () => { concurrent++; await checkHeld.promise; }));
  await Promise.resolve();
  expect(concurrent).toBe(4);
  checkHeld.release();
  await Promise.all(checkTasks);
});
