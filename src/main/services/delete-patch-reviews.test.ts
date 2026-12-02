/** Human command model only. Retention and completion are inert ports; no native effects execute. */
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DeletePatchReviews } from './delete-patch-reviews';
import { PatchPreparationError } from './delete-patch-preparation';
import { deletePatchReviewCanonical, type DeletePatchPreview, type DeletePatchSelection } from '../../shared/delete-patch-command';
const selection: DeletePatchSelection = { projectId: 'p', agentId: 'a', helpers: 'keep', force: true };
const owner = { host: 'original-host', requester: 'desktop', pairing: 'effective-original' };
const artifact = { format: 'exact-restore' as const, target: { projectId: 'p', agentId: 'a' }, artifact: { id: 'opaque-artifact', bytes: 100, sha256: 'a'.repeat(64), expiresAt: 999999 } };
const plainArtifact = { ...artifact, format: 'plain-patch' as const, artifact: { ...artifact.artifact, id: 'opaque-plain', bytes: 10, sha256: 'e'.repeat(64) } };
const both = [artifact, plainArtifact];
let model: DeletePatchReviews, allowed: boolean, elapsed: number, epoch: string, effects: number;
let prepare: ReturnType<typeof vi.fn>, retain: ReturnType<typeof vi.fn>, complete: ReturnType<typeof vi.fn>, dispose: ReturnType<typeof vi.fn>;
let beforeAsync: ReturnType<typeof vi.fn>, beforeSync: ReturnType<typeof vi.fn>;
const caller = () => ({ owner, current: () => { if (!allowed) throw new Error('original_authority_retired'); } });
const submit = (preview: DeletePatchPreview) => ({ ...preview.selection, reviewId: preview.reviewId,
  reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex') });
beforeEach(() => {
  allowed = true; elapsed = 0; epoch = 'original-epoch'; effects = 0; dispose = vi.fn(); beforeAsync = vi.fn(async () => {}); beforeSync = vi.fn();
  retain = vi.fn(async () => ({ artifacts: both, assertBeforeFirstEffect: beforeAsync, assertBeforeFirstEffectSync: beforeSync }));
  prepare = vi.fn(async () => ({ review: { items: [{ index: 0, requestedProject: 'Project', requestedAgent: 'Agent', status: 'ready' as const, mode: 'save-patch' as const,
    target: { project: '/registered', agentId: 'a', name: 'Agent', worktreePath: '/registered/worktree' }, worktree: 'delete' as const, helpers: 'keep' as const, force: true, helperTargets: [] }] },
    batch: { summary: [{ target: { projectId: 'p', agentId: 'a' }, sourceVersion: 'b'.repeat(64), base: 'c'.repeat(40), head: 'd'.repeat(40), exact: { bytes: 100, sha256: 'a'.repeat(64) }, plain: { bytes: 10, sha256: 'e'.repeat(64), scope: 'base-to-working' as const } }], dispose, retain } }));
  complete = vi.fn(async (_selection, _retained, original) => { original.current(); effects++; return { state: 'completed' as const }; });
  model = new DeletePatchReviews({ epoch: () => epoch, prepare, complete, monotonicNow: () => elapsed, wallNow: () => 1000 });
});
it('prepares/displays #3989 review without submission; only a separate exact human command retains and completes once', async () => {
  const preview = await model.prepare(caller(), selection, 'intent-one');
  expect(retain).not.toHaveBeenCalled(); expect(effects).toBe(0);
  expect(model.preview(caller(), 'intent-one')).toEqual(preview); expect(effects).toBe(0);
  expect(await model.submit(caller(), 'intent-one', submit(preview))).toEqual({ state: 'completed', artifacts: both });
  expect(retain).toHaveBeenCalledTimes(1); expect(beforeAsync).toHaveBeenCalledTimes(1); expect(beforeSync).toHaveBeenCalledTimes(1); expect(effects).toBe(1);
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow('delete_patch_intent_status_only');
  expect(model.status(caller(), 'intent-one')).toEqual({ state: 'completed', artifacts: both }); expect(effects).toBe(1);
});
it.each(['digest', 'agent', 'project', 'helpers', 'force', 'command-id'] as const)('refuses changed %s before retaining or invoking the completion port', async change => {
  const preview = await model.prepare(caller(), selection, 'intent-one'), input = submit(preview);
  if (change === 'digest') input.reviewedDigest = '0'.repeat(64);
  if (change === 'agent') input.agentId = 'other';
  if (change === 'project') input.projectId = 'other';
  if (change === 'helpers') input.helpers = 'dispose';
  if (change === 'force') input.force = false;
  await expect(model.submit(caller(), change === 'command-id' ? 'other-intent' : 'intent-one', input)).rejects.toThrow();
  expect(retain).not.toHaveBeenCalled(); expect(effects).toBe(0);
});
it('detaches the visible review from held state so a mutated response cannot change the approved target', async () => {
  const visible = await model.prepare(caller(), selection, 'intent-one'); visible.deleteReview.items[0].target!.name = 'changed label';
  await expect(model.submit(caller(), 'intent-one', submit(visible))).rejects.toThrow('delete_patch_review_mismatch'); expect(effects).toBe(0);
});
it('preserves prior artifact availability but refuses before completion if retention fails part way', async () => {
  const preview = await model.prepare(caller(), selection, 'intent-one');
  retain.mockRejectedValueOnce(new PatchPreparationError('artifact_capacity', [artifact]));
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow('artifact_capacity');
  expect(model.status(caller(), 'intent-one')).toEqual({ state: 'refused', artifacts: [artifact], reason: 'delete_patch_preparation_refused' }); expect(effects).toBe(0);
});
it('a lost completion result stays status-only with retained artifacts; fresh review sends nothing and needs a distinct command', async () => {
  const original = await model.prepare(caller(), selection, 'intent-one');
  complete.mockImplementationOnce(async (_selection, _retained, authority) => { authority.current(); effects++; throw new Error('injected lost result'); });
  await expect(model.submit(caller(), 'intent-one', submit(original))).rejects.toThrow('injected lost result');
  expect(model.status(caller(), 'intent-one')).toEqual({ state: 'unknown', artifacts: both, reason: 'delete_patch_disposition_unknown' });
  await expect(model.submit(caller(), 'intent-one', submit(original))).rejects.toThrow('delete_patch_intent_status_only'); expect(effects).toBe(1);
  const fresh = await model.prepare(caller(), selection, 'intent-two'); expect(fresh.reviewId).not.toBe(original.reviewId); expect(effects).toBe(1);
  expect(model.status(caller(), 'intent-one').state).toBe('unknown'); expect(effects).toBe(1);
  await model.submit(caller(), 'intent-two', submit(fresh)); expect(effects).toBe(2);
});
it.each(['pairing', 'epoch', 'expiry'] as const)('refuses original %s retirement after retention and before the inert completion', async change => {
  const preview = await model.prepare(caller(), selection, 'intent-one');
  beforeAsync.mockImplementationOnce(async () => { if (change === 'pairing') allowed = false; if (change === 'epoch') epoch = 'replacement'; if (change === 'expiry') elapsed = 5 * 60_000; });
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow(); expect(effects).toBe(0); expect(dispose).toHaveBeenCalledTimes(1);
});
it('cannot turn expired/unknown reviews into implicit resubmission and allows a separate fresh review', async () => {
  const old = await model.prepare(caller(), selection, 'intent-one'); elapsed = 5 * 60_000;
  expect(model.status(caller(), 'intent-one').state).toBe('unknown');
  await expect(model.submit(caller(), 'intent-one', submit(old))).rejects.toThrow('delete_patch_review_unknown');
  await expect(model.prepare(caller(), selection, 'intent-one')).rejects.toThrow('delete_patch_intent_status_only');
  const fresh = await model.prepare(caller(), selection, 'intent-two'); expect(effects).toBe(0);
  await model.submit(caller(), 'intent-two', submit(fresh)); expect(effects).toBe(1);
});
it('scopes same command IDs by the actual original caller and never exposes another pairing history', async () => {
  await model.prepare(caller(), selection, 'same-id');
  const other = { owner: { ...owner, requester: 'other-desktop' }, current: () => {} };
  const theirPreview = await model.prepare(other, selection, 'same-id');
  expect(theirPreview.selection).toEqual(selection);
  await expect(model.submit({ owner: { ...owner, pairing: 'replacement' }, current: () => {} }, 'same-id', submit(theirPreview))).rejects.toThrow('delete_patch_review_unknown');
  expect(model.preview(caller(), 'same-id').reviewId).not.toBe(theirPreview.reviewId); expect(effects).toBe(0);
});

it('withholds completion if either independently retained format is missing or mismatched', async () => {
  const preview = await model.prepare(caller(), selection, 'intent-one');
  retain.mockResolvedValueOnce({ artifacts: [artifact], assertBeforeFirstEffect: beforeAsync, assertBeforeFirstEffectSync: beforeSync });
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow('delete_patch_outputs_unavailable');
  expect(effects).toBe(0); expect(model.status(caller(), 'intent-one')).toEqual({ state: 'refused', artifacts: [artifact], reason: 'delete_patch_preparation_refused' });
});

it('refuses a review whose destructive helper set lacks a complete independently prepared output pair', async () => {
  const prepared = await prepare();
  prepared.review.items[0].helpers = 'dispose';
  prepared.review.items[0].helperTargets = [{ project: '/registered', agentId: 'unprepared-helper', name: 'Helper' }];
  prepare.mockResolvedValueOnce(prepared);
  await expect(model.prepare(caller(), { ...selection, helpers: 'dispose' }, 'intent-one')).rejects.toThrow('delete_patch_outputs_unavailable');
  expect(retain).not.toHaveBeenCalled(); expect(effects).toBe(0);
});

it('retires the exact completion task so a late callback cannot become current during a later intent', async () => {
  let stale!: () => void;
  complete.mockImplementationOnce(async (_selection, _retained, original) => { original.current(); stale = original.current; effects++; return { state: 'completed' }; });
  const first = await model.prepare(caller(), selection, 'intent-one'); await model.submit(caller(), 'intent-one', submit(first));
  await model.prepare(caller(), selection, 'intent-two');
  expect(() => stale()).toThrow('delete_patch_task_retired'); expect(effects).toBe(1);
  expect(model.status(caller(), 'intent-one').state).toBe('completed');
});
it('withholds a private completion when the original authority retires after the inert result', async () => {
  complete.mockImplementationOnce(async (_selection, _retained, original) => { original.current(); effects++; allowed = false; return { state: 'completed' }; });
  const preview = await model.prepare(caller(), selection, 'intent-one');
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow('original_authority_retired');
  expect(() => model.status(caller(), 'intent-one')).toThrow('original_authority_retired');
  const replacement = { owner: { ...owner, pairing: 'replacement' }, current: () => {} };
  expect(model.status(replacement, 'intent-one')).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
  expect(effects).toBe(1);
});

it('retains historical artifact references independently from five-minute review expiry without extending the artifact TTL', async () => {
  const preview = await model.prepare(caller(), selection, 'intent-one');
  complete.mockRejectedValueOnce(new Error('lost completion'));
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow('lost completion');
  elapsed = 5 * 60_000;
  expect(model.status(caller(), 'intent-one')).toEqual({ state: 'unknown', artifacts: both, reason: 'delete_patch_disposition_unknown' });
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow('delete_patch_intent_status_only');
  expect(complete).toHaveBeenCalledTimes(1); expect(retain).toHaveBeenCalledTimes(1);
  elapsed = 24 * 60 * 60_000;
  expect(model.status(caller(), 'intent-one')).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
});

it('reports an already observed inert result after the review deadline without admitting another effect', async () => {
  complete.mockImplementationOnce(async (_selection, _retained, original) => { original.current(); effects++; elapsed = 5 * 60_000; return { state: 'completed' }; });
  const preview = await model.prepare(caller(), selection, 'intent-one');
  expect(await model.submit(caller(), 'intent-one', submit(preview))).toEqual({ state: 'completed', artifacts: both });
  expect(effects).toBe(1); expect(model.status(caller(), 'intent-one').state).toBe('completed');
  await expect(model.submit(caller(), 'intent-one', submit(preview))).rejects.toThrow('delete_patch_intent_status_only'); expect(effects).toBe(1);
});

it('reconciles only the original references without repeating retention or completion, then allows a distinct explicit review', async () => {
  const reconcile = vi.fn(async () => ({ state: 'partial' as const, artifacts: both.map(item => ({ ...item, availability: 'expired' as const })) }));
  const prepared = await prepare(); prepared.batch.reconcile = reconcile; prepare.mockResolvedValueOnce(prepared);
  const first = await model.prepare(caller(), selection, 'first'); await model.submit(caller(), 'first', submit(first));
  expect(await model.reconcile(caller(), 'first')).toEqual({ state: 'partial', artifacts: both.map(item => ({ ...item, availability: 'expired' })) });
  const next = await model.prepare(caller(), selection, 'next'); expect(next.reviewId).not.toBe(first.reviewId);
  expect(effects).toBe(1); expect(complete).toHaveBeenCalledOnce(); expect(retain).toHaveBeenCalledOnce();
  await expect(model.submit(caller(), 'first', submit(first))).rejects.toThrow('status_only'); expect(effects).toBe(1);
});
it.each(['pairing', 'epoch', 'expiry', 'replacement-ref'] as const)('rechecks %s after awaited reconciliation and never returns substituted artifact bytes or references', async change => {
  const reconcile = vi.fn(async () => {
    if (change === 'pairing') allowed = false;
    if (change === 'epoch') epoch = 'replacement';
    if (change === 'expiry') elapsed = 24 * 60 * 60_000;
    return { state: 'completed' as const, artifacts: change === 'replacement-ref' ? both.map(item => ({ ...item, artifact: { ...item.artifact, id: 'private-replacement' } })) : both };
  });
  const prepared = await prepare(); prepared.batch.reconcile = reconcile; prepare.mockResolvedValueOnce(prepared);
  const first = await model.prepare(caller(), selection, 'first'); await model.submit(caller(), 'first', submit(first));
  if (change === 'pairing' || change === 'epoch') await expect(model.reconcile(caller(), 'first')).rejects.toThrow();
  else {
    const read = await model.reconcile(caller(), 'first'); expect(read.state).toBe('unknown');
    expect(read.artifacts).toEqual(change === 'expiry' ? [] : both); expect(JSON.stringify(read)).not.toContain('private-replacement');
  }
  expect(effects).toBe(1); expect(complete).toHaveBeenCalledOnce(); expect(retain).toHaveBeenCalledOnce();
});

it('checks review expiry at the actual first-effect admission after a delayed completion entry', async () => {
  const preview = await model.prepare(caller(), selection, 'before-stop');
  complete.mockImplementationOnce(async (_selection, _retained, original) => {
    elapsed = 5 * 60_000; original.admitFirstEffect(); effects++; return { state: 'completed' };
  });
  await expect(model.submit(caller(), 'before-stop', submit(preview))).rejects.toThrow('delete_patch_review_expired'); expect(effects).toBe(0);
});
it('review expiry after admitted first stop does not retire cleanup, but the independent transaction bound stays fixed', async () => {
  const preview = await model.prepare(caller(), selection, 'after-stop'); elapsed = 299_000;
  complete.mockImplementationOnce(async (_selection, _retained, original) => {
    original.admitFirstEffect(); effects++; elapsed = 301_000; original.current(); original.admitFirstEffect();
    elapsed = 598_999; original.checkReviewAdmission(); elapsed = 599_000; original.current();
    expect(() => original.checkReviewAdmission()).toThrow('delete_patch_transaction_expired');
    expect(() => original.admitFirstEffect()).toThrow('delete_patch_transaction_expired');
    return { state: 'partial' };
  });
  expect((await model.submit(caller(), 'after-stop', submit(preview))).state).toBe('partial'); expect(effects).toBe(1);
});
it('first-stop admission never detaches original authority after review expiry', async () => {
  const preview = await model.prepare(caller(), selection, 'retired-owner'); elapsed = 299_000;
  complete.mockImplementationOnce(async (_selection, _retained, original) => {
    original.admitFirstEffect(); effects++; elapsed = 301_000; allowed = false; original.current(); return { state: 'completed' };
  });
  await expect(model.submit(caller(), 'retired-owner', submit(preview))).rejects.toThrow('original_authority_retired'); expect(effects).toBe(1);
});
