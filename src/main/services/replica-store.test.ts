import { describe, expect, it, vi } from 'vitest';
import { createGuardedDisk, createReplicaDisk, ReplicatedRecords } from './replica-store';

const settings = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./settings-store', () => ({ createSettingsStore: settings.create }));

interface Row { key: string; at: number; deleted: boolean }
interface Saved { version: 1; records: Row[]; migrated: string[] }
const row = (key: string, at = 1, deleted = false): Row => ({ key, at, deleted });
function fixture(initial: Saved = { version: 1, records: [], migrated: [] }, maxRecords = 10) {
  let disk = structuredClone(initial);
  const read = vi.fn(() => structuredClone(disk));
  const save = vi.fn(async (next: Saved, current?: () => boolean) => {
    await Promise.resolve();
    if (current && !current()) throw new Error('Pairing changed.');
    disk = structuredClone(next);
  });
  const observerFailed = vi.fn();
  const store = new ReplicatedRecords<Row, Saved>({
    read, save, keyOf: (r) => r.key, pageSize: 2, maxRecords,
    pairingChanged: 'Pairing changed.', observerFailed,
    parseIncoming: (raw) => {
      if (!Array.isArray(raw)) throw new Error('Invalid records');
      return raw as Row[];
    },
    merge: (previous, incoming) => {
      const map = new Map(previous.records.map((r) => [r.key, r]));
      for (const r of incoming) {
        const old = map.get(r.key);
        if ((!old && map.size < maxRecords) || old && r.at > old.at) map.set(r.key, r);
      }
      const records = [...map.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      return JSON.stringify(records) === JSON.stringify(previous.records) ? previous : { ...previous, records };
    },
  });
  return { store, read, save, observerFailed, disk: () => disk };
}

describe('shared durable replica', () => {
  it('lazily loads existing envelopes without losing tombstones or migration metadata', async () => {
    const saved: Saved = { version: 1, records: [row('a', 3, true), row('b')], migrated: ['self/mirror'] };
    const f = fixture(saved);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.store.records()).toEqual(saved.records);
    await f.store.merge([row('a', 1)], 'peer');
    expect(f.disk()).toEqual(saved);
    expect(f.store.get()).toEqual(saved);
    expect(f.save).not.toHaveBeenCalled();
    const copy = f.store.records(); copy[0].deleted = false;
    expect(f.store.records()[0].deleted).toBe(true);
  });

  it('merges out of order updates commutatively and idempotently and pages by key', async () => {
    const a = fixture(), b = fixture();
    const updates = [[row('c'), row('a')], [row('a', 3, true), row('b')], [row('a', 2)]];
    for (const batch of updates) await a.store.merge(batch, 'a');
    for (const batch of [...updates].reverse()) await b.store.merge(batch, 'b');
    expect(a.store.records()).toEqual(b.store.records());
    const count = a.save.mock.calls.length;
    await a.store.merge(updates[1], 'a');
    expect(a.save).toHaveBeenCalledTimes(count);
    expect(a.store.page()).toEqual({ records: [row('a', 3, true), row('b')], next: 'b' });
    expect(a.store.page('b')).toEqual({ records: [row('c')] });
    expect(a.store.page('z')).toEqual({ records: [] });
  });

  it('fences revoked authority before work and after awaited save preparation', async () => {
    const f = fixture();
    await expect(f.store.merge([row('a')], 'peer', () => false)).rejects.toThrow('Pairing changed.');
    expect(f.save).not.toHaveBeenCalled();
    let current = true;
    f.save.mockImplementationOnce(async () => {
      await Promise.resolve();
      current = false;
      if (!current) throw new Error('Pairing changed.');
    });
    const listener = vi.fn(); f.store.onChange(listener);
    await expect(f.store.merge([row('a')], 'peer', () => current)).rejects.toThrow('Pairing changed.');
    expect(f.disk().records).toEqual([]);
    expect(f.store.records()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    await f.store.merge([row('b')], 'peer');
    expect(f.store.records()).toEqual([row('b')]);
  });

  it('reports full while allowing updates at the cap and isolates failed observers', async () => {
    const f = fixture(undefined, 1);
    const listener = vi.fn();
    const unsubscribe = f.store.onChange(listener);
    f.store.onChange(() => { throw new Error('observer'); });
    expect(f.store.full()).toBe(false);
    await f.store.merge([row('a'), row('b')], 'peer');
    expect(f.store.full()).toBe(true);
    expect(listener).toHaveBeenLastCalledWith({ source: 'peer', recordsChanged: true });
    expect(f.observerFailed).toHaveBeenCalledTimes(1);
    unsubscribe();
    await f.store.merge([row('a', 2, true)], 'peer');
    await f.store.settled();
    expect(f.disk().records).toEqual([row('a', 2, true)]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('retains memory on failed writes and permits a subsequent retry', async () => {
    const f = fixture();
    f.save.mockRejectedValueOnce(new Error('disk failed'));
    await expect(f.store.merge([row('a')], 'peer')).rejects.toThrow('disk failed');
    expect(f.store.records()).toEqual([]);
    await f.store.merge([row('a')], 'peer');
    expect(f.disk().records).toEqual([row('a')]);
  });
});

describe('shared replica disk adapter', () => {
  it('loads valid saved text unchanged and forwards the post-await atomic fence', async () => {
    const saved: Saved = { version: 1, records: [row('a', 9, true)], migrated: ['self/mirror'] };
    const raw = JSON.stringify(saved);
    let current = true;
    const persisted: Saved[] = [];
    settings.create.mockImplementationOnce((_filename: string, _defaults: Saved, parse: (raw: Record<string, unknown>) => Saved,
      options: { onLoad(result: { raw: string }): void }) => ({
      get: () => { options.onLoad({ raw }); return parse(JSON.parse(raw)); },
      save: async (next: Saved, fence: { prepare(): Promise<void>; check(): void }) => {
        await fence.prepare();
        current = false;
        fence.check();
        persisted.push(next);
      },
    }));
    const disk = createReplicaDisk('unchanged.json', saved, (value) => value as unknown as Saved, 'Unreadable', 'Pairing changed');
    expect(JSON.stringify(disk.read())).toBe(raw);
    await expect(disk.save(saved, () => current)).rejects.toThrow('Pairing changed');
    expect(persisted).toEqual([]);
  });

  it('hands a guarded save its own precondition unchanged', async () => {
    const saved: Saved = { version: 1, records: [], migrated: [] };
    const save = vi.fn(async () => {});
    settings.create.mockImplementationOnce(() => ({ get: () => saved, save }));
    const disk = createGuardedDisk<Saved>('unchanged.json', saved, (value) => value as unknown as Saved, 'Unreadable');
    const precondition = { prepare: async () => {}, check: () => {} };
    await disk.save(saved, precondition);
    expect(save).toHaveBeenCalledExactlyOnceWith(saved, precondition);
  });

  it('preserves atomic options and refuses corruption while accepting missing files', () => {
    const defaults: Saved = { version: 1, records: [], migrated: [] };
    const parse = (raw: Record<string, unknown>): Saved => {
      if (raw.version !== 1) throw new Error('invalid');
      return raw as unknown as Saved;
    };
    for (const error of [undefined, { code: 'ENOENT' }, { code: 'EACCES' }]) {
      settings.create.mockImplementationOnce((_filename: string, _defaults: Saved, _parse: typeof parse,
        options: { atomic: boolean; mode: number; rollBackFailedSaves: boolean; onLoad(result: { error: unknown } | { raw: string }): void }) => {
        expect(options).toMatchObject({ atomic: true, mode: 0o600, rollBackFailedSaves: true });
        return { get: () => { options.onLoad(error ? { error } : { raw: '{broken' }); return defaults; }, save: vi.fn() };
      });
      const disk = createReplicaDisk('unchanged.json', defaults, parse, 'Unreadable', 'Pairing changed');
      if (error?.code === 'ENOENT') expect(disk.read()).toEqual(defaults);
      else expect(() => disk.read()).toThrow('Unreadable');
    }
  });
});
