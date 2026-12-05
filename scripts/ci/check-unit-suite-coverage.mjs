// File discovery only: no tests, setup hooks, provider calls or native apps run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'node_modules/vitest/vitest.mjs');
export const expectedHeavy = {
  transfer: [
    'main:src/main/services/agent-runtime/checkpoints.test.ts',
    'main:src/main/services/annex-agent-calls.test.ts',
    'main:src/main/services/framebriar/feedback-service.sdk.test.ts',
    'main:src/main/services/group-project-network.sim.test.ts',
    'main:src/main/services/handoff-apply.test.ts',
    'main:src/main/services/handoff-host-transfer.test.ts',
    'main:src/main/services/handoff-preparations.test.ts',
    'main:src/main/services/handoff-snapshot.test.ts',
    'main:src/main/services/read-only-repository-changes.test.ts',
  ],
  producer: [
    'integration:test/annex-v2/handoff-producer-admission.test.ts',
    'main:src/main/services/annex-server.test.ts',
    'main:src/main/services/clubhouse-mcp/tools/project-import-tools.test.ts',
    'main:src/main/services/git-service.branch.test.ts',
    'main:src/main/services/git-watcher.git.test.ts',
    'main:src/main/services/handoff-git-bundle.test.ts',
    'main:src/main/services/handoff-git-receive.test.ts',
    'main:src/main/services/handoff-transfer-integration.test.ts',
    'main:src/main/services/project-import/service.test.ts',
  ],
};

export function keys(entries) {
  assert.ok(Array.isArray(entries), 'Vitest must return a file list');
  return entries.map(({ file, projectName }) => {
    assert.equal(typeof file, 'string');
    assert.equal(typeof projectName, 'string');
    return `${projectName}:${path.relative(root, file).split(path.sep).join('/')}`;
  }).sort();
}

export function assertPartition(all, parts, label) {
  const union = parts.flat().sort();
  assert.equal(new Set(union).size, union.length, `${label} overlaps`);
  assert.deepEqual(union, all, `${label} must cover every current project/file exactly once`);
}

function main() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'unit-suite-coverage-'));
  const list = (name, args = []) => {
    const output = path.join(scratch, `${name}.json`);
    execFileSync(process.execPath, [cli, 'list', '--filesOnly', `--json=${output}`, '--maxWorkers=4', ...args], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
    });
    const files = keys(JSON.parse(readFileSync(output, 'utf8')));
    assert.equal(new Set(files).size, files.length, `${name} contains duplicate project/file entries`);
    return files;
  };

  try {
    const all = list('all');
    if (process.argv[2]) {
      assert.deepEqual(all, keys(JSON.parse(readFileSync(process.argv[2], 'utf8'))), 'Default discovery changed from the captured baseline');
    }
    const wrapper = ['--config=vitest.windows-unit.config.ts'];
    assert.deepEqual(list('wrapper-default', wrapper), all, 'The Windows wrapper default must match static standard discovery');
    const original = [1, 2].map(shard => list(`original-${shard}`, [`--shard=${shard}/2`]));
    const pooled = [1, 2].map(shard => list(`pool-${shard}`, [...wrapper, '--mode=unit-pool', `--shard=${shard}/2`]));
    const heavy = Object.entries(expectedHeavy).map(([suite, expected]) => {
      const files = list(`heavy-${suite}`, [...wrapper, `--mode=unit-heavy-${suite}`]);
      assert.deepEqual(files, expected, `The ${suite} suite must retain the reviewed files in their original projects`);
      return files;
    });
    assertPartition(all, original, 'Original shards');
    assertPartition(all, [...pooled, ...heavy], 'Pooled shards plus isolated suites');
    console.log(`PASS: ${all.length} current project/files; original=${original.map(files => files.length).join('+')}; pooled=${pooled.map(files => files.length).join('+')}; isolated=${heavy.map(files => files.length).join('+')}; no omissions or overlaps.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
