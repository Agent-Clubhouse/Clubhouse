import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOTE_FILE_WATCH_LIMITS as LIMIT, type RemoteFileWatchTicket } from '../../shared/remote-file-watch';
import { RemoteFileWatches, type RemoteWatchSink, type RemoteWatchTarget } from './remote-file-watches';
import { devicesChanged, onDevicePresenceChanged } from './annex-device-signal';
let service: RemoteFileWatches, live: boolean, target: RemoteWatchTarget, sink: RemoteWatchSink, close: ReturnType<typeof vi.fn>;
const intent = { version: 1 as const, target: { projectId: 'project' }, glob: '**/*' };
const signal = () => new AbortController().signal;
beforeEach(() => {
  live = true; close = vi.fn();
  service = new RemoteFileWatches(onDevicePresenceChanged);
  target = { current: () => { if (!live) throw new Error('revoked original pairing'); }, open: vi.fn(async next => { sink = next; return { close }; }) };
});
afterEach(() => { service.dispose(); vi.useRealTimers(); });
const start = () => service.start('original-pair', 'original-window', intent, target);
const poll = (ticket: RemoteFileWatchTicket, after = 0, abortSignal = signal()) => service.poll('original-pair', 'original-window', ticket, after, abortSignal);
it('immediately tears down every native handle when the actual presence signal revokes pairing, without a new poll', async () => {
  await start(); await start(); live = false; devicesChanged();
  expect(close).toHaveBeenCalledTimes(2); sink.events([{ type: 'modified', path: 'private.txt' }]);
  expect(close).toHaveBeenCalledTimes(2);
});
it('expires the host lease and closes its handle by timer without another poll', async () => {
  vi.useFakeTimers(); const ticket = await start();
  await vi.advanceTimersByTimeAsync(LIMIT.leaseMs);
  expect(close).toHaveBeenCalledTimes(1);
  expect(await poll(ticket)).toMatchObject({ state: 'closed', error: 'watch_expired', events: [] });
});
it('keeps windows/principals/generations private and permits only one pending read', async () => {
  const ticket = await start();
  await expect(service.poll('other', 'original-window', ticket, 0, signal())).rejects.toThrow('watch_unavailable');
  await expect(service.poll('original-pair', 'other', ticket, 0, signal())).rejects.toThrow('watch_unavailable');
  await expect(poll({ ...ticket, generation: 'old' })).rejects.toThrow('watch_unavailable');
  const controller = new AbortController(), waiting = poll(ticket, 0, controller.signal);
  const observed = expect(waiting).rejects.toThrow('watch_cancelled');
  await expect(poll(ticket)).rejects.toThrow('watch_poll_in_progress'); controller.abort(); await observed;
  expect(close).toHaveBeenCalledTimes(1);
});
it('bounds replies and repeats a lost read until its sequence is acknowledged', async () => {
  const ticket = await start(); sink.events(Array.from({ length: 300 }, (_, n) => ({ type: 'modified', path: `file-${n}` })));
  const first = await poll(ticket); expect(first.events).toHaveLength(LIMIT.events);
  expect(await poll(ticket)).toEqual(first);
  const next = await poll(ticket, first.sequence); expect(next.events).toHaveLength(44); expect(next.sequence).toBe(300);
});
it('delivers explicit overflow reset even when there was no poll waiting', async () => {
  const ticket = await start(); sink.events(Array.from({ length: LIMIT.pending + 1 }, (_, n) => ({ type: 'modified', path: `file-${n}` })));
  expect(close).toHaveBeenCalledTimes(1);
  expect(await poll(ticket)).toMatchObject({ state: 'reset', error: 'watch_overflow', events: [] });
});
it('reports fatal failures without filenames/secret error text, stops later events, and releases resources', async () => {
  const ticket = await start(); sink.error('/private/native/path and arbitrary secret');
  sink.events([{ type: 'modified', path: 'late-private.txt' }]);
  expect(await poll(ticket)).toMatchObject({ state: 'closed', error: 'watch_failed', events: [] });
  expect(JSON.stringify(await poll(ticket))).not.toContain('/private'); expect(close).toHaveBeenCalledTimes(1);
});
it('refuses absolute/escaping backend event paths before any private delivery', async () => {
  const ticket = await start(); sink.events([{ type: 'created', path: '/host/private' }]);
  expect(await poll(ticket)).toMatchObject({ state: 'closed', events: [] });
});
it('reserves startup slots before a deferred native factory and closes its late handle after revocation', async () => {
  let release!: () => void;
  vi.mocked(target.open).mockImplementation(async next => { sink = next; await new Promise<void>(resolve => { release = resolve; }); return { close }; });
  const work = start(), observed = expect(work).rejects.toThrow('watch_unavailable');
  await vi.waitFor(() => expect(release).toBeTypeOf('function')); live = false; devicesChanged(); release(); await observed;
  expect(close).toHaveBeenCalledTimes(1);
});
it('applies the per-window limit without evicting existing native watches', async () => {
  for (let n = 0; n < LIMIT.perWindow; n++) await start();
  await expect(start()).rejects.toThrow('watch_busy'); expect(close).not.toHaveBeenCalled();
});
it('finishes a poll at its bounded deadline and renews observation without replaying event contents', async () => {
  vi.useFakeTimers(); const ticket = await start(), waiting = poll(ticket);
  await vi.advanceTimersByTimeAsync(LIMIT.pollMs);
  expect(await waiting).toMatchObject({ state: 'active', sequence: 0, events: [] }); expect(close).not.toHaveBeenCalled();
});
