import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildRetryReport,
  escapeAndCap,
  formatFlakyWarningAnnotation,
  formatJsonReport,
  formatMarkdownSummary,
  MAX_ANNOTATION_BYTES,
  MAX_ANNOTATION_ITEMS,
  MAX_JOB_LABEL_BYTES,
  MAX_JSON_BYTES,
  MAX_MARKDOWN_BYTES,
  MAX_SPEC_PATH_BYTES,
  MAX_SUMMARY_ROWS,
  MAX_TEST_NAME_BYTES,
  parseCliArgs,
  parsePlaywrightJsonReport,
  parsePlaywrightJunitXml,
  runCli,
  utf8Bytes,
} from './e2e-retry-summary.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

const requireFromHere = createRequire(import.meta.url);
const { runnerReporters } = requireFromHere('playwright/lib/runner') as {
  runnerReporters: {
    createReporters: (
      configInternal: Record<string, unknown>,
      mode: string,
      descriptions: Array<[string, Record<string, unknown>]>,
    ) => Promise<Array<{
      onConfigure?: (cfg: Record<string, unknown>) => void;
      onBegin?: (suite: Record<string, unknown>) => void;
      onEnd?: (result: Record<string, unknown>) => Promise<void> | void;
    }>>;
  };
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-retry-summary-'));
  tempDirs.push(dir);
  return dir;
}

interface SuiteSpec {
  name: string;
  tests: number;
  failures?: number;
  errors?: number;
  skipped?: number;
  body: string;
}

/** Build a JUnit XML document whose root <testsuites> totals match its child <testsuite> declarations. */
function junitXml(suites: SuiteSpec[]): string {
  const totals = suites.reduce(
    (acc, s) => ({
      tests: acc.tests + s.tests,
      failures: acc.failures + (s.failures ?? 0),
      errors: acc.errors + (s.errors ?? 0),
      skipped: acc.skipped + (s.skipped ?? 0),
    }),
    { tests: 0, failures: 0, errors: 0, skipped: 0 },
  );
  const rendered = suites.map((s) => (
    `<testsuite name="${s.name}" tests="${s.tests}" failures="${s.failures ?? 0}" skipped="${s.skipped ?? 0}" errors="${s.errors ?? 0}" time="1.0">\n${s.body}\n</testsuite>`
  ));
  return `<testsuites id="" name="" tests="${totals.tests}" failures="${totals.failures}" skipped="${totals.skipped}" errors="${totals.errors}" time="1.0">\n${rendered.join('\n')}\n</testsuites>\n`;
}

function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

interface SyntheticAttempt {
  retry: number;
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  errorMessage?: string;
}

interface SyntheticTest {
  title: string;
  file: string;
  expectedStatus: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  outcome: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  attempts: SyntheticAttempt[];
}

/** Run Playwright's actual native JUnitReporter and JSONReporter on synthetic test runs. */
async function emitNativePlaywrightReports(dir: string, tests: SyntheticTest[]) {
  const mkTest = (spec: SyntheticTest) => ({
    id: `${spec.file}:${spec.title}`,
    title: spec.title,
    tags: [],
    annotations: [],
    timeout: 30_000,
    expectedStatus: spec.expectedStatus,
    location: { file: `/repo/e2e/${spec.file}`, line: 10, column: 1 },
    titlePath: () => ['', '', spec.file, spec.title],
    results: spec.attempts.map((a) => ({
      retry: a.retry,
      status: a.status,
      duration: 50,
      startTime: new Date('2026-12-06T00:00:00.000Z'),
      stdout: [],
      stderr: [],
      attachments: [],
      steps: [],
      annotations: [],
      errors: a.errorMessage ? [{ message: a.errorMessage }] : [],
      error: a.errorMessage ? { message: a.errorMessage, stack: `Error: ${a.errorMessage}\n at /secret/file.ts:1:1` } : undefined,
      workerIndex: 0,
      parallelIndex: 0,
    })),
    outcome: () => spec.outcome,
    ok: () => spec.outcome === 'expected' || spec.outcome === 'flaky' || spec.outcome === 'skipped',
  });

  const byFile = new Map<string, ReturnType<typeof mkTest>[]>();
  for (const t of tests) {
    const list = byFile.get(t.file) ?? [];
    list.push(mkTest(t));
    byFile.set(t.file, list);
  }

  const fileSuites = Array.from(byFile.entries()).map(([file, list]) => ({
    title: file,
    location: { file: `/repo/e2e/${file}`, line: 1, column: 1 },
    suites: [],
    tests: list,
    allTests: () => list,
  }));
  const allTests = fileSuites.flatMap((s) => s.tests);
  const projectObj = {
    outputDir: '/repo/test-results',
    repeatEach: 1,
    retries: 1,
    metadata: {},
    name: '',
    testDir: '/repo/e2e',
    testIgnore: [],
    testMatch: [],
    timeout: 30_000,
  };
  const projectSuite = { title: '', suites: fileSuites, project: () => projectObj, allTests: () => allTests };
  const rootSuite = { title: '', suites: [projectSuite], allTests: () => allTests };
  const fullConfig = {
    rootDir: '/repo/e2e',
    configFile: '/repo/playwright.config.ts',
    projects: [projectObj],
    reporter: [],
    tags: [],
    grep: /.*/,
    grepInvert: null,
    metadata: {},
    workers: 1,
  };
  const configInternal = { config: fullConfig, configDir: '/repo', configCLIOverrides: {} };

  const junitRetriesPath = path.join(dir, 'native-junit-retries.xml');
  const junitLegacyPath = path.join(dir, 'native-junit-legacy.xml');
  const jsonPath = path.join(dir, 'native-report.json');

  const reporters = await runnerReporters.createReporters(configInternal, 'test', [
    ['null', {}],
    ['junit', { outputFile: junitRetriesPath, includeRetries: true }],
    ['junit', { outputFile: junitLegacyPath, includeRetries: false }],
    ['json', { outputFile: jsonPath }],
  ]);

  for (const reporter of reporters) {
    reporter.onConfigure?.(fullConfig);
    reporter.onBegin?.(rootSuite);
    await reporter.onEnd?.({ status: 'passed', startTime: new Date('2026-12-06T00:00:00.000Z'), duration: 500 });
  }

  return { junitRetriesPath, junitLegacyPath, jsonPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('e2e-retry-summary (#4528)', () => {
  describe('native Playwright reporter controls (Blocker 1)', () => {
    it('proves JUnit limitations and never infers clean first attempts for failure->skipped, unexpected-pass->expected-fail, and legacy retries-disabled failure->pass', async () => {
      const dir = makeTempDir();
      const { junitRetriesPath, junitLegacyPath, jsonPath } = await emitNativePlaywrightReports(dir, [
        {
          file: 'retry-controls.spec.ts',
          title: 'failure then skipped on retry',
          expectedStatus: 'passed',
          outcome: 'skipped',
          attempts: [
            { retry: 0, status: 'failed', errorMessage: 'SECRET_FAIL_BEFORE_SKIP' },
            { retry: 1, status: 'skipped' },
          ],
        },
        {
          file: 'retry-controls.spec.ts',
          title: 'unexpected pass then expected failure',
          expectedStatus: 'failed',
          outcome: 'flaky',
          attempts: [
            { retry: 0, status: 'passed' },
            { retry: 1, status: 'failed', errorMessage: 'SECRET_EXPECTED_FAIL' },
          ],
        },
        {
          file: 'retry-controls.spec.ts',
          title: 'failure then pass on retry',
          expectedStatus: 'passed',
          outcome: 'flaky',
          attempts: [
            { retry: 0, status: 'failed', errorMessage: 'SECRET_TRANSIENT_FAIL' },
            { retry: 1, status: 'passed' },
          ],
        },
      ]);

      // 1. Native JUnit with includeRetries=true: detects failure->pass, MUST report unknown for the other two.
      const junitRetries = buildRetryReport(junitRetriesPath, { job: 'E2E Tests (ubuntu-latest, 1/3)', format: 'junit' });
      expect(junitRetries.status).toBe('ok');
      expect(junitRetries.firstAttemptCleanProven).toBe(false);
      expect(junitRetries.counts.passedOnFirstAttempt).toBeNull();
      expect(junitRetries.counts.flaky).toBe(1);
      expect(junitRetries.counts.passedUnproven).toBe(1); // unexpected-pass -> expected-fail lost by Playwright JUnit
      expect(junitRetries.counts.skipped).toBe(1);        // failure -> skipped lost by Playwright JUnit
      expect(junitRetries.counts.firstAttemptUnknown).toBe(2);
      expect(junitRetries.flakyTests.map((t) => t.name)).toEqual(['failure then pass on retry']);

      const junitRetriesMd = formatMarkdownSummary(junitRetries);
      expect(junitRetriesMd).toContain('2 tests unknown');
      expect(junitRetriesMd).not.toContain('passed on first attempt');
      expect(junitRetriesMd).not.toContain('No first-attempt failures or retries.');

      // 2. Native JUnit with includeRetries=false (legacy): all 3 have no retry tags -> MUST report all 3 unknown, 0 clean inferred.
      const junitLegacy = buildRetryReport(junitLegacyPath, { job: 'E2E Tests (ubuntu-latest, 1/3)', format: 'junit' });
      expect(junitLegacy.status).toBe('ok');
      expect(junitLegacy.firstAttemptCleanProven).toBe(false);
      expect(junitLegacy.counts.passedOnFirstAttempt).toBeNull();
      expect(junitLegacy.counts.flaky).toBe(0);
      expect(junitLegacy.counts.passedUnproven).toBe(2);
      expect(junitLegacy.counts.skipped).toBe(1);
      expect(junitLegacy.counts.firstAttemptUnknown).toBe(3);
      expect(formatMarkdownSummary(junitLegacy)).toContain('3 tests unknown');
      expect(formatMarkdownSummary(junitLegacy)).not.toContain('passed on first attempt');
      expect(formatFlakyWarningAnnotation(junitLegacy)).toBeNull();

      // 3. Native Playwright JSON reporter: lossless result.status + retry + expectedStatus classifies all 3 exactly!
      const jsonReport = buildRetryReport(jsonPath, { job: 'E2E Tests (ubuntu-latest, 1/3)', format: 'playwright-json' });
      expect(jsonReport.status).toBe('ok');
      expect(jsonReport.firstAttemptCleanProven).toBe(true);
      expect(jsonReport.counts).toEqual({
        total: 3,
        passedOnFirstAttempt: 0,
        passedUnproven: 0,
        flaky: 2,
        failed: 0,
        failedAfterRetry: 0,
        failedWithoutRetry: 0,
        failedRetryUnknown: 0,
        skipped: 1,
        skippedAfterFailure: 1,
        firstAttemptUnknown: 0,
        observedFirstAttemptFailures: 3,
        observedRetryAttempts: 3,
      });
      expect(jsonReport.flakyTests.map((t) => t.name)).toEqual([
        'failure then pass on retry',
        'unexpected pass then expected failure',
      ]);
      expect(jsonReport.skippedAfterFailureTests.map((t) => t.name)).toEqual([
        'failure then skipped on retry',
      ]);

      // Verify raw error text never leaks in any output format.
      const allOutputs = [
        formatJsonReport(junitRetries),
        junitRetriesMd,
        formatFlakyWarningAnnotation(junitRetries) ?? '',
        formatJsonReport(jsonReport),
        formatMarkdownSummary(jsonReport),
        formatFlakyWarningAnnotation(jsonReport) ?? '',
      ].join('\n');
      for (const secret of ['SECRET_FAIL_BEFORE_SKIP', 'SECRET_EXPECTED_FAIL', 'SECRET_TRANSIENT_FAIL']) {
        expect(allOutputs).not.toContain(secret);
      }
    });
  });

  describe('flaky, failed, skipped, and clean classification', () => {
    it('normalizes Windows spec paths, reports observed retries, and never leaks error text or stdio', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([
        {
          name: 'annex-v2\\minimal-test.spec.ts',
          tests: 3,
          body: `
            <testcase name="app renders UI (not blank screen)" classname="annex-v2\\minimal-test.spec.ts" time="4.1">
              <flakyFailure message="SECRET_TIMEOUT_MESSAGE_123" type="expect.toBeVisible" time="5.0">
                <stackTrace><![CDATA[Error: SECRET_STACK_LINE_456 at /Users/secret/path.ts:31]]></stackTrace>
                <system-out><![CDATA[SECRET_STDOUT_TOKEN_789]]></system-out>
              </flakyFailure>
            </testcase>
            <testcase name="recovers after transient error" classname="annex-v2\\minimal-test.spec.ts" time="3.2">
              <flakyError message="SECRET_FLAKY_ERROR_MSG" type="Error" time="2.0">
                <stackTrace><![CDATA[SECRET_FLAKY_STACK]]></stackTrace>
              </flakyError>
            </testcase>
            <testcase name="passing without retry tags" classname="annex-v2\\minimal-test.spec.ts" time="1.0">
              <system-out><![CDATA[fake tag in stdout: <flakyFailure /><failure/>]]></system-out>
            </testcase>`,
        },
      ]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: 'Annex E2E Tests (windows-2022, 2/6)' });
      expect(report.status).toBe('ok');
      expect(report.counts.total).toBe(3);
      expect(report.counts.flaky).toBe(2);
      expect(report.counts.passedUnproven).toBe(1);
      expect(report.counts.passedOnFirstAttempt).toBeNull();
      expect(report.counts.firstAttemptUnknown).toBe(1);
      expect(report.flakyTests).toEqual([
        { file: 'annex-v2/minimal-test.spec.ts', name: 'app renders UI (not blank screen)', retries: 1, attempts: 2 },
        { file: 'annex-v2/minimal-test.spec.ts', name: 'recovers after transient error', retries: 1, attempts: 2 },
      ]);

      const markdown = formatMarkdownSummary(report);
      const annotation = formatFlakyWarningAnnotation(report);
      expect(annotation).toContain('::warning title=E2E passed on retry (Annex E2E Tests (windows-2022%2C 2/6))::2 tests passed only on retry:');

      const serialized = `${formatJsonReport(report)}\n${markdown}\n${annotation ?? ''}`;
      for (const secret of [
        'SECRET_TIMEOUT_MESSAGE_123',
        'SECRET_STACK_LINE_456',
        'SECRET_STDOUT_TOKEN_789',
        'SECRET_FLAKY_ERROR_MSG',
        'SECRET_FLAKY_STACK',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    });

    it('distinguishes observed failed-after-retry vs retry-unknown failures in JUnit without emitting flaky warnings', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([
        {
          name: 'html-preview.spec.ts',
          tests: 3,
          failures: 1,
          errors: 1,
          skipped: 1,
          body: `
            <testcase name="fails twice" classname="html-preview.spec.ts" time="4.0">
              <rerunFailure message="SECRET_RERUN_MSG" type="FAILURE" time="4.0">
                <stackTrace><![CDATA[SECRET_RERUN_STACK]]></stackTrace>
              </rerunFailure>
              <failure message="SECRET_PRIMARY_FAILURE_MSG" type="FAILURE"><![CDATA[SECRET_PRIMARY_STACK]]></failure>
            </testcase>
            <testcase name="fails with no rerun tag" classname="html-preview.spec.ts" time="2.0">
              <error message="SECRET_UNRETRIED_ERROR" type="Error"><![CDATA[SECRET_UNRETRIED_STACK]]></error>
            </testcase>
            <testcase name="skipped on platform" classname="html-preview.spec.ts" time="0">
              <skipped></skipped>
            </testcase>`,
        },
      ]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: 'E2E Tests (ubuntu-latest, 1/3)' });
      expect(report.status).toBe('ok');
      expect(report.counts.failed).toBe(2);
      expect(report.counts.failedAfterRetry).toBe(1);
      expect(report.counts.failedRetryUnknown).toBe(1);
      expect(report.counts.skipped).toBe(1);
      expect(report.counts.firstAttemptUnknown).toBe(1);
      expect(report.failedTests).toEqual([
        { file: 'html-preview.spec.ts', name: 'fails twice', retries: 1, attempts: 2 },
        { file: 'html-preview.spec.ts', name: 'fails with no rerun tag', retries: null, attempts: null },
      ]);
      expect(formatFlakyWarningAnnotation(report)).toBeNull();

      const md = formatMarkdownSummary(report);
      expect(md).toContain('| `html-preview.spec.ts` | fails twice | 1 |');
      expect(md).toContain('| `html-preview.spec.ts` | fails with no rerun tag | unknown |');
    });
  });

  describe('strict single-document, testcase structure, and declared-total validation (Blocker 2)', () => {
    it('rejects multiple roots, declared-vs-actual count mismatches, and invalid testcase placement as malformed/unavailable', () => {
      // Two roots in one file
      const twoRoots =
        '<testsuites tests="1" failures="0" skipped="0" errors="0"><testsuite name="a.spec.ts" tests="1" failures="0" skipped="0" errors="0"><testcase name="ok" classname="a.spec.ts" /></testsuite></testsuites>' +
        '<testsuites tests="1" failures="0" skipped="0" errors="0"><testsuite name="b.spec.ts" tests="1" failures="0" skipped="0" errors="0"><testcase name="ok" classname="b.spec.ts" /></testsuite></testsuites>';
      expect(parsePlaywrightJunitXml(twoRoots).status).toBe('malformed');

      // 27 declared tests / 1 failure with no testcases
      const phantomCounts = '<testsuites tests="27" failures="1" skipped="0" errors="0"></testsuites>';
      const phantomParsed = parsePlaywrightJunitXml(phantomCounts);
      expect(phantomParsed.status).toBe('malformed');
      expect(phantomParsed.reason).toContain('declared tests=27');

      // Mismatched testsuite total
      const badSuiteTotal = junitXml([{
        name: 'a.spec.ts',
        tests: 2,
        body: '<testcase name="only one" classname="a.spec.ts" />',
      }]);
      expect(parsePlaywrightJunitXml(badSuiteTotal).status).toBe('malformed');

      // Bare testcase outside testsuite
      expect(parsePlaywrightJunitXml('<testsuites tests="1"><testcase name="bare" classname="a.spec.ts" /></testsuites>').status).toBe('malformed');

      // Nested testcase
      expect(parsePlaywrightJunitXml('<testsuite name="a.spec.ts" tests="1"><testcase name="outer" classname="a.spec.ts"><testcase name="inner" /></testcase></testsuite>').status).toBe('malformed');

      // Missing testcase name
      expect(parsePlaywrightJunitXml('<testsuite name="a.spec.ts" tests="1"><testcase classname="a.spec.ts" /></testsuite>').status).toBe('malformed');

      // Trailing junk after root
      expect(parsePlaywrightJunitXml('<testsuites tests="0" failures="0" skipped="0" errors="0"></testsuites>trailing').status).toBe('malformed');

      // DTD / ENTITY rejected
      expect(parsePlaywrightJunitXml('<!DOCTYPE foo [<!ENTITY x "y">]><testsuites tests="0" />').status).toBe('malformed');

      // Mismatched Playwright JSON stats rejected
      const badJson = JSON.stringify({
        suites: [],
        stats: { expected: 27, unexpected: 1, flaky: 0, skipped: 0 },
      });
      expect(parsePlaywrightJsonReport(badJson).status).toBe('malformed');
    });

    it('preserves genuine empty input semantics and reports missing files honestly with exit code 0', () => {
      const dir = makeTempDir();
      const emptyXmlPath = path.join(dir, 'empty.xml');
      writeFileSync(emptyXmlPath, junitXml([]), 'utf8');
      const emptyReport = buildRetryReport(emptyXmlPath, { job: 'Classic layout E2E Tests (ubuntu-latest, 1/1)' });
      expect(emptyReport.status).toBe('empty');
      expect(formatMarkdownSummary(emptyReport)).toContain('0 tests recorded in Playwright JUnit report');
      expect(formatFlakyWarningAnnotation(emptyReport)).toBeNull();

      const emptyJsonPath = path.join(dir, 'empty.json');
      writeFileSync(emptyJsonPath, JSON.stringify({ suites: [], stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 } }), 'utf8');
      const emptyJsonReport = buildRetryReport(emptyJsonPath, { job: 'Classic layout E2E Tests (ubuntu-latest, 1/1)', format: 'playwright-json' });
      expect(emptyJsonReport.status).toBe('empty');

      const missingPath = path.join(dir, 'missing.xml');
      let stdout = '';
      const summaries: string[] = [];
      const exitCode = runCli(
        ['--junit', missingPath, '--job', 'Stable-mode E2E Tests (ubuntu-latest)', '--step-summary', '--github-annotations'],
        {
          env: { GITHUB_STEP_SUMMARY: '/tmp/summary.md' },
          writeStdout: (text) => { stdout += text; },
          appendSummary: (_filePath, content) => { summaries.push(content); },
        },
      );
      expect(exitCode).toBe(0);
      expect(summaries[0]).toContain('unavailable (unknown)');
      expect(stdout).not.toContain('::warning');
    });
  });

  describe('hard UTF-8 byte bounds, escaping expansion, and truncation counts (Blocker 3)', () => {
    it('enforces per-field and total byte limits on multi-megabyte and multibyte names with escaping expansion', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'huge.xml');
      // 2+ MiB single test name packed with 4-byte emoji + 3-byte CJK + escaping-expanding characters (|, \, `, %, :, ,)
      const hugeMultibyteUnit = '🧪日本語|\\`%:,';
      const hugeName = hugeMultibyteUnit.repeat(120_000); // > 2.2 MiB UTF-8
      const hugeFile = `${'📁仕様\\|'.repeat(10_000)}huge.spec.ts`;
      const hugeJob = `E2E Tests (${'🌐:,%'.repeat(500)})`;

      expect(utf8Bytes(hugeName)).toBeGreaterThan(2 * 1024 * 1024);

      // 300 flaky tests with long multibyte + escapable names to stress total Markdown, annotation, and JSON caps
      const extraCases = Array.from({ length: 300 }, (_, idx) => {
        const label = `case-${String(idx).padStart(3, '0')}-${'🧪日本語|\\`%:,'.repeat(20)}`;
        const file = `dir/${'仕様'.repeat(40)}/s${idx}.spec.ts`;
        return `<testcase name="${label}" classname="${file}" time="1.0"><flakyFailure message="HIDDEN_ERROR" /></testcase>`;
      });

      writeFileSync(xmlPath, junitXml([
        {
          name: 'huge.spec.ts',
          tests: 301,
          body: [
            `<testcase name="${hugeName}" classname="${hugeFile}" time="1.0"><flakyFailure message="HIDDEN_HUGE_ERROR" /></testcase>`,
            ...extraCases,
          ].join('\n'),
        },
      ]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: hugeJob });
      expect(report.status).toBe('ok');
      expect(report.counts.flaky).toBe(301);
      expect(utf8Bytes(report.job)).toBeLessThanOrEqual(MAX_JOB_LABEL_BYTES);
      expect(report.truncation.truncatedFields).toBeGreaterThan(300);

      for (const entry of report.flakyTests) {
        expect(utf8Bytes(entry.file)).toBeLessThanOrEqual(MAX_SPEC_PATH_BYTES);
        expect(utf8Bytes(entry.name)).toBeLessThanOrEqual(MAX_TEST_NAME_BYTES);
        expect(entry.file).not.toContain('\uFFFD');
        expect(entry.name).not.toContain('\uFFFD');
      }

      // 1. Markdown output byte bound + explicit omission & truncation counts
      const markdown = formatMarkdownSummary(report);
      expect(utf8Bytes(markdown)).toBeLessThanOrEqual(MAX_MARKDOWN_BYTES);
      expect(markdown).toMatch(/omitted\./);
      expect(markdown).toMatch(/truncated to byte limit\./);
      expect(markdown).not.toContain('HIDDEN_HUGE_ERROR');
      expect(markdown).not.toContain('HIDDEN_ERROR');
      expect(markdown).not.toContain('\uFFFD');

      // 2. Annotation byte bound + explicit (+N more, M truncated) counts + no raw newlines
      const annotation = formatFlakyWarningAnnotation(report)!;
      expect(annotation).toBeTruthy();
      expect(utf8Bytes(annotation)).toBeLessThanOrEqual(MAX_ANNOTATION_BYTES);
      expect(annotation).not.toContain('\n');
      expect(annotation).toMatch(/\+\d+ more/);
      expect(annotation).toMatch(/\d+ truncated/);
      expect(annotation).not.toContain('HIDDEN_HUGE_ERROR');
      expect(annotation).not.toContain('\uFFFD');

      // 3. JSON output byte bound + valid parseable JSON + explicit omission counts
      const jsonText = formatJsonReport(report);
      expect(utf8Bytes(jsonText)).toBeLessThanOrEqual(MAX_JSON_BYTES);
      const parsedJson = JSON.parse(jsonText) as typeof report;
      expect(parsedJson.truncation.truncatedByByteLimit).toBe(true);
      expect(parsedJson.truncation.omittedFlakyTests).toBeGreaterThan(0);
      expect(parsedJson.flakyTests.length + parsedJson.truncation.omittedFlakyTests).toBe(301);
      expect(jsonText).not.toContain('HIDDEN_HUGE_ERROR');

      // Direct escaping-expansion unit check: 1000 '%' expand 3x to 3000 bytes, still capped strictly <= 64 bytes with no broken '%2' tail.
      const escapedPct = escapeAndCap('%'.repeat(1000), (ch) => (ch === '%' ? '%25' : ch), 64);
      expect(escapedPct.truncated).toBe(true);
      expect(utf8Bytes(escapedPct.text)).toBeLessThanOrEqual(64);
      expect(escapedPct.text.endsWith('…')).toBe(true);
      expect(escapedPct.text.slice(0, -1).length % 3).toBe(0);
    });

    it('rejects invalid CLI arguments with exit code 1 and honors --playwright-json + --json', () => {
      expect(() => parseCliArgs(['--junit', 'a.xml'])).toThrow('Usage:');
      expect(() => parseCliArgs(['--junit', 'a.xml', '--playwright-json', 'b.json', '--job', 'J'])).toThrow('Usage:');
      expect(() => parseCliArgs(['--unknown'])).toThrow('Usage:');

      let stderr = '';
      expect(runCli([], { writeStderr: (t) => { stderr += t; } })).toBe(1);
      expect(stderr).toContain('Usage:');

      const dir = makeTempDir();
      const jsonPath = path.join(dir, 'pw.json');
      writeFileSync(jsonPath, JSON.stringify({
        suites: [{
          title: 'clean.spec.ts',
          file: 'clean.spec.ts',
          specs: [{
            title: 'passes cleanly',
            file: 'clean.spec.ts',
            tests: [{ expectedStatus: 'passed', results: [{ retry: 0, status: 'passed' }] }],
          }],
        }],
        stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
      }), 'utf8');

      let stdout = '';
      expect(runCli(['--playwright-json', jsonPath, '--job', 'Test Job', '--json'], { writeStdout: (t) => { stdout += t; } })).toBe(0);
      const parsed = JSON.parse(stdout) as { status: string; firstAttemptCleanProven: boolean; counts: { passedOnFirstAttempt: number; flaky: number } };
      expect(parsed.status).toBe('ok');
      expect(parsed.firstAttemptCleanProven).toBe(true);
      expect(parsed.counts.passedOnFirstAttempt).toBe(1);
      expect(parsed.counts.flaky).toBe(0);
      expect(MAX_SUMMARY_ROWS).toBeGreaterThan(0);
      expect(MAX_ANNOTATION_ITEMS).toBeGreaterThan(0);
    });
  });

  describe('Validate workflow E2E wiring (#4528)', () => {
    it('preserves all six E2E jobs test commands, policies, gates and artifacts while adding non-gating retry summaries', () => {
      const e2eJobs: Array<[string, string, string]> = [
        ['e2e', 'E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/3)', 'playwright-traces-${{ matrix.os }}-${{ matrix.shard }}'],
        ['e2e-annex', 'Annex E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/6)', 'annex-traces-${{ matrix.os }}-${{ matrix.shard }}'],
        ['e2e-chat', 'Chat E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/3)', 'chat-e2e-traces-${{ matrix.os }}-${{ matrix.shard }}'],
        ['e2e-stable', 'Stable-mode E2E Tests (${{ matrix.os }})', 'stable-e2e-traces-${{ matrix.os }}'],
        ['e2e-classic', 'Classic layout E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/1)', 'classic-e2e-traces-${{ matrix.os }}-${{ matrix.shard }}'],
        ['macos-build', 'macOS build + E2E smoke', 'macos-build-results'],
      ];

      for (const [jobId, expectedLabel, expectedArtifact] of e2eJobs) {
        const job = workflowJob(jobId);
        expect(job, jobId).toContain('PLAYWRIGHT_JUNIT_OUTPUT_NAME: test-results/junit.xml');
        expect(job, jobId).toContain("PLAYWRIGHT_JUNIT_INCLUDE_RETRIES: '1'");
        expect(job, jobId).toContain('--reporter=line,junit');
        expect(job, jobId).toContain(`name: ${expectedArtifact}`);
        expect(job, jobId).toContain('path: test-results/');
        expect(job, jobId).toContain('node scripts/ci/e2e-retry-summary.mjs');
        expect(job, jobId).toContain('--junit test-results/junit.xml');
        expect(job, jobId).toContain(`--job "${expectedLabel}"`);
        expect(job, jobId).toContain('--step-summary --github-annotations');
        expect(job, jobId).toContain('continue-on-error: true');
      }
    });

    it('keeps non-E2E jobs (typecheck, unit summaries, and report-main-failure) untouched', () => {
      for (const jobId of ['typecheck', 'unit-and-component', 'unit-heavy-windows', 'macos-unit', 'report-main-failure']) {
        const job = workflowJob(jobId);
        expect(job, jobId).not.toContain('e2e-retry-summary');
        expect(job, jobId).not.toContain('PLAYWRIGHT_JUNIT_INCLUDE_RETRIES');
      }
    });
  });
});
