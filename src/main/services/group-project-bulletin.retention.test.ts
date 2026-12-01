import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp/test-clubhouse-retention' } }));
const store = new Map<string, string>();
vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  access: vi.fn(async (p: string) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
  readFile: vi.fn(async (p: string) => {
    const data = store.get(p);
    if (!data) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return data;
  }),
  writeFile: vi.fn(async (p: string, content: string) => { store.set(p, content); }),
  rm: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('./settings-store')>(),
  replaceFile: vi.fn(async (file: string, body: string) => { store.set(file, body); }),
}));

import { getBulletinBoard, _resetAllBoardsForTesting } from './group-project-bulletin';
import { withGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';

let n = 0;
beforeEach(() => { store.clear(); _resetAllBoardsForTesting(); n++; });

/** Posts with deliberately interleaved timestamps, so the global prune crosses topics. */
async function board(spec: Array<[string, number]>, protectedTopics: string[] = []) {
  const id = `gp_retention_${n}`;
  const b = getBulletinBoard(id);
  b.setLimits(1_000_000, 1_000_000);
  let clock = Date.parse('2026-12-01T00:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let round = 0; spec.some(([, count]) => count > round); round++) {
      for (const [topic, count] of spec) {
        if (round >= count) continue;
        vi.setSystemTime(clock += 7 * (topic.length % 3 + 1));
        await b.postMessage('user', topic, `${topic} ${round}`);
      }
    }
  } finally { vi.useRealTimers(); }
  for (const t of protectedTopics) b.setTopicProtected(t, true);
  return { id, b };
}

const counts = async (b: ReturnType<typeof getBulletinBoard>) => Object.fromEntries((await b.getDigest()).map(t => [t.topic, t.messageCount]));

describe('board retention preview (#3999)', () => {
  const cases: Array<{ spec: Array<[string, number]>; protectedTopics?: string[]; limits: [number, number] }> = [
    { spec: [['a', 5], ['bb', 3], ['ccc', 8]], limits: [4, 6] },
    { spec: [['a', 5], ['bb', 3], ['ccc', 8]], protectedTopics: ['ccc'], limits: [2, 3] },
    { spec: [['a', 2], ['bb', 2]], limits: [10, 100] },
    { spec: [['a', 9], ['bb', 1], ['ccc', 1]], limits: [1, 1] },
    { spec: [['general', 4], ['ops', 6]], protectedTopics: ['general'], limits: [100, 2] },
  ];
  for (const [i, c] of cases.entries()) {
    it(`matches what trimToLimits actually removes, per topic (case ${i})`, async () => {
      const { b } = await board(c.spec, c.protectedTopics);
      const [maxPerTopic, maxTotal] = c.limits;
      const before = await counts(b);
      const preview = await b.retentionPreview({ maxPerTopic, maxTotal });
      expect(preview.remove).toBe(b.estimateTrimCount(maxPerTopic, maxTotal));
      const revision = b.revisionWitness();
      expect((await b.retentionPreview({ maxPerTopic, maxTotal })).digest).toBe(preview.digest);
      expect(b.revisionWitness()).toBe(revision); // A preview changes nothing.

      b.setLimits(maxPerTopic, maxTotal);
      const removed = await b.trimToLimits();
      expect(removed).toBe(preview.remove);
      const after = await counts(b);
      for (const t of preview.topics) {
        expect(before[t.topic] - (after[t.topic] ?? 0)).toBe(t.remove);
        expect(after[t.topic] ?? 0).toBe(t.remain);
      }
      for (const topic of Object.keys(before)) {
        if (!preview.topics.some(t => t.topic === topic)) expect(after[topic]).toBe(before[topic]);
      }
      if (removed) expect(b.revisionWitness()).not.toBe(revision);
    });
  }

  it('previews a clear as every message in every topic', async () => {
    const { b } = await board([['a', 2], ['bb', 3]], ['a']);
    const preview = await b.retentionPreview(null);
    expect(preview).toMatchObject({ remove: 5, messageCount: 5, topicCount: 2, topics: [{ topic: 'a', remove: 2, remain: 0 }, { topic: 'bb', remove: 3, remain: 0 }] });
    expect(await b.clearAll()).toBe(5);
  });

  it('a board made again never repeats a revision witness', async () => {
    const { id, b } = await board([['a', 1]]);
    const witness = b.revisionWitness();
    _resetAllBoardsForTesting();
    const again = getBulletinBoard(id);
    await again.hasTopic('a');
    expect(again.revisionWitness()).not.toBe(witness);
  });

  it('clear and trim check the write scope immediately before changing anything', async () => {
    const { id, b } = await board([['a', 4], ['bb', 4]]);
    const before = await counts(b), revision = b.revisionWitness();
    const scope = (): GroupWriteScope => ({ groupProjectId: id, effects: new Set(), active: true, check: () => { if (armed) throw new Error('retired'); } });
    let armed = false;
    const clearScope = scope();
    await expect(withGroupWriteScope(clearScope, async () => { armed = true; return b.clearAll(); })).rejects.toThrow('retired');
    armed = false;
    const trimScope = scope();
    b.setLimits(1, 1);
    await expect(withGroupWriteScope(trimScope, async () => { armed = true; return b.trimToLimits(); })).rejects.toThrow('retired');
    expect(await counts(b)).toEqual(before);
    expect(b.revisionWitness()).toBe(revision);
    expect([...clearScope.effects, ...trimScope.effects]).toEqual([]);

    armed = false;
    const applied = scope();
    expect(await withGroupWriteScope(applied, () => b.clearAll())).toBe(8);
    expect([...applied.effects]).toEqual(['clear']);
  });

  it('local trim and clear outside any scope behave as before', async () => {
    const { b } = await board([['a', 3]]);
    b.setLimits(1, 10);
    expect(await b.trimToLimits()).toBe(2);
    expect(await b.trimToLimits()).toBe(0);
    expect(await b.clearAll()).toBe(1);
  });
});
