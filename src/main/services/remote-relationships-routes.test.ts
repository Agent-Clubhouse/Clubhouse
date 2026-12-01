import { beforeEach, expect, it, vi } from 'vitest';
import { RELATIONSHIP_LIMITS, type RelationshipAdmission, type RelationshipView } from '../../shared/remote-relationships';
import { RemoteRelationships, RelationshipError, type RelationshipDependencies } from './remote-relationships';
import { dispatchRelationshipRoute, RELATIONSHIP_REQUEST_MAX_BYTES, type RelationshipAuthority, type RelationshipRouteRequest } from './remote-relationships-routes';

const selection = { projectId: 'registered', agentId: 'selected' };
const action = { kind: 'set-tools', fromId: 'selected', toId: 'other', allow: ['get_status'] };
const view: Omit<RelationshipView, 'epoch' | 'readToken'> = {
  version: 1, revision: 'original-revision', selection, agentName: 'Selected', complete: true, unreadable: [], candidates: [],
  directions: [{ fromId: 'selected', toId: 'other', fromName: 'Selected', toName: 'Other', sources: ['card_link'], bound: true,
    allow: ['get_status'], editableTools: true, editableWake: true, removable: ['card_link'] }],
};
let service: RemoteRelationships;
let deps: RelationshipDependencies;
let owner: string;
let generation: number;
let live: boolean;
let effects: number;
let elapsed: number;
let capture: ReturnType<typeof vi.fn<() => RelationshipAuthority>>;
const request = (operation: RelationshipRouteRequest['operation'], input?: unknown): RelationshipRouteRequest => ({
  operation, readBody: vi.fn(async () => Buffer.from(JSON.stringify(input))),
});
const route = (req: RelationshipRouteRequest) => dispatchRelationshipRoute(service, req, capture);
async function read() {
  const result = await route({ ...request('view'), query: new URLSearchParams(selection) });
  expect(result.status).toBe(200);
  return result.body as RelationshipView;
}
async function admit() {
  const result = await route(request('admit', { selection, readToken: (await read()).readToken, action }));
  expect(result.status).toBe(200);
  return result.body as RelationshipAdmission;
}
const status = (admission: RelationshipAdmission) => route({ ...request('status'), id: admission.id,
  query: new URLSearchParams({ version: '1', epoch: admission.epoch, expiresAt: String(admission.expiresAt), token: admission.token }) });
beforeEach(() => {
  owner = 'original-effective-session'; generation = 1; live = true; effects = 0; elapsed = 0;
  capture = vi.fn(() => {
    const originalOwner = owner, originalGeneration = generation;
    return { owner: originalOwner, current: () => {
      if (!live || generation !== originalGeneration || owner !== originalOwner) throw new RelationshipError('original_pairing_retired', 403);
    } };
  });
  deps = { read: vi.fn(async () => structuredClone(view)), prepare: vi.fn(async () => {}),
    commit: vi.fn(async (_s, _a, _v, fence) => { await fence.prepare(); fence.check(); effects++; return { changed: true }; }) };
  service = new RemoteRelationships(deps, () => 100000, () => elapsed);
});

it('captures before I/O and carries one exact read/admission through submit and read-only status', async () => {
  const admission = await admit(); expect(effects).toBe(0);
  expect(await route(request('submit', { admission }))).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: { state: 'completed', changed: true } });
  expect(await status(admission)).toMatchObject({ status: 200, body: { state: 'completed', changed: true } });
  expect(effects).toBe(1);
  const capabilityRequest = request('capabilities');
  expect(await route(capabilityRequest)).toMatchObject({ status: 200, body: { version: 1, feature: 'relationship-controls', epoch: service.epoch } });
  expect(capabilityRequest.readBody).not.toHaveBeenCalled();
});

it.each(['null', 'true', '0', '"primitive"', '[]', '{'])('answers invalid JSON shape %s once with structured 400 and no model effect', async text => {
  const result = await route({ ...request('submit'), readBody: async () => Buffer.from(text) });
  expect(result).toEqual({ status: 400, headers: { 'cache-control': 'no-store' }, body: { error: 'invalid_relationship_request' } });
  expect(deps.read).not.toHaveBeenCalled(); expect(effects).toBe(0);
});

it('enforces bounded receiving and rejects duplicate or extra query/body fields without effects', async () => {
  const oversized = request('submit'); oversized.readBody = vi.fn(async () => Buffer.alloc(RELATIONSHIP_REQUEST_MAX_BYTES + 1));
  expect(await route(oversized)).toMatchObject({ status: 413 });
  expect(oversized.readBody).toHaveBeenCalledExactlyOnceWith(RELATIONSHIP_REQUEST_MAX_BYTES);
  expect(await route({ ...request('submit'), readBody: async () => { throw Object.assign(new Error('private'), { code: 'too_large' }); } })).toMatchObject({ status: 413 });
  expect(await route({ ...request('view'), query: new URLSearchParams('agentId=selected&agentId=other&projectId=registered') })).toMatchObject({ status: 400 });
  expect(await route(request('submit', { admission: {}, replay: true }))).toMatchObject({ status: 400 });
  expect(effects).toBe(0);
});

it('captures once before deferred body receipt and never adopts replacement effective pairing at dispatch', async () => {
  const admission = await admit(); capture.mockClear();
  let release!: (bytes: Buffer) => void;
  const readBody = vi.fn(() => new Promise<Buffer>(resolve => { release = resolve; }));
  const pending = route({ ...request('submit'), readBody });
  expect(capture).toHaveBeenCalledOnce(); expect(readBody).toHaveBeenCalledOnce();
  generation++; owner = 'replacement-effective-saved';
  release(Buffer.from(JSON.stringify({ admission })));
  expect(await pending).toMatchObject({ status: 403, body: { error: 'relationship_authorization_revoked' } });
  expect(capture).toHaveBeenCalledOnce(); expect(effects).toBe(0);
});

it('refuses an old read under a new effective owner even when the host state is unchanged', async () => {
  const old = await read(); owner = 'same-pin-new-registration'; generation++;
  expect(await route(request('admit', { selection, readToken: old.readToken, action }))).toMatchObject({ status: 403, body: { error: 'relationship_owner_changed' } });
  expect(effects).toBe(0);
});

it('withholds a retired scope late read instead of returning host-private rows', async () => {
  let release!: () => void;
  vi.mocked(deps.read).mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { ...view, agentName: 'PRIVATE_RETIRED_HOST' };
  });
  const pending = route({ ...request('view'), query: new URLSearchParams(selection) });
  generation++; release();
  const result = await pending;
  expect(result.status).toBe(403); expect(JSON.stringify(result)).not.toContain('PRIVATE_RETIRED_HOST'); expect(effects).toBe(0);
});

it('reserves before deferred discovery so a second POST returns healthy pending without a second effect', async () => {
  const admission = await admit();
  let release!: () => void;
  vi.mocked(deps.read).mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve; }); return structuredClone(view);
  });
  const first = route(request('submit', { admission }));
  expect(await route(request('submit', { admission }))).toMatchObject({ status: 202, body: { state: 'pending' } });
  release(); expect(await first).toMatchObject({ status: 200, body: { state: 'completed' } }); expect(effects).toBe(1);
});

it('checks original authority after final preparation, immediately before the inert writer effect', async () => {
  const admission = await admit();
  vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
    await fence.prepare(); generation++; fence.check(); effects++; return { changed: true };
  });
  expect(await route(request('submit', { admission }))).toMatchObject({ status: 403 }); expect(effects).toBe(0);
});

it('keeps a lost post-effect result unknown and status-only after a fresh connection under the same pairing', async () => {
  const admission = await admit();
  vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
    await fence.prepare(); fence.check(); effects++; live = false; return { changed: true };
  });
  expect(await route(request('submit', { admission }))).toMatchObject({ status: 403, body: { error: 'relationship_authorization_revoked' } });
  live = true;
  expect(await status(admission)).toMatchObject({ status: 200, body: { state: 'unknown' } });
  expect(await route(request('submit', { admission }))).toMatchObject({ status: 200, body: { state: 'unknown' } });
  expect(effects).toBe(1);
});

it('status needs neither an existing target nor a new registry read and cannot revive an expired intent', async () => {
  const admission = await admit(); await route(request('submit', { admission }));
  vi.mocked(deps.read).mockClear().mockRejectedValue(new Error('target-deleted'));
  expect(await status(admission)).toMatchObject({ body: { state: 'completed' } });
  elapsed += RELATIONSHIP_LIMITS.receiptMs;
  expect(await status(admission)).toMatchObject({ body: { state: 'unknown' } });
  expect(await route(request('submit', { admission }))).toMatchObject({ body: { state: 'refused', code: 'relationship_admission_expired', notDispatched: true } });
  expect(deps.read).not.toHaveBeenCalled(); expect(effects).toBe(1);
});

it('refuses restart witnesses and never discloses private capture or host errors', async () => {
  const admission = await admit(); service = new RemoteRelationships(deps);
  expect(await status(admission)).toMatchObject({ status: 409, body: { error: 'invalid_relationship_admission' } });
  capture.mockImplementationOnce(() => { throw new Error('PRIVATE_CAPTURE'); });
  expect(await route(request('capabilities'))).toEqual({ status: 403, headers: { 'cache-control': 'no-store' }, body: { error: 'relationship_authorization_revoked' } });
  vi.mocked(deps.read).mockRejectedValueOnce(new Error('PRIVATE_STORAGE_PATH'));
  const result = await route({ ...request('view'), query: new URLSearchParams(selection) });
  expect(result).toMatchObject({ status: 503, body: { error: 'relationship_request_unconfirmed' } }); expect(effects).toBe(0);
});
