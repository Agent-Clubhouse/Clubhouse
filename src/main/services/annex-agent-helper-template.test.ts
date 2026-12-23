import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AGENT_HELPER_TEMPLATE_LIMITS as LIMIT } from '../../shared/remote-agent-helper-template';
import { HostOperationError } from './annex-host-operations';
import { AnnexAgentHelperTemplates, parseAgentHelperTemplateChange, type PreparedAgentHelperTemplate } from './annex-agent-helper-template';
const target = { projectId: 'p', agentId: 'a' }, owner = 'original-host-pairing';
const view = { version: 1 as const, target, revision: 'a'.repeat(64), value: null, primaryValue: null, appDefault: { id: 'default', name: 'Default' }, templates: [{ id: 'chosen', name: 'Chosen' }] };
const change = () => ({ target, revision: view.revision, expected: null, value: 'chosen' });
let service: AnnexAgentHelperTemplates, prepared: PreparedAgentHelperTemplate, prepare: ReturnType<typeof vi.fn>;
let wall: number, elapsed: number;
beforeEach(() => {
  wall = 1000; elapsed = 0;
  prepared = { view: structuredClone(view), close: vi.fn(async () => {}), apply: vi.fn(async (_value, check) => { check(); return { applied: true, persistence: 'observed' }; }) };
  prepare = vi.fn(async () => prepared); service = new AnnexAgentHelperTemplates({ prepare }, () => wall, () => elapsed);
});
afterEach(() => service.close());
it('strictly limits the single setting and selected IDs, rejecting caller paths, arbitrary settings and actor', () => {
  expect(parseAgentHelperTemplateChange(change())).toEqual(change());
  for (const extra of [{ path: '/private' }, { settings: { access: 'full_access' } }, { actor: 'Dispatcher' }]) expect(() => parseAgentHelperTemplateChange({ ...change(), ...extra })).toThrow('agent_helper_template_invalid');
  expect(() => parseAgentHelperTemplateChange({ ...change(), value: '../other' })).toThrow();
  expect(() => parseAgentHelperTemplateChange({ ...change(), target: { ...target, path: '/private' } })).toThrow();
});
it('read and admission cause no effect; one submit and every GET/repeat retain the exact original result', async () => {
  await service.read(target, () => {}); const admission = await service.admit(owner, change(), () => {});
  expect(prepared.apply).not.toHaveBeenCalled(); const work: Promise<void>[] = [];
  expect((await service.submit(owner, admission, () => {}, p => work.push(p))).state).toBe('pending');
  await Promise.all(work);
  expect(service.status(owner, admission.operation, () => {})).toMatchObject({ applied: true, persistence: 'observed', state: 'settled' });
  expect((await service.submit(owner, admission, () => {})).applied).toBe(true);
  expect(prepared.apply).toHaveBeenCalledExactlyOnceWith('chosen', expect.any(Function));
});
it('binds owner, original target/revision/value and host-issued admission', async () => {
  const admission = await service.admit(owner, change(), () => {});
  await expect(service.submit('other-pairing', admission, () => {})).rejects.toThrow('agent_helper_template_admission_invalid');
  await expect(service.submit(owner, { ...admission, value: 'other' }, () => {})).rejects.toThrow('agent_helper_template_invalid');
  await expect(service.admit(owner, { ...change(), expected: 'changed' }, () => {})).rejects.toThrow('agent_helper_template_stale');
  await expect(service.admit(owner, { ...change(), value: 'not-on-host' }, () => {})).rejects.toThrow('agent_helper_template_missing');
  expect(prepared.apply).not.toHaveBeenCalled();
});
it('retires deferred pre-acceptance work when authority ends, without reporting an applied value', async () => {
  let active = true, resume!: () => void; const effect = vi.fn();
  const check = () => { if (!active) throw new HostOperationError('agent_helper_template_authorization_revoked'); };
  vi.mocked(prepared.apply).mockImplementation(async (_value, fence) => { await new Promise<void>(resolve => { resume = resolve; }); fence(); effect(); return { applied: true, persistence: 'observed' }; });
  const admission = await service.admit(owner, change(), check), work: Promise<void>[] = [];
  await service.submit(owner, admission, check, p => work.push(p)); await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
  active = false; resume(); await Promise.all(work);
  expect(service.status(owner, admission.operation, () => {})).toMatchObject({ applied: false, persistence: 'unknown' }); expect(effect).not.toHaveBeenCalled();
});
it.each(['observed', 'conflict', 'unknown'] as const)('preserves cache acceptance through later %s observation without resubmission', async persistence => {
  vi.mocked(prepared.apply).mockResolvedValue({ applied: true, persistence });
  const admission = await service.admit(owner, change(), () => {}), work: Promise<void>[] = [];
  await service.submit(owner, admission, () => {}, p => work.push(p)); await Promise.all(work);
  expect(service.status(owner, admission.operation, () => {})).toMatchObject({ applied: true, persistence });
  expect(prepared.apply).toHaveBeenCalledTimes(1);
});
it('untyped failure remains uncertain instead of proving non-application', async () => {
  vi.mocked(prepared.apply).mockRejectedValue(new Error('/private/native/error'));
  const admission = await service.admit(owner, change(), () => {}), work: Promise<void>[] = [];
  await service.submit(owner, admission, () => {}, p => work.push(p)); await Promise.all(work);
  const receipt = service.status(owner, admission.operation, () => {});
  expect(receipt).toMatchObject({ applied: null, persistence: 'unknown', error: 'agent_helper_template_outcome_unknown' }); expect(JSON.stringify(receipt)).not.toContain('/private');
});
it('carries elapsed admission expiry through wall rollback and never executes a forgotten original ID', async () => {
  wall += 3600_000; const admission = await service.admit(owner, change(), () => {});
  wall -= 3600_000; elapsed += LIMIT.admissionMs;
  await expect(service.submit(owner, admission, () => {})).rejects.toThrow('agent_helper_template_admission_invalid'); expect(prepared.apply).not.toHaveBeenCalled();
});
it('expires retained outcomes without reminting execution authority; a fresh human intent works once', async () => {
  const admission = await service.admit(owner, change(), () => {}), work: Promise<void>[] = [];
  await service.submit(owner, admission, () => {}, p => work.push(p)); await Promise.all(work);
  elapsed += LIMIT.receiptMs;
  expect(() => service.status(owner, admission.operation, () => {})).toThrow('agent_helper_template_outcome_unknown');
  await expect(service.submit(owner, admission, () => {})).rejects.toThrow('agent_helper_template_admission_invalid');
  const fresh = await service.admit(owner, change(), () => {}); expect(fresh.operation).not.toBe(admission.operation);
  await service.submit(owner, fresh, () => {}, p => work.push(p)); await Promise.all(work); expect(prepared.apply).toHaveBeenCalledTimes(2);
});
it('capacity rejects before resolution and never evicts a live consumed operation', async () => {
  for (let i = 0; i < LIMIT.records; i++) await service.admit(owner, change(), () => {});
  const calls = prepare.mock.calls.length;
  await expect(service.admit(owner, change(), () => {})).rejects.toThrow('agent_helper_template_busy'); expect(prepare).toHaveBeenCalledTimes(calls);
});
