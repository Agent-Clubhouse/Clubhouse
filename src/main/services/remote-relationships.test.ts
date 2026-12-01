import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RELATIONSHIP_LIMITS as LIMIT, type RelationshipAction, type RelationshipView } from '../../shared/remote-relationships';
import { RemoteRelationships, RelationshipError, type RelationshipDependencies } from './remote-relationships';

const selection = { projectId: 'p1', agentId: 'a1' };
const action: RelationshipAction = { kind: 'set-tools', fromId: 'a1', toId: 'a2', allow: ['get_status'] };
const connect: RelationshipAction = { kind: 'connect', targetId: 'a3', twoWay: false, allow: ['get_status'], allowBack: [] };
let view: Omit<RelationshipView, 'epoch'>;
let deps: RelationshipDependencies;
let service: RemoteRelationships;
let wall: number;
let elapsed: number;
let authorized: boolean;
let effects: number;
const current = () => { if (!authorized) throw new RelationshipError('original_pairing_retired', 403); };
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
    const admission = await service.admit('effective-pairing', selection, 'rev1', action, current);
    expect(effects).toBe(0);
    expect(await service.submit('effective-pairing', admission, current)).toEqual({ state: 'completed', changed: true });
    expect(await service.submit('effective-pairing', admission, current)).toEqual({ state: 'completed', changed: true });
    expect(effects).toBe(1);
    expect(deps.commit).toHaveBeenCalledWith(selection, action, expect.objectContaining({ revision: 'rev1' }), expect.objectContaining({ prepare: expect.any(Function), check: expect.any(Function) }));
  });
  it('binds the same signed intent to the original effective pairing and process', async () => {
    const admission = await service.admit('session-pairing', selection, 'rev1', action, current);
    await expect(service.submit('saved-pairing-shadow', admission, current)).rejects.toMatchObject({ code: 'relationship_owner_changed', status: 403 });
    const replacement = new RemoteRelationships(deps, () => wall, () => elapsed);
    await expect(replacement.submit('session-pairing', admission, current)).rejects.toMatchObject({ code: 'invalid_relationship_admission' });
    expect(effects).toBe(0);
  });
  it('rejects changed admission content and does not trust a renderer UUID', async () => {
    const admission = await service.admit('owner', selection, 'rev1', action, current);
    await expect(service.submit('owner', { ...admission, id: 'different' }, current)).rejects.toMatchObject({ code: 'relationship_owner_changed' });
    await expect(service.submit('owner', { ...admission, token: admission.token + 'x' }, current)).rejects.toMatchObject({ code: 'invalid_relationship_admission' });
    expect(effects).toBe(0);
  });
  it('reserves before awaited discovery so a concurrent duplicate is pending, not a second write', async () => {
    const admission = await service.admit('owner', selection, 'rev1', action, current);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(deps.read).mockImplementationOnce(async () => { await wait; return structuredClone(view); });
    const first = service.submit('owner', admission, current);
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'pending' });
    release(); await first; expect(effects).toBe(1);
  });
  it('serializes distinct cooperating intents for the same pair and refuses the stale second review', async () => {
    const firstTicket = await service.admit('owner', selection, 'rev1', action, current);
    const secondTicket = await service.admit('owner', selection, 'rev1', action, current);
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
    await expect(service.admit('owner', selection, 'older', action, current)).rejects.toMatchObject({ code: 'relationship_revision_changed' });
    const admission = await service.admit('owner', selection, 'rev1', action, current);
    view.revision = 'newer';
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'refused', code: 'relationship_revision_changed', notDispatched: true });
    expect(effects).toBe(0);
  });
  it('checks original authority after deferred preparation immediately before the modeled effect', async () => {
    const admission = await service.admit('owner', selection, 'rev1', action, current);
    vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
      await fence.prepare(); authorized = false; fence.check(); effects++; return { changed: true };
    });
    await expect(service.submit('owner', admission, current)).rejects.toMatchObject({ code: 'original_pairing_retired' });
    expect(effects).toBe(0);
  });
  it('keeps an ambiguous post-effect failure status-only, even if the caller submits the old ticket again', async () => {
    const admission = await service.admit('owner', selection, 'rev1', action, current);
    vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
      await fence.prepare(); fence.check(); effects++; throw new Error('reply lost after write');
    });
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'unknown' });
    for (let i = 0; i < 2; i++) expect(service.status('owner', admission, current)).toEqual({ state: 'unknown' });
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'unknown' });
    expect(effects).toBe(1);
  });
  it('never reopens an expired intent after its completed receipt is forgotten or time rolls back', async () => {
    const admission = await service.admit('owner', selection, 'rev1', action, current);
    await service.submit('owner', admission, current);
    elapsed += LIMIT.receiptMs;
    expect(service.status('owner', admission, current)).toEqual({ state: 'unknown' });
    wall -= LIMIT.receiptMs * 2;
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'refused', code: 'relationship_admission_expired', notDispatched: true });
    expect(effects).toBe(1);
  });
  it('requires distinct explicit submission after fresh review of unknown state', async () => {
    const old = await service.admit('owner', selection, 'rev1', action, current);
    await service.submit('owner', old, current);
    elapsed += LIMIT.receiptMs;
    expect(service.status('owner', old, current)).toEqual({ state: 'unknown' });
    const fresh = await service.read(selection, current);
    const next = await service.admit('owner', selection, fresh.revision, action, current);
    expect(next.id).not.toBe(old.id); expect(effects).toBe(1);
    await service.submit('owner', next, current);
    expect(effects).toBe(2);
  });
  it('does not let removing a personal source remove an inherited helper source', async () => {
    const removal: RelationshipAction = { kind: 'remove-source', fromId: 'a1', toId: 'a2', source: 'card_link' };
    const admission = await service.admit('owner', selection, 'rev1', removal, current);
    vi.mocked(deps.commit).mockImplementationOnce(async (_s, _a, _v, fence) => {
      await fence.prepare(); fence.check(); view.directions[0].sources = ['helper']; effects++; return { changed: true };
    });
    await service.submit('owner', admission, current);
    expect((await service.read(selection, current)).directions[0].sources).toEqual(['helper']);
    expect(effects).toBe(1);
  });
  it('rejects inherited source removal, foreign selected pairs, and owned Wake changes', async () => {
    await expect(service.admit('owner', selection, 'rev1', { ...action, allow: ['wake_agent'] }, current)).rejects.toMatchObject({ code: 'wake_owned_by_relationship' });
    await expect(service.admit('owner', selection, 'rev1', { ...action, fromId: 'foreign', toId: 'other' }, current)).rejects.toMatchObject({ code: 'wrong_selected_agent' });
    await expect(service.admit('owner', selection, 'rev1', { kind: 'remove-source', fromId: 'a1', toId: 'a2', source: 'user_link' }, current)).rejects.toMatchObject({ code: 'source_not_personal' });
    expect(effects).toBe(0);
  });
  it('refuses connection creation on incomplete source inventory, as the local writer does', async () => {
    view.unreadable = ['canvas-wires'];
    await expect(service.admit('owner', selection, 'rev1', connect, current)).rejects.toMatchObject({ code: 'connection_inventory_incomplete' });
    expect(effects).toBe(0);
  });
  it('refuses a commit adapter that never runs the supplied original fence', async () => {
    const admission = await service.admit('owner', selection, 'rev1', action, current);
    vi.mocked(deps.commit).mockResolvedValueOnce({ changed: true });
    expect(await service.submit('owner', admission, current)).toEqual({ state: 'unknown' });
  });
});
