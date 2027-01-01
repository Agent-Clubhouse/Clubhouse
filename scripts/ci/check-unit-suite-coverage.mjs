// File discovery only: no tests, setup hooks, provider calls or native apps run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'node_modules/vitest/vitest.mjs');

/**
 * Bounded real-I/O family currently classified into the named `io` project (#4526):
 * cohesive `*.git.test.ts` suites under `src/main/` (including the real-Git
 * `handoff-*`, `agent-runtime/checkpoint*` and `agent-creation*` families) that spawn real `git`
 * and share `main`'s exact aliases (`ws` mocked) and `setupFiles`.
 */
export const COVERED_IO_FAMILY_PATTERN = /\.git\.test\.ts$/;

/**
 * Whole-file real-socket suites that `io` also takes (#4526). The one reviewed list is
 * scripts/ci/io-socket-suites.json, which vitest.config.ts and the slow-file report read too.
 * It is an explicit contract, not a source heuristic: a listener can live in production code
 * the suite starts, so no test text proves it.
 * @param {string} [baseRoot]
 * @returns {string[]}
 */
export function loadIoSocketFiles(baseRoot = root) {
  return JSON.parse(readFileSync(path.join(baseRoot, 'scripts/ci/io-socket-suites.json'), 'utf8')).files;
}
export const IO_SOCKET_FILES = loadIoSocketFiles();

export const COVERED_HANDOFF_FAMILY_PATTERN = /^src\/main\/services\/handoff-.*\.test\.ts$/;
export const COVERED_CHECKPOINT_FAMILY_PATTERN = /^src\/main\/services\/agent-runtime\/checkpoint.*\.test\.ts$/;
// `agent-creation.test.ts` (mocked `child_process`) is a family member that must stay in `main`;
// only the exact `agent-creation` stem or `agent-creation-`/`agent-creation.` prefixes belong here.
export const COVERED_AGENT_CREATION_FAMILY_PATTERN = /^src\/main\/services\/agent-creation(?:[-.][^/]*)?\.test\.ts$/;
const COVERED_REAL_GIT_FAMILIES = [
  { name: 'handoff', pattern: COVERED_HANDOFF_FAMILY_PATTERN },
  { name: 'checkpoint', pattern: COVERED_CHECKPOINT_FAMILY_PATTERN },
  { name: 'agent-creation', pattern: COVERED_AGENT_CREATION_FAMILY_PATTERN },
];
export const REAL_GIT_IMPORT_PATTERN = /(?:from\s+|import\s*\(\s*)['"](?:node:)?child_process['"]|from\s+['"][^'"]*test\/git-fixture['"]/;
export const REAL_GIT_EXEC_PATTERN = /(?:(?:execFile|spawn)(?:Sync)?|promisify\s*\(\s*execFile\s*\))\s*\(\s*['"]git['"]|\b(?:exec|execute)(?:Sync)?\s*\(\s*['"`]git(?:\b|['"`])|from\s+['"][^'"]*test\/git-fixture['"]/;

/**
 * Checks whether a test file shows both a real `child_process`/`test/git-fixture`
 * import and a real-Git invocation (or fixture import). Static-only: does not
 * resolve variable binary paths, arbitrary `promisify(execFile)` aliases, or
 * indirect spawns inside unmocked helpers/services.
 * @param {string} source
 * @returns {boolean}
 */
export function hasRealGitEvidence(source) {
  return REAL_GIT_IMPORT_PATTERN.test(source) && REAL_GIT_EXEC_PATTERN.test(source);
}

export const expectedHeavy = {
  transfer: [
    'io:src/main/services/agent-runtime/checkpoints.git.test.ts',
    'io:src/main/services/handoff-apply-recovery.git.test.ts',
    'io:src/main/services/handoff-apply.git.test.ts',
    'io:src/main/services/handoff-host-transfer.git.test.ts',
    'io:src/main/services/handoff-preparations.git.test.ts',
    'io:src/main/services/handoff-snapshot.git.test.ts',
    'io:src/main/services/read-only-repository-changes.git.test.ts',
    'main:src/main/services/annex-agent-calls.test.ts',
    'main:src/main/services/framebriar/feedback-service.sdk.test.ts',
    'main:src/main/services/group-project-network-authors.sim.test.ts',
    'main:src/main/services/group-project-network-catch-up.sim.test.ts',
    'main:src/main/services/group-project-network-copies.sim.test.ts',
    'main:src/main/services/group-project-network-outbox.sim.test.ts',
    'main:src/main/services/group-project-network-write-authority.sim.test.ts',
    'main:src/main/services/group-project-network.sim.test.ts',
  ],
  producer: [
    'integration:test/annex-v2/handoff-producer-admission-continuity.test.ts',
    'integration:test/annex-v2/handoff-producer-admission-persistence.test.ts',
    'integration:test/annex-v2/handoff-producer-admission-verification.test.ts',
    'integration:test/annex-v2/handoff-producer-admission.test.ts',
    'io:src/main/services/git-watcher.git.test.ts',
    'io:src/main/services/handoff-git-bundle.git.test.ts',
    'io:src/main/services/handoff-git-receive-quarantine.git.test.ts',
    'io:src/main/services/handoff-git-receive.git.test.ts',
    'io:src/main/services/handoff-transfer-integration.git.test.ts',
    'main:src/main/services/annex-server.test.ts',
    'main:src/main/services/clubhouse-mcp/tools/project-import-tools.test.ts',
    'main:src/main/services/git-service.branch.test.ts',
    'main:src/main/services/project-import/service.test.ts',
  ],
};

/** @param {string} value */
function escapeRegex(value) {
  return value.replace(/[.+^$|()[\]\\]/g, '\\$&');
}

/** @type {Map<string, RegExp>} */
const patternRegexCache = new Map();

/** @param {string} normalizedPattern */
function compileProjectPattern(normalizedPattern) {
  let compiled = patternRegexCache.get(normalizedPattern);
  if (compiled) return compiled;
  let re = '^';
  for (let i = 0; i < normalizedPattern.length; i += 1) {
    if (normalizedPattern.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (normalizedPattern.startsWith('**', i)) {
      re += '.*';
      i += 1;
    } else if (normalizedPattern[i] === '*') {
      re += '[^/]*';
    } else if (normalizedPattern[i] === '?') {
      re += '[^/]';
    } else if (normalizedPattern[i] === '{') {
      const end = normalizedPattern.indexOf('}', i + 1);
      if (end > i) {
        const alts = normalizedPattern.slice(i + 1, end).split(',').map(escapeRegex);
        re += `(?:${alts.join('|')})`;
        i = end;
      } else {
        re += '\\{';
      }
    } else {
      re += escapeRegex(normalizedPattern[i]);
    }
  }
  re += '$';
  compiled = new RegExp(re);
  patternRegexCache.set(normalizedPattern, compiled);
  return compiled;
}

/**
 * Deterministic POSIX glob matcher for Vitest project include/exclude patterns.
 * Supports literal paths, `**`, `*`, `?`, and single-level `{a,b}` alternation.
 * @param {string} file
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesProjectPattern(file, pattern) {
  const normalizedFile = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const normalizedPattern = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!/[*?{]/.test(normalizedPattern)) return normalizedFile === normalizedPattern;
  return compileProjectPattern(normalizedPattern).test(normalizedFile);
}

/** @param {string[]} patterns */
function compilePatternSet(patterns) {
  /** @type {Set<string>} */
  const literals = new Set();
  /** @type {RegExp[]} */
  const globs = [];
  for (const pattern of patterns) {
    const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!/[*?{]/.test(normalized)) literals.add(normalized);
    else globs.push(compileProjectPattern(normalized));
  }
  return (/** @type {string} */ normalizedFile) =>
    literals.has(normalizedFile) || globs.some((re) => re.test(normalizedFile));
}

/**
 * Evaluates a Vitest projects config array against repo-relative test file paths.
 * @param {Array<{ test: { name: string, include?: string[], exclude?: string[] } }>} projects
 * @param {string[]} allFiles
 * @returns {string[]}
 */
export function selectProjectFiles(projects, allFiles) {
  /** @type {string[]} */
  const selected = [];
  const normalizedFiles = allFiles.map((file) => [file, file.replaceAll('\\', '/').replace(/^\.\//, '')]);
  for (const project of projects) {
    const isIncluded = compilePatternSet(project.test.include ?? []);
    const isExcluded = compilePatternSet(project.test.exclude ?? []);
    for (const [file, normalizedFile] of normalizedFiles) {
      if (isIncluded(normalizedFile) && !isExcluded(normalizedFile)) {
        selected.push(`${project.test.name}:${file}`);
      }
    }
  }
  return selected.sort();
}

/**
 * Walks repository test directories (`src`, `scripts`, `test`) and returns sorted
 * POSIX repo-relative paths for all `*.test.ts` and `*.test.tsx` files.
 * @param {string} [baseRoot]
 * @returns {string[]}
 */
export function listRepoTestFiles(baseRoot = root) {
  /** @type {string[]} */
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'out' || entry.name === 'dist' || entry.name === '.webpack' || entry.name === '.clubhouse') {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
        found.push(path.relative(baseRoot, full).split(path.sep).join('/'));
      }
    }
  };
  for (const top of ['src', 'scripts', 'test']) {
    walk(path.join(baseRoot, top));
  }
  return found.sort();
}

/**
 * Enforces omission, overlap, and real-git evidence controls for the covered `io`
 * suite family (`*.git.test.ts`), plus exact membership of the listed real-socket files
 * (`options.socketFiles`, default none): each must be a distinct, sorted `src/main/**.test.ts`
 * path that is not already a `*.git.test.ts` file, must exist, and must be assigned to `io`
 * exactly once. Listed files need no real-git evidence; any other `io` file is a stray.
 * @param {string[]} entries Sorted `${project}:${file}` entries from default discovery.
 * @param {{ allTestFiles?: string[], readSource?: (file: string) => string, socketFiles?: string[] }} [options]
 * @returns {string[]}
 */
export function assertIoFamilyInventory(entries, options = {}) {
  const socketFiles = options.socketFiles ?? [];
  const socketSet = new Set(socketFiles);
  assert.equal(socketSet.size, socketFiles.length, 'The io socket list contains duplicate paths');
  assert.deepEqual(socketFiles, [...socketFiles].sort(), 'The io socket list must be UTF-16 sorted');
  for (const file of socketFiles) {
    assert.ok(
      /^src\/main\/.+\.test\.ts$/.test(file) && !COVERED_IO_FAMILY_PATTERN.test(file),
      `Socket file ${file} must be a src/main/**/*.test.ts path outside the *.git.test.ts family`,
    );
    if (options.allTestFiles) {
      assert.ok(options.allTestFiles.includes(file), `Socket file ${file} does not exist as a test file`);
    }
  }
  const byFile = new Map();
  /** @type {string[]} */
  const ioFiles = [];
  for (const entry of entries) {
    const sep = entry.indexOf(':');
    assert.ok(sep > 0, `Invalid project/file entry: ${entry}`);
    const projectName = entry.slice(0, sep);
    const file = entry.slice(sep + 1);
    const prev = byFile.get(file);
    assert.equal(prev, undefined, `Duplicate project assignment for ${file}: ${prev} and ${projectName}`);
    byFile.set(file, projectName);
    if (projectName === 'io') {
      assert.ok(
        COVERED_IO_FAMILY_PATTERN.test(file) || socketSet.has(file),
        `File ${file} is in project io without matching covered family ${COVERED_IO_FAMILY_PATTERN} or the io socket list`,
      );
      ioFiles.push(file);
    } else if (COVERED_IO_FAMILY_PATTERN.test(file)) {
      assert.fail(`Covered real-git file ${file} must belong to project io, found in ${projectName}`);
    } else if (socketSet.has(file)) {
      assert.fail(`Covered socket file ${file} must belong to project io, found in ${projectName}`);
    }
  }
  for (const file of socketFiles) {
    assert.ok(byFile.get(file) === 'io', `Covered socket file ${file} was omitted from project io`);
  }
  assert.ok(ioFiles.length > 0, 'Project io must cover at least one tracked real-git test file');
  if (options.allTestFiles) {
    const ioSet = new Set(ioFiles);
    for (const file of options.allTestFiles) {
      if (COVERED_IO_FAMILY_PATTERN.test(file)) {
        assert.ok(ioSet.has(file), `Covered real-git file ${file} was omitted from project io`);
      }
    }
  }
  if (options.readSource) {
    for (const file of ioFiles) {
      if (socketSet.has(file)) {
        continue;
      }
      const source = options.readSource(file);
      assert.ok(
        hasRealGitEvidence(source),
        `File ${file} in project io does not show real git execution evidence (${REAL_GIT_IMPORT_PATTERN} and ${REAL_GIT_EXEC_PATTERN})`,
      );
    }
    for (const [file, projectName] of byFile) {
      if (projectName === 'io') {
        continue;
      }
      const family = COVERED_REAL_GIT_FAMILIES.find(({ pattern }) => pattern.test(file));
      if (!family) {
        continue;
      }
      const source = options.readSource(file);
      assert.ok(
        !hasRealGitEvidence(source),
        `Real-git ${family.name} suite ${file} must be classified as *.git.test.ts in project io, found in ${projectName}`,
      );
    }
  }
  return ioFiles.sort();
}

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
    const ioFiles = assertIoFamilyInventory(all, {
      allTestFiles: listRepoTestFiles(root),
      readSource: (file) => readFileSync(path.join(root, file), 'utf8'),
      socketFiles: IO_SOCKET_FILES,
    });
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
    console.log(`PASS: ${all.length} current project/files (io=${ioFiles.length}); original=${original.map(files => files.length).join('+')}; pooled=${pooled.map(files => files.length).join('+')}; isolated=${heavy.map(files => files.length).join('+')}; no omissions or overlaps.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
