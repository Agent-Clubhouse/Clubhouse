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

it('repeated and concurrent disposal never closes another watch, and terminal lookup still requires original current authority', async () => {
  const first = await start(), second = await start();
  await Promise.all([Promise.resolve().then(() => service.stop('original-pair', 'original-window', first)), Promise.resolve().then(() => service.stop('original-pair', 'original-window', first))]);
  expect(close).toHaveBeenCalledTimes(1);
  expect(await poll(first)).toMatchObject({ state: 'closed', events: [] });
  expect(() => service.stop('other-pair', 'original-window', second)).toThrow('watch_unavailable');
  expect(close).toHaveBeenCalledTimes(1); live = false; devicesChanged(); expect(close).toHaveBeenCalledTimes(2);
  await expect(poll(first)).rejects.toThrow('watch_authorization_revoked');
  expect(() => service.stop('original-pair', 'original-window', first)).toThrow('watch_authorization_revoked');
});
it('enforces sixteen watches per pairing across windows without evicting another live lease', async () => {
  for (let i = 0; i < LIMIT.perPair; i++) await service.start('original-pair', `window-${i}`, intent, target);
  await expect(service.start('original-pair', 'new-window', intent, target)).rejects.toThrow('watch_busy'); expect(close).not.toHaveBeenCalled();
});
it('enforces sixty-four native watches across pairings without evicting a live lease', async () => {
  for (let i = 0; i < LIMIT.host; i++) await service.start(`pair-${i}`, 'window', intent, target);
  await expect(service.start('new-pair', 'window', intent, target)).rejects.toThrow('watch_busy'); expect(close).not.toHaveBeenCalled();
});
it('keeps replies within both event and encoded byte limits, preserving the remaining original-owner sequence', async () => {
  const ticket = await start(); sink.events(Array.from({ length: 200 }, (_, i) => ({ type: 'modified', path: 'x'.repeat(4000) + i })));
  const first = await poll(ticket); expect(first.state).toBe('active'); expect(first.events.length).toBeGreaterThan(0); expect(first.events.length).toBeLessThan(LIMIT.events);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(LIMIT.responseBytes);
  const second = await poll(ticket, first.sequence); expect(second.sequence).toBeGreaterThan(first.sequence); expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(LIMIT.responseBytes);
  expect(new Set([...first.events, ...second.events].map(event => event.path)).size).toBe(first.events.length + second.events.length);
});
it('forgets closed credentials after bounded tombstone expiry and accepts a distinct fresh lease without native replay', async () => {
  vi.useFakeTimers(); const ticket = await start(); service.stop('original-pair', 'original-window', ticket);
  expect(await poll(ticket)).toMatchObject({ state: 'closed', events: [] }); expect(close).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(LIMIT.leaseMs); await expect(poll(ticket)).rejects.toThrow('watch_unavailable');
  expect(() => service.stop('original-pair', 'original-window', ticket)).toThrow('watch_unavailable');
  const next = await start(); expect(next.watch).not.toBe(ticket.watch); expect(target.open).toHaveBeenCalledTimes(2); expect(close).toHaveBeenCalledTimes(1);
});

it('final route publication drops a resolved batch after failure/disposal and refuses retired stream authority', async () => {
  const ticket = await start(); sink.events([{ type: 'modified', path: 'private.txt' }]);
  expect((await poll(ticket)).events).toEqual([{ type: 'modified', path: 'private.txt' }]);
  sink.error('private-native-error'); expect(service.currentBatch('original-pair', 'original-window', ticket)).toMatchObject({ state: 'closed', events: [] });
  live = false; expect(() => service.currentBatch('original-pair', 'original-window', ticket)).toThrow('watch_authorization_revoked');
});

it('shares pairing/window limits across direct and reverse owners without allowing cross-transport lookup', async () => {
  const tickets = [];
  for (let i = 0; i < LIMIT.perWindow; i++) tickets.push(await service.start(i % 2 ? 'direct-owner' : 'reverse-owner', 'same-window', intent, target, 'effective-pair'));
  await expect(service.start('reverse-owner', 'same-window', intent, target, 'effective-pair')).rejects.toThrow('watch_busy');
  for (let i = 0; i < LIMIT.perWindow; i++) await service.start(i % 2 ? 'direct-owner' : 'reverse-owner', 'other-window', intent, target, 'effective-pair');
  await expect(service.start('direct-owner', 'third-window', intent, target, 'effective-pair')).rejects.toThrow('watch_busy');
  await expect(service.poll('direct-owner', 'same-window', tickets[0], 0, signal())).rejects.toThrow('watch_unavailable'); expect(close).not.toHaveBeenCalled();
});

it('two hundred failed starts by one pairing never retain unissued tickets or block another pairing', async () => {
  const broken = { current() {}, open: vi.fn(async () => { throw new Error('/private/failed-native-open'); }) };
  for (let i = 0; i < 200; i++) await expect(service.start('owner-A', 'window-A', intent, broken, 'pair-A')).rejects.toThrow('watch_failed');
  expect(broken.open).toHaveBeenCalledTimes(200);
  const admitted = await service.start('owner-B', 'window-B', intent, target, 'pair-B'); expect(admitted.watch).toBeTruthy(); expect(target.open).toHaveBeenCalledTimes(1);
});
it('charges retained tombstones to the originating pair with a bounded budget, leaving all native capacity for others', async () => {
  let oldest: RemoteFileWatchTicket | undefined;
  for (let i = 0; i < 200; i++) {
    const ticket = await service.start('owner-A', 'window-A', intent, target, 'pair-A'); oldest ??= ticket; service.stop('owner-A', 'window-A', ticket);
  }
  await expect(service.poll('owner-A', 'window-A', oldest!, 0, signal())).rejects.toThrow('watch_unavailable');
  for (let i = 0; i < LIMIT.host; i++) await service.start('owner-B-' + Math.floor(i / LIMIT.perPair), 'window-' + i, intent, target, 'pair-B-' + Math.floor(i / LIMIT.perPair));
  expect(target.open).toHaveBeenCalledTimes(200 + LIMIT.host); expect(close).toHaveBeenCalledTimes(200);
});
it('reverse polling holds ten seconds so sixteen queued leases can rotate below expiry; the default direct hold remains twenty seconds', async () => {
  vi.useFakeTimers(); const reverse = await start(), direct = await start();
  let reverseDone = false, directDone = false;
  const first = service.poll('original-pair', 'original-window', reverse, 0, signal(), LIMIT.reversePollMs).then(() => { reverseDone = true; });
  const second = poll(direct).then(() => { directDone = true; });
  await vi.advanceTimersByTimeAsync(LIMIT.reversePollMs); expect(reverseDone).toBe(true); expect(directDone).toBe(false);
  await vi.advanceTimersByTimeAsync(LIMIT.pollMs - LIMIT.reversePollMs); await Promise.all([first, second]); expect(directDone).toBe(true); expect(close).not.toHaveBeenCalled();
});

it('host disposal clears the lease/tombstone timer and closes native resources once', async () => {
  vi.useFakeTimers(); await start(); service.dispose(); expect(close).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
});
