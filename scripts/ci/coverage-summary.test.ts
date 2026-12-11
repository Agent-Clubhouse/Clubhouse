import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import defaultConfig from '../../vitest.config';
import { removeTestTempDir } from '../../test/temp-dir';
import {
  formatMarkdownSummary,
  normalizeSrcPath,
  runCli,
  summarizeCoverageJson,
  verifyExpectedBlobs,
  verifyShardSummaries,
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

function metric(covered: number, total: number) {
  return { total, covered, skipped: 0, pct: total > 0 ? Math.floor((1000 * 100 * covered) / total / 10) / 100 : 100 };
}

function fileMetrics(linesCov: number, linesTot: number, branchesCov = 0, branchesTot = 0) {
  return {
    lines: metric(linesCov, linesTot),
    statements: metric(linesCov, linesTot),
    functions: metric(linesCov > 0 ? 1 : 0, linesTot > 0 ? 1 : 0),
    branches: metric(branchesCov, branchesTot),
  };
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'coverage-summary-'));
});

afterEach(async () => {
  await removeTestTempDir(tempDir);
});

describe('coverage-summary (#4530)', () => {
  it('verifies exact distinct non-empty shard blobs and rejects missing, empty, or extra files', () => {
    const blobs = path.join(tempDir, 'blob');
    mkdirSync(blobs, { recursive: true });
    writeFileSync(path.join(blobs, 'blob-1-2.json'), '["5.1.2"]', 'utf8');
    writeFileSync(path.join(blobs, 'blob-2-2.json'), '["5.1.2"]', 'utf8');
    expect(verifyExpectedBlobs(blobs, ['blob-1-2.json', 'blob-2-2.json'])).toEqual({
      ok: true,
      missing: [],
      empty: [],
      unexpected: [],
    });

    const missingDir = path.join(tempDir, 'missing');
    mkdirSync(missingDir, { recursive: true });
    writeFileSync(path.join(missingDir, 'blob-1-2.json'), '["5.1.2"]', 'utf8');
    const summaryFile = path.join(tempDir, 'step-summary.md');
    let stderr = '';
    expect(
      runCli(['--verify-blobs', missingDir, '--expected-blobs', 'blob-1-2.json,blob-2-2.json', '--step-summary'], {
        env: { GITHUB_STEP_SUMMARY: summaryFile },
        writeStdout: () => {},
        writeStderr: (s) => { stderr += s; },
      }),
    ).toBe(1);
    expect(stderr).toContain('missing=[blob-2-2.json]');
    expect(readFileSync(summaryFile, 'utf8')).toContain('FAILED');

    writeFileSync(path.join(missingDir, 'blob-2-2.json'), '', 'utf8');
    expect(verifyExpectedBlobs(missingDir, ['blob-1-2.json', 'blob-2-2.json']).empty).toEqual(['blob-2-2.json']);

    writeFileSync(path.join(missingDir, 'blob-2-2.json'), '["5.1.2"]', 'utf8');
    writeFileSync(path.join(missingDir, 'extra.json'), '{}', 'utf8');
    expect(verifyExpectedBlobs(missingDir, ['blob-1-2.json', 'blob-2-2.json']).unexpected).toEqual(['extra.json']);
  });

  it('verifies both expected shard summaries show active instrumentation and fails on zero-covered, missing, or malformed summaries', () => {
    const expected = ['coverage-shard-summary-ubuntu-latest-1', 'coverage-shard-summary-ubuntu-latest-2'];
    const writeSummary = (base: string, artifact: string, content: string) => {
      const dir = path.join(base, artifact);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'coverage-summary.json'), content, 'utf8');
    };

    // Positive control: both shards have valid total.lines.total > 0 and total.lines.covered > 0.
    const okDir = path.join(tempDir, 'summaries-ok');
    writeSummary(okDir, expected[0], JSON.stringify({ total: fileMetrics(12, 20) }));
    writeSummary(okDir, expected[1], JSON.stringify({ total: fileMetrics(8, 20) }));
    expect(verifyShardSummaries(okDir, expected).ok).toBe(true);
    expect(runCli(['--verify-shard-summaries', okDir, '--expected-summaries', expected.join(',')], { writeStdout: () => {}, writeStderr: () => {} })).toBe(0);

    // Negative control 1: one zero-covered shard must fail with non-zero exit.
    const zeroDir = path.join(tempDir, 'summaries-zero');
    writeSummary(zeroDir, expected[0], JSON.stringify({ total: fileMetrics(12, 20) }));
    writeSummary(zeroDir, expected[1], JSON.stringify({ total: fileMetrics(0, 20) }));
    let zeroStderr = '';
    expect(runCli(['--verify-shard-summaries', zeroDir, '--expected-summaries', expected.join(',')], { writeStdout: () => {}, writeStderr: (s) => { zeroStderr += s; } })).toBe(1);
    expect(zeroStderr).toContain(expected[1]);
    expect(zeroStderr).toContain('total.lines.covered must be > 0');

    // Negative control 2: missing expected summary must fail with non-zero exit.
    const missingDir = path.join(tempDir, 'summaries-missing');
    writeSummary(missingDir, expected[0], JSON.stringify({ total: fileMetrics(12, 20) }));
    let missingStderr = '';
    expect(runCli(['--verify-shard-summaries', missingDir, '--expected-summaries', expected.join(',')], { writeStdout: () => {}, writeStderr: (s) => { missingStderr += s; } })).toBe(1);
    expect(missingStderr).toContain(expected[1]);
    expect(missingStderr).toContain('missing coverage-summary.json');

    // Negative control 3: malformed expected summary must fail with non-zero exit.
    const badDir = path.join(tempDir, 'summaries-bad');
    writeSummary(badDir, expected[0], JSON.stringify({ total: fileMetrics(12, 20) }));
    writeSummary(badDir, expected[1], '{not-json');
    let badStderr = '';
    expect(runCli(['--verify-shard-summaries', badDir, '--expected-summaries', expected.join(',')], { writeStdout: () => {}, writeStderr: (s) => { badStderr += s; } })).toBe(1);
    expect(badStderr).toContain(expected[1]);
    expect(badStderr).toContain('malformed JSON');
  });

  it('formats four global metrics and weighted bottom-10 directories including untested files and omitting 0/0 dirs', () => {
    const repoRoot = '/home/runner/work/Clubhouse/Clubhouse';
    const summaryJson: Record<string, ReturnType<typeof fileMetrics>> = {
      total: fileMetrics(131, 202, 2, 4),
      // Tied at 0%: zero-big (10 uncovered) ranks ahead of zero-small (2 uncovered).
      [`${repoRoot}/src/main/zero-small/a.ts`]: fileMetrics(0, 2),
      [`${repoRoot}/src/main/zero-big/a.ts`]: fileMetrics(0, 10),
      [`${repoRoot}/src/main/d01/a.ts`]: fileMetrics(1, 10),
      [`${repoRoot}/src/main/d02/a.ts`]: fileMetrics(2, 10),
      [`${repoRoot}/src/main/d03/a.ts`]: fileMetrics(3, 10),
      [`${repoRoot}/src/main/d04/a.ts`]: fileMetrics(4, 10),
      // Tied at 50% (5 uncovered): lower branch ratio ranks worse.
      [`${repoRoot}/src/main/d05-high-branch/a.ts`]: fileMetrics(5, 10, 2, 2),
      [`${repoRoot}/src/main/d05-low-branch/a.ts`]: fileMetrics(5, 10, 0, 2),
      [`${repoRoot}/src/main/d06/a.ts`]: fileMetrics(6, 10),
      [`${repoRoot}/src/main/d07/a.ts`]: fileMetrics(7, 10),
      [`${repoRoot}/src/main/d08/a.ts`]: fileMetrics(8, 10),
      // Weighted directory: 0/10 + 90/90 = 90/100 (90%), NOT 50% average.
      [`${repoRoot}/src/main/weighted/untested.ts`]: fileMetrics(0, 10),
      [`${repoRoot}/src/main/weighted/covered.ts`]: fileMetrics(90, 90),
      // Type-only 0/0 directory must be omitted from ranking.
      [`${repoRoot}/src/renderer/types/index.ts`]: fileMetrics(0, 0),
    };
    const summaryPath = path.join(tempDir, 'coverage-summary.json');
    writeFileSync(summaryPath, JSON.stringify(summaryJson), 'utf8');

    const report = summarizeCoverageJson({ summaryPath, repoRoot, sha: 'abc123' });
    expect(report.fileCount).toBe(14);
    expect(report.untestedFileCount).toBe(3);
    expect(report.skippedZeroDenominatorDirs).toBe(1);
    expect(report.totals.lines).toEqual({ covered: 131, total: 202, pct: 64.85 });
    expect(report.totals.branches).toEqual({ covered: 2, total: 4, pct: 50 });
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

    const allDirs = summarizeCoverageJson({ summaryPath, repoRoot, bottomDirs: 12 });
    expect(allDirs.leastCoveredDirs.find((d) => d.dir === 'src/main/weighted')?.lines).toEqual({ covered: 90, total: 100, pct: 90 });

    const md = formatMarkdownSummary(report);
    expect(md).toContain('| Lines | 131 | 202 | 64.85% |');
    expect(md).toContain('### 10 Least-Covered Directories');
    expect(md).toContain('`src/main/zero-big`');
    expect(md).toContain('not comparable to uncovered benchmarks');
    expect(md).not.toContain('`src/renderer/types`');
  });

  it('rejects 0/0 global denominators, invalid paths, and empty or missing summaries', () => {
    expect(() => normalizeSrcPath('/other/src/a.ts', '/repo')).toThrow(/outside repo root/);
    expect(() => normalizeSrcPath('../src/a.ts', '/repo')).toThrow(/traversal/);
    expect(() => normalizeSrcPath('/repo/scripts/a.mjs', '/repo')).toThrow(/outside src\/ scope/);

    const zeroPath = path.join(tempDir, 'zero.json');
    writeFileSync(zeroPath, JSON.stringify({ total: fileMetrics(0, 0), '/repo/src/types.ts': fileMetrics(0, 0) }), 'utf8');
    expect(() => summarizeCoverageJson({ summaryPath: zeroPath, repoRoot: '/repo' })).toThrow(/0 coverable lines/);
    expect(() => summarizeCoverageJson({ summaryPath: path.join(tempDir, 'nope.json'), repoRoot: '/repo' })).toThrow(/Missing/);
  });

  it('keeps vitest.config.ts and Validate wired to built-in Vitest blob + --merge-reports without PR impact', () => {
    const coverage = (defaultConfig as { test?: { coverage?: { provider?: string; include?: string[]; exclude?: string[]; thresholds?: unknown } } }).test?.coverage;
    expect(coverage?.provider).toBe('v8');
    expect(coverage?.include).toEqual(['src/**/*.{ts,tsx}']);
    expect(coverage?.exclude).toContain('src/**/*.test.{ts,tsx}');
    expect(coverage?.exclude).toContain('src/**/*.d.ts');
    expect(coverage?.thresholds).toBeUndefined();

    const unitJob = workflowJob('unit-and-component');
    expect(unitJob).toContain('--reporter=default --reporter=junit --outputFile.junit=test-results.xml');
    expect(unitJob).toContain("github.event_name == 'schedule' && runner.os == 'Linux' && '--reporter=blob --coverage --coverage.provider=v8 --coverage.reporter=json-summary --coverage.reportOnFailure --coverage.reportsDirectory=coverage-shard'");
    expect(unitJob).toContain('name: coverage-blob-${{ matrix.os }}-${{ matrix.shard }}');
    expect(unitJob).toContain('path: .vitest/blob/blob-${{ matrix.shard }}-${{ matrix.os == \'ubuntu-latest\' && 4 || 2 }}.json');
    expect(unitJob).toContain('include-hidden-files: true');
    expect(unitJob).toContain('name: coverage-shard-summary-${{ matrix.os }}-${{ matrix.shard }}');
    expect(unitJob).toContain('path: coverage-shard/coverage-summary.json');
    expect(unitJob).toContain('retention-days: 7');

    const mergeJob = workflowJob('coverage-summary');
    expect(mergeJob).toContain('needs: [changes, unit-and-component]');
    expect(mergeJob).toContain("github.event_name == 'schedule'");
    expect(mergeJob).toContain('runs-on: ubuntu-latest');
    expect(mergeJob).toContain('timeout-minutes: 5');
    expect(mergeJob).toContain('permissions:\n      contents: read');
    expect(mergeJob).toContain("ELECTRON_SKIP_BINARY_DOWNLOAD: '1'");
    expect(mergeJob).not.toContain('actions/cache');
    expect(mergeJob).toContain('pattern: coverage-blob-ubuntu-latest-*');
    expect(mergeJob).toContain('merge-multiple: true');
    expect(mergeJob).toContain('--verify-blobs .vitest/blob --expected-blobs blob-1-4.json,blob-2-4.json,blob-3-4.json,blob-4-4.json --step-summary');
    expect(mergeJob).toContain('pattern: coverage-shard-summary-ubuntu-latest-*');
    expect(mergeJob).toContain('path: coverage-shard-summaries');
    expect(mergeJob).toContain('--verify-shard-summaries coverage-shard-summaries --expected-summaries coverage-shard-summary-ubuntu-latest-1,coverage-shard-summary-ubuntu-latest-2,coverage-shard-summary-ubuntu-latest-3,coverage-shard-summary-ubuntu-latest-4 --step-summary');
    expect(mergeJob.indexOf('--verify-shard-summaries')).toBeLessThan(mergeJob.indexOf('--merge-reports=.vitest/blob'));
    expect(mergeJob).toContain('npx vitest run --merge-reports=.vitest/blob --reporter=default --coverage --coverage.provider=v8 --coverage.reporter=json-summary --coverage.reportsDirectory=coverage-merged');
    expect(mergeJob).toContain('node scripts/ci/coverage-summary.mjs --summary coverage-merged/coverage-summary.json --repo-root "$REPO_ROOT" --sha "$RUN_SHA" --step-summary');

    const failureReporter = workflowJob('report-main-failure');
    expect(failureReporter).not.toContain('coverage-summary');
    expect(failureReporter).toContain("contains(needs.*.result, 'failure')");
  });
});
