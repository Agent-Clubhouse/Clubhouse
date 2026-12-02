import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { TerminalDropClient } from './terminal-file-drop-client';
import { SEEN_TTL_MS } from './annex-control';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT } from '../../shared/terminal-file-drop';
const manifest = { version: 1 as const, files: [{ name: 'file.txt', bytes: 1, digest: 'a'.repeat(64) }] };
function fixture() {
  let now = 0, current = true;
  const admission = { version: 1 as const, operation: randomUUID(), admission: 'b'.repeat(64) };
  const request = vi.fn(async (_host: string, method: string, path: string, _body?: unknown, _signal?: AbortSignal): Promise<unknown> => {
    if (path.endsWith('/file-drops')) return admission;
    if (path.endsWith('/chunks')) return { version: 1 };
    return { version: 1, operation: admission.operation, state: 'inserted', files: 1 };
  });
  const client = new TerminalDropClient({ capture: () => ({ token: 'PRIVATE-HOST-TOKEN', current: () => current }), request }, SEEN_TTL_MS, () => now);
  return { client, request, admission, retire: () => { current = false; }, advance: (ms: number) => { now += ms; } };
}
it('returns a distinct local handle and consumes it before the first network await', async () => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  expect(JSON.stringify(intent)).not.toContain('PRIVATE-HOST-TOKEN');
  const first = f.client.begin(1, 'host', 'terminal', intent, manifest);
  await expect(f.client.begin(1, 'host', 'terminal', intent, manifest)).rejects.toThrow('intent_retired');
  await first; expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.request.mock.calls[0][3]).toEqual({ ...manifest, connection: 'PRIVATE-HOST-TOKEN' });
});
it.each(['stream or pairing', 'window', 'expiry'] as const)('refuses an original intent retired by %s during hashing without a begin request', async reason => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  if (reason === 'stream or pairing') f.retire();
  if (reason === 'window') f.client.retireWindow(1);
  if (reason === 'expiry') f.advance(SEEN_TTL_MS);
  await expect(f.client.begin(1, 'host', 'terminal', intent, manifest)).rejects.toThrow(/retired/);
  expect(f.request).not.toHaveBeenCalled();
});
it('binds the intent to the original physical window, host and terminal', async () => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  for (const [window, host, terminal] of [[2, 'host', 'terminal'], [1, 'other', 'terminal'], [1, 'host', 'other']] as const)
    await expect(f.client.begin(window, host, terminal, intent, manifest)).rejects.toThrow('intent_retired');
  expect(f.request).not.toHaveBeenCalled(); await f.client.begin(1, 'host', 'terminal', intent, manifest);
});
it('refuses capture 129 without evicting a live original intent; frees entries exactly at expiry', async () => {
  const f = fixture(), first = f.client.capture(1, 'host', 'terminal');
  for (let i = 1; i < LIMIT.records; i++) f.client.capture(1, 'host', 'terminal');
  expect(() => f.client.capture(1, 'host', 'terminal')).toThrow('busy');
  await f.client.begin(1, 'host', 'terminal', first, manifest);
  expect(() => f.client.capture(1, 'host', 'terminal')).toThrow('busy');
  f.advance(SEEN_TTL_MS); expect(f.client.capture(1, 'host', 'terminal').version).toBe(1);
});
it('aborts an outstanding begin on window retirement and refuses its late result', async () => {
  const f = fixture(); let resolve!: (value: unknown) => void;
  f.request.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  const intent = f.client.capture(1, 'host', 'terminal'), pending = f.client.begin(1, 'host', 'terminal', intent, manifest);
  const assertion = expect(pending).rejects.toThrow('transport_retired');
  const signal = f.request.mock.calls[0][4]; f.client.retireWindow(1); expect(signal?.aborted).toBe(true);
  resolve(f.admission); await assertion;
});
it('never replays a lost commit and recovers only with a bounded status GET', async () => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  const admission = await f.client.begin(1, 'host', 'terminal', intent, manifest);
  f.request.mockRejectedValueOnce(new Error('lost reply'));
  await expect(f.client.commit(1, 'host', admission)).rejects.toThrow('lost reply');
  await expect(f.client.commit(1, 'host', admission)).rejects.toThrow('already_submitted');
  f.retire(); expect((await f.client.status(1, 'host', admission.operation)).state).toBe('inserted');
  expect(f.request.mock.calls.map(call => call[1])).toEqual(['POST', 'POST', 'GET']);
});
it('does not forward arbitrary host receipt fields or private error text', async () => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  const admission = await f.client.begin(1, 'host', 'terminal', intent, manifest);
  f.request.mockResolvedValueOnce({ version: 1, operation: admission.operation, state: 'unknown', files: 1, path: '/private/host', error: '/private/error' });
  expect(await f.client.commit(1, 'host', admission)).toEqual({ version: 1, operation: admission.operation, state: 'unknown', files: 1 });
});

it('retains only status recovery through a full receipt lifetime after a late upload commit', async () => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  const admission = await f.client.begin(1, 'host', 'terminal', intent, manifest);
  f.advance(SEEN_TTL_MS - 1); f.request.mockRejectedValueOnce(new Error('lost reply'));
  await expect(f.client.commit(1, 'host', admission)).rejects.toThrow('lost reply');
  f.advance(2); expect((await f.client.status(1, 'host', admission.operation)).state).toBe('inserted');
  await expect(f.client.commit(1, 'host', admission)).rejects.toThrow('already_submitted');
  f.advance(SEEN_TTL_MS - 2);
  await expect(f.client.status(1, 'host', admission.operation)).rejects.toThrow('outcome_unavailable');
  expect(f.request.mock.calls.map(call => call[1])).toEqual(['POST', 'POST', 'GET']);
});

it.each(['main prune', 'window retirement'] as const)('B1 forgets only status access after %s, with no new POST or status request', async reason => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  const admission = await f.client.begin(1, 'host', 'terminal', intent, manifest);
  f.request.mockRejectedValueOnce(new Error('lost commit reply')); await expect(f.client.commit(1, 'host', admission)).rejects.toThrow('lost');
  if (reason === 'main prune') f.advance(SEEN_TTL_MS); else f.client.retireWindow(1);
  await expect(f.client.status(1, 'host', admission.operation)).rejects.toThrow('outcome_unavailable');
  expect(f.request.mock.calls.map(call => call[1])).toEqual(['POST', 'POST']);
});

it('returns only the operation and keeps the admission bound to its original window and host', async () => {
  const f = fixture(), intent = f.client.capture(1, 'host', 'terminal');
  const operation = await f.client.begin(1, 'host', 'terminal', intent, manifest);
  expect(operation).toEqual({ operation: f.admission.operation });
  await expect(f.client.chunk(2, 'host', operation, 0, 0, 'eA==')).rejects.toThrow('intent_retired');
  await expect(f.client.commit(1, 'other-host', operation)).rejects.toThrow('intent_retired');
  await f.client.chunk(1, 'host', operation, 0, 0, 'eA==');
  expect(f.request.mock.calls[1][3]).toEqual({ version: 1, admission: f.admission.admission, index: 0, offset: 0, data: 'eA==' });
  await f.client.commit(1, 'host', operation);
  expect(f.request.mock.calls[2][3]).toEqual({ version: 1, admission: f.admission.admission });
});
