import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('./group-project-management', () => ({ groupProjectDeletion: { executeReviewed: vi.fn() } }));
vi.mock('./group-project-host', () => ({ groupProjectHost: {} }));
vi.mock('./group-project-delete-inventory', () => ({ readGroupProjectDeletionInventory: vi.fn() }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: {} }));
vi.mock('./canvas-flush', () => ({ flushOpenCanvases: vi.fn() }));
import { createAnnexGroupDelete } from './annex-group-delete-host';
import { beforeGroupWriteEffect } from './group-project-write-authority';
import { GROUP_DELETE_STAGES, isGroupDeleteReceipt } from '../../shared/remote-group-delete';
const OWNER = JSON.stringify(['asker', 'pin', 'controller', 'pair-1', 1]);
const target = { groupProjectId: 'gp' }, live = () => {};
const engines: ReturnType<typeof createAnnexGroupDelete>[] = [];
afterEach(() => { for (const e of engines) e.operations.close(); engines.length = 0; });
function fixture() {
  let revision = 1, bindings = ['ada', 'bob'];
  const inventory = { groupProjectId: 'gp', members: ['Ada (ada)', 'Bob (bob)'], exclusions: [], canvases: [], actions: [], grants: [], messages: 1, topics: 1, machines: [], revisions: ['1', 'canvas', 'membership'] };
  const execute = vi.fn(async (_id, _inventory, hooks) => {
    for (const stage of GROUP_DELETE_STAGES) {
      hooks.check(); hooks.started(stage); beforeGroupWriteEffect('gp', stage);
      if (stage === 'bindings') bindings = [];
      hooks.completed(stage);
    }
  });
  const state = vi.fn(async () => {
    const original = revision;
    return { inventory: structuredClone(inventory), members: [{ address: 'ada', name: 'Ada' }, { address: 'bob', name: 'Bob' }], key: String(revision), bindings: () => [...bindings],
      check() { if (revision !== original) throw new Error('changed'); } };
  });
  const e = createAnnexGroupDelete({ state, execute, allowed: async () => true, flush: async () => ({ complete: true }) }); engines.push(e);
  async function review() { const read = await e.read(target, OWNER, 'asker', live); return (await e.operations.admit(OWNER, { target, revision: read.data.revision }, live)).data; }
  return { e, review, execute, state, change() { revision++; }, setBindings(next: string[]) { bindings = next; } };
}
describe('reviewed host group delete', () => {
  it('has one retained effect and GET-only outcomes bound to the original owner', async () => {
    const f = fixture(), admission = await f.review();
    expect(f.execute).not.toHaveBeenCalled();
    const result = await f.e.operations.submit(OWNER, { operation: admission.operation, admission: admission.admission }, live);
    expect(result.applied).toBe(true); expect(isGroupDeleteReceipt(result, target, admission.operation, admission.summary)).toBe(true);
    expect(result.result?.members).toEqual([{ address: 'ada', binding: 'observed_unbound' }, { address: 'bob', binding: 'observed_unbound' }]);
    expect(f.e.operations.status(OWNER, admission.operation, live)).toEqual(result);
    await f.e.operations.submit(OWNER, { operation: admission.operation, admission: admission.admission }, live);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(() => f.e.operations.status(OWNER.replace('pair-1', 'pair-2'), admission.operation, live)).toThrow('outcome_unknown');
  });
  it('a changed membership between review and effect causes zero native effects', async () => {
    const f = fixture(), admission = await f.review(); f.change();
    const result = await f.e.operations.submit(OWNER, { operation: admission.operation, admission: admission.admission }, live);
    expect(result.applied).toBe(false); expect(f.execute).not.toHaveBeenCalled();
  });
  it('rejects stale read, altered target and copied owner before admission', async () => {
    const f = fixture(), read = await f.e.read(target, OWNER, 'asker', live); f.change();
    await expect(f.e.operations.admit(OWNER, { target, revision: read.data.revision }, live)).rejects.toThrow('stale');
    await expect(f.e.operations.admit('another', { target, revision: read.data.revision }, live)).rejects.toThrow('stale');
    await expect(f.e.operations.admit(OWNER, { target, revision: read.data.revision, force: true }, live)).rejects.toThrow('invalid');
    expect(f.execute).not.toHaveBeenCalled();
  });
  it('partial member release reports each member honestly and never retries', async () => {
    const f = fixture();
    f.execute.mockImplementationOnce(async (_id, _inventory, hooks) => {
      hooks.check(); hooks.started('tombstone'); beforeGroupWriteEffect('gp', 'tombstone'); hooks.completed('tombstone');
      hooks.started('bindings'); f.setBindings(['bob']); throw new Error('second release failed');
    });
    const admission = await f.review(), commit = { operation: admission.operation, admission: admission.admission };
    const result = await f.e.operations.submit(OWNER, commit, live);
    expect(result.applied).toBeNull(); expect(result.result?.members).toEqual([{ address: 'ada', binding: 'observed_unbound' }, { address: 'bob', binding: 'unresolved' }]);
    expect(result.result?.stages.find(s => s.stage === 'bindings')?.state).toBe('unresolved');
    expect(isGroupDeleteReceipt(result, target, admission.operation, admission.summary)).toBe(true);
    f.e.operations.status(OWNER, admission.operation, live); await f.e.operations.submit(OWNER, commit, live);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });
  it('revoked original request before submit never enters native execution', async () => {
    const f = fixture(), admission = await f.review();
    await expect(f.e.operations.submit(OWNER, { operation: admission.operation, admission: admission.admission }, () => { throw new Error('retired'); })).rejects.toThrow('retired');
    expect(f.execute).not.toHaveBeenCalled();
  });
});
