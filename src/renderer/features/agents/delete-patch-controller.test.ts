/** Controller lifetime/intent model only. All command and status ports are inert. */
import { beforeEach, expect, it, vi } from 'vitest';
import { DeletePatchControllerSession, type DeletePatchControllerPort } from './delete-patch-controller';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../../shared/__test-utils__/delete-patch-fixture';
import type { DeletePatchOutcome, DeletePatchPreview } from '../../../shared/delete-patch-command';
let now: number, ids: number, port: DeletePatchControllerPort, session: DeletePatchControllerSession;
const target = { projectId: 'host-project', agentId: 'original' }, options = { helpers: 'dispose' as const, force: true };
const pending = <T,>() => { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; };
beforeEach(() => {
  now = 1_000; ids = 0;
  port = { prepare: vi.fn(async (_selection, id) => deletePatchPreviewFixture(id, now + 300_000)), submit: vi.fn(async preview => deletePatchOutcomeFixture(preview)), status: vi.fn(async preview => deletePatchOutcomeFixture(preview)) };
  session = new DeletePatchControllerSession(target, () => now, () => `intent-${++ids}`);
});
const selected = () => session.getSnapshot().records.find(record => record.preview.commandId === session.getSnapshot().selected)!;
it('mount/prepare performs no submission, keeps immutable host expiry and consumes the separate click once', async () => {
  const view = session.attach(port, () => true); expect(port.prepare).not.toHaveBeenCalled(); expect(port.submit).not.toHaveBeenCalled();
  await view.review(options); expect(port.submit).not.toHaveBeenCalled(); expect(selected().preview.expiresAt).toBe(301_000);
  expect(() => { selected().preview.selection.force = false; }).toThrow();
  await view.submit(); expect(selected().outcome?.state).toBe('completed'); expect(port.submit).toHaveBeenCalledOnce();
  await expect(view.submit()).rejects.toThrow('status_only'); expect(port.submit).toHaveBeenCalledOnce();
});
it('expires at the fixed host deadline without extending on reads or allowing a submission', async () => {
  const view = session.attach(port, () => true); await view.review(options); now = 301_000;
  expect(selected().preview.expiresAt).toBe(301_000); await expect(view.submit()).rejects.toThrow('review_expired'); expect(port.submit).not.toHaveBeenCalled();
  await view.review(options); expect(selected().preview.commandId).toBe('intent-2'); expect(selected().preview.expiresAt).toBe(601_000); expect(port.submit).not.toHaveBeenCalled();
});
it('requires successful explicit GET reconciliation before a separate fresh review after unknown, without replaying the old ID', async () => {
  vi.mocked(port.submit).mockRejectedValueOnce(new Error('inert lost result'));
  const view = session.attach(port, () => true); await view.review(options); await view.submit(); expect(selected().outcome?.state).toBe('unknown');
  await expect(view.review(options)).rejects.toThrow('check_original_outcome_first');
  vi.mocked(port.status).mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
  await view.check(); await view.review(options); expect(selected().preview.commandId).toBe('intent-2'); expect(port.submit).toHaveBeenCalledOnce();
  expect(vi.mocked(port.status).mock.calls[0][0].commandId).toBe('intent-1');
  await view.submit(); expect(port.submit).toHaveBeenCalledTimes(2); expect(vi.mocked(port.submit).mock.calls.map(([preview]) => preview.commandId)).toEqual(['intent-1', 'intent-2']);
  expect(session.getSnapshot().records[0].outcome?.state).toBe('unknown');
});
it('does not treat a denied/failed status read as fresh host reconciliation', async () => {
  vi.mocked(port.submit).mockRejectedValueOnce(new Error('lost')); vi.mocked(port.status).mockRejectedValueOnce(new Error('retired'));
  const view = session.attach(port, () => true); await view.review(options); await view.submit(); await view.check();
  await expect(view.review(options)).rejects.toThrow('check_original_outcome_first'); expect(port.prepare).toHaveBeenCalledOnce(); expect(port.submit).toHaveBeenCalledOnce();
});
it('does not admit another review while the host still reports the original intent pending', async () => {
  vi.mocked(port.submit).mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_pending' });
  vi.mocked(port.status).mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_pending' });
  const view = session.attach(port, () => true); await view.review(options); await view.submit(); await view.check();
  await expect(view.review(options)).rejects.toThrow('check_original_outcome_first'); expect(port.prepare).toHaveBeenCalledOnce(); expect(port.submit).toHaveBeenCalledOnce();
});
it('retains each original reference across permanently unknown status and refuses substituted IDs', async () => {
  const view = session.attach(port, () => true); await view.review(options); await view.submit(); const first = structuredClone(selected().outcome!);
  vi.mocked(port.status).mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' }); await view.check();
  expect(selected().outcome?.artifacts.map(item => item.artifact)).toEqual(first.artifacts.map(item => item.artifact));
  expect(selected().outcome?.artifacts.every(item => item.availability === 'unknown')).toBe(true);
  const substituted = structuredClone(first); substituted.artifacts[0].artifact.id = '33333333-3333-4333-8333-333333333333';
  vi.mocked(port.status).mockResolvedValueOnce(substituted); await view.check(); expect(selected().outcome?.state).toBe('unknown');
  expect(selected().outcome?.artifacts.map(item => item.artifact)).toEqual(first.artifacts.map(item => item.artifact)); expect(selected().reconciled).toBe(false);
});
it('A→B→A late intent-1 reply/finally cannot complete or clear intent-2; remount reconciles only intent-2 by GET', async () => {
  const one = pending<DeletePatchOutcome>(), two = pending<DeletePatchOutcome>();
  vi.mocked(port.submit).mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise);
  let host = 'A'; const first = session.attach(port, () => host === 'A'); await first.review(options); const firstPreview = structuredClone(selected().preview); const oldWork = first.submit();
  expect(session.getSnapshot().busy).toBe(true); host = 'B'; const middle = session.attach(port, () => host === 'B'); middle.detach();
  host = 'A'; const second = session.attach(port, () => host === 'A'); expect(selected().outcome?.state).toBe('unknown');
  vi.mocked(port.status).mockResolvedValueOnce({ state: 'unknown', artifacts: [] }); await second.check(); await second.review(options);
  const secondPreview = structuredClone(selected().preview), newWork = second.submit(); expect(selected().preview.commandId).toBe('intent-2');
  one.resolve(deletePatchOutcomeFixture(firstPreview)); await oldWork;
  expect(session.getSnapshot().busy).toBe(true); expect(selected().outcome?.state).toBe('unknown'); expect(session.getSnapshot().records[0].outcome?.state).toBe('unknown');
  second.detach(); const remount = session.attach(port, () => true); expect(selected().outcome?.state).toBe('unknown');
  two.resolve(deletePatchOutcomeFixture(secondPreview)); await newWork; expect(selected().outcome?.state).toBe('unknown'); expect(port.submit).toHaveBeenCalledTimes(2);
  vi.mocked(port.status).mockResolvedValueOnce(deletePatchOutcomeFixture(secondPreview)); await remount.check();
  expect(vi.mocked(port.status).mock.calls.at(-1)![0].commandId).toBe('intent-2'); expect(selected().outcome?.state).toBe('completed'); expect(port.submit).toHaveBeenCalledTimes(2);
});
it('retired preparation cannot publish its review into a later mounted view or clear its busy flag', async () => {
  const old = pending<DeletePatchPreview>(), next = pending<DeletePatchPreview>(); vi.mocked(port.prepare).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  const first = session.attach(port, () => true), oldRead = first.review(options); first.detach();
  const second = session.attach(port, () => true), newRead = second.review(options);
  old.resolve(deletePatchPreviewFixture('intent-1', now + 300_000)); await oldRead; expect(session.getSnapshot().busy).toBe(true); expect(session.getSnapshot().records).toEqual([]);
  next.resolve(deletePatchPreviewFixture('intent-2', now + 300_000)); await newRead; expect(selected().preview.commandId).toBe('intent-2'); expect(port.submit).not.toHaveBeenCalled();
});
