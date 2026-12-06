import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import defaultConfig from '../../vitest.config';
import { removeTestTempDir } from '../../test/temp-dir';
import {
  formatMarkdownSummary,
  mergeCoverageArtifacts,
  normalizeCoveragePath,
  parseCliArgs,
  parseShardArtifactDirName,
  runCli,
} from './coverage-summary.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

interface SyntheticFileSpec {
  path: string;
  key?: string;
  /** Statement hit counts on lines 1..N (one statement per line). */
  statements: number[];
  /** Optional permutation of statement IDs to test location-based remapping across shards. */
  statementIds?: string[];
  /** Optional function hit counts. */
  functions?: number[];
  /** Optional branch arm hit arrays (e.g. `[[1, 0], [0, 1]]`). */
  branches?: number[][];
  all?: boolean;
}

function makeRange(line: number, startCol = 0, endCol = 20) {
  return {
    start: { line, column: startCol },
    end: { line, column: endCol },
  };
}

function makeFileCoverage(spec: SyntheticFileSpec) {
  const statementMap: Record<string, ReturnType<typeof makeRange>> = {};
  const s: Record<string, number> = {};
  spec.statements.forEach((hits, idx) => {
    const id = spec.statementIds?.[idx] ?? String(idx);
    statementMap[id] = makeRange(idx + 1, 0, 20);
    s[id] = hits;
  });

  const fnMap: Record<string, { name: string; decl: ReturnType<typeof makeRange>; loc: ReturnType<typeof makeRange>; line: number }> = {};
  const f: Record<string, number> = {};
  (spec.functions ?? []).forEach((hits, idx) => {
    const id = String(idx);
    const line = idx + 1;
    fnMap[id] = {
      name: `fn_${idx}`,
      decl: makeRange(line, 0, 10),
      loc: makeRange(line, 0, 25),
      line,
    };
    f[id] = hits;
  });

  const branchMap: Record<string, { loc: ReturnType<typeof makeRange>; type: string; locations: ReturnType<typeof makeRange>[]; line: number }> = {};
  const b: Record<string, number[]> = {};
  (spec.branches ?? []).forEach((arms, idx) => {
    const id = String(idx);
    const line = idx + 1;
    branchMap[id] = {
      loc: makeRange(line, 0, 30),
      type: 'if',
      locations: arms.map((_, armIdx) => makeRange(line, armIdx * 10, armIdx * 10 + 8)),
      line,
    };
    b[id] = arms;
  });

  const entry: Record<string, unknown> = {
    path: spec.path,
    statementMap,
    fnMap,
    branchMap,
    s,
    f,
    b,
  };
  if (spec.all) {
    entry.all = true;
  }
  return entry;
}

function makeCoverageJson(specs: SyntheticFileSpec[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const spec of specs) {
    out[spec.key ?? spec.path] = makeFileCoverage(spec);
  }
  return out;
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'coverage-summary-'));
});

afterEach(async () => {
  await removeTestTempDir(tempDir);
});

function writeShard(
  artifactsDir: string,
  dirName: string,
  meta: Record<string, unknown> | null,
  coverage: Record<string, unknown> | string | null,
): void {
  const dir = path.join(artifactsDir, dirName);
  mkdirSync(dir, { recursive: true });
  if (meta !== null) {
    writeFileSync(path.join(dir, 'shard-meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  }
  if (coverage !== null) {
    const body = typeof coverage === 'string' ? coverage : JSON.stringify(coverage);
    writeFileSync(path.join(dir, 'coverage-final.json'), body, 'utf8');
  }
}

describe('coverage-summary (#4530)', () => {
  describe('location normalization and artifact dir parsing', () => {
    it('normalizes POSIX absolute, file:// URL, Windows-style, and relative src paths', () => {
      expect(normalizeCoveragePath('/repo/src/main/services/foo.ts', '/repo')).toBe('src/main/services/foo.ts');
      expect(normalizeCoveragePath('file:///repo/src/shared/bar.ts', '/repo')).toBe('src/shared/bar.ts');
      expect(normalizeCoveragePath('C:\\work\\clubhouse\\src\\renderer\\App.tsx', 'C:\\work\\clubhouse')).toBe('src/renderer/App.tsx');
      expect(normalizeCoveragePath('./src/preload/index.ts', '/repo')).toBe('src/preload/index.ts');
    });

    it('rejects out-of-repo, traversal, non-src, and control-character paths', () => {
      expect(() => normalizeCoveragePath('/other/src/main/a.ts', '/repo')).toThrow(/outside repo root/);
      expect(() => normalizeCoveragePath('../src/main/a.ts', '/repo')).toThrow(/traversal/);
      expect(() => normalizeCoveragePath('src/main/../secret.ts', '/repo')).toThrow(/traversal/);
      expect(() => normalizeCoveragePath('/repo/scripts/ci/foo.mjs', '/repo')).toThrow(/outside measured src\/ scope/);
      expect(() => normalizeCoveragePath('src/main/bad\n.ts', '/repo')).toThrow(/control characters/);
    });

    it('parses valid coverage shard artifact directory names only', () => {
      expect(parseShardArtifactDirName('coverage-ubuntu-latest-1')).toEqual({
        os: 'ubuntu-latest',
        shard: 1,
        artifactName: 'coverage-ubuntu-latest-1',
      });
      expect(parseShardArtifactDirName('test-results-ubuntu-latest-1')).toBeNull();
      expect(parseShardArtifactDirName('coverage-ubuntu-latest-0')).toBeNull();
    });
  });

  describe('canonical cross-shard merge, overlapping hits, and untested files', () => {
    it('merges overlapping file hits by source location without double-counting denominators', () => {
      const repoRoot = '/home/runner/work/Clubhouse/Clubhouse';
      const sha = 'abc123def456';

      // Shard 1 hits statements 1 & 2 (IDs "0","1"), misses 3 & 4; hits branch arm 0; marks file B untested (all: true); file C untested in both.
      const shard1 = makeCoverageJson([
        {
          path: `${repoRoot}/src/shared/overlapping.ts`,
          statements: [1, 2, 0, 0],
          statementIds: ['0', '1', '2', '3'],
          functions: [1, 0],
          branches: [[1, 0]],
        },
        {
          path: `${repoRoot}/src/main/only-shard-two.ts`,
          statements: [0, 0],
          functions: [0],
          branches: [[0, 0]],
          all: true,
        },
        {
          path: `${repoRoot}/src/renderer/untested.tsx`,
          statements: [0, 0, 0],
          functions: [0],
          branches: [[0, 0]],
          all: true,
        },
      ]);

      // Shard 2 hits statements 2 & 3 with permuted statement IDs ("10".."13"), hits branch arm 1 and fn 1; tests file B.
      const shard2 = makeCoverageJson([
        {
          path: `file://${repoRoot}/src/shared/overlapping.ts`,
          statements: [0, 1, 3, 0],
          statementIds: ['10', '11', '12', '13'],
          functions: [0, 2],
          branches: [[0, 2]],
        },
        {
          path: `${repoRoot}/src/main/only-shard-two.ts`,
          statements: [1, 1],
          functions: [1],
          branches: [[1, 1]],
        },
        {
          path: `${repoRoot}/src/renderer/untested.tsx`,
          statements: [0, 0, 0],
          functions: [0],
          branches: [[0, 0]],
          all: true,
        },
      ]);

      writeShard(tempDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, shard1);
      writeShard(tempDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, shard2);

      const report = mergeCoverageArtifacts({
        artifactsDir: tempDir,
        repoRoot,
        expectedShards: 2,
        expectedSha: sha,
      });

      expect(report.ok).toBe(true);
      expect(report.fileCount).toBe(3);
      expect(report.untestedFileCount).toBe(1);

      // Denominators counted once: 4 + 2 + 3 = 9 lines/statements; covered: 3 + 2 + 0 = 5 (55.55%).
      expect(report.totals.lines).toEqual({ covered: 5, total: 9, skipped: 0, pct: 55.55 });
      expect(report.totals.statements).toEqual({ covered: 5, total: 9, skipped: 0, pct: 55.55 });
      // Functions: 2 + 1 + 1 = 4 total; covered: 2 + 1 + 0 = 3 (75%).
      expect(report.totals.functions).toEqual({ covered: 3, total: 4, skipped: 0, pct: 75 });
      // Branches: 2 + 2 + 2 = 6 arms; covered: 2 + 2 + 0 = 4 (66.66%).
      expect(report.totals.branches).toEqual({ covered: 4, total: 6, skipped: 0, pct: 66.66 });
      // Least-covered dir is src/renderer (0%), followed by src/shared (75%), then src/main (100%).
      expect(report.leastCoveredDirs.map((d) => d.dir)).toEqual(['src/renderer', 'src/shared', 'src/main']);
    });
  });

  describe('weighted directory counts, zero denominators, and bottom-ten ranking', () => {
    it('weights directory totals by counts, omits zero-denominator dirs, and ranks bottom 10 deterministically', () => {
      const repoRoot = '/repo';
      const sha = 'deadbeef';

      // Build 12 coverable directories + 1 type-only zero-denominator directory.
      // Directory `src/main/weighted` has two files: 10 lines 0% + 90 lines 100% => 90% weighted (NOT 50% average).
      const specs: SyntheticFileSpec[] = [
        // Tied at 0%: `zero-big` (10 uncovered) must rank ahead of `zero-small` (2 uncovered).
        { path: `${repoRoot}/src/main/zero-small/a.ts`, statements: [0, 0] },
        { path: `${repoRoot}/src/main/zero-big/a.ts`, statements: Array.from({ length: 10 }, () => 0) },
        // 10% through 80% dirs
        { path: `${repoRoot}/src/main/d01/a.ts`, statements: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // 10%
        { path: `${repoRoot}/src/main/d02/a.ts`, statements: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0] }, // 20%
        { path: `${repoRoot}/src/main/d03/a.ts`, statements: [1, 1, 1, 0, 0, 0, 0, 0, 0, 0] }, // 30%
        { path: `${repoRoot}/src/main/d04/a.ts`, statements: [1, 1, 1, 1, 0, 0, 0, 0, 0, 0] }, // 40%
        // Tied at 50% with equal uncovered lines (5): lower branch coverage (`d05-low-branch` 0/2) ranks worse than `d05-high-branch` (2/2).
        { path: `${repoRoot}/src/main/d05-high-branch/a.ts`, statements: [1, 1, 1, 1, 1, 0, 0, 0, 0, 0], branches: [[1, 1]] },
        { path: `${repoRoot}/src/main/d05-low-branch/a.ts`, statements: [1, 1, 1, 1, 1, 0, 0, 0, 0, 0], branches: [[0, 0]] },
        { path: `${repoRoot}/src/main/d06/a.ts`, statements: [1, 1, 1, 1, 1, 1, 0, 0, 0, 0] }, // 60%
        { path: `${repoRoot}/src/main/d07/a.ts`, statements: [1, 1, 1, 1, 1, 1, 1, 0, 0, 0] }, // 70%
        // 11th and 12th dirs (80% and weighted 90%) must fall outside the bottom 10.
        { path: `${repoRoot}/src/main/d08/a.ts`, statements: [1, 1, 1, 1, 1, 1, 1, 1, 0, 0] }, // 80%
        { path: `${repoRoot}/src/main/weighted/small.ts`, statements: Array.from({ length: 10 }, () => 0) },
        { path: `${repoRoot}/src/main/weighted/large.ts`, statements: Array.from({ length: 90 }, () => 1) },
        // Type-only zero-denominator directory: must be omitted from ranking.
        { path: `${repoRoot}/src/renderer/types/index.ts`, statements: [] },
      ];

      const half = Math.ceil(specs.length / 2);
      writeShard(tempDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, makeCoverageJson(specs.slice(0, half)));
      writeShard(tempDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, makeCoverageJson(specs.slice(half)));

      const report = mergeCoverageArtifacts({
        artifactsDir: tempDir,
        repoRoot,
        expectedShards: 2,
        expectedSha: sha,
        bottomDirs: 10,
      });

      expect(report.ok).toBe(true);
      expect(report.skippedZeroDenominatorDirs).toBe(1);
      expect(report.directoryCount).toBe(12);
      expect(report.leastCoveredDirs).toHaveLength(10);
      expect(report.leastCoveredDirs.map((d) => d.dir)).toEqual([
        'src/main/zero-big',
        'src/main/zero-small',
        'src/main/d01',
        'src/main/d02',
        'src/main/d03',
        'src/main/d04',
        'src/main/d05-low-branch',
        'src/main/d05-high-branch',
        'src/main/d06',
        'src/main/d07',
      ]);

      // Verify weighted 90% dir is excluded from bottom 10 and correctly computed when bottomDirs=12.
      const fullReport = mergeCoverageArtifacts({
        artifactsDir: tempDir,
        repoRoot,
        expectedShards: 2,
        expectedSha: sha,
        bottomDirs: 12,
      });
      const weighted = fullReport.leastCoveredDirs.find((d) => d.dir === 'src/main/weighted');
      expect(weighted?.lines).toEqual({ covered: 90, total: 100, skipped: 0, pct: 90 });

      const md = formatMarkdownSummary(report);
      expect(md).toContain('### Global Metrics (Merged Across All Linux Shards)');
      expect(md).toContain('### 10 Least-Covered Directories');
      expect(md).toContain('`src/main/zero-big`');
      expect(md).not.toContain('`src/renderer/types`');
    });

    it('rejects a merged coverage map with 0 coverable lines and 0 statements instead of reporting 100%', () => {
      const repoRoot = '/repo';
      const sha = 'zero000';
      const emptyMetrics = makeCoverageJson([{ path: `${repoRoot}/src/renderer/types/a.ts`, statements: [] }]);
      writeShard(tempDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, emptyMetrics);
      writeShard(tempDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, emptyMetrics);

      const report = mergeCoverageArtifacts({ artifactsDir: tempDir, repoRoot, expectedShards: 2, expectedSha: sha });
      expect(report.ok).toBe(false);
      expect(report.totals.lines.pct).toBeNull();
      expect(report.errors.some((e) => e.includes('0 coverable lines'))).toBe(true);
    });
  });

  describe('planted omission, failure, and inconsistency controls', () => {
    const repoRoot = '/repo';
    const sha = 'cafebabe';
    const validCov = makeCoverageJson([{ path: `${repoRoot}/src/shared/ok.ts`, statements: [1, 0] }]);

    it('fails when an expected shard is missing and writes an explicit failure summary', () => {
      writeShard(tempDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);

      const summaryFile = path.join(tempDir, 'step-summary.md');
      let stderr = '';
      const exitCode = runCli(
        ['--artifacts-dir', tempDir, '--repo-root', repoRoot, '--expected-shards', '2', '--expected-sha', sha, '--step-summary'],
        {
          env: { GITHUB_STEP_SUMMARY: summaryFile },
          writeStdout: () => {},
          writeStderr: (text) => { stderr += text; },
        },
      );

      expect(exitCode).toBe(1);
      expect(stderr).toContain('Missing expected coverage shard 2/2');
      const summary = readFileSync(summaryFile, 'utf8');
      expect(summary).toContain('FAILED / INCOMPLETE');
      expect(summary).toContain('Missing expected coverage shard 2/2');
    });

    it('fails when a unit shard reports failure even if a coverage file is present', () => {
      writeShard(tempDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'failure', sha, os: 'ubuntu-latest' }, validCov);
      writeShard(tempDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);

      const report = mergeCoverageArtifacts({ artifactsDir: tempDir, repoRoot, expectedShards: 2, expectedSha: sha });
      expect(report.ok).toBe(false);
      expect(report.shards[0].status).toBe('failed');
      expect(report.errors.some((e) => e.includes('did not succeed'))).toBe(true);
    });

    it('fails on duplicate shards, SHA/metadata mismatch, empty/malformed JSON, and duplicate paths inside a shard', () => {
      // Duplicate shard 1 (different OS dir name) + missing shard 2
      const dupDir = path.join(tempDir, 'dup');
      writeShard(dupDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);
      writeShard(dupDir, 'coverage-linux-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'linux' }, validCov);
      const dupReport = mergeCoverageArtifacts({ artifactsDir: dupDir, repoRoot, expectedShards: 2, expectedSha: sha });
      expect(dupReport.ok).toBe(false);
      expect(dupReport.errors.some((e) => e.includes('Duplicate shard 1'))).toBe(true);

      // SHA mismatch between shards
      const shaDir = path.join(tempDir, 'sha');
      writeShard(shaDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);
      writeShard(shaDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha: 'different-sha', os: 'ubuntu-latest' }, validCov);
      const shaReport = mergeCoverageArtifacts({ artifactsDir: shaDir, repoRoot, expectedShards: 2, expectedSha: sha });
      expect(shaReport.ok).toBe(false);
      expect(shaReport.errors.some((e) => e.includes('disagrees with expected sha'))).toBe(true);

      // Empty 0-byte coverage-final.json
      const emptyDir = path.join(tempDir, 'empty');
      writeShard(emptyDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);
      writeShard(emptyDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, '');
      const emptyReport = mergeCoverageArtifacts({ artifactsDir: emptyDir, repoRoot, expectedShards: 2, expectedSha: sha });
      expect(emptyReport.ok).toBe(false);
      expect(emptyReport.errors.some((e) => e.includes('Empty coverage-final.json'))).toBe(true);

      // Empty `{}` coverage object
      const emptyObjDir = path.join(tempDir, 'empty-obj');
      writeShard(emptyObjDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);
      writeShard(emptyObjDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, {});
      const emptyObjReport = mergeCoverageArtifacts({ artifactsDir: emptyObjDir, repoRoot, expectedShards: 2, expectedSha: sha });
      expect(emptyObjReport.ok).toBe(false);
      expect(emptyObjReport.errors.some((e) => e.includes('0 file entries'))).toBe(true);

      // Duplicate canonical file path within a single shard
      const dupFileDir = path.join(tempDir, 'dup-file');
      const dupWithinShard = {
        [`${repoRoot}/src/shared/ok.ts`]: makeFileCoverage({ path: `${repoRoot}/src/shared/ok.ts`, statements: [1] }),
        './src/shared/ok.ts': makeFileCoverage({ path: './src/shared/ok.ts', statements: [1] }),
      };
      writeShard(dupFileDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, dupWithinShard);
      writeShard(dupFileDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);
      const dupFileReport = mergeCoverageArtifacts({ artifactsDir: dupFileDir, repoRoot, expectedShards: 2, expectedSha: sha });
      expect(dupFileReport.ok).toBe(false);
      expect(dupFileReport.errors.some((e) => e.includes('Duplicate canonical file path'))).toBe(true);

      // Oversized coverage-final.json rejected before read
      const sizeDir = path.join(tempDir, 'size');
      writeShard(sizeDir, 'coverage-ubuntu-latest-1', { shard: 1, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);
      writeShard(sizeDir, 'coverage-ubuntu-latest-2', { shard: 2, totalShards: 2, unitOutcome: 'success', sha, os: 'ubuntu-latest' }, validCov);
      const sizeReport = mergeCoverageArtifacts({ artifactsDir: sizeDir, repoRoot, expectedShards: 2, expectedSha: sha, maxCoverageFileBytes: 16 });
      expect(sizeReport.ok).toBe(false);
      expect(sizeReport.errors.some((e) => e.includes('exceeds size cap'))).toBe(true);
    });

    it('validates CLI arguments cleanly', () => {
      expect(() => parseCliArgs([])).toThrow('Usage:');
      expect(() => parseCliArgs(['--artifacts-dir', tempDir, '--expected-shards', '0'])).toThrow('--expected-shards');
      expect(() => parseCliArgs(['--artifacts-dir', tempDir, '--bottom-dirs', '0'])).toThrow('--bottom-dirs');
      expect(() => parseCliArgs(['--artifacts-dir', tempDir, '--unknown'])).toThrow('unknown argument');
    });
  });

  describe('vitest.config.ts and Validate workflow wiring (#4530)', () => {
    it('configures V8 src coverage including untested files with no dormant thresholds', () => {
      const coverage = (defaultConfig as { test?: { coverage?: { provider?: string; include?: string[]; exclude?: string[]; thresholds?: unknown } } }).test?.coverage;
      expect(coverage?.provider).toBe('v8');
      expect(coverage?.include).toEqual(['src/**/*.{ts,tsx}']);
      expect(coverage?.exclude).toContain('src/**/*.test.{ts,tsx}');
      expect(coverage?.exclude).toContain('src/**/*.d.ts');
      expect(coverage?.exclude).toContain('src/**/__mocks__/**');
      expect(coverage?.thresholds).toBeUndefined();
    });

    it('wires scheduled Linux coverage into existing unit shards and one scheduled-only read-only merge job', () => {
      const unitJob = workflowJob('unit-and-component');
      expect(unitJob).toContain("github.event_name == 'schedule' && runner.os == 'Linux' && '--coverage --coverage.provider=v8 --coverage.reporter=json --coverage.reportsDirectory=coverage-shard'");
      expect(unitJob).toContain('name: test-results-${{ matrix.os }}-${{ matrix.shard }}');
      expect(unitJob).toContain('name: coverage-${{ matrix.os }}-${{ matrix.shard }}');
      expect(unitJob).toContain('path: coverage-shard/');
      expect(unitJob).toContain('retention-days: 7');

      const mergeJob = workflowJob('coverage-summary');
      expect(mergeJob).toContain('needs: [changes, unit-and-component]');
      expect(mergeJob).toContain("github.event_name == 'schedule'");
      expect(mergeJob).toContain('runs-on: ubuntu-latest');
      expect(mergeJob).toContain('timeout-minutes: 5');
      expect(mergeJob).toContain('permissions:\n      contents: read');
      expect(mergeJob).toContain("ELECTRON_SKIP_BINARY_DOWNLOAD: '1'");
      expect(mergeJob).not.toContain('actions/cache');
      expect(mergeJob).toContain('pattern: coverage-ubuntu-latest-*');
      expect(mergeJob).toContain('node scripts/ci/coverage-summary.mjs --artifacts-dir coverage-shards --repo-root "$REPO_ROOT" --expected-shards 2 --expected-sha "$RUN_SHA" --step-summary');

      // Existing non-Linux/other jobs remain untouched.
      const heavyJob = workflowJob('unit-heavy-windows');
      expect(heavyJob).not.toContain('--coverage');
      const failureReporter = workflowJob('report-main-failure');
      expect(failureReporter).not.toContain('coverage-summary');
      expect(failureReporter).toContain("contains(needs.*.result, 'failure')");
    });
  });
});
