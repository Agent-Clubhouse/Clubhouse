/** Actual typed parser/receipt ledger and adapter. Host coordinator/native effects are required inert ports here. */
import { beforeEach, expect, it, vi } from 'vitest';
import { DeletePatchReceiptDispatcher } from './delete-patch-receipt';
import { MobileCommandService, parseMobileCommand } from './mobile-control';
import { DeletePatchReviewError } from './delete-patch-reviews';
import type { DeletePatchReceiptCommand, DeletePatchOutcome } from '../../shared/delete-patch-command';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../shared/__test-utils__/delete-patch-fixture';
const wire = (): DeletePatchReceiptCommand => ({ version: 1, type: 'agent.deleteWithPatch', commandId: 'intent-1', epoch: 'host-epoch', ...deletePatchPreviewFixture().selection, reviewId: 'review-intent-1', reviewedDigest: 'a'.repeat(64) });
function setup() {
  let live = true, enabled = true, epoch = 'host-epoch'; const current = vi.fn(() => { if (!live) throw new Error('/private/authority'); });
  const host = { submit: vi.fn(async () => deletePatchOutcomeFixture()), status: vi.fn(async () => deletePatchOutcomeFixture()) };
  const dispatcher = new DeletePatchReceiptDispatcher({ host, epoch: () => epoch, enabled: () => enabled });
  const caller = { owner: { host: 'host', requester: 'human', pairing: 'original-private' }, current };
  return { dispatcher, host, caller, current, retire: () => { live = false; }, disable: () => { enabled = false; }, restart: () => { epoch = 'replacement-epoch'; } };
}
beforeEach(() => { vi.useRealTimers(); });
it('parses only the exact dedicated human intent, retaining old command payload semantics', () => {
  expect(parseMobileCommand(wire())).toEqual(wire());
  expect(parseMobileCommand({ version: 1, type: 'agent.stop', commandId: 'old', epoch: 'old', agentId: 'agent' })).toMatchObject({ type: 'agent.stop' });
});
it.each(['projectId', 'agentId', 'helpers', 'force', 'reviewId', 'reviewedDigest'] as const)('requires the explicit %s field', key => {
  const value = wire() as unknown as Record<string, unknown>; delete value[key]; expect(() => parseMobileCommand(value)).toThrow('invalid_command');
});
it.each([{ mode: 'save-patch' }, { owner: 'forged' }, { path: '/renderer/path' }, { helpers: 'unknown' }, { force: 'yes' }, { reviewedDigest: 'not-a-digest' }])('refuses altered/unknown DTO fields %j', extra => {
  expect(() => parseMobileCommand({ ...wire(), ...extra })).toThrow('invalid_command');
});
it.each(['disabled', 'viewer', 'authority', 'epoch'] as const)('refuses %s before any coordinator submission or status fallback', async kind => {
  const f = setup(); if (kind === 'disabled') f.disable(); if (kind === 'authority') f.retire(); if (kind === 'epoch') f.restart();
  await expect(f.dispatcher.submit(f.caller, wire(), kind === 'viewer' ? [] : ['delete-review-mode'], f.current)).rejects.toThrow(); expect(f.host.submit).not.toHaveBeenCalled(); expect(f.host.status).not.toHaveBeenCalled();
});
it('submits exact held fields and reconciles a lost native reply only by the original ID with no second mutation', async () => {
  const f = setup(); f.host.submit.mockRejectedValueOnce(new Error('/private/native/partial')); f.host.status.mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_unknown' });
  expect((await f.dispatcher.submit(f.caller, wire(), ['delete-review-mode'], f.current)).state).toBe('unknown'); expect(f.host.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ owner: f.caller.owner }), 'intent-1', {
    ...deletePatchPreviewFixture().selection, reviewId: 'review-intent-1', reviewedDigest: 'a'.repeat(64) }); expect(f.host.status).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ owner: f.caller.owner }), 'intent-1');
});
it('returns an observed partial disposition rather than converting a rejected native reply into refusal', async () => {
  const f = setup(), partial = { ...deletePatchOutcomeFixture(), state: 'partial' as const }; f.host.submit.mockRejectedValueOnce(new Error('lost after effect')); f.host.status.mockResolvedValueOnce(partial);
  expect(await f.dispatcher.submit(f.caller, wire(), ['delete-review-mode'], f.current)).toEqual(partial); expect(f.host.submit).toHaveBeenCalledOnce();
});
it('identifies a verified pre-admission review mismatch as refused while preserving unknown for failed reconciliation', async () => {
  const f = setup(); f.host.submit.mockRejectedValueOnce(new DeletePatchReviewError('delete_patch_review_mismatch')); f.host.status.mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_not_submitted' });
  expect(await f.dispatcher.submit(f.caller, wire(), ['delete-review-mode'], f.current)).toEqual({ state: 'refused', artifacts: [], reason: 'delete_patch_review_mismatch' });
  f.host.submit.mockRejectedValueOnce(new Error('uncertain')); f.host.status.mockRejectedValueOnce(new Error('unavailable'));
  expect(await f.dispatcher.submit(f.caller, { ...wire(), commandId: 'new' }, ['delete-review-mode'], f.current)).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_unknown' });
});
it('withholds private outcomes after retirement and does not issue a status lookup under a replacement authority', async () => {
  const f = setup(); f.host.submit.mockImplementationOnce(async () => { f.retire(); return deletePatchOutcomeFixture(); });
  await expect(f.dispatcher.submit(f.caller, wire(), ['delete-review-mode'], () => {})).rejects.toThrow('authorization_revoked'); expect(f.host.submit).toHaveBeenCalledOnce(); expect(f.host.status).not.toHaveBeenCalled();
});
it('rejects async final authority without accepting its eventual answer', async () => {
  const f = setup(); await expect(f.dispatcher.submit({ ...f.caller, current: (async () => {}) as () => void }, wire(), ['delete-review-mode'], f.current)).rejects.toThrow('authorization_revoked'); expect(f.host.submit).not.toHaveBeenCalled();
});
it('keeps dedicated absent/pending/settled generic lookups in the identical bounded map-only timing class', async () => {
  const now = vi.fn(() => 100), ledger = new MobileCommandService(now), value = { ...wire(), epoch: ledger.epoch };
  let complete!: (result: DeletePatchOutcome) => void; const run = vi.fn(() => new Promise<DeletePatchOutcome>(done => { complete = done; }));
  const map = (ledger as unknown as { entries: Map<string, unknown> }).entries, get = vi.spyOn(map, 'get');
  const lookup = () => { now.mockClear(); get.mockClear(); const result = ledger.lookup('human', ledger.epoch, value.commandId, 'pin', 'original-private'); expect(get).toHaveBeenCalledOnce(); expect(now).not.toHaveBeenCalled(); return result; };
  const absent = lookup(), pending = ledger.execute('human', value, run, 'mobile', 'pin', 'original-private'); await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(lookup()).toEqual(absent); complete(deletePatchOutcomeFixture()); await pending; expect(lookup()).toEqual(absent); expect(absent).toMatchObject({ statusCode: 404, body: { status: 'rejected', error: { code: 'receipt_unknown' } } });
});
it('reserves the original effective pairing before run; duplicate joins once and re-pair cannot read/replay the old receipt', async () => {
  const ledger = new MobileCommandService(), value = { ...wire(), epoch: ledger.epoch }, run = vi.fn(async () => deletePatchOutcomeFixture());
  expect((await ledger.execute('human', value, run, 'mobile', 'pin')).statusCode).toBe(403); expect(run).not.toHaveBeenCalled();
  const [one, two] = await Promise.all([ledger.execute('human', value, run, 'mobile', 'pin', 'original'), ledger.execute('human', value, run, 'mobile', 'pin', 'original')]); expect(two).toEqual(one); expect(run).toHaveBeenCalledOnce();
  expect((await ledger.execute('human', value, run, 'mobile', 'pin', 'replacement')).body).toMatchObject({ error: { code: 'command_scope_changed' } }); expect(run).toHaveBeenCalledOnce();
  expect(ledger.lookup('human', ledger.epoch, value.commandId, 'pin', 'replacement').body).toMatchObject({ error: { code: 'receipt_unknown' } });
});

it.each(['pending', 'settled'] as const)('generic valid POST with the same %s dedicated ID has its own namespace', async phase => {
  const ledger = new MobileCommandService(), value = { ...wire(), epoch: ledger.epoch };
  let release!: () => void;
  const dedicatedRun = vi.fn(() => new Promise<unknown>(done => { release = () => done(deletePatchOutcomeFixture()); }));
  const dedicated = ledger.execute('human', value, dedicatedRun, 'mobile', 'pin', 'original');
  await vi.waitFor(() => expect(dedicatedRun).toHaveBeenCalledOnce());
  if (phase === 'settled') { release(); await dedicated; }
  const ordinaryRun = vi.fn(async () => 'ordinary');
  const generic = { version: 1, epoch: ledger.epoch, commandId: value.commandId, type: 'agent.stop', agentId: 'agent' };
  const result = await ledger.execute('human', generic, ordinaryRun, 'mobile', 'pin');
  expect(result).toMatchObject({ statusCode: 200, body: { status: 'completed', result: 'ordinary' } });
  expect(ordinaryRun).toHaveBeenCalledOnce(); expect(dedicatedRun).toHaveBeenCalledOnce();
  if (phase === 'pending') { release(); await dedicated; }
  expect((await ledger.execute('human', value, dedicatedRun, 'mobile', 'pin', 'original')).body.status).toBe('completed');
  expect(dedicatedRun).toHaveBeenCalledOnce();
});
