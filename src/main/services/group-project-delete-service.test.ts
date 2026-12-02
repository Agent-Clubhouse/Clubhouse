import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  inventory: vi.fn(), canvas: vi.fn(), remove: vi.fn(), purge: vi.fn(), purgeActions: vi.fn(), begin: vi.fn(), finish: vi.fn(), pending: vi.fn(), exclusive: vi.fn(), exclusivePending: vi.fn(),
}));
vi.mock('./actions', () => ({ purgeGroupProjectActions: mocks.purgeActions }));
vi.mock('./group-project-host', () => ({ groupProjectHost: { exclusive: mocks.exclusive, beginDelete: mocks.begin, finishDelete: mocks.finish, listPendingDeletes: mocks.pending, exclusivePending: mocks.exclusivePending } }));
vi.mock('./group-project-delete-inventory', () => ({ readGroupProjectDeletionInventory: mocks.inventory }));
vi.mock('./group-project-canvas-inventory', () => ({ readGroupProjectCanvasInventory: mocks.canvas, removeGroupProjectFromCanvasInventory: mocks.remove }));
vi.mock('./connection-guidance', () => ({ purgeGroupProjectGuidance: mocks.purge }));
vi.mock('../telemetry/facade', () => ({ tel: { event: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./plugin-storage', () => ({ writeKeyWithinCanvasBarrier: vi.fn() }));
import { createLocalGroupProjectDeleteService } from './group-project-delete-service';
import { tel } from '../telemetry/facade';

const impact = { groupProjectId: 'gp', members: ['Ada'], exclusions: [], canvases: ['One', 'Two'], actions: [], grants: [], messages: 2, topics: 1, machines: [], revisions: ['3', 'canvas'] };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.inventory.mockImplementation(async () => structuredClone(impact));
  mocks.canvas.mockResolvedValue({ revision: 'canvas', entries: [] });
  mocks.remove.mockResolvedValue(undefined);
  mocks.purge.mockResolvedValue(undefined);
  mocks.purgeActions.mockResolvedValue(undefined);
  mocks.begin.mockResolvedValue({});
  mocks.finish.mockResolvedValue({});
  mocks.pending.mockResolvedValue([]);
  mocks.exclusivePending.mockImplementation(async (_id, callback) => callback());
  mocks.exclusive.mockImplementation(async (_id, callback) => callback({ seq: 3 }));
});

describe('local group project cascade', () => {
  it('checks the inventory under both guards before cleanup and host delete', async () => {
    const release = vi.fn();
    const service = createLocalGroupProjectDeleteService(release);
    const preview = await service.preview('gp', 7);
    await service.confirm('gp', 7, preview.token);
    expect(mocks.begin).toHaveBeenCalledBefore(mocks.remove);
    expect(tel.event).toHaveBeenCalledWith('clubhouse.group_project.deleted', []);
    expect(mocks.remove).toHaveBeenCalledBefore(mocks.finish);
    expect(mocks.purgeActions).toHaveBeenCalledWith('gp');
    expect(mocks.purgeActions).toHaveBeenCalledBefore(mocks.finish);
    expect(mocks.begin).toHaveBeenCalledWith('gp', { expectedSeq: 3, withinExclusive: true });
    expect(release).toHaveBeenCalledWith('gp');
  });

  it('does not write or delete if the canvas changes while acquiring the guards', async () => {
    const release = vi.fn();
    const service = createLocalGroupProjectDeleteService(release);
    const preview = await service.preview('gp', 7);
    mocks.canvas.mockResolvedValue({ revision: 'changed', entries: [] });
    await expect(service.confirm('gp', 7, preview.token)).rejects.toThrow('canvases changed');
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });
  it.each(['canvas', 'guidance', 'bindings', 'actions', 'finish'] as const)('recovers after %s fails following the tombstone', async (step) => {
    let pending = false;
    let fail = true;
    mocks.begin.mockImplementation(async () => { pending = true; });
    mocks.pending.mockImplementation(async () => pending ? [{ groupProjectId: 'gp' }] : []);
    mocks.remove.mockImplementation(async () => { if (step === 'canvas' && fail) { fail = false; throw new Error(step); } });
    mocks.purge.mockImplementation(async () => { if (step === 'guidance' && fail) { fail = false; throw new Error(step); } });
    mocks.purgeActions.mockImplementation(async () => { if (step === 'actions' && fail) { fail = false; throw new Error(step); } });
    mocks.finish.mockImplementation(async () => { if (step === 'finish' && fail) { fail = false; throw new Error(step); } pending = false; });
    const release = vi.fn(() => { if (step === 'bindings' && fail) { fail = false; throw new Error(step); } });
    const service = createLocalGroupProjectDeleteService(release);
    const preview = await service.preview('gp', 7);
    await expect(service.confirm('gp', 7, preview.token)).rejects.toThrow(step);
    await vi.waitFor(() => expect(pending).toBe(false));
    expect(mocks.exclusivePending).toHaveBeenCalledWith('gp', expect.any(Function));
  });

});

describe('reviewed group delete execution seam', () => {
  const execution = () => ({ check: vi.fn(), started: vi.fn(), completed: vi.fn() });
  it('runs exactly the local cascade stages with main-owned evidence', async () => {
    const release = vi.fn(), service = createLocalGroupProjectDeleteService(release), evidence = execution();
    await service.executeReviewed('gp', structuredClone(impact), evidence);
    const stages = ['tombstone', 'canvases', 'guidance', 'roles', 'bindings', 'actions', 'stores'];
    expect(evidence.started.mock.calls.flat()).toEqual(stages);
    expect(evidence.completed.mock.calls.flat()).toEqual(stages);
    expect(release).toHaveBeenCalledExactlyOnceWith('gp');
    expect(mocks.begin).toHaveBeenCalledExactlyOnceWith('gp', { expectedSeq: 3, withinExclusive: true });
    expect(mocks.pending).not.toHaveBeenCalled();
  });
  it.each(['membership', 'canvas', 'sequence', 'target', 'authority'])('refuses changed %s with zero deletion effects', async kind => {
    const release = vi.fn(), service = createLocalGroupProjectDeleteService(release), evidence = execution();
    const expected = structuredClone(impact);
    if (kind === 'membership') mocks.inventory.mockResolvedValue({ ...impact, revisions: ['3', 'canvas', 'changed membership'] });
    if (kind === 'canvas') mocks.canvas.mockResolvedValue({ revision: 'changed', entries: [] });
    if (kind === 'sequence') mocks.exclusive.mockImplementation(async (_id, callback) => callback({ seq: 4 }));
    if (kind === 'target') expected.groupProjectId = 'other';
    if (kind === 'authority') mocks.canvas.mockImplementation(async () => {
      evidence.check.mockImplementation(() => { throw new Error('retired'); });
      return { revision: 'canvas', entries: [] };
    });
    await expect(service.executeReviewed('gp', expected, evidence)).rejects.toThrow();
    for (const effect of [mocks.begin, mocks.remove, mocks.purge, release, mocks.purgeActions, mocks.finish]) expect(effect).not.toHaveBeenCalled();
    expect(evidence.started).not.toHaveBeenCalled();
    expect(mocks.pending).not.toHaveBeenCalled();
  });
  it.each(['canvases', 'bindings', 'actions', 'stores'])('keeps partial %s failure evidence without replaying the cascade', async failed => {
    const release = vi.fn(), service = createLocalGroupProjectDeleteService(release), evidence = execution();
    const failure = () => { throw new Error('partial failure'); };
    if (failed === 'canvases') mocks.remove.mockImplementation(failure);
    if (failed === 'bindings') release.mockImplementation(failure);
    if (failed === 'actions') mocks.purgeActions.mockImplementation(failure);
    if (failed === 'stores') mocks.finish.mockImplementation(failure);
    await expect(service.executeReviewed('gp', structuredClone(impact), evidence)).rejects.toThrow('partial failure');
    const started = evidence.started.mock.calls.flat(), completed = evidence.completed.mock.calls.flat();
    expect(started.at(-1)).toBe(failed);
    expect(completed).toEqual(started.slice(0, -1));
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(mocks.pending).not.toHaveBeenCalled();
    expect(mocks.exclusivePending).not.toHaveBeenCalled();
  });
});
