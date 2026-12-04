// File discovery only: no tests, setup hooks, provider calls or native apps run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'node_modules/vitest/vitest.mjs');
const scratch = mkdtempSync(path.join(tmpdir(), 'unit-suite-coverage-'));
const expectedHeavy = [
  'src/main/services/annex-server.test.ts',
  'src/main/services/handoff-git-receive.test.ts',
  'src/main/services/handoff-host-transfer.test.ts',
  'src/main/services/handoff-snapshot.test.ts',
].map(file => `main:${file}`).sort();

function keys(entries) {
  assert.ok(Array.isArray(entries), 'Vitest must return a file list');
  return entries.map(({ file, projectName }) => {
    assert.equal(typeof file, 'string');
    assert.equal(typeof projectName, 'string');
    return `${projectName}:${path.relative(root, file).split(path.sep).join('/')}`;
  }).sort();
}

function list(name, args = []) {
  const output = path.join(scratch, `${name}.json`);
  execFileSync(process.execPath, [cli, 'list', '--filesOnly', `--json=${output}`, '--maxWorkers=4', ...args], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
  });
  const files = keys(JSON.parse(readFileSync(output, 'utf8')));
  assert.equal(new Set(files).size, files.length, `${name} contains duplicate project/file entries`);
  return files;
}

function assertPartition(all, parts, label) {
  const union = parts.flat().sort();
  assert.equal(new Set(union).size, union.length, `${label} overlaps`);
  assert.deepEqual(union, all, `${label} must cover every current project/file exactly once`);
}

try {
  const all = list('all');
  if (process.argv[2]) {
    assert.deepEqual(all, keys(JSON.parse(readFileSync(process.argv[2], 'utf8'))), 'Default discovery changed from the captured baseline');
  }
  const original = [1, 2].map(shard => list(`original-${shard}`, [`--shard=${shard}/2`]));
  const pooled = [1, 2].map(shard => list(`pool-${shard}`, ['--mode=unit-pool', `--shard=${shard}/2`]));
  const heavy = list('heavy', ['--mode=unit-heavy']);
  assertPartition(all, original, 'Original shards');
  assert.deepEqual(heavy, expectedHeavy, 'The isolated suite must contain exactly the four reviewed files');
  assertPartition(all, [...pooled, heavy], 'Pooled shards plus isolated suite');
  console.log(`PASS: ${all.length} current project/files; original=${original.map(files => files.length).join('+')}; pooled=${pooled.map(files => files.length).join('+')}; isolated=${heavy.length}; no omissions or overlaps.`);
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
