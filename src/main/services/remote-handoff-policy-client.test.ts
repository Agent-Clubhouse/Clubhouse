import { expect, it, vi } from 'vitest';
import { HandoffPolicyClient } from './remote-handoff-policy-client';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
const intent = { epoch: '00000000-0000-4000-8000-000000000001', id: '00000000-0000-4000-8000-000000000002' };
const view = { feature: 'project-handoff-policy', projectId: 'host-project', projectName: 'Host', intent, bounds: HANDOFF_TRANSFER_DEFAULTS, notSecretPaths: [], historyActionIds: [] };
const response = (body: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(body)) });
it('uses exactly one POST and status GET only; old host refusal never falls back locally', async () => {
  const request = vi.fn(async (method: string) => response(method === 'POST' ? { state: 'unknown' } : view));
  const client = new HandoffPolicyClient({ current: () => true, request });
  expect(await client.read('host-project')).toEqual(view);
  expect(await client.submit(intent, { kind: 'not-secret', paths: ['fixture.txt'] })).toEqual({ state: 'unknown' });
  request.mockResolvedValueOnce(response({ state: 'unknown' }));
  expect(await client.status(intent)).toEqual({ state: 'unknown' });
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  request.mockResolvedValueOnce(response({}, 404));
  await expect(client.read('host-project')).rejects.toThrow('handoff_policy_unavailable');
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
});
it('withholds late responses on a retired pinned host and does not dispatch on stale authority', async () => {
  let current = true;
  const request = vi.fn(async () => { current = false; return response(view); });
  const client = new HandoffPolicyClient({ current: () => current, request });
  await expect(client.read('host-project')).rejects.toThrow('handoff_policy_host_changed');
  await expect(client.submit(intent, { kind: 'not-secret', paths: [] })).rejects.toThrow('handoff_policy_host_changed');
  expect(request).toHaveBeenCalledTimes(1);
});
it.each([null, [], {}, { ...view, projectId: 'other' }])('refuses unconfirmed or wrong-target host views: %j', async body => {
  const client = new HandoffPolicyClient({ current: () => true, request: async () => response(body) });
  await expect(client.read('host-project')).rejects.toThrow();
});
it('keeps a disconnected submission uncertain and never automatically repeats it', async () => {
  const request = vi.fn(async () => { throw new Error('offline'); });
  const client = new HandoffPolicyClient({ current: () => true, request });
  await expect(client.submit(intent, { kind: 'not-secret', paths: [] })).rejects.toThrow('offline');
  expect(request).toHaveBeenCalledOnce();
});
