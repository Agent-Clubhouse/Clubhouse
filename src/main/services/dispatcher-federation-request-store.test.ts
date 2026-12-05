import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.dir, isPackaged: false } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';
import { appLog } from './log-service';
import { createFederatedRequests, createFederationRequestStore, federationRecordActive } from './dispatcher-federation-requests';
import type { AnnexPeer } from '../../shared/types';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { _resetPairingBindingsForTesting, configurePairingBindings, retireEndedPairings } from './pairing-bindings';
beforeEach(() => { vi.clearAllMocks(); fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'federation-request-store-')); });
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(fixture.dir); });
describe('durable federation request records', () => {
  it('reloads committed pauses and rolls back a failed atomic save', async () => {
    const store = createFederationRequestStore();
    await store.update((f) => { f.paused.laptop = 'rate limit'; });
    expect(createFederationRequestStore().get().paused.laptop).toBe('rate limit');
    const write = vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('disk unavailable'));
    await expect(store.update((f) => { f.paused.laptop = 'changed'; })).rejects.toThrow();
    expect(store.get().paused.laptop).toBe('rate limit');
    write.mockRestore();
    expect(createFederationRequestStore().get().paused.laptop).toBe('rate limit');
  });
  it('durably preserves refusal/successor identity across reload and rolls back a failed successor admission (#3999)', async () => {
    const original = JSON.parse(fs.readFileSync(path.resolve('test/fixtures/dispatcher-federation/legacy-depth-trip.json'), 'utf8')).requests[0] as FederatedRequest;
    Object.assign(original, { id: 'old-refusal', direction: 'outgoing', callerId: 'controller', machineId: 'remote', targetId: 'receiver', originRequestId: 'local-request', localRequestId: 'local-request', delivery: 'refused', outcome: 'under_way', reason: 'Retained refusal', deliveryUncertain: true });
    const store = createFederationRequestStore(); await store.update(file => { file.requests = [original]; });
    const send = vi.fn(async () => ({ deliveryId: 'inert-new-delivery' }));
    const service = (records: ReturnType<typeof createFederationRequestStore>) => createFederatedRequests({ store: records, now: () => original.createdAt,
      self: () => ({ ...original.origin, agentId: original.callerId }), authorized: () => true, epoch: () => original.epoch,
      send, delivery: () => undefined, createLocal: vi.fn(), present: vi.fn(), record: vi.fn(), recordLimit: vi.fn(),
    });
    const submit = (api: ReturnType<typeof service>, of: string, intentId: string) => api.offer('controller', 'remote', 'receiver', original.originRequestId, original.text, undefined, { of, intentId });
    const next = await submit(service(store), original.id, 'explicit-intent');
    const reloaded = createFederationRequestStore();
    expect(reloaded.get().requests[0]).toMatchObject({ id: original.id, delivery: 'refused', reason: 'Retained refusal', deliveryUncertain: true, successorId: next.id });
    expect((await submit(service(reloaded), original.id, 'explicit-intent')).id).toBe(next.id);
    expect(send).toHaveBeenCalledTimes(1);
    await reloaded.update(file => { file.requests.find(r => r.id === next.id)!.delivery = 'refused'; });
    const fail = vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('injected disk failure'));
    await expect(submit(service(reloaded), next.id, 'another-intent')).rejects.toThrow(); fail.mockRestore();
    expect(send).toHaveBeenCalledTimes(1);
    expect(reloaded.get().requests.find(r => r.id === next.id)?.successorId).toBeUndefined();
    expect(createFederationRequestStore().get().requests).toEqual(reloaded.get().requests);
  });
  it.each(['legacy-depth-trip.json', 'legacy-resource-trips.json'])('lifts only exact legacy automatic trips from %s and persists them once', async (fixtureName) => {
    const filename = path.join(fixture.dir, 'dispatcher-federation-requests.json');
    const before = JSON.parse(fs.readFileSync(path.resolve('test/fixtures/dispatcher-federation', fixtureName), 'utf8'));
    fs.writeFileSync(filename, JSON.stringify(before));
    const store = createFederationRequestStore();
    expect(store.get().paused).toEqual({ human: 'Paused by the person', unknown: 'An unknown pause' });
    await store.ready?.(); await store.ready?.();
    const after = createFederationRequestStore().get();
    expect(after.requests).toEqual(before.requests); expect(after.news).toEqual(before.news);
    expect(after.crossings).toEqual(before.crossings);
    for (const machine of ['laptop', 'queue-peer']) {
      expect(after.pauseNotices?.[machine]).toBeUndefined(); expect(after.pauseEpochs?.[machine]).toBeUndefined();
    }
    expect(after.pauseNotices?.human).toEqual(before.pauseNotices.human);
    expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual(after);
    expect(vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Retired Dispatcher limit pause cleared')).toHaveLength(1);
  });
  it('repairs only legacy positive integer depth overflow and persists one state-only log', async () => {
    const before = JSON.parse(fs.readFileSync(path.resolve('test/fixtures/dispatcher-federation/legacy-depth-trip.json'), 'utf8'));
    before.paused = { human: 'Paused by the person' };
    before.requests[0].cause.depth = Number.MAX_SAFE_INTEGER + 1;
    before.news.laptop.cause.depth = Number.MAX_SAFE_INTEGER + 1;
    before.pendingNews = { old: structuredClone(before.news.laptop) };
    before.requests[0].replyPrompts = [{ revision: 1, outcome: 'under_way', text: 'Old report', state: 'pending', cause: { rootId: 'old-root', depth: Number.MAX_SAFE_INTEGER + 1 } }];
    fs.writeFileSync(path.join(fixture.dir, 'dispatcher-federation-requests.json'), JSON.stringify(before));
    const store = createFederationRequestStore();
    expect(store.get().requests[0].cause.depth).toBe(Number.MAX_SAFE_INTEGER);
    await store.ready?.(); await store.ready?.();
    const reloaded = createFederationRequestStore().get();
    expect(reloaded.requests[0]).toMatchObject({ id: before.requests[0].id, text: before.requests[0].text, cause: { depth: Number.MAX_SAFE_INTEGER }, replyPrompts: [{ cause: { depth: Number.MAX_SAFE_INTEGER } }] });
    expect(reloaded.news?.laptop.cause.depth).toBe(Number.MAX_SAFE_INTEGER);
    expect(reloaded.pendingNews?.old.cause.depth).toBe(Number.MAX_SAFE_INTEGER);
    expect(reloaded.paused).toEqual(before.paused);
    expect(vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Dispatcher tracing depth metadata repaired')).toEqual([
      ['core:dispatcher', 'info', 'Dispatcher tracing depth metadata repaired', { meta: { state: 'federation_depth_metadata_repaired' } }],
    ]);
  });
  it('loads and persists tracing depths beyond eight without changing history', async () => {
    const before = JSON.parse(fs.readFileSync(path.resolve('test/fixtures/dispatcher-federation/legacy-depth-trip.json'), 'utf8'));
    before.paused = {}; before.pauseNotices = {}; before.requests[0].cause.depth = 1000;
    fs.writeFileSync(path.join(fixture.dir, 'dispatcher-federation-requests.json'), JSON.stringify(before));
    const store = createFederationRequestStore(); expect(store.get().requests[0].cause.depth).toBe(1000);
    await store.update(() => {}); expect(createFederationRequestStore().get().requests).toEqual(before.requests);
  });
  it('rejects a changed authorization at the atomic commit barrier', async () => {
    const store = createFederationRequestStore();
    let current = true;
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => { const handle = await open(...args); current = false; return handle; });
    await expect(store.update((f) => { f.paused.laptop = 'old pairing'; }, () => current)).rejects.toThrow('authorization changed');
    expect(store.get().paused).toEqual({});
  });
  it('loads old v1 request, reply, news and paused records without changing saved depths or bytes', () => {
    const request: FederatedRequest = {
      id: 'old-request', direction: 'incoming', machineId: 'laptop', callerId: 'controller', targetId: 'controller',
      origin: { machineId: 'laptop', machineName: 'Laptop', agentId: 'peer-controller', agentName: 'Dispatcher' },
      originRequestId: 'old-local', localRequestId: 'remote-old', text: 'Old work',
      cause: { rootId: 'old-root', depth: 7, parentId: 'old-parent' }, epoch: { sender: 'self-pair', receiver: 'peer-pair' },
      createdAt: 1, expiresAt: 2, delivery: 'delivered', outcome: 'under_way', revision: 1, receivedRevision: 0, duplicates: 3,
      replies: [{ revision: 1, outcome: 'under_way', text: 'Old progress', deliveryId: 'old-reply', delivery: 'delivered' }],
    };
    const value = { version: 1, requests: [request], paused: { laptop: 'Paused by the person' }, crossings: {}, news: { laptop: { ...request, localRequestId: '', cause: { rootId: 'old-news', depth: 6 } } } };
    const raw = JSON.stringify(value, null, 2);
    const filename = path.join(fixture.dir, 'dispatcher-federation-requests.json'); fs.writeFileSync(filename, raw);
    expect(createFederationRequestStore().get()).toEqual(value);
    expect(fs.readFileSync(filename, 'utf8')).toBe(raw);
  });
  it.each(['null', '{"version":1}', '{"version":1,"requests":[{}],"paused":{},"crossings":{}}'])('fails closed for unreadable records: %s', async (raw) => {
    fs.writeFileSync(path.join(fixture.dir, 'dispatcher-federation-requests.json'), raw);
    const store = createFederationRequestStore();
    expect(() => store.get()).toThrow('unreadable');
    await expect(store.update(() => {})).rejects.toThrow('unreadable');
    expect(fs.readFileSync(path.join(fixture.dir, 'dispatcher-federation-requests.json'), 'utf8')).toBe(raw);
  });
});

describe('federation requests admitted under a pairing that has since ended', () => {
  afterEach(() => { _resetPairingBindingsForTesting(); });
  it('stay saved but are not sent again, and are bound only when admitted', async () => {
    const make = () => freshSavedPairing({ fingerprint: 'REMOTE', publicKey: 'k', alias: 'Remote', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
    let peer = make();
    configurePairingBindings({ peer: (fp) => fp === 'remote' ? peer : undefined, approved: () => true, self: () => 'here', file: () => undefined });
    const store = createFederationRequestStore();
    let fail = true;
    const send = vi.fn(async () => { if (fail) throw new Error('offline'); return { deliveryId: 'later' }; });
    const api = createFederatedRequests({ store, now: () => 1_000_000, self: () => ({ machineId: 'here', machineName: 'here', agentId: 'controller', agentName: 'Dispatcher' }),
      authorized: () => true, epoch: () => ({ sender: 'pair-a', receiver: 'pair-b' }), send, delivery: () => undefined, createLocal: vi.fn(), present: vi.fn(), record: vi.fn(), recordLimit: vi.fn(), fault: vi.fn() });
    const request = await api.offer('controller', 'remote', 'receiver', 'local-request', 'Inspect the project.');
    expect(federationRecordActive(request)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const next = make(); retireEndedPairings([peer], [next]); peer = next;
    fail = false;
    await api.reconcile();
    expect(send).toHaveBeenCalledTimes(1);
    expect(federationRecordActive(request)).toBe(false);
    expect(createFederationRequestStore().get().requests.map((r) => r.id)).toEqual([request.id]);
  });

  it('survive expiry and a later unrelated admission, with their news', async () => {
    const make = (fp: string) => freshSavedPairing({ fingerprint: fp.toUpperCase(), publicKey: 'k', alias: fp, pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
    let remote = make('remote');
    const other = make('other');
    configurePairingBindings({ peer: (fp) => fp === 'remote' ? remote : fp === 'other' ? other : undefined, approved: () => true, self: () => 'here', file: () => undefined });
    const store = createFederationRequestStore();
    let now = 1_000_000;
    const api = createFederatedRequests({ store, now: () => now, self: () => ({ machineId: 'here', machineName: 'here', agentId: 'controller', agentName: 'Dispatcher' }),
      authorized: () => true, authorizedNews: () => true, epoch: () => ({ sender: 'pair-a', receiver: 'pair-b' }), send: vi.fn(async () => ({ deliveryId: 'sent' })), delivery: () => undefined,
      createLocal: vi.fn(), present: vi.fn(), record: vi.fn(), recordLimit: vi.fn(), fault: vi.fn() });
    const request = await api.offer('controller', 'remote', 'receiver', 'local-request', 'Inspect the project.');
    const origin = (machineId: string) => ({ machineId, machineName: machineId, agentId: 'their-controller', agentName: 'Dispatcher' });
    const news = await api.news(origin('remote'), 'controller', { rootId: 'remote-news', depth: 1 }, {});
    const pendingIds = () => Object.values(createFederationRequestStore().get().pendingNews ?? {}).map((r) => r.id);
    expect(pendingIds()).toContain(news.id);
    // The pairing with "remote" ends; long after everything would have expired, unrelated work is admitted.
    const next = make('remote'); retireEndedPairings([remote], [next]); remote = next;
    now += 30 * 24 * 60 * 60_000;
    await api.offer('controller', 'other', 'receiver', 'other-request', 'Something else.');
    await api.news(origin('other'), 'controller', { rootId: 'other-news', depth: 1 }, {});
    const saved = createFederationRequestStore().get();
    expect(saved.requests.map((r) => r.id)).toContain(request.id);
    expect(pendingIds()).toContain(news.id);
    expect(federationRecordActive(request)).toBe(false);
  });
});
