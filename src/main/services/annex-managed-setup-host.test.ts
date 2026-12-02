import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAnnexManagedSetup } from './annex-managed-setup-host';
import type { createManagedSetupTarget } from './managed-setup-target';
import { HostOperationError } from './annex-host-operations';
const target = { projectId: 'project', agentId: 'agent' }, setup = { blocks: ['block'], skills: [], mcps: ['clubhouse'] };
let service: ReturnType<typeof createAnnexManagedSetup>, version: string, alive: boolean;
let capture: ReturnType<typeof vi.fn>, apply: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>;
const current = () => { if (!alive) throw new HostOperationError('managed_setup_authorization_revoked'); };
beforeEach(() => {
  version = 'source-v1'; alive = true; apply = vi.fn(async () => ({ applied: true, result: { saved: true, persistence: 'observed' } })); close = vi.fn(async () => {});
  capture = vi.fn(async () => { const observed = version; return { revision: observed, setup, parts: [{ id: 'block', name: 'Human block', kind: 'block', revision: 1, builtin: false }],
    publicationCurrent: () => { if (version !== observed) throw new HostOperationError('managed_setup_stale'); },
    validate: vi.fn(async next => next), apply, close }; });
  service = createAnnexManagedSetup(capture as ReturnType<typeof createManagedSetupTarget>);
});
afterEach(() => service.operations.close());
const review = async () => { const { data: view } = await service.read(target, 'human', current); return service.operations.admit('human', { target, revision: view.revision, setup }, current); };
const finish = async (admission: { operation: string; admission: string }) => { let work: Promise<void> | undefined; await service.operations.submit('human', { operation: admission.operation, admission: admission.admission }, current, p => { work = p; }); await work; return service.operations.status('human', admission.operation, current); };
it('seals reads to the original owner and rejects forged/cross-owner review without a save', async () => {
  const { data: view } = await service.read(target, 'human', current);
  await expect(service.operations.admit('other-human', { target, revision: view.revision, setup }, current)).rejects.toThrow('managed_setup_stale');
  await expect(service.operations.admit('human', { target, revision: 'a'.repeat(64), setup }, current)).rejects.toThrow('managed_setup_stale');
  expect(apply).not.toHaveBeenCalled();
});
it('reacquires at submit, applies once, and status only reads the original receipt', async () => {
  const admission = (await review()).data; expect(apply).not.toHaveBeenCalled();
  expect(await finish(admission)).toMatchObject({ state: 'settled', applied: true, result: { saved: true } });
  await service.operations.submit('human', { operation: admission.operation, admission: admission.admission }, current);
  for (let i = 0; i < 3; i++) expect(service.operations.status('human', admission.operation, current).applied).toBe(true);
  expect(apply).toHaveBeenCalledTimes(1); expect(capture).toHaveBeenCalledTimes(3); expect(close).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(service.operations.status('human', admission.operation, current))).not.toContain('Human block');
});
it('refuses stale target/library at submit and delayed private publication', async () => {
  const view = await service.read(target, 'human', current), admission = (await review()).data; version = 'source-v2';
  expect(() => view.assertRecoveryCurrent()).toThrow('managed_setup_stale');
  expect((await finish(admission)).applied).toBe(false); expect(apply).not.toHaveBeenCalled();
});
it('fences revoked original pairing before review and submit', async () => {
  const admission = (await review()).data; alive = false;
  await expect(service.operations.submit('human', { operation: admission.operation, admission: admission.admission }, current)).rejects.toThrow('managed_setup_authorization_revoked');
  expect(apply).not.toHaveBeenCalled();
});
it('retains an honestly unknown effect without retrying apply on GET', async () => {
  apply.mockResolvedValue({ applied: null, error: 'managed_setup_outcome_unknown' });
  const admission = (await review()).data;
  expect(await finish(admission)).toMatchObject({ applied: null, error: 'managed_setup_outcome_unknown' });
  expect(service.operations.status('human', admission.operation, current).applied).toBeNull(); expect(apply).toHaveBeenCalledTimes(1);
});
