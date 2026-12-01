import { randomUUID } from 'crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { AnnexActions, AnnexActionsError, parseActionIntent, type HumanActionsHost } from './annex-actions';
import type { RemoteActionIntent } from '../../shared/remote-actions';
let host: HumanActionsHost, service: AnnexActions, allowed: boolean, now: number;
const current = () => { if (!allowed) throw new AnnexActionsError('action_authorization_revoked'); };
const intent = (owner = 'pairing'): RemoteActionIntent => ({ ...service.admission(owner, current), change: { type: 'run', id: 'action-on-host', expected: 'a'.repeat(64) } });
beforeEach(() => {
  allowed = true; now = 1000;
  host = { catalog: vi.fn(async () => ({ actions: [], usage: [], context: { agents: [], projects: [], devices: [], groupProjects: [], orchestrators: [] } })),
    history: vi.fn(() => []), change: vi.fn(async (_change, check) => { check(); return { runId: 'mocked-run' }; }) };
  service = new AnnexActions(host, () => now);
});
it('coalesces simultaneous and later duplicate human submissions without a second run', async () => {
  const request = intent();
  const [a, b] = await Promise.all([service.submit('pairing', request, current), service.submit('pairing', request, current)]);
  expect(a).toEqual({ operation: request.operation, state: 'completed', runId: 'mocked-run' }); expect(b).toEqual(a);
  expect(await service.submit('pairing', request, current)).toEqual(a);
  expect(service.status('pairing', request.operation, current)).toEqual(a);
  expect(host.change).toHaveBeenCalledTimes(1);
});
it('binds an operation to the exact principal/pairing and original change', async () => {
  const request = intent('original-pairing'); await service.submit('original-pairing', request, current);
  await expect(service.submit('other-pairing', request, current)).rejects.toThrow('action_intent_conflict');
  await expect(service.submit('original-pairing', { ...request, change: { ...request.change, id: 'different-action' } }, current)).rejects.toThrow('action_intent_conflict');
  expect(() => service.status('other-pairing', request.operation, current)).toThrow('action_outcome_unknown');
  expect(host.change).toHaveBeenCalledTimes(1);
});
it('checks retired authority after an awaited host lock and before its mocked effect', async () => {
  let release!: () => void; const effect = vi.fn();
  vi.mocked(host.change).mockImplementation(async (_change, check) => { await new Promise<void>(resolve => { release = resolve; }); check(); effect(); return { runId: 'never' }; });
  const request = intent(); const submitted = service.submit('pairing', request, current);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  allowed = false; release();
  expect(await submitted).toEqual({ operation: request.operation, state: 'rejected', error: 'action_authorization_revoked' });
  expect(effect).not.toHaveBeenCalled();
});
it('keeps an accepted outcome queryable independently of a disconnected submission response', async () => {
  const request = intent(); await service.submit('pairing', request, current);
  const changed = service.status('pairing', request.operation, current); changed.runId = 'caller mutation';
  expect(service.status('pairing', request.operation, current).runId).toBe('mocked-run');
  expect(host.change).toHaveBeenCalledTimes(1);
});
it('expires old receipts without executing any retry/status request', async () => {
  const request = intent(); await service.submit('pairing', request, current); now += 16 * 60000;
  expect(() => service.status('pairing', request.operation, current)).toThrow('action_outcome_unknown');
  await expect(service.submit('pairing', request, current)).rejects.toThrow('action_admission_expired');
  expect(host.change).toHaveBeenCalledTimes(1);
});
it('issues only host-chosen, process/owner-bound admissions and status reads have no effects', () => {
  const first = service.admission('pairing', current), second = service.admission('pairing', current);
  expect(first.operation).not.toBe(second.operation); expect(first.admission).not.toBe(second.admission);
  expect(() => service.status('pairing', first.operation, current)).toThrow('action_outcome_unknown');
  expect(host.change).not.toHaveBeenCalled();
});
it('accepts admission before its hard boundary, rejects an unused admission at expiry, and returns a retained consumed result', async () => {
  const consumed = intent(), unused = intent();
  now += 5 * 60000 - 1;
  const result = await service.submit('pairing', consumed, current);
  now += 1;
  await expect(service.submit('pairing', unused, current)).rejects.toThrow('action_admission_expired');
  expect(await service.submit('pairing', consumed, current)).toEqual(result);
  expect(host.change).toHaveBeenCalledTimes(1);
});
it('rejects old process/re-pair admissions and accepts a fresh host-issued intent once', async () => {
  const old = intent();
  await expect(service.submit('replacement-pairing', old, current)).rejects.toThrow('action_admission_invalid');
  const restarted = new AnnexActions(host, () => now);
  await expect(restarted.submit('pairing', old, current)).rejects.toThrow('action_admission_invalid');
  const fresh = { ...restarted.admission('replacement-pairing', current), change: old.change };
  await restarted.submit('replacement-pairing', fresh, current); await restarted.submit('replacement-pairing', fresh, current);
  expect(host.change).toHaveBeenCalledTimes(1);
});
it('cannot attach fresh admission to a forgotten old ID or revive it by a backwards wall clock', async () => {
  const old = intent(); await service.submit('pairing', old, current); now += 16 * 60000;
  expect(() => service.status('pairing', old.operation, current)).toThrow('action_outcome_unknown');
  const fresh = intent();
  await expect(service.submit('pairing', { ...old, admission: fresh.admission }, current)).rejects.toThrow('action_admission_invalid');
  now = 1000;
  await expect(service.submit('pairing', old, current)).rejects.toThrow('action_admission_expired');
  await service.submit('pairing', fresh, current); expect(host.change).toHaveBeenCalledTimes(2);
});
it('rejects capacity pressure without evicting a consumed ID, then admits only a fresh operation after expiry', async () => {
  const original = intent(); await service.submit('pairing', original, current);
  for (let i = 1; i < 1024; i++) await service.submit('pairing', intent(), current);
  await expect(service.submit('pairing', intent(), current)).rejects.toThrow('action_receipt_budget');
  expect((await service.submit('pairing', original, current)).runId).toBe('mocked-run');
  expect(host.change).toHaveBeenCalledTimes(1024);
  now += 16 * 60000;
  await expect(service.submit('pairing', original, current)).rejects.toThrow('action_admission_expired');
  const fresh = intent(); await service.submit('pairing', fresh, current); await service.submit('pairing', fresh, current);
  expect(host.change).toHaveBeenCalledTimes(1025);
});
it('returns a safe rejected receipt for unexpected errors without private detail', async () => {
  vi.mocked(host.change).mockRejectedValue(new Error('/private/host/secret stack'));
  const request = intent(); expect(await service.submit('pairing', request, current)).toEqual({ operation: request.operation, state: 'rejected', error: 'action_change_failed' });
});
it('rechecks authority after catalog reads and refuses status/history after revocation', async () => {
  vi.mocked(host.catalog).mockImplementation(async () => { allowed = false; return { actions: [], usage: [], context: { agents: [], projects: [], devices: [], groupProjects: [], orchestrators: [] } }; });
  await expect(service.catalog(current)).rejects.toThrow('action_authorization_revoked');
  expect(() => service.history('action', current)).toThrow('action_authorization_revoked'); expect(host.history).not.toHaveBeenCalled();
});
it.each([
  { type: 'run', id: 'action', expected: undefined }, { type: 'enable', id: 'action', expected: 'a'.repeat(64), enabled: 'true' },
  { type: 'create', input: {}, owner: { kind: 'app' } }, { type: 'create', input: {}, groupProjectId: '' },
])('validates remote management envelopes without accepting caller authority: %j', change => {
  expect(() => parseActionIntent({ operation: randomUUID(), admission: 'inert-validation-only', change })).toThrow('invalid_action_intent');
});
