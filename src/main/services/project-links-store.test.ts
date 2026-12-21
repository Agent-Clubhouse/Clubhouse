import { describe, expect, it, vi } from 'vitest';
import { ProjectLinksStore } from './project-links-store';
import { applyProjectLinksOp, PROJECT_LINKS_REMOVED_RETENTION_MS } from '../../shared/project-links';
import { appLog } from './log-service';
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const A = Array(16).fill('aa').join(':'), B = Array(16).fill('bb').join(':');
const remote = `remote||${B}||copy`;
function replica() {
  let disk = { version: 1 as const, records: [], migrated: [] } as Parameters<ConstructorParameters<typeof ProjectLinksStore>[0]['save']>[0];
  const mirror = { links: [['site', remote]] };
  const save = vi.fn(async (value: typeof disk) => { disk = structuredClone(value); });
  const make = () => new ProjectLinksStore({ read: () => structuredClone(disk), save, self: () => A, legacyMirror: () => mirror, now: () => 100 });
  return { make, save, mirror, disk: () => disk };
}
describe('durable project link replica', () => {
  it('migrates each legacy source once, keeps its values, and preserves tombstones over restart', async () => {
    const f = replica(), store = f.make();
    const legacy = { links: [['site', remote]], keptSeparate: [['site', remote].sort().join('\n')] };
    const original = structuredClone(legacy);
    await store.migrate(legacy);
    expect(store.view().links).toEqual([]);
    expect(legacy).toEqual(original);
    expect(f.mirror.links).toEqual([['site', remote]]);
    await store.apply({ type: 'link', a: 'site', b: remote });
    const restarted = f.make();
    await restarted.migrate(legacy);
    expect(restarted.view().links).toHaveLength(1);
    await restarted.apply({ type: 'unlink', a: 'site' });
    expect(f.make().view().links).toEqual([]);
    expect(f.disk().records[0].linked).toBe(false);
  });
  it('serializes incoming state and local edits, and notifies only after persistence', async () => {
    const f = replica(), store = f.make();
    await store.migrate();
    const changed = vi.fn(); store.onChange(changed);
    let finish!: () => void;
    f.save.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const first = store.apply({ type: 'unlink', a: 'site' });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(changed).not.toHaveBeenCalled();
    const old = applyProjectLinksOp([], { type: 'link', a: 'site', b: remote }, A, 1);
    const second = store.merge(old, B);
    finish(); await first; await second;
    expect(store.view().links).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
  });
  it('rejects a failed save without changing memory, and can retry', async () => {
    const f = replica(), store = f.make();
    await store.migrate();
    f.save.mockRejectedValueOnce(new Error('disk failed'));
    await expect(store.apply({ type: 'unlink', a: 'site' })).rejects.toThrow('disk failed');
    expect(store.view().links).toHaveLength(1);
    await store.apply({ type: 'unlink', a: 'site' });
    expect(store.view().links).toEqual([]);
  });
  it('refuses a queued publication whose pairing is no longer current', async () => {
    const f = replica(), store = f.make();
    await store.migrate();
    const incoming = applyProjectLinksOp(store.records(), { type: 'unlink', a: 'site' }, A, 200);
    await expect(store.merge(incoming, B, () => false)).rejects.toThrow('pairing changed');
    expect(store.view().links).toHaveLength(1);
  });
});

describe('tombstone collection and the record cap (#3484)', () => {
  function durable(options: { maxRecords?: number } = {}) {
    let disk: Parameters<ConstructorParameters<typeof ProjectLinksStore>[0]['save']>[0] = { version: 1, records: [], migrated: [] };
    const clock = { now: 1_000 };
    const make = () => new ProjectLinksStore({
      read: () => structuredClone(disk), save: async (value) => { disk = structuredClone(value); },
      self: () => A, legacyMirror: () => undefined, now: () => clock.now, ...options,
    });
    return { make, clock };
  }

  it('clears a removed computer\'s choices after the retention period, and keeps the old link out after a restart', async () => {
    const f = durable(), store = f.make();
    const old = applyProjectLinksOp([], { type: 'link', a: 'site', b: remote }, A, 500);
    await store.merge(old, B);
    await store.apply({ type: 'unlink', a: 'site' });
    const removed = new Map([[B, 2_000]]);

    f.clock.now = 2_000 + PROJECT_LINKS_REMOVED_RETENTION_MS - 1;
    await store.collect(removed);
    expect(store.records()).toHaveLength(1);

    f.clock.now += 1;
    await store.collect(removed);
    expect(store.records()).toEqual([]);

    const restarted = f.make();
    await restarted.merge(old, 'a-computer-that-was-away');
    expect(restarted.records()).toEqual([]);
  });

  it('at the cap keeps syncing held pairs and says once that new ones are left out', async () => {
    const store = durable({ maxRecords: 1 }).make();
    const first = applyProjectLinksOp([], { type: 'link', a: 'site', b: remote }, A, 100);
    const other = applyProjectLinksOp([], { type: 'link', a: 'blog', b: remote }, A, 200);
    await store.merge(first, B);
    expect(store.full()).toBe(true);

    await store.merge(other, B);
    await store.merge(other, B);
    expect(store.records()).toEqual(first);
    expect(vi.mocked(appLog).mock.calls.filter((call) => call[1] === 'error')).toHaveLength(1);

    await store.merge(applyProjectLinksOp(first, { type: 'unlink', a: 'site' }, A, 300), B);
    expect(store.records().map((r) => r.linked)).toEqual([false]);
  });
});

it('unsubscribes activity observers without altering saved links', async () => {
  const f = replica(), store = f.make(), listener = vi.fn();
  await store.migrate();
  const before = f.disk();
  const unsubscribe = store.onChange(listener);
  store.activityChanged();
  unsubscribe();
  store.activityChanged();
  expect(listener).toHaveBeenCalledTimes(1);
  expect(listener).toHaveBeenCalledWith({ recordsChanged: false });
  expect(f.disk()).toEqual(before);
  expect(store.records()).toEqual(before.records);
});
