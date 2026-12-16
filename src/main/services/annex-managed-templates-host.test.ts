import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAnnexManagedTemplates } from './annex-managed-templates-host';
import type { createManagedTemplateSource } from './managed-template-source';
import { HostOperationError } from './annex-host-operations';
const target = { templateId: 'template' }, draft = { name: 'Template', description: 'Private human template', setup: { blocks: [], skills: [], mcps: [] }, settings: { model: 'Literal model' } };
let service: ReturnType<typeof createAnnexManagedTemplates>, version: string, capture: ReturnType<typeof vi.fn>, apply: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>;
const current = () => {};
beforeEach(() => {
  version = 'original'; apply = vi.fn(async (_change, fence) => { fence(); return { applied: true, result: { templateId: 'template', templateRevision: 'b'.repeat(64), complete: true, template: 'saved', consumers: [] } }; }); close = vi.fn(async () => {});
  capture = vi.fn(async (selection) => { const observed = version; return { revision: observed, template: selection.templateId ? { ...draft, id: selection.templateId, builtin: false } : null, templateRevision: selection.templateId ? 'b'.repeat(64) : null,
    consumers: [], templates: [], parts: [], plan: async (change: { action: string; draft: typeof draft }) => ({ action: change.action, draft: change.draft, consumers: [], changes: [], requiredAccess: [] }),
    publicationCurrent: () => { if (version !== observed) throw new HostOperationError('managed_templates_stale'); }, apply, close }; });
  service = createAnnexManagedTemplates(capture as ReturnType<typeof createManagedTemplateSource>);
});
afterEach(() => service.operations.close());
const review = async (fence = current) => { const { data: view } = await service.read(target, 'human', fence); return service.operations.admit('human', { target, revision: view.revision, action: 'save', draft }, fence); };
const finish = async (admission: { operation: string; admission: string }, fence = current) => {
  let work: Promise<void> | undefined; await service.operations.submit('human', { operation: admission.operation, admission: admission.admission }, fence, p => { work = p; }); await work;
  return service.operations.status('human', admission.operation, current);
};
it('seals the original owner and template identity even if a native source reports an identical revision', async () => {
  const { data: view } = await service.read(target, 'human', current), request = { target, revision: view.revision, action: 'save', draft };
  await expect(service.operations.admit('other-human', request, current)).rejects.toThrow('managed_templates_stale');
  await expect(service.operations.admit('human', { ...request, target: { ...target, templateId: 'other' } }, current)).rejects.toThrow('managed_templates_stale');
  expect(apply).not.toHaveBeenCalled();
});
it('retains only the intent and reacquires under the submit fence after the review request ends', async () => {
  let reviewing = true; const reviewCurrent = () => { if (!reviewing) throw new Error('ended review request'); };
  const admission = (await review(reviewCurrent)).data; reviewing = false;
  expect(await finish(admission)).toMatchObject({ applied: true, result: { complete: true } }); expect(apply).toHaveBeenCalledTimes(1); expect(capture).toHaveBeenCalledTimes(3);
});

it.each([null, 0, 2, '1', true])('refuses malformed connection split marker %j before capture or writes', async marker => {
  const { data: view } = await service.read(target, 'human', current), calls = capture.mock.calls.length;
  await expect(service.operations.admit('human', { target, revision: view.revision, action: 'save', draft, connectionReadVersion: marker }, current)).rejects.toThrow('managed_templates_invalid');
  expect(capture).toHaveBeenCalledTimes(calls);
  expect(apply).not.toHaveBeenCalled();
});

it('keeps the split marker on the reviewed intent through submit', async () => {
  const { data: view } = await service.read(target, 'human', current);
  const admission = (await service.operations.admit('human', { target, revision: view.revision, action: 'save', draft, connectionReadVersion: 1 }, current)).data;
  expect(await finish(admission)).toMatchObject({ applied: true });
  expect(apply.mock.calls[0][0].connectionReadVersion).toBe(1);
});
it('status reads and duplicate server commits never repeat the native effect or return private proposal text', async () => {
  const admission = (await review()).data, receipt = await finish(admission);
  await finish(admission); for (let i = 0; i < 3; i++) expect(service.operations.status('human', admission.operation, current)).toEqual(receipt);
  expect(apply).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(3); expect(JSON.stringify(receipt)).not.toContain(draft.description);
});
it('rejects a changed payload/library at submit and withholds the earlier private read', async () => {
  const read = await service.read(target, 'human', current), admission = (await review()).data; version = 'new';
  expect(() => read.assertRecoveryCurrent()).toThrow('managed_templates_stale'); expect((await finish(admission)).applied).toBe(false); expect(apply).not.toHaveBeenCalled();
});
it('keeps possible native effects and acknowledged partial commits honest on the retained original receipt', async () => {
  apply.mockResolvedValueOnce({ applied: true, result: { templateId: 'created', complete: false, template: 'unknown', consumers: [] }, error: 'managed_templates_partial_or_unknown' });
  const admission = (await review()).data; expect(await finish(admission)).toMatchObject({ applied: true, result: { complete: false, templateId: 'created' } });
  expect(service.operations.status('human', admission.operation, current).result?.complete).toBe(false); expect(apply).toHaveBeenCalledTimes(1);
});

it('binds new-template receipts separately and refuses caller paths or agent identities before capture', async () => {
  const view = await service.read({}, 'human', current), calls = capture.mock.calls.length;
  await expect(service.operations.admit('human', { target: { agentId: 'agent' }, revision: view.data.revision, action: 'create', draft }, current)).rejects.toThrow('managed_templates_invalid');
  expect(capture).toHaveBeenCalledTimes(calls);
  await expect(service.operations.admit('human', { target, revision: view.data.revision, action: 'save', draft }, current)).rejects.toThrow('managed_templates_stale');
  expect(apply).not.toHaveBeenCalled();
});
