/** Real request parser/publication predicates; all host preparation/status effects are inert. */
import { expect, it, vi } from 'vitest';
import { dispatchDeletePatchReadRoute } from './delete-patch-read-routes';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../shared/__test-utils__/delete-patch-fixture';
const preview = () => deletePatchPreviewFixture();
function setup() {
  let live = true;
  const current = () => { if (!live) throw new Error('retired'); };
  const host = { prepare: vi.fn(async () => preview()), status: vi.fn(async () => deletePatchOutcomeFixture()) };
  const caller = { owner: { host: 'host', requester: 'human', pairing: 'private-original' }, current };
  const request = { kind: 'review' as const, epoch: 'host-epoch', viewerFeatures: ['delete-review-mode'], readBody: vi.fn(async () => Buffer.from(JSON.stringify({ epoch: 'host-epoch', commandId: 'intent-1', selection: preview().selection }))) };
  return { host, caller, request, retire: () => { live = false; } };
}
it('prepares only a host-built exact selection and status uses only the original ID without body/capability lookup', async () => {
  const f = setup(), result = await dispatchDeletePatchReadRoute(f.host, f.caller, f.request); expect(result.body).toMatchObject({ reviewId: 'review-intent-1' }); result.assertCurrent();
  expect(f.request.readBody).toHaveBeenCalledExactlyOnceWith(4096); expect(f.host.prepare).toHaveBeenCalledExactlyOnceWith(f.caller, preview().selection, 'intent-1');
  const status = await dispatchDeletePatchReadRoute(f.host, f.caller, { ...f.request, kind: 'status', commandId: 'intent-1', viewerFeatures: [] }); expect(status.body).toMatchObject({ state: 'completed' });
  expect(f.host.status).toHaveBeenCalledExactlyOnceWith(f.caller, 'intent-1'); expect(f.request.readBody).toHaveBeenCalledOnce(); expect(f.host.prepare).toHaveBeenCalledOnce();
});
it('refuses viewer-only absence before body or preparation and never invokes a mutation', async () => {
  const f = setup(); await expect(dispatchDeletePatchReadRoute(f.host, f.caller, { ...f.request, viewerFeatures: [] })).rejects.toThrow('viewer_update_required'); expect(f.request.readBody).not.toHaveBeenCalled(); expect(f.host.prepare).not.toHaveBeenCalled();
});
it.each([null, 1, [], 'primitive', {}, { epoch: 'host-epoch', commandId: 'intent-1', selection: preview().selection, destination: '/person/path' }, { epoch: 'different', commandId: 'intent-1', selection: preview().selection }])('rejects malformed %j before host work', async body => {
  const f = setup(); f.request.readBody.mockResolvedValueOnce(Buffer.from(JSON.stringify(body))); await expect(dispatchDeletePatchReadRoute(f.host, f.caller, f.request)).rejects.toThrow('invalid_delete_patch_request'); expect(f.host.prepare).not.toHaveBeenCalled();
});
it.each(['body', 'host', 'publication'] as const)('rechecks original authority at the %s boundary', async kind => {
  const f = setup();
  if (kind === 'body') f.request.readBody.mockImplementationOnce(async () => { f.retire(); return Buffer.from(JSON.stringify({ epoch: 'host-epoch', commandId: 'intent-1', selection: preview().selection })); });
  if (kind === 'host') f.host.prepare.mockImplementationOnce(async () => { f.retire(); return preview(); });
  if (kind === 'publication') { const result = await dispatchDeletePatchReadRoute(f.host, f.caller, f.request); f.retire(); expect(result.assertCurrent).toThrow('retired'); }
  else await expect(dispatchDeletePatchReadRoute(f.host, f.caller, f.request)).rejects.toThrow('retired');
  if (kind === 'body') expect(f.host.prepare).not.toHaveBeenCalled();
});
it('keeps the issued review deadline fixed through final publication', async () => {
  const f = setup(), result = await dispatchDeletePatchReadRoute(f.host, f.caller, f.request), expiresAt = (result.body as ReturnType<typeof preview>).expiresAt;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
  try { expect(result.assertCurrent).toThrow('review_expired'); } finally { clock.mockRestore(); }
});
