import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RemoteFileWatchClient, type WatchClientPort } from './remote-file-watch-client';
import { REMOTE_FILE_WATCH_HEADER } from '../../shared/remote-file-watch';
const ticket = () => ({ version: 1 as const, watch: randomUUID(), generation: randomUUID(), token: 'a'.repeat(64) });
const intent = { version: 1, target: { projectId: 'project', agentId: 'agent', root: '/host/worktree' }, glob: '**/*' };
let port: WatchClientPort, client: RemoteFileWatchClient, live: boolean, retire: () => void, send: ReturnType<typeof vi.fn>, request: ReturnType<typeof vi.fn<WatchClientPort['request']>>;
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
beforeEach(() => {
  live = true; send = vi.fn(); retire = () => {};
  request = vi.fn(async (_host, method) => method === 'POST' ? ticket() : new Promise(() => {}));
  port = { request, capture: () => ({ token: 'main-private-stream', via: 'reverse', current: () => live, onRetired: callback => { retire = callback; return vi.fn(); } }) };
  client = new RemoteFileWatchClient(port);
});
afterEach(() => { live = false; client.retireWindow(1); client.retireWindow(2); });
it('sends private credentials only in main HTTP calls, and delivers sanitized relative events to the original window', async () => {
  const admitted = ticket(), response = deferred<unknown>();
  request.mockImplementation(async (_host, method) => method === 'POST' ? admitted : method === 'GET' ? response.promise : {});
  await client.start(1, 'host', 'local', intent, send, () => true);
  response.resolve({ ...admitted, sequence: 1, state: 'reset', events: [], error: '/private/native secret' }); await vi.waitFor(() => expect(send).toHaveBeenCalled());
  expect(send).toHaveBeenCalledExactlyOnceWith({ watch: 'local', state: 'reset', events: [], error: 'watch_overflow' });
  expect(JSON.stringify(send.mock.calls)).not.toMatch(/main-private-stream|aaaaaaaa|native|worktree/);
  const get = request.mock.calls.find(call => call[1] === 'GET')!;
  expect(get[2]).not.toContain(admitted.token); expect(JSON.parse(get[4][REMOTE_FILE_WATCH_HEADER])).toMatchObject(admitted);
  expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(1);
});
it.each(['stream', 'window'])('retires pending GET immediately on %s retirement; delayed response has no delivery', async kind => {
  const response = deferred<unknown>(), admitted = ticket();
  request.mockImplementation(async (_h, method) => method === 'POST' ? admitted : method === 'GET' ? response.promise : {});
  await client.start(1, 'host', 'local', intent, send, () => true);
  const signal = request.mock.calls.find(call => call[1] === 'GET')![5];
  if (kind === 'stream') { live = false; retire(); } else client.retireWindow(1);
  expect(signal.aborted).toBe(true); send.mockClear();
  response.resolve({ ...admitted, sequence: 1, state: 'active', events: [{ type: 'modified', path: 'a.txt' }] }); await Promise.resolve(); await Promise.resolve();
  expect(send).not.toHaveBeenCalled(); expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(1);
});
it('stops an admission whose response arrives after window disposal without starting a poll', async () => {
  const begin = deferred<unknown>(), admitted = ticket(); request.mockImplementation(async (_h, method) => method === 'POST' ? begin.promise : {});
  const work = client.start(1, 'host', 'local', intent, send, () => true); client.retireWindow(1); begin.resolve(admitted); await work;
  expect(request.mock.calls.map(call => call[1])).toEqual(['POST', 'DELETE']); expect(send).not.toHaveBeenCalled();
});
it('cannot stop another window, and a late old loop cannot retire a replacement with the same local id', async () => {
  const old = ticket(), next = ticket(), response = deferred<unknown>(), newer = deferred<unknown>(); let begins = 0, polls = 0;
  request.mockImplementation(async (_h, method) => method === 'POST' ? (++begins === 1 ? old : next) : method === 'GET' ? (++polls === 1 ? response.promise : newer.promise) : {});
  await client.start(1, 'host', 'local', intent, send, () => true); client.stop(2, 'local'); expect(request.mock.calls.filter(call => call[1] === 'DELETE')).toHaveLength(0);
  client.stop(1, 'local'); await client.start(1, 'host', 'local', intent, send, () => true);
  response.resolve({ ...old, sequence: 1, state: 'closed', events: [] }); await Promise.resolve(); await Promise.resolve();
  expect(send).not.toHaveBeenCalled(); expect(request.mock.calls.filter(call => call[1] === 'GET')[1][5].aborted).toBe(false);
});
it.each(['404', 'malformed', 'escape'])('fails closed on %s with static error and no repeated admission', async kind => {
  const admitted = ticket(); request.mockImplementation(async (_h, method) => {
    if (method === 'POST') { if (kind === '404') throw new Error('watch_not_supported'); return kind === 'malformed' ? {} : admitted; }
    if (method === 'GET') return { ...admitted, sequence: 1, state: 'active', events: [{ type: 'modified', path: '../secret' }] };
    return {};
  });
  if (kind === 'escape') { await client.start(1, 'host', 'local', intent, send, () => true); await vi.waitFor(() => expect(send).toHaveBeenCalled()); }
  else await expect(client.start(1, 'host', 'local', intent, send, () => true)).rejects.toThrow(kind === '404' ? 'watch_not_supported' : 'watch_unavailable');
  expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(1); expect(JSON.stringify(send.mock.calls)).not.toContain('secret');
});
it('refuses the ninth watch before capture or a request', async () => {
  for (let i = 0; i < 8; i++) await client.start(1, 'host', String(i), intent, send, () => true);
  await expect(client.start(1, 'host', 'ninth', intent, send, () => true)).rejects.toThrow('watch_busy'); expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(8);
});
