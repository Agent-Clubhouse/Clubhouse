import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';
import { flushOutbox } from './annex-agent-call-outbox';
import { deliveries, runWith, useDeliveryStore } from './annex-agent-call-state';
import { createAnnexDeliveryStore } from './annex-delivery-store';
import { getDelivery } from './annex-direct-call-receipts';
import { createFederatedRequests, createFederationRequestStore } from './dispatcher-federation-requests';

const fixture = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.dir, isPackaged: false } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-agent-call-peers', () => ({ AGENT_CALL_VERSION: 1, pairedPeerLifetimes: () => ({}) }));
vi.mock('./annex-remote-caller', () => ({ directPermission: () => false }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ isConfigurationReadTool: () => false }));
vi.mock('./annex-agent-call-once', () => ({ seenCalls: new Set() }));
vi.mock('./annex-wake-calls', () => ({ sourceWakeCalls: new Map() }));

const initial = deliveries;
const origin = { machineId: 'local', machineName: 'Local', agentId: 'controller', agentName: 'Dispatcher' };
const request = (i: number): FederatedRequest => ({
  id: 'request-' + i, direction: 'outgoing', callerId: origin.agentId, targetId: 'recipient', machineId: 'remote',
  origin, originRequestId: 'job-' + i, localRequestId: 'job-' + i, text: 'Work', cause: { rootId: 'root-' + i, depth: 0 },
  epoch: { sender: 'here', receiver: 'there' }, createdAt: 1, expiresAt: 1000, delivery: 'delivered', deliveryId: 'call-' + i,
  outcome: 'answered', revision: 0, receivedRevision: 1, duplicates: 0,
});

beforeEach(() => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'federation-reconcile-'));
  useDeliveryStore(createAnnexDeliveryStore());
  runWith({ transport: {
    connected: () => true, post: vi.fn(), machineName: vi.fn(), onConnected: vi.fn(), supportsDurableDelivery: vi.fn(),
  } });
});
afterEach(() => {
  vi.restoreAllMocks();
  runWith({});
  useDeliveryStore(initial);
  removeTestTempDirSync(fixture.dir);
});

function setup(authorized = true) {
  const store = createFederationRequestStore();
  const deps = {
    store, now: () => 100, self: () => origin, authorized: () => authorized, epoch: () => request(0).epoch,
    delivery: vi.fn(getDelivery), flush: vi.fn(flushOutbox), send: vi.fn(), createLocal: vi.fn(),
    present: vi.fn(), record: vi.fn(), recordLimit: vi.fn(),
  };
  return { ...deps, api: createFederatedRequests(deps) };
}

it('flushes each peer but copies no history for 500 settled outgoing requests (#4362)', async () => {
  const { api, store, delivery, flush } = setup();
  const requests = Array.from({ length: 500 }, (_, i) => request(i));
  await store.update(file => { file.requests = requests; file.news = { other: { ...request(501), machineId: 'other' } }; });
  const at = new Date().toISOString();
  await deliveries.update(file => {
    file.deliveries = requests.map(r => ({
      callId: r.deliveryId!, callerId: r.callerId, targetId: r.targetId, tool: 'hand_off_request', state: 'delivered',
      queuedAt: at, updatedAt: at, attempts: 1, payloadHash: r.id,
    }));
  });

  const clone = vi.spyOn(globalThis, 'structuredClone');
  await api.reconcile();
  expect(clone).not.toHaveBeenCalled();
  expect(delivery).not.toHaveBeenCalled();
  expect(flush.mock.calls).toEqual([['remote'], ['other']]);

  // A final report can arrive before transport confirmation. Re-read after
  // flushing, then query just that outstanding delivery, even on a busy store.
  flush.mockImplementationOnce(async () => {
    await store.update(file => { file.requests[499].delivery = 'accepted'; });
    await deliveries.update(file => { file.deliveries[499].state = 'queued'; });
    clone.mockClear();
  });
  await api.reconcile();
  expect(delivery).toHaveBeenCalledExactlyOnceWith('controller', 'call-499');
  expect(clone.mock.calls.length).toBeLessThanOrEqual(2);
  for (const [value] of clone.mock.calls) {
    expect(value).not.toHaveProperty('requests');
    expect(value).not.toHaveProperty('deliveries');
    if (Array.isArray(value)) expect(value).toHaveLength(1);
  }
  clone.mockRestore();
  await deliveries.update(file => { file.deliveries[499].state = 'delivered'; });
  await api.reconcile();
  expect(store.get().requests).toEqual(requests);
});

it('retains notice retries and checks for revoked incoming work even after final outcomes', async () => {
  const { store, present, api } = setup(false);
  await store.update(file => {
    file.requests = [
      { ...request(0), delivery: 'refused', noticePending: 'failure' },
      { ...request(1), direction: 'incoming', deliveryId: undefined },
    ];
  });
  await api.reconcile();
  expect(present).toHaveBeenCalledTimes(2);
  expect(store.get().requests.map(r => [r.noticePending, r.revocationNotified])).toEqual([[undefined, undefined], [undefined, true]]);
  await api.reconcile();
  expect(present).toHaveBeenCalledTimes(2);
});

it('isolates nested fields from callbacks and callers reading a single request', async () => {
  const { store, api, present } = setup();
  await store.update(file => { file.requests = [{ ...request(1), noticePending: 'failure' }]; });
  present.mockImplementationOnce(async (r: FederatedRequest) => { r.epoch.sender = 'changed'; });
  await api.reconcile();
  expect(present).toHaveBeenCalledOnce();
  const retained = await api.offer(origin.agentId, 'remote', 'recipient', 'job-1', 'Work');
  expect(retained.epoch.sender).toBe('here');
  retained.cause.depth = 999;
  expect(store.get().requests[0].cause.depth).toBe(0);
});
