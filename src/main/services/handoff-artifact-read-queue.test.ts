import { expect, it } from 'vitest';
import { HandoffArtifactReadQueue } from './handoff-artifact-read-queue';

function gate() { let release!: () => void; return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() }; }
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
it('cancels queued work without dispatch and releases active slots after rejection', async () => {
  const queue = new HandoffArtifactReadQueue(), held = gate(), controller = new AbortController();
  const active = Array.from({ length: 4 }, () => queue.run('a', new AbortController().signal, () => {}, () => held.promise));
  let dispatched = false;
  const waiting = queue.run('a', controller.signal, () => {}, async () => { dispatched = true; });
  const rejected = expect(waiting).rejects.toMatchObject({ code: 'interrupted' }); controller.abort(); await rejected;
  expect(dispatched).toBe(false); held.release(); await Promise.all(active);
  await expect(queue.run('a', new AbortController().signal, () => {}, async () => { throw Error('fixture'); })).rejects.toThrow('fixture');
  await queue.run('a', new AbortController().signal, () => {}, async () => { dispatched = true; }); expect(dispatched).toBe(true);
});
