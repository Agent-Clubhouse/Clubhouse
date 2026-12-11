import { relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// Uncovered Linux Validate run 48710955440 (#5547), reported file durations:
// producer admission: 112,914 ms on shard 2; write authority: 43,331 ms on 4.
// Move those files to the lighter shards, retaining Vitest's normal hash split
// for everything else. Keep the same four runners and nightly blob identities.
const destinations: Record<string, number> = {
  'test/annex-v2/handoff-producer-admission.test.ts': 3,
  'src/main/services/group-project-network-write-authority.sim.test.ts': 1,
};

export default class LinuxUnitSequencer extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const normal = await super.shard(files);
    const { index, count } = this.ctx.config.shard!;
    // These measured moves only apply to the four-shard Linux topology.
    if (count !== 4 || Object.values(destinations).some(target => target > count)) {
      return normal;
    }
    const destination = (file: TestSpecification) =>
      destinations[relative(this.ctx.config.root, file.moduleId).replaceAll('\\', '/')];
    return [
      ...normal.filter(file => destination(file) === undefined),
      ...files.filter(file => destination(file) === index),
    ];
  }
}
