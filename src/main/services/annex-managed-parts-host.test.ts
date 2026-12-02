import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAnnexManagedParts } from './annex-managed-parts-host';
import type { createManagedPartSource } from './managed-part-source';
import { HostOperationError } from './annex-host-operations';
const target = { projectId: 'project', agentId: 'agent', partId: 'block' }, draft = { name: 'Block', description: '', content: 'Private human block' };
let service: ReturnType<typeof createAnnexManagedParts>, version: string, capture: ReturnType<typeof vi.fn>, apply: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>;
const current = () => {};
beforeEach(() => {
  version = 'original'; apply = vi.fn(async (_change, fence) => { fence(); return { applied: true, result: { partId: 'block', complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested' } }; }); close = vi.fn(async () => {});
  capture = vi.fn(async (selection) => { const observed = version; return { revision: observed, part: selection.partId ? { ...draft, id: selection.partId, revision: 1, builtin: false } : null,
    selected: !!selection.partId, consumers: [], templates: [], validate: (change: { draft?: typeof draft }) => change.draft ?? draft,
    publicationCurrent: () => { if (version !== observed) throw new HostOperationError('managed_parts_stale'); }, apply, close }; });
  service = createAnnexManagedParts(capture as ReturnType<typeof createManagedPartSource>);
});
afterEach(() => service.operations.close());
const review = async (fence = current) => { const { data: view } = await service.read(target, 'human', fence); return service.operations.admit('human', { target, revision: view.revision, action: 'update', draft }, fence); };
const finish = async (admission: { operation: string; admission: string }, fence = current) => {
  let work: Promise<void> | undefined; await service.operations.submit('human', { operation: admission.operation, admission: admission.admission }, fence, p => { work = p; }); await work;
  return service.operations.status('human', admission.operation, current);
};
it('seals the original owner and block identity even if a native source reports an identical revision', async () => {
  const { data: view } = await service.read(target, 'human', current), request = { target, revision: view.revision, action: 'update', draft };
  await expect(service.operations.admit('other-human', request, current)).rejects.toThrow('managed_parts_stale');
  await expect(service.operations.admit('human', { ...request, target: { ...target, partId: 'other' } }, current)).rejects.toThrow('managed_parts_stale');
  expect(apply).not.toHaveBeenCalled();
});
it('retains only the intent and reacquires under the submit fence after the review request ends', async () => {
  let reviewing = true; const reviewCurrent = () => { if (!reviewing) throw new Error('ended review request'); };
  const admission = (await review(reviewCurrent)).data; reviewing = false;
  expect(await finish(admission)).toMatchObject({ applied: true, result: { complete: true } }); expect(apply).toHaveBeenCalledTimes(1); expect(capture).toHaveBeenCalledTimes(3);
});
it('status reads and duplicate server commits never repeat the native effect or return private proposal text', async () => {
  const admission = (await review()).data, receipt = await finish(admission);
  await finish(admission); for (let i = 0; i < 3; i++) expect(service.operations.status('human', admission.operation, current)).toEqual(receipt);
  expect(apply).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(3); expect(JSON.stringify(receipt)).not.toContain(draft.content);
});
it('rejects a changed payload/library at submit and withholds the earlier private read', async () => {
  const read = await service.read(target, 'human', current), admission = (await review()).data; version = 'new';
  expect(() => read.assertRecoveryCurrent()).toThrow('managed_parts_stale'); expect((await finish(admission)).applied).toBe(false); expect(apply).not.toHaveBeenCalled();
});
it('keeps possible native effects and acknowledged partial commits honest on the retained original receipt', async () => {
  apply.mockResolvedValueOnce({ applied: true, result: { partId: 'created', complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' }, error: 'managed_parts_partial_or_unknown' });
  const admission = (await review()).data; expect(await finish(admission)).toMatchObject({ applied: true, result: { complete: false, partId: 'created' } });
  expect(service.operations.status('human', admission.operation, current).result?.complete).toBe(false); expect(apply).toHaveBeenCalledTimes(1);
});
