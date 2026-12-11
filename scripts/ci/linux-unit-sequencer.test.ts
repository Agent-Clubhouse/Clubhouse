import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import type { TestSpecification } from 'vitest/node';
import LinuxUnitSequencer from './linux-unit-sequencer';

const root = resolve('synthetic-root');
const paths = [
  'test/annex-v2/handoff-producer-admission.test.ts',
  'src/main/services/group-project-network-write-authority.sim.test.ts',
  ...Array.from({ length: 31 }, (_, index) => `src/shared/example-${index}.test.ts`),
];
const files = paths.map(path => ({ moduleId: resolve(root, path) })) as TestSpecification[];

async function shard(index: number, count: number) {
  const context = { config: { root, shard: { index, count } } };
  const sequencer = new LinuxUnitSequencer(
    context as ConstructorParameters<typeof LinuxUnitSequencer>[0],
  );
  return sequencer.shard(files);
}

describe('Linux unit shard assignment', () => {
  it.each([1, 2, 3, 4])('assigns every file exactly once with %i shards', async count => {
    const shards = await Promise.all(Array.from({ length: count }, (_, index) => shard(index + 1, count)));
    expect(shards.flat().map(file => file.moduleId).sort()).toEqual(files.map(file => file.moduleId).sort());
    if (count === 4) {
      expect(shards[2]).toContain(files[0]);
      expect(shards[0]).toContain(files[1]);
    }
  });
});
