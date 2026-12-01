import { randomUUID } from 'crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { AnnexActions, AnnexActionsError, parseActionIntent, type HumanActionsHost } from './annex-actions';
import type { RemoteActionIntent } from '../../shared/remote-actions';
let host: HumanActionsHost, service: AnnexActions, allowed: boolean, now: number;
const current = () => { if (!allowed) throw new AnnexActionsError('action_authorization_revoked'); };
const intent = (): RemoteActionIntent => ({ operation: randomUUID(), change: { type: 'run', id: 'action-on-host', expected: 'a'.repeat(64) } });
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
  const request = intent(); await service.submit('original-pairing', request, current);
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
  expect(host.change).toHaveBeenCalledTimes(1);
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
  expect(() => parseActionIntent({ operation: randomUUID(), change })).toThrow('invalid_action_intent');
});
