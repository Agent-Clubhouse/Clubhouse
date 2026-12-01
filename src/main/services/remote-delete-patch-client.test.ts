/** Mocked pinned transport only. No host service, receipt persistence or native effect is claimed. */
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { RemoteDeletePatchClient } from './remote-delete-patch-client';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../shared/__test-utils__/delete-patch-fixture';
import { DELETE_PATCH_CAPABILITY, DELETE_PATCH_REVIEW_PATH, DELETE_PATCH_OUTCOME_PATH } from '../../shared/delete-patch-wire';
import { deletePatchReviewCanonical } from '../../shared/delete-patch-command';
const preview = () => deletePatchPreviewFixture();
const reply = (value: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(value)) });
const capabilities = () => ({ epoch: 'host-epoch', controlAvailable: true, commands: ['agent.deleteWithPatch'], deleteSavePatch: DELETE_PATCH_CAPABILITY });
function setup() {
  let live = true;
  const request = vi.fn(async (_method: string, path: string, _body?: unknown, _headers?: Record<string, string>) => {
    if (path === '/api/v1/mobile/capabilities') return reply(capabilities());
    if (path === DELETE_PATCH_REVIEW_PATH) return reply(preview());
    if (path.startsWith(DELETE_PATCH_OUTCOME_PATH)) return reply(deletePatchOutcomeFixture());
    return reply({ version: 1, epoch: 'host-epoch', commandId: 'intent-1', status: 'completed', result: deletePatchOutcomeFixture() });
  });
  const client = new RemoteDeletePatchClient({ current: () => live, request });
  return { client, request, retire: () => { live = false; } };
}
it('requires executor support before offer and submission, sends exactly the reviewed command once and uses GET-only status', async () => {
  const { client, request } = setup(); const visible = await client.prepare(preview().selection, 'intent-1');
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([['GET', '/api/v1/mobile/capabilities'], ['POST', DELETE_PATCH_REVIEW_PATH]]);
  expect((await client.submit(visible)).state).toBe('completed');
  expect(request.mock.calls[3]).toEqual(['POST', '/api/v1/mobile/commands?receiptVersion=1', { version: 1, type: 'agent.deleteWithPatch', epoch: 'host-epoch', commandId: 'intent-1', ...visible.selection,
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
it.each(['epoch', 'expiry', 'retirement'] as const)('rechecks %s before the one mutation dispatch', async reason => {
  const { client, request, retire } = setup(), original = preview();
  if (reason === 'expiry') original.expiresAt = Date.now() - 1;
  request.mockImplementationOnce(async () => { if (reason === 'retirement') retire(); return reply({ ...capabilities(), ...(reason === 'epoch' && { epoch: 'new-epoch' }) }); });
  await expect(client.submit(original)).rejects.toThrow(); expect(request).toHaveBeenCalledOnce(); expect(request.mock.calls[0][0]).toBe('GET');
});
it.each(['disconnect', '403', '500', 'pending', 'generic-complete'] as const)('keeps post-dispatch %s unknown and never automatically resubmits or polls', async reason => {
  const { client, request } = setup(), original = preview();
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
it('shows a matching healthy pending receipt without confirmation, polling or another submission', async () => {
  const { client, request } = setup(), original = preview();
  request.mockResolvedValueOnce(reply(capabilities())).mockResolvedValueOnce(reply({ version: 1, epoch: original.epoch, commandId: original.commandId, status: 'pending' }, 202));
  expect(await client.submit(original)).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_pending' }); expect(request).toHaveBeenCalledTimes(2);
});
