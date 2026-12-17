import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES as CHUNK } from '../../shared/delete-patch-recovery';
/** Mocked pinned transport only. No host service, receipt persistence or native effect is claimed. */
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DeletePatchUpdateSelectedHostError, RemoteDeletePatchClient } from './remote-delete-patch-client';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../shared/__test-utils__/delete-patch-fixture';
import { DELETE_PATCH_CAPABILITY, DELETE_PATCH_REVIEW_PATH, DELETE_PATCH_OUTCOME_PATH } from '../../shared/delete-patch-wire';
import { deletePatchReviewCanonical } from '../../shared/delete-patch-command';
const preview = () => deletePatchPreviewFixture();
const reply = (value: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(value)) });
const capabilities = () => ({ epoch: 'host-epoch', controlAvailable: true, commands: ['agent.deleteWithPatch'], deleteSavePatch: DELETE_PATCH_CAPABILITY });
function setup() {
  let live = true, monotonic = 0;
  const request = vi.fn(async (_method: string, path: string, _body?: unknown, _headers?: Record<string, string>) => {
    if (path === '/api/v1/mobile/capabilities') return reply(capabilities());
    if (path === DELETE_PATCH_REVIEW_PATH) return reply(preview());
    if (path.startsWith(DELETE_PATCH_OUTCOME_PATH)) return reply(deletePatchOutcomeFixture());
    return reply({ version: 1, epoch: 'host-epoch', commandId: 'intent-1', status: 'completed', result: deletePatchOutcomeFixture() });
  });
  const client = new RemoteDeletePatchClient({ current: () => live, request, monotonicNow: () => monotonic });
  return { client, request, retire: () => { live = false; }, advanceReview: (ms: number) => { monotonic += ms; } };
}
it('requires executor support before offer and submission, sends exactly the reviewed command once and uses GET-only status', async () => {
  const { client, request } = setup(); const visible = await client.prepare(preview().selection, 'intent-1');
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([['GET', '/api/v1/mobile/capabilities'], ['POST', DELETE_PATCH_REVIEW_PATH]]);
  expect((await client.submit(visible)).state).toBe('completed');
  expect(request.mock.calls[3]).toEqual(['POST', '/api/v1/delete-with-patch/commands?receiptVersion=1', { version: 1, type: 'agent.deleteWithPatch', epoch: 'host-epoch', commandId: 'intent-1', ...visible.selection,
    reviewId: visible.reviewId, reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(visible)).digest('hex') }, expect.objectContaining({ 'x-clubhouse-approval-features': 'delete-review-mode' })]);
  expect((await client.status(visible)).state).toBe('completed'); expect(request.mock.calls.at(-1)!.slice(0, 2)).toEqual(['GET', `${DELETE_PATCH_OUTCOME_PATH}/host-epoch/intent-1`]);
  await expect(client.submit(visible)).rejects.toThrow('status_only'); expect(request.mock.calls.filter(([method, path]) => method === 'POST' && path.includes('/commands'))).toHaveLength(1);
});
it.each(['old-host', 'viewer-only', 'missing-command', 'wrong-route'] as const)('refuses %s without any review or mutation POST and no fallback', async reason => {
  const { client, request } = setup(); const value = capabilities() as unknown as Record<string, unknown>;
  if (reason === 'old-host') delete value.deleteSavePatch;
  if (reason === 'viewer-only') value.deleteSavePatch = { feature: 'delete-review-mode' };
  if (reason === 'missing-command') value.commands = ['agent.restart'];
  if (reason === 'wrong-route') value.deleteSavePatch = { ...DELETE_PATCH_CAPABILITY, reviewPath: '/unapproved' };
  request.mockResolvedValueOnce(reply(value)); await expect(client.prepare(preview().selection, 'intent-1')).rejects.toThrow('update_selected_host');
  expect(request).toHaveBeenCalledOnce(); expect(request.mock.calls[0][0]).toBe('GET');
});
it('throws DeletePatchUpdateSelectedHostError with preserved message when selected host lacks capability', async () => {
  const { client, request } = setup(); const value = capabilities() as unknown as Record<string, unknown>;
  delete value.deleteSavePatch;
  request.mockResolvedValueOnce(reply(value));
  const error = await client.support().catch((err: unknown) => err);
  expect(error).toBeInstanceOf(DeletePatchUpdateSelectedHostError);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe('delete_patch_update_selected_host');
});
it.each(['epoch', 'expiry', 'retirement'] as const)('rechecks %s before the one mutation dispatch', async reason => {
  const { client, request, retire, advanceReview } = setup(); const original = await client.prepare(preview().selection, 'intent-1'); request.mockClear();
  request.mockImplementationOnce(async () => { if (reason === 'retirement') retire(); if (reason === 'expiry') advanceReview(300_000); return reply({ ...capabilities(), ...(reason === 'epoch' && { epoch: 'new-epoch' }) }); });
  await expect(client.submit(original)).rejects.toThrow(); expect(request).toHaveBeenCalledOnce(); expect(request.mock.calls[0][0]).toBe('GET');
});
it.each(['disconnect', '403', '500', 'pending', 'generic-complete'] as const)('keeps post-dispatch %s unknown and never automatically resubmits or polls', async reason => {
  const { client, request } = setup(), original = await client.prepare(preview().selection, 'intent-1'); request.mockClear();
  request.mockResolvedValueOnce(reply(capabilities()));
  if (reason === 'disconnect') request.mockRejectedValueOnce(new Error('/private/transport-error'));
  else request.mockResolvedValueOnce(reason === 'pending' ? reply({ status: 'pending' }, 202) : reason === 'generic-complete'
    ? reply({ version: 1, epoch: original.epoch, commandId: original.commandId, status: 'completed', result: { state: 'completed', artifacts: [] } }) : reply({}, Number(reason)));
  expect(await client.submit(original)).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_unknown' }); expect(request).toHaveBeenCalledTimes(2);
  await expect(client.submit(original)).rejects.toThrow('status_only'); expect(request).toHaveBeenCalledTimes(2);
});
it('permits status of the original expired/absent target without capability or new-command lookup', async () => {
  const { client, request } = setup(), original = preview(); original.expiresAt = Date.now() - 1;
  request.mockResolvedValueOnce(reply({ error: 'epoch_gone' }, 409)); expect((await client.status(original)).state).toBe('unknown');
  expect(request).toHaveBeenCalledOnce(); expect(request.mock.calls[0].slice(0, 2)).toEqual(['GET', `${DELETE_PATCH_OUTCOME_PATH}/host-epoch/intent-1`]);
});
it('turns a refused original receipt into an explicit unknown GET result, without preparing or replaying an intent', async () => {
  const { client, request } = setup(); request.mockResolvedValueOnce(reply({ error: 'original_pairing_retired' }, 403));
  expect(await client.status(preview())).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
  expect(request).toHaveBeenCalledExactlyOnceWith('GET', `${DELETE_PATCH_OUTCOME_PATH}/host-epoch/intent-1`, undefined, expect.any(Object));
});
it('shows a matching healthy pending receipt without confirmation, polling or another submission', async () => {
  const { client, request } = setup(), original = await client.prepare(preview().selection, 'intent-1'); request.mockClear();
  request.mockResolvedValueOnce(reply(capabilities())).mockResolvedValueOnce(reply({ version: 1, epoch: original.epoch, commandId: original.commandId, status: 'pending' }, 202));
  expect(await client.submit(original)).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_pending' }); expect(request).toHaveBeenCalledTimes(2);
});
it.each(['delete_patch_executor_unavailable', 'delete_patch_viewer_update_required'])('reports the exact pre-effect %s gate as refused without replay', async code => {
  const { client, request } = setup(), original = await client.prepare(preview().selection, 'intent-1'); request.mockClear(); request.mockResolvedValueOnce(reply(capabilities())).mockResolvedValueOnce(reply({ version: 1, epoch: original.epoch, commandId: original.commandId, status: 'rejected', error: { code } }, 409));
  expect(await client.submit(original)).toEqual({ state: 'refused', artifacts: [], reason: code }); await expect(client.submit(original)).rejects.toThrow('status_only'); expect(request).toHaveBeenCalledTimes(2);
});

function artifactRead(size = 31) {
  const data = Buffer.alloc(size, 37), reference = { id: '22222222-2222-4222-8222-222222222222', bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), expiresAt: Date.now() + 60_000 };
  let live = true, now = Date.now();
  const request = vi.fn(async (_method: string, path: string) => {
    const query = new URL(path, 'https://inert-fixture').searchParams, offset = Number(query.get('offset')), length = Number(query.get('length'));
    const bytes = data.subarray(offset, offset + length); return reply({ version: 1, state: 'available', artifact: reference, data: bytes.toString('base64'), offset, eof: offset + bytes.length === data.length });
  });
  const client = new RemoteDeletePatchClient({ current: () => live, request, now: () => now });
  return { client, data, reference, request, retire: () => { live = false; }, expire: () => { now = reference.expiresAt; } };
}
it('reads only original opaque artifact/ref ranges without capability, command or target lookup', async () => {
  const f = artifactRead(), result = await f.client.readArtifact(f.reference, 0, f.data.length);
  expect(Buffer.from(result.data, 'base64')).toEqual(f.data); expect(result.artifact).toEqual(f.reference);
  expect(f.request).toHaveBeenCalledOnce(); expect(f.request.mock.calls[0].slice(0, 2)).toEqual(['GET', `/api/v1/delete-patch-artifacts/${f.reference.id}?offset=0&length=${f.data.length}`]);
});
it.each(['pairing', 'expiry'] as const)('withholds a late artifact chunk after original %s retirement', async kind => {
  const f = artifactRead(), request = f.request.getMockImplementation()!;
  f.request.mockImplementationOnce(async (...args) => { const body = await request(...args); if (kind === 'pairing') f.retire(); else f.expire(); return body; });
  await expect(f.client.readArtifact(f.reference, 0, f.data.length)).rejects.toThrow(); expect(f.request).toHaveBeenCalledOnce();
});
it.each(['reference', 'encoding', 'eof', 'offset'] as const)('refuses changed %s in a read chunk without another request', async kind => {
  const f = artifactRead(); const body = { version: 1, state: 'available', artifact: { ...f.reference }, data: f.data.toString('base64'), offset: 0, eof: true };
  if (kind === 'reference') body.artifact.id = '33333333-3333-4333-8333-333333333333';
  if (kind === 'encoding') body.data = '@'.repeat(body.data.length); if (kind === 'eof') body.eof = false; if (kind === 'offset') body.offset = 1;
  f.request.mockResolvedValueOnce(reply(body)); await expect(f.client.readArtifact(f.reference, 0, f.data.length)).rejects.toThrow(); expect(f.request).toHaveBeenCalledOnce();
});
it.each([-1, 0, 0.5, CHUNK + 1])('refuses invalid Save chunk length %s before any host request', async length => {
  const f = artifactRead(); await expect(f.client.readArtifact(f.reference, 0, length)).rejects.toThrow('invalid_delete_patch_read_range'); expect(f.request).not.toHaveBeenCalled();
});

it('accepts a full 4 MiB chunk and exact tail with a bounded encoded allowance', async () => {
  const f = artifactRead(CHUNK + 17);
  const first = await f.client.readArtifact(f.reference, 0, CHUNK), tail = await f.client.readArtifact(f.reference, CHUNK, 17);
  expect(first).toMatchObject({ artifact: f.reference, offset: 0, eof: false });
  expect(tail).toMatchObject({ artifact: f.reference, offset: CHUNK, eof: true });
  expect(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(tail.data, 'base64')])).toEqual(f.data);
  expect((f.request.mock.calls[0] as unknown[])[4]).toBe(4 * Math.ceil(CHUNK / 3) + 4096);
});
it('refuses an encoded artifact over its allowance and ordinary JSON over 512 KiB', async () => {
  const f = artifactRead(CHUNK);
  f.request.mockResolvedValueOnce({ status: 200, body: Buffer.alloc(4 * Math.ceil(CHUNK / 3) + 4097) });
  await expect(f.client.readArtifact(f.reference, 0, CHUNK)).rejects.toThrow('response_unconfirmed');
  f.request.mockResolvedValueOnce({ status: 200, body: Buffer.alloc(512 * 1024 + 1) });
  await expect(f.client.support()).rejects.toThrow('response_unconfirmed');
});
