import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTestTempDir } from '../../test/temp-dir';
import {
  buildReport,
  classifyUnitArtifactName,
  classifyVitestProject,
  collectArtifactsFromDir,
  collectSingleJunitFile,
  formatMarkdownReport,
  parseCliArgs,
  parseJunitXml,
  runCli,
} from './unit-slow-files-report.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

function junitXml(suites: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites name="vitest tests">\n${suites.join('\n')}\n</testsuites>\n`;
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'slow-file-report-'));
});

afterEach(async () => {
  await removeTestTempDir(tempDir);
});

describe('unit-slow-files-report (#4526)', () => {
  describe('classifyVitestProject', () => {
    it('maps paths to the six vitest.config.ts projects including io and labels unmatched files unknown', () => {
      expect(classifyVitestProject('src/main/services/annex-server.test.ts')).toBe('main');
      expect(classifyVitestProject('scripts/ci/unit-slow-files-report.test.ts')).toBe('main');
      expect(classifyVitestProject('src/main/services/git-watcher.git.test.ts')).toBe('io');
      expect(classifyVitestProject('src\\main\\services\\managed-agents\\git-excludes.git.test.ts')).toBe('io');
      expect(classifyVitestProject('src/renderer/chrome/ChromeSidebar.test.tsx')).toBe('renderer');
      expect(classifyVitestProject('src/renderer/plugins/builtin/canvas/main.test.ts')).toBe('renderer');
      expect(classifyVitestProject('src/renderer/features/agents/chat/view-model.test.ts')).toBe('renderer-node');
      expect(classifyVitestProject('src/shared/icon-limits.test.ts')).toBe('shared');
      expect(classifyVitestProject('src/preload/index.test.ts')).toBe('preload');
      expect(classifyVitestProject('test/annex-v2/handoff-producer-admission.test.ts')).toBe('integration');
      expect(classifyVitestProject('src\\main\\services\\handoff-host.test.ts')).toBe('main');
      expect(classifyVitestProject('src\\main\\services\\handoff-apply.git.test.ts')).toBe('io');
      expect(classifyVitestProject('./e2e/smoke.spec.ts')).toBe('unknown');
    });

    it('maps the listed real-socket suites to io and leaves near-miss neighbours in main (#4526)', () => {
      expect(classifyVitestProject('src/main/services/hook-server.test.ts')).toBe('io');
      expect(classifyVitestProject('src\\main\\services\\clubhouse-mcp\\bridge-env-auth.test.ts')).toBe('io');
      expect(classifyVitestProject('./src/main/telemetry/telemetry-egress.test.ts')).toBe('io');
      expect(classifyVitestProject('src/main/services/auto-update-download.test.ts')).toBe('main');
      expect(classifyVitestProject('src/main/services/clubhouse-mcp/bridge-server.test.ts')).toBe('io');
      expect(classifyVitestProject('src/main/services/clubhouse-mcp/mcp-call-gate.test.ts')).toBe('main');
      expect(classifyVitestProject('src/main/services/annex-server-group-project.test.ts')).toBe('io');
      expect(classifyVitestProject('src\\main\\services\\annex-server-controller-terminals.test.ts')).toBe('io');
      expect(classifyVitestProject('./src/main/services/annex-server-snapshot-frames.test.ts')).toBe('io');
      expect(classifyVitestProject('src/main/services/annex-server.test.ts')).toBe('main');
      expect(classifyVitestProject('src/main/services/annex-server-group-project.test.tsx')).toBe('unknown');
      expect(classifyVitestProject('src/main/services/hook-server.test.tsx')).toBe('unknown');
    });

    it('honors an explicit project attribute when provided', () => {
      expect(classifyVitestProject('src/main/services/handoff-host.test.ts', 'io')).toBe('io');
    });
  });

  describe('classifyUnitArtifactName', () => {
    it('classifies existing Validate unit artifacts and ignores E2E/build artifacts', () => {
      expect(classifyUnitArtifactName('test-results-ubuntu-latest-1')).toEqual({
        os: 'ubuntu-latest',
        job: 'unit-shard-1',
        artifactName: 'test-results-ubuntu-latest-1',
        kind: 'shard',
        partialSuite: false,
      });
      expect(classifyUnitArtifactName('test-results-windows-latest-heavy-transfer')).toEqual({
        os: 'windows-latest',
        job: 'heavy-transfer',
        artifactName: 'test-results-windows-latest-heavy-transfer',
        kind: 'heavy',
        partialSuite: false,
      });
      expect(classifyUnitArtifactName('test-results-windows-latest-heavy-producer')).toEqual({
        os: 'windows-latest',
        job: 'heavy-producer',
        artifactName: 'test-results-windows-latest-heavy-producer',
        kind: 'heavy',
        partialSuite: false,
      });
      expect(classifyUnitArtifactName('macos-unit-results')).toEqual({
        os: 'macos-latest',
        job: 'macos-unit',
        artifactName: 'macos-unit-results',
        kind: 'subset',
        partialSuite: true,
      });

      for (const nonUnit of [
        'playwright-traces-ubuntu-latest-1',
        'annex-traces-windows-2022-2',
        'chat-e2e-traces-ubuntu-latest-1',
        'webpack-ubuntu-latest',
        'packaged-runtime-Linux-X64-abc',
      ]) {
        expect(classifyUnitArtifactName(nonUnit), nonUnit).toBeNull();
      }
    });
  });

  describe('parseJunitXml', () => {
    it('parses Vitest suites with arbitrary attribute order, XML entities, self-closing tags, and CDATA', () => {
      const xml = junitXml([
        `  <testsuite time="42.5" tests="10" failures="1" errors="0" skipped="2" name="src\\main\\services\\a&amp;b.test.ts"><testcase classname="x" name="t"><failure><![CDATA[</testsuite>]]></failure></testcase></testsuite>`,
        `  <testsuite name="src/renderer/App.test.tsx" tests="0" failures="0" errors="0" skipped="0" time="0.01" />`,
        `  <testsuite name="src/shared/custom.test.ts" tests="3" failures="0" errors="0" skipped="0" time="1.25"><properties><property name="project" value="custom-proj" /></properties></testsuite>`,
      ]);

      const parsed = parseJunitXml(xml, {
        os: 'windows-latest',
        job: 'unit-shard-1',
        artifactName: 'test-results-windows-latest-1',
      });

      expect(parsed.status).toBe('has-failures');
      expect(parsed.invalidTimeSuites).toEqual([]);
      expect(parsed.suites).toEqual([
        {
          file: 'src/main/services/a&b.test.ts',
          project: 'main',
          timeSec: 42.5,
          tests: 10,
          failures: 1,
          errors: 0,
          skipped: 2,
          retries: 0,
          flaky: false,
          sourceJob: 'unit-shard-1',
          artifactName: 'test-results-windows-latest-1',
        },
        {
          file: 'src/renderer/App.test.tsx',
          project: 'renderer',
          timeSec: 0.01,
          tests: 0,
          failures: 0,
          errors: 0,
          skipped: 0,
          retries: 0,
          flaky: false,
          sourceJob: 'unit-shard-1',
          artifactName: 'test-results-windows-latest-1',
        },
        {
          file: 'src/shared/custom.test.ts',
          project: 'custom-proj',
          timeSec: 1.25,
          tests: 3,
          failures: 0,
          errors: 0,
          skipped: 0,
          retries: 0,
          flaky: false,
          sourceJob: 'unit-shard-1',
          artifactName: 'test-results-windows-latest-1',
        },
      ]);
    });

    it('reports empty, malformed, truncated, and invalid-time JUnit XML honestly', () => {
      const meta = { os: 'ubuntu-latest', job: 'unit-shard-1', artifactName: 'test-results-ubuntu-latest-1' };

      expect(parseJunitXml('   \n', meta).status).toBe('empty');
      expect(parseJunitXml('not xml at all', meta).status).toBe('malformed');
      expect(parseJunitXml('<testsuites><testsuite name="src/main/a.test.ts" time="1.0">', meta).status).toBe('malformed');

      const withBadTime = parseJunitXml(junitXml([
        '  <testsuite name="src/main/good.test.ts" tests="2" failures="0" errors="0" skipped="0" time="3.5"></testsuite>',
        '  <testsuite name="src/main/bad.test.ts" tests="2" failures="0" errors="0" skipped="0" time="NaN"></testsuite>',
        '  <testsuite name="src/main/missing.test.ts" tests="1" failures="0" errors="0" skipped="0"></testsuite>',
      ]), meta);
      expect(withBadTime.status).toBe('ok');
      expect(withBadTime.suites.map((s) => s.file)).toEqual(['src/main/good.test.ts']);
      expect(withBadTime.invalidTimeSuites).toEqual(['src/main/bad.test.ts', 'src/main/missing.test.ts']);
    });

    it('detects explicit retry/flaky attributes and flakyFailure tags when emitted', () => {
      const parsed = parseJunitXml(junitXml([
        '  <testsuite name="src/main/flaky.test.ts" tests="5" failures="0" errors="0" skipped="0" retries="2" time="12.0"><testcase name="t"><flakyFailure message="timeout"/></testcase></testsuite>',
      ]), { os: 'windows-latest', job: 'unit-shard-2', artifactName: 'test-results-windows-latest-2' });

      expect(parsed.retryMetadataPresent).toBe(true);
      expect(parsed.flakySuiteCount).toBe(1);
      expect(parsed.suites[0].retries).toBe(2);
      expect(parsed.suites[0].flaky).toBe(true);
    });
  });

  describe('unified multi-artifact aggregation', () => {
    it('aggregates across shards and heavy Windows jobs per OS, ignores E2E dirs, and handles missing expected data', () => {
      const writeArtifact = (dirName: string, relFile: string, content: string) => {
        const target = path.join(tempDir, dirName, relFile);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content, 'utf8');
      };

      writeArtifact('test-results-ubuntu-latest-1', 'test-results.xml', junitXml([
        '  <testsuite name="scripts/check-claude-sdk-chunk.test.ts" tests="1" failures="0" errors="0" skipped="0" time="180.0"></testsuite>',
        '  <testsuite name="src/renderer/chrome/ChromeSidebar.test.tsx" tests="161" failures="0" errors="0" skipped="0" time="30.5"></testsuite>',
      ]));
      writeArtifact('test-results-ubuntu-latest-2', 'test-results.xml', junitXml([
        '  <testsuite name="src/main/services/annex-server.test.ts" tests="1176" failures="0" errors="0" skipped="0" time="149.5"></testsuite>',
      ]));
      writeArtifact('test-results-windows-latest-1', 'test-results.xml', junitXml([
        '  <testsuite name="test/annex-v2/reverse-parity.test.ts" tests="113" failures="0" errors="0" skipped="0" time="85.0"></testsuite>',
      ]));
      writeArtifact('test-results-windows-latest-heavy-producer', 'test-results.xml', junitXml([
        '  <testsuite name="test/annex-v2/handoff-producer-admission.test.ts" tests="138" failures="0" errors="0" skipped="0" time="254.9"></testsuite>',
      ]));
      writeArtifact('macos-unit-results', 'test-results/macos-unit.xml', junitXml([
        '  <testsuite name="src/main/menu.test.ts" tests="12" failures="0" errors="0" skipped="0" time="2.4"></testsuite>',
      ]));
      writeArtifact('playwright-traces-ubuntu-latest-1', 'junit.xml', junitXml([
        '  <testsuite name="e2e/slow.spec.ts" tests="1" failures="0" errors="0" skipped="0" time="999.0"></testsuite>',
      ]));

      const collected = collectArtifactsFromDir(tempDir, {
        expectedArtifacts: [
          'test-results-ubuntu-latest-1',
          'test-results-ubuntu-latest-2',
          'test-results-windows-latest-1',
          'test-results-windows-latest-2',
          'test-results-windows-latest-heavy-producer',
        ],
        expectedOs: ['ubuntu-latest', 'windows-latest', 'macos-latest'],
      });

      expect(collected.ignoredArtifacts).toEqual(['playwright-traces-ubuntu-latest-1']);
      expect(collected.missingExpectedOs).toEqual([]);

      const report = buildReport({
        sources: collected.sources,
        ignoredArtifacts: collected.ignoredArtifacts,
        missingExpectedOs: collected.missingExpectedOs,
        top: 10,
        scope: 'unified',
      });

      expect(report.ioGateDeferred).toBe(true);
      expect(report.osReports.map((r) => r.os)).toEqual(['ubuntu-latest', 'windows-latest', 'macos-latest']);

      const ubuntu = report.osReports[0];
      expect(ubuntu.completeness).toBe('complete');
      expect(ubuntu.topSlowFiles.map((f) => f.file)).toEqual([
        'scripts/check-claude-sdk-chunk.test.ts',
        'src/main/services/annex-server.test.ts',
        'src/renderer/chrome/ChromeSidebar.test.tsx',
      ]);
      expect(ubuntu.projects.map((p) => [p.project, p.fileCount])).toEqual([
        ['main', 2],
        ['renderer', 1],
      ]);

      const windows = report.osReports[1];
      expect(windows.completeness).toBe('incomplete');
      expect(windows.sources.find((s) => s.artifactName === 'test-results-windows-latest-2')?.status).toBe('missing');
      expect(windows.topSlowFiles.map((f) => [f.file, f.sourceJob])).toEqual([
        ['test/annex-v2/handoff-producer-admission.test.ts', 'heavy-producer'],
        ['test/annex-v2/reverse-parity.test.ts', 'unit-shard-1'],
      ]);

      const macos = report.osReports[2];
      expect(macos.completeness).toBe('partial-subset');

      const md = formatMarkdownReport(report);
      expect(md).toContain('Unified Report');
      expect(md).toContain('test-results-windows-latest-2 (missing');
      expect(md).toContain('macos-latest includes partial-subset results (macos-unit)');
      expect(md).toContain('Deferred gate (#4526)');
      expect(md).toContain('partial classification');
      expect(md).not.toContain('does not yet classify an `io` project');
      expect(md).not.toContain('e2e/slow.spec.ts');
    });
  });

  describe('duplicate, failure, retry, and missing-data honesty', () => {
    it('surfaces duplicate files across shards without double-counting, plus failure and run-attempt caveats', () => {
      const shard1 = parseJunitXml(junitXml([
        '  <testsuite name="src/main/overlap.test.ts" tests="10" failures="0" errors="0" skipped="0" time="12.0"></testsuite>',
        '  <testsuite name="src/main/fail.test.ts" tests="4" failures="1" errors="0" skipped="0" time="35.0"></testsuite>',
      ]), { os: 'ubuntu-latest', job: 'unit-shard-1', artifactName: 'test-results-ubuntu-latest-1' });
      const shard2 = parseJunitXml(junitXml([
        '  <testsuite name="src/main/overlap.test.ts" tests="10" failures="0" errors="0" skipped="0" time="18.0"></testsuite>',
      ]), { os: 'ubuntu-latest', job: 'unit-shard-2', artifactName: 'test-results-ubuntu-latest-2' });

      const report = buildReport({
        sources: [shard1, shard2],
        scope: 'unified',
        runAttempt: 2,
      });

      const ubuntu = report.osReports[0];
      expect(ubuntu.fileCount).toBe(2);
      expect(ubuntu.duplicates).toEqual([
        {
          file: 'src/main/overlap.test.ts',
          occurrences: 2,
          sources: ['unit-shard-1', 'unit-shard-2'],
          maxTimeSec: 18,
          sumTimeSec: 30,
        },
      ]);
      expect(ubuntu.topSlowFiles.map((f) => [f.file, f.timeSec])).toEqual([
        ['src/main/fail.test.ts', 35],
        ['src/main/overlap.test.ts', 18],
      ]);

      const md = formatMarkdownReport(report);
      expect(md).toContain('duplicate <testsuite> entries');
      expect(md).toContain('(x2 dup; max)');
      expect(md).toContain('1 failing/errored suite(s)');
      expect(md).toContain('Workflow run attempt 2');
      expect(md).toContain('Vitest JUnit XML does not record per-test retry counts');
    });

    it('does not count a shard-skipped chunk guard as a second run of the file the chunk job ran (#4725)', () => {
      const guard = 'scripts/check-claude-sdk-chunk.test.ts';
      const skipped = `  <testsuite name="${guard}" tests="1" failures="0" errors="0" skipped="1" time="0"></testsuite>`;
      const ran = `  <testsuite name="${guard}" tests="1" failures="0" errors="0" skipped="0" time="90.0"></testsuite>`;
      const shard = parseJunitXml(junitXml([skipped]), { os: 'ubuntu-latest', job: 'unit-shard-1', artifactName: 'test-results-ubuntu-latest-1' });
      const chunkMeta = classifyUnitArtifactName('test-results-ubuntu-latest-chunk-guards');
      expect(chunkMeta?.job).toBe('chunk-guards');

      for (const sources of [[shard, parseJunitXml(junitXml([ran]), chunkMeta!)], [parseJunitXml(junitXml([ran]), chunkMeta!), shard]]) {
        const [ubuntu] = buildReport({ sources, scope: 'unified' }).osReports;
        expect(ubuntu.duplicates).toEqual([]);
        expect([ubuntu.fileCount, ubuntu.testCount, ubuntu.skippedCount]).toEqual([1, 1, 0]);
        expect(ubuntu.topSlowFiles.map((f) => [f.sourceJob, f.timeSec, f.skipped])).toEqual([['chunk-guards', 90, 0]]);
        // The shard's own row still says what it skipped.
        expect(ubuntu.sources.find((s) => s.job === 'unit-shard-1')?.skippedCount).toBe(1);
      }

      // Without the chunk job's result the skip stays visible as a skip.
      const [alone] = buildReport({ sources: [shard], scope: 'unified' }).osReports;
      expect([alone.fileCount, alone.skippedCount]).toEqual([1, 1]);

      // Only that pairing is merged. A second real run, a skip from another job
      // and a skip on another OS are all reported as before.
      const report = (...sources: ReturnType<typeof parseJunitXml>[]) => buildReport({ sources, scope: 'unified' }).osReports;
      const chunk = parseJunitXml(junitXml([ran]), chunkMeta!);
      const ranTwice = parseJunitXml(junitXml([ran]), { os: 'ubuntu-latest', job: 'unit-shard-2', artifactName: 'test-results-ubuntu-latest-2' });
      expect(report(ranTwice, chunk)[0].duplicates.map((d) => d.file)).toEqual([guard]);
      const heavy = parseJunitXml(junitXml([skipped]), { os: 'ubuntu-latest', job: 'heavy-x', artifactName: 'test-results-ubuntu-latest-heavy-x' });
      expect(report(heavy, chunk)[0].duplicates.map((d) => d.file)).toEqual([guard]);
      const windows = parseJunitXml(junitXml([skipped]), { os: 'windows-latest', job: 'unit-shard-1', artifactName: 'test-results-windows-latest-1' });
      expect(report(windows, chunk).map((r) => [r.os, r.skippedCount])).toEqual([['ubuntu-latest', 0], ['windows-latest', 1]]);
    });

    it('treats a missing single JUnit file honestly as partial-job-incomplete and exits 0', () => {
      const missingPath = path.join(tempDir, 'does-not-exist.xml');
      const summaryPath = path.join(tempDir, 'step-summary.md');
      let stdout = '';
      let stderr = '';

      const exitCode = runCli(
        ['--junit', missingPath, '--os', 'windows-latest', '--job', 'unit-shard-2', '--scope', 'partial', '--step-summary'],
        {
          env: { GITHUB_STEP_SUMMARY: summaryPath },
          writeStdout: (text) => { stdout += text; },
          writeStderr: (text) => { stderr += text; },
        },
      );

      expect(exitCode).toBe(0);
      expect(stderr).toBe('');
      expect(stdout).toContain('Partial Visibility (Single Job)');
      expect(stdout).toContain('partial-job-incomplete');
      expect(stdout).toContain('JUnit file not found');
      expect(stdout).toContain('Deferred gate (#4526)');
      expect(readFileSync(summaryPath, 'utf8')).toBe(stdout);
    });

    it('emits both partial-job and partial-subset caveats for macos-unit single-job runs', () => {
      const xmlPath = path.join(tempDir, 'macos-unit.xml');
      writeFileSync(xmlPath, junitXml([
        '  <testsuite name="src/main/menu.test.ts" tests="8" failures="0" errors="0" skipped="0" time="1.5"></testsuite>',
      ]), 'utf8');

      const source = collectSingleJunitFile(xmlPath, {
        os: 'macos-latest',
        job: 'macos-unit',
        artifactName: 'macos-unit-results',
        partialSuite: true,
      });
      const report = buildReport({ sources: [source], scope: 'partial' });
      const md = formatMarkdownReport(report);

      expect(md).toContain('Partial visibility (single job/shard)');
      expect(md).toContain('macos-latest includes partial-subset results (macos-unit)');
    });

    it('attributes src/main/**/*.git.test.ts suites to io in report aggregation while keeping the timing gate deferred', () => {
      const xmlPath = path.join(tempDir, 'heavy-producer.xml');
      writeFileSync(xmlPath, junitXml([
        '  <testsuite name="src/main/services/annex-server.test.ts" tests="50" failures="0" errors="0" skipped="0" time="42.0"></testsuite>',
        '  <testsuite name="src/main/services/git-watcher.git.test.ts" tests="12" failures="0" errors="0" skipped="0" time="36.5"></testsuite>',
        '  <testsuite name="test/annex-v2/handoff-producer-admission.test.ts" tests="20" failures="0" errors="0" skipped="0" time="88.0"></testsuite>',
      ]), 'utf8');

      const source = collectSingleJunitFile(xmlPath, {
        os: 'windows-latest',
        job: 'heavy-producer',
        artifactName: 'test-results-windows-latest-heavy-producer',
      });
      const report = buildReport({ sources: [source], scope: 'partial' });
      expect(report.ioGateDeferred).toBe(true);
      expect(report.osReports[0].projects.map((p) => [p.project, p.fileCount])).toEqual([
        ['main', 1],
        ['io', 1],
        ['integration', 1],
      ]);
      const md = formatMarkdownReport(report);
      expect(md).toContain('| `io` | 1 | 12 | 36.50s |');
      expect(md).toContain('| 36.50s | `io` | heavy-producer | 12 | 0 | 0 | `src/main/services/git-watcher.git.test.ts` |');
      expect(md).toContain('partial classification');
    });
  });

  describe('CLI argument handling and JSON output', () => {
    it('validates mutually exclusive and required flags cleanly', () => {
      expect(() => parseCliArgs([])).toThrow('Usage:');
      expect(() => parseCliArgs(['--junit', 'a.xml', '--artifacts-dir', 'dir', '--os', 'ubuntu-latest', '--job', 'j'])).toThrow('Usage:');
      expect(() => parseCliArgs(['--junit', 'a.xml'])).toThrow('--os');
      expect(() => parseCliArgs(['--artifacts-dir', 'dir', '--top', '0'])).toThrow('--top');
      expect(() => parseCliArgs(['--artifacts-dir', 'dir', '--scope', 'all'])).toThrow('--scope');
      expect(() => parseCliArgs(['--artifacts-dir', 'dir', '--unknown'])).toThrow('unknown argument');

      let stderr = '';
      expect(runCli(['--unknown'], { writeStderr: (text) => { stderr += text; } })).toBe(1);
      expect(stderr).toContain('Usage:');
    });

    it('supports --json output and reads GITHUB_RUN_ATTEMPT from env', () => {
      const xmlPath = path.join(tempDir, 'test-results.xml');
      writeFileSync(xmlPath, junitXml([
        '  <testsuite name="src/main/services/handoff-host-transfer.git.test.ts" tests="44" failures="0" errors="0" skipped="0" time="251.0"></testsuite>',
      ]), 'utf8');

      let stdout = '';
      const exitCode = runCli(
        ['--junit', xmlPath, '--os', 'windows-latest', '--job', 'heavy-transfer', '--json'],
        {
          env: { GITHUB_RUN_ATTEMPT: '3' },
          writeStdout: (text) => { stdout += text; },
        },
      );

      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout) as { scope: string; runAttempt: number; ioGateDeferred: boolean; osReports: Array<{ filesAtOrAboveFloorThreshold: number }> };
      expect(parsed.scope).toBe('partial');
      expect(parsed.runAttempt).toBe(3);
      expect(parsed.ioGateDeferred).toBe(true);
      expect(parsed.osReports[0].filesAtOrAboveFloorThreshold).toBe(1);
    });
  });

  describe('Validate workflow wiring (#4526 / #4527 boundary)', () => {
    it('runs nightly per-job summaries inside existing producing unit jobs without adding a runner or touching report-main-failure', () => {
      for (const [jobId, expectedFile, expectedArtifact] of [
        ['unit-and-component', 'test-results.xml', 'test-results-${{ matrix.os }}-${{ matrix.shard }}'],
        ['unit-heavy-windows', 'test-results.xml', 'test-results-windows-latest-heavy-${{ matrix.suite }}'],
        ['macos-unit', 'test-results/macos-unit.xml', 'macos-unit-results'],
      ]) {
        const job = workflowJob(jobId);
        expect(job, jobId).toContain('node scripts/ci/unit-slow-files-report.mjs');
        expect(job, jobId).toContain(`--junit ${expectedFile}`);
        expect(job, jobId).toContain(`--artifact-name ${expectedArtifact}`);
        expect(job, jobId).toContain('--scope partial --step-summary');
        expect(job, jobId).toContain("github.event_name == 'schedule'");
        expect(job, jobId).toContain('continue-on-error: true');
      }

      const macosJob = workflowJob('macos-unit');
      expect(macosJob).toContain('--partial-subset');

      const failureReporter = workflowJob('report-main-failure');
      expect(failureReporter).toContain("contains(needs.*.result, 'failure')");
      expect(failureReporter).not.toContain('unit-slow-files-report');
    });
  });
});
