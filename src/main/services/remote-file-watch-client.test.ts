import { RemoteFileWatches } from './remote-file-watches';
import { REMOTE_FILE_WATCH_LIMITS as LIMIT, type RemoteFileWatchIntent } from '../../shared/remote-file-watch';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RemoteFileWatchClient, RemoteWatchClientError, readWatchResponse, type WatchClientPort } from './remote-file-watch-client';
import { REMOTE_FILE_WATCH_HEADER } from '../../shared/remote-file-watch';
// Put the client's node:timers/promises debounce on the same fixture clock as host leases.
vi.mock('node:timers/promises', async original => ({
  ...await original<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number, value: unknown, options: { signal?: AbortSignal } = {}) => new Promise((resolve, reject) => {
    const cleanup = () => options.signal?.removeEventListener('abort', abort);
    const abort = () => { clearTimeout(timer); cleanup(); reject(new Error('cancelled')); };
    const timer = setTimeout(() => { cleanup(); resolve(value); }, ms);
    if (options.signal?.aborted) abort(); else options.signal?.addEventListener('abort', abort, { once: true });
  }),
}));
const ticket = () => ({ version: 1 as const, watch: randomUUID(), generation: randomUUID(), token: 'a'.repeat(64) });
const intent = { version: 1, target: { projectId: 'project', agentId: 'agent', root: '/host/worktree' }, glob: '**/*' };
let port: WatchClientPort, client: RemoteFileWatchClient, live: boolean, retire: () => void, send: ReturnType<typeof vi.fn>, request: ReturnType<typeof vi.fn<WatchClientPort['request']>>;
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
beforeEach(() => {
  live = true; send = vi.fn(); retire = () => {};
  request = vi.fn(async (_host, method) => method === 'POST' ? ticket() : new Promise(() => {}));
  const listeners = new Set<() => void>(); retire = () => { for (const callback of [...listeners]) callback(); };
  port = { request, capture: () => ({ token: 'main-private-stream', via: 'reverse', current: () => live, onRetired: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; } }) };
  client = new RemoteFileWatchClient(port);
});
afterEach(() => { live = false; client.retireWindow(1); client.retireWindow(2); vi.useRealTimers(); });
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
it.each(['404', 'plain-text', 'malformed', 'escape'])('fails closed on %s with static error and no repeated admission', async kind => {
  const admitted = ticket(); request.mockImplementation(async (_h, method) => {
    if (method === 'POST') { if (kind === '404') throw new RemoteWatchClientError('watch_not_supported'); if (kind === 'plain-text') throw new Error('watch_not_supported'); return kind === 'malformed' ? {} : admitted; }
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

it('keeps all sixteen reverse leases renewed while four FIFO polls rotate', async () => {
  vi.useFakeTimers(); const close = vi.fn(), seen = new Set<string>(), timeline: string[] = [];
  const service = new RemoteFileWatches(() => () => {});
  request.mockImplementation(async (_host, method, path, body, headers, signal) => {
    if (method === 'POST') { const input = body as RemoteFileWatchIntent & { window: string }; return service.start('pair', input.window, input, { current: () => { if (!live) throw new Error('retired'); }, open: async () => ({ close }) }); }
    const credential = JSON.parse(headers[REMOTE_FILE_WATCH_HEADER]);
    timeline.push(method + ':' + Math.round(performance.now()));
    if (method === 'DELETE') { service.stop('pair', credential.window, credential); return { version: 1 }; }
    seen.add(credential.watch); return service.poll('pair', credential.window, credential, Number(path.split('after=')[1]), signal, LIMIT.reversePollMs);
  });
  try {
    for (let i = 0; i < 16; i++) await client.start(i < 8 ? 1 : 2, 'host', String(i), intent, send, () => true);
    expect(seen.size).toBe(4);
    await vi.advanceTimersByTimeAsync(40_000); expect(seen.size).toBe(16); expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000); expect(close, timeline.join(',')).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  } finally { live = false; client.retireWindow(1); client.retireWindow(2); service.dispose(); }
});
it('cancels a queued reverse poll without sending it and admits the next live waiter', async () => {
  const waiting: Array<() => void> = [], tickets = new Map<string, ReturnType<typeof ticket>>();
  request.mockImplementation(async (_host, method, path, _body, _headers, signal) => {
    if (method === 'POST') { const admitted = ticket(); tickets.set(admitted.watch, admitted); return admitted; }
    if (method === 'DELETE') return {};
    const admitted = tickets.get(path.split('/')[4])!;
    return new Promise((resolve, reject) => { waiting.push(() => resolve({ ...admitted, state: 'active', sequence: 0, events: [] })); signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }); });
  });
  for (let i = 0; i < 8; i++) await client.start(1, 'host', String(i), intent, send, () => true);
  const ids = [...tickets.keys()]; client.stop(1, '4'); waiting.shift()!();
  await vi.waitFor(() => expect(request.mock.calls.filter(call => call[1] === 'GET')).toHaveLength(5));
  const polls = request.mock.calls.filter(call => call[1] === 'GET').map(call => call[2]);
  expect(polls.some(path => path.includes(ids[4]))).toBe(false); expect(polls[4]).toContain(ids[5]);
});
it('preserves direct concurrency without the reverse semaphore', async () => {
  port.capture = () => ({ token: 'direct-scope', via: 'direct', current: () => live, onRetired: () => () => {} });
  for (let i = 0; i < 16; i++) await client.start(i < 8 ? 1 : 2, 'host', String(i), intent, send, () => true);
  expect(request.mock.calls.filter(call => call[1] === 'GET')).toHaveLength(16);
});

it.each([
  ['POST', 404, { error: 'not_found' }, 'watch_not_supported'],
  ['GET', 404, { error: 'watch_gone' }, 'watch_gone'],
  ['DELETE', 404, { error: 'watch_gone' }, 'watch_gone'],
  ['GET', 404, { error: 'watch_unavailable' }, 'watch_gone'],
  ['POST', 404, { error: 'watch_unavailable' }, 'watch_unavailable'],
  ['POST', 503, { error: '/private/native details' }, 'watch_unavailable'],
] as const)('distinguishes typed %s/%s outcomes without exposing remote body text', (method, status, body, code) => {
  expect(() => readWatchResponse(method, status, Buffer.from(JSON.stringify(body)))).toThrow(code);
  try { readWatchResponse(method, status, Buffer.from(JSON.stringify(body))); } catch (error) { expect(error).toBeInstanceOf(RemoteWatchClientError); expect((error as RemoteWatchClientError).code).toBe(code); expect(String(error)).not.toContain('/private'); }
});
it('refuses malformed response bytes rather than manufacturing unsupported status', () => {
  expect(() => readWatchResponse('POST', 404, Buffer.from('not json'))).toThrow('watch_invalid_response');
  expect(() => readWatchResponse('GET', 200, Buffer.from([255]))).toThrow('watch_invalid_response');
});
it.each(['direct', 'reverse'] as const)('reads a returned %s admission after window cancellation, then disposes only the original lease with no poll/event', async via => {
  const begin = deferred<unknown>(), admitted = ticket();
  port.capture = () => ({ token: 'original-private-scope', via, current: () => live, onRetired: () => () => {} });
  request.mockImplementation(async (_h, method, _path, _body, _headers, signal) => {
    if (method === 'POST') { signal.addEventListener('abort', () => { throw new Error('window must not abort original admission reply'); }); return begin.promise; }
    return {};
  });
  const work = client.start(1, 'host', 'old', intent, send, () => true), signal = request.mock.calls[0][5];
  client.retireWindow(1); expect(signal.aborted).toBe(false); begin.resolve(admitted); await work;
  expect(request.mock.calls.map(call => call[1])).toEqual(['POST', 'DELETE']);
  const removed = request.mock.calls[1]; expect(removed[0]).toBe('host'); expect(removed[2]).toBe(`/api/v1/file-watches/${admitted.watch}`); expect(removed[6]).toBe(via);
  expect(JSON.parse(removed[4][REMOTE_FILE_WATCH_HEADER])).toMatchObject(admitted); expect(send).not.toHaveBeenCalled();
});
it('scope retirement still aborts a pending start and releases its admission budget with no new-scope cleanup', async () => {
  request.mockImplementation(async (_h, method, _p, _b, _headers, signal) => method === 'POST' ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('retired')), { once: true })) : {});
  const work = client.start(1, 'host', 'old', intent, send, () => true), refused = expect(work).rejects.toThrow('watch_unavailable');
  live = false; retire(); expect(request.mock.calls[0][5].aborted).toBe(true); await refused;
  expect(request.mock.calls.map(call => call[1])).toEqual(['POST']);
});
it('charges disposed pending starts under eight/window and sixty-four/global, then releases every slot on returned tickets', async () => {
  const pending: Array<ReturnType<typeof deferred<unknown>>> = [];
  request.mockImplementation(async (_h, method) => {
    if (method === 'POST') { if (pending.length >= 64) return ticket(); const next = deferred<unknown>(); pending.push(next); return next.promise; }
    return method === 'GET' ? new Promise(() => {}) : {};
  });
  const starts: Array<Promise<void>> = [];
  try {
    for (let window = 1; window <= 8; window++) {
      for (let n = 0; n < 8; n++) starts.push(client.start(window, 'host', String(n), intent, send, () => true));
      client.retireWindow(window);
      await expect(client.start(window, 'host', 'ninth', intent, send, () => true)).rejects.toThrow('watch_busy');
    }
    await expect(client.start(9, 'host', 'overflow', intent, send, () => true)).rejects.toThrow('watch_busy'); expect(pending).toHaveLength(64);
    pending.forEach(value => value.resolve(ticket())); await Promise.all(starts);
    expect(request.mock.calls.filter(call => call[1] === 'GET')).toHaveLength(0); expect(request.mock.calls.filter(call => call[1] === 'DELETE')).toHaveLength(64); expect(send).not.toHaveBeenCalled();
    await client.start(9, 'host', 'fresh', intent, send, () => true); expect(request.mock.calls.filter(call => call[1] === 'GET')).toHaveLength(1);
  } finally { client.retireWindow(9); }
});
it.each(['reject', 'invalid', 'success'] as const)('releases pending admission charges after %s so the same window can start again', async outcome => {
  request.mockImplementation(async (_h, method) => method === 'POST' ? outcome === 'reject' ? Promise.reject(new Error('offline')) : outcome === 'invalid' ? {} : ticket() : new Promise(() => {}));
  for (let i = 0; i < 12; i++) {
    const started = client.start(1, 'host', String(i), intent, send, () => true);
    if (outcome === 'success') { await started; client.stop(1, String(i)); } else await expect(started).rejects.toThrow();
  }
  expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(12);
});
it('reports a gone poll as gone rather than unsupported and never re-admits it', async () => {
  request.mockImplementation(async (_h, method) => { if (method === 'POST') return ticket(); if (method === 'GET') throw new RemoteWatchClientError('watch_gone'); return {}; });
  await client.start(1, 'host', 'gone', intent, send, () => true); await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ watch: 'gone', state: 'closed', events: [], error: 'watch_gone' }));
  expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(1);
});

it('late admission cleanup keeps the original window credential and cannot retire a same-id replacement', async () => {
  const pending = deferred<unknown>(), old = ticket(), next = ticket(); let posts = 0;
  request.mockImplementation(async (_h, method) => method === 'POST' ? ++posts === 1 ? pending.promise : next : method === 'GET' ? new Promise(() => {}) : {});
  const original = client.start(1, 'host', 'same-id', intent, send, () => true), oldWindow = (request.mock.calls[0][3] as { window: string }).window;
  client.retireWindow(1); await client.start(1, 'host', 'same-id', intent, send, () => true);
  const newWindow = (request.mock.calls.findLast(call => call[1] === 'POST')![3] as { window: string }).window; expect(newWindow).not.toBe(oldWindow);
  pending.resolve(old); await original;
  const removed = request.mock.calls.filter(call => call[1] === 'DELETE'); expect(removed).toHaveLength(1);
  expect(JSON.parse(removed[0][4][REMOTE_FILE_WATCH_HEADER])).toMatchObject({ watch: old.watch, window: oldWindow });
  const livePoll = request.mock.calls.find(call => call[1] === 'GET')!; expect(livePoll[2]).toContain(next.watch); expect(livePoll[5].aborted).toBe(false); expect(send).not.toHaveBeenCalled();
});
