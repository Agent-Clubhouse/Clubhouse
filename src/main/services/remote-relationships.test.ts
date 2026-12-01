import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RELATIONSHIP_LIMITS as LIMIT, type RelationshipAction, type RelationshipView } from '../../shared/remote-relationships';
import { RemoteRelationships, RelationshipError, type RelationshipDependencies } from './remote-relationships';

const selection = { projectId: 'p1', agentId: 'a1' };
const action: RelationshipAction = { kind: 'set-tools', fromId: 'a1', toId: 'a2', allow: ['get_status'] };
const connect: RelationshipAction = { kind: 'connect', targetId: 'a3', twoWay: false, allow: ['get_status'], allowBack: [] };
let view: Omit<RelationshipView, 'epoch' | 'readToken'>;
let deps: RelationshipDependencies;
let service: RemoteRelationships;
let wall: number;
let elapsed: number;
let authorized: boolean;
let effects: number;
const current = () => { if (!authorized) throw new RelationshipError('original_pairing_retired', 403); };
async function admit(owner: string, change: RelationshipAction) {
  const observed = await service.read(owner, selection, current);
  return service.admit(owner, selection, observed.readToken, change, current);
}
beforeEach(() => {
  wall = 100000; elapsed = 0; authorized = true; effects = 0;
  view = { version: 1, revision: 'rev1', selection, agentName: 'One', complete: true, unreadable: [],
    candidates: [{ id: 'a3', name: 'Three', projectId: 'p2' }],
    directions: [{ fromId: 'a1', toId: 'a2', fromName: 'One', toName: 'Two', sources: ['card_link', 'helper'],
      allow: ['get_status', 'send_message'], bound: true, editableTools: true, editableWake: false, removable: ['card_link'] }] };
  deps = {
    read: vi.fn(async () => structuredClone(view)),
    prepare: vi.fn(async original => { if (original.revision !== view.revision) throw new RelationshipError('relationship_revision_changed'); }),
    commit: vi.fn(async (_selection, _action, _original, fence) => {
      await fence.prepare(); fence.check(); effects++; return { changed: true };
    }),
  };
  service = new RemoteRelationships(deps, () => wall, () => elapsed);
});

describe('remote personal relationship operation model (inert effects)', () => {
  it('admits without effect and submits one exact host-issued intent once', async () => {
    const admission = await admit('effective-pairing', action);
    expect(effects).toBe(0);
    expect(await service.submit('effective-pairing', admission, current)).toEqual({ state: 'completed', changed: true });
    expect(await service.submit('effective-pairing', admission, current)).toEqual({ state: 'completed', changed: true });
    expect(effects).toBe(1);
    expect(deps.commit).toHaveBeenCalledWith(selection, action, expect.objectContaining({ revision: 'rev1' }), expect.objectContaining({ prepare: expect.any(Function), check: expect.any(Function) }));
  });
  it('binds the same signed intent to the original effective pairing and process', async () => {
    const admission = await admit('session-pairing', action);
    await expect(service.submit('saved-pairing-shadow', admission, current)).rejects.toMatchObject({ code: 'relationship_owner_changed', status: 403 });
    const replacement = new RemoteRelationships(deps, () => wall, () => elapsed);
    await expect(replacement.submit('session-pairing', admission, current)).rejects.toMatchObject({ code: 'invalid_relationship_admission' });
    expect(effects).toBe(0);
  });
  it('refuses a read from the old pairing before admitting unchanged host state under a replacement owner', async () => {
    const old = await service.read('original-session-pairing', selection, current);
    await expect(service.admit('new-saved-pairing', selection, old.readToken, action, current)).rejects.toMatchObject({ code: 'relationship_owner_changed' });
    expect(effects).toBe(0);
  });
  it('does not accept a read token as a mutation ticket or revive an expired read', async () => {
    const old = await service.read('owner', selection, current);
    await expect(service.submit('owner', { version: 1, epoch: service.epoch, id: 'forged', expiresAt: 0, token: old.readToken }, current)).rejects.toMatchObject({ code: 'invalid_relationship_admission' });
    elapsed = LIMIT.admissionMs;
    await expect(service.admit('owner', selection, old.readToken, action, current)).rejects.toMatchObject({ code: 'relationship_read_expired' });
    expect(effects).toBe(0);
  });
  it('rejects changed admission content and does not trust a renderer UUID', async () => {
    const admission = await admit('owner', action);
    await expect(service.submit('owner', { ...admission, id: 'different' }, current)).rejects.toMatchObject({ code: 'relationship_owner_changed' });
    await expect(service.submit('owner', { ...admission, token: admission.token + 'x' }, current)).rejects.toMatchObject({ code: 'invalid_relationship_admission' });
    expect(effects).toBe(0);
  });
  it('reserves before awaited discovery so a concurrent duplicate is pending, not a second write', async () => {
    const admission = await admit('owner', action);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(deps.read).mockImplementationOnce(async () => { await wait; return structuredClone(view); });
    const first = service.submit('owner', admission, current);
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'pending' });
    release(); await first; expect(effects).toBe(1);
  });
  it('serializes distinct cooperating intents for the same pair and refuses the stale second review', async () => {
    const firstTicket = await admit('owner', action);
    const secondTicket = await admit('owner', action);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
      await wait; await fence.prepare(); fence.check(); effects++; view.revision = 'rev2'; return { changed: true };
    });
    const first = service.submit('owner', firstTicket, current);
    const second = service.submit('owner', secondTicket, current);
    await vi.waitFor(() => expect(deps.commit).toHaveBeenCalledOnce());
    release(); await first;
    expect(await second).toEqual({ state: 'refused', code: 'relationship_revision_changed', notDispatched: true });
    expect(effects).toBe(1);
  });
  it('refuses a stale definition at both review/admission and submission', async () => {
    const stale = await service.read('owner', selection, current);
    view.revision = 'newer';
    await expect(service.admit('owner', selection, stale.readToken, action, current)).rejects.toMatchObject({ code: 'relationship_revision_changed' });
    view.revision = 'rev1';
    const admission = await admit('owner', action);
    view.revision = 'newer';
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'refused', code: 'relationship_revision_changed', notDispatched: true });
    expect(effects).toBe(0);
  });
  it('checks original authority after deferred preparation immediately before the modeled effect', async () => {
    const admission = await admit('owner', action);
    vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
      await fence.prepare(); authorized = false; fence.check(); effects++; return { changed: true };
    });
    await expect(service.submit('owner', admission, current)).rejects.toMatchObject({ code: 'original_pairing_retired' });
    expect(effects).toBe(0);
  });
  it('keeps an ambiguous post-effect failure status-only, even if the caller submits the old ticket again', async () => {
    const admission = await admit('owner', action);
    vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
      await fence.prepare(); fence.check(); effects++; throw new Error('reply lost after write');
    });
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'unknown' });
    for (let i = 0; i < 2; i++) expect(service.status('owner', admission, current)).toEqual({ state: 'unknown' });
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'unknown' });
    expect(effects).toBe(1);
  });
  it('never reopens an expired intent after its completed receipt is forgotten or time rolls back', async () => {
    const admission = await admit('owner', action);
    await service.submit('owner', admission, current);
    elapsed += LIMIT.receiptMs;
    expect(service.status('owner', admission, current)).toEqual({ state: 'unknown' });
    wall -= LIMIT.receiptMs * 2;
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'refused', code: 'relationship_admission_expired', notDispatched: true });
    expect(effects).toBe(1);
  });
  it('requires distinct explicit submission after fresh review of unknown state', async () => {
    const old = await admit('owner', action);
    await service.submit('owner', old, current);
    elapsed += LIMIT.receiptMs;
    expect(service.status('owner', old, current)).toEqual({ state: 'unknown' });
    const fresh = await service.read('owner', selection, current);
    const next = await service.admit('owner', selection, fresh.readToken, action, current);
    expect(next.id).not.toBe(old.id); expect(effects).toBe(1);
    await service.submit('owner', next, current);
    expect(effects).toBe(2);
  });
  it('does not let removing a personal source remove an inherited helper source', async () => {
    const removal: RelationshipAction = { kind: 'remove-source', fromId: 'a1', toId: 'a2', source: 'card_link' };
    const admission = await admit('owner', removal);
    vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
      await fence.prepare(); fence.check(); view.directions[0].sources = ['helper']; effects++; return { changed: true };
    });
    await service.submit('owner', admission, current);
    expect((await service.read('owner', selection, current)).directions[0].sources).toEqual(['helper']);
    expect(effects).toBe(1);
  });
  it('rejects inherited source removal, foreign selected pairs, and owned Wake changes', async () => {
    await expect(admit('owner', { ...action, allow: ['wake_agent'] })).rejects.toMatchObject({ code: 'wake_owned_by_relationship' });
    await expect(admit('owner', { ...action, fromId: 'foreign', toId: 'other' })).rejects.toMatchObject({ code: 'wrong_selected_agent' });
    await expect(admit('owner', { kind: 'remove-source', fromId: 'a1', toId: 'a2', source: 'user_link' })).rejects.toMatchObject({ code: 'source_not_personal' });
    expect(effects).toBe(0);
  });
  it('refuses connection creation on incomplete source inventory, as the local writer does', async () => {
    view.unreadable = ['canvas-wires'];
    await expect(admit('owner', connect)).rejects.toMatchObject({ code: 'connection_inventory_incomplete' });
    expect(effects).toBe(0);
  });
  it('refuses a commit adapter that never runs the supplied original fence', async () => {
    const admission = await admit('owner', action);
    vi.mocked(deps.commit).mockResolvedValueOnce({ changed: true });
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'unknown' });
  });
});
