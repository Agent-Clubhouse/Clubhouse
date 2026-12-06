import { describe, it, expect, afterEach } from 'vitest';
import * as nodeFs from 'node:fs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildRetryReport,
  escapeAndCap,
  formatJsonReport,
  formatMarkdownSummary,
  formatRetryWarningAnnotation,
  MAX_ANNOTATION_BYTES,
  MAX_ANNOTATION_ITEMS,
  MAX_JOB_LABEL_BYTES,
  MAX_JSON_BYTES,
  MAX_MARKDOWN_BYTES,
  MAX_SPEC_PATH_BYTES,
  MAX_SUMMARY_ROWS,
  MAX_TEST_NAME_BYTES,
  parseCliArgs,
  parsePlaywrightJunitXml,
  runCli,
  utf8Bytes,
  formatPassedOnRetryAnnotation,
} from './e2e-retry-summary.mjs';
import RetryOutcomesReporter from './e2e-retry-outcomes-reporter.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

interface RealPlaywrightTestResult {
  retry: number;
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  duration: number;
  startTime: Date;
  stdout: Array<string | Buffer>;
  stderr: Array<string | Buffer>;
  attachments: unknown[];
  steps: unknown[];
  annotations: unknown[];
  errors: Array<{ message?: string; stack?: string }>;
  error?: { message?: string; stack?: string };
  workerIndex: number;
  parallelIndex: number;
}

interface RealPlaywrightTestCase {
  id: string;
  title: string;
  retries: number;
  timeout: number;
  expectedStatus: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  results: RealPlaywrightTestResult[];
  outcome: () => 'skipped' | 'expected' | 'unexpected' | 'flaky';
  ok: () => boolean;
  _appendTestResult: () => RealPlaywrightTestResult;
}

interface RealPlaywrightSuite {
  location?: { file: string; line: number; column: number };
  _fullProject?: { project: Record<string, unknown> };
  entries: () => unknown[];
  _addSuite: (suite: RealPlaywrightSuite) => void;
  _addTest: (test: RealPlaywrightTestCase) => void;
}

const requireFromHere = createRequire(import.meta.url);
const { test: playwrightTestModel, testType: playwrightTestType } = requireFromHere('playwright/lib/common') as {
  test: {
    Suite: new (title: string, type: 'root' | 'project' | 'file' | 'describe') => RealPlaywrightSuite;
    TestCase: new (
      title: string,
      fn: () => void,
      testType: unknown,
      location: { file: string; line: number; column: number },
    ) => RealPlaywrightTestCase;
  };
  testType: {
    rootTestType: unknown;
  };
};
const { runnerReporters } = requireFromHere('playwright/lib/runner') as {
  runnerReporters: {
    createReporters: (
      configInternal: Record<string, unknown>,
      mode: string,
      descriptions: Array<[string, Record<string, unknown>]>,
    ) => Promise<Array<{
      onConfigure?: (cfg: Record<string, unknown>) => void;
      onBegin?: (suite: RealPlaywrightSuite) => void;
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

/** Run fn with PLAYWRIGHT_JUNIT_OUTPUT_NAME set (or removed), restoring the caller's value. */
function withJunitOutputEnv<T>(value: string | undefined, fn: () => T): T {
  const prior = process.env.PLAYWRIGHT_JUNIT_OUTPUT_NAME;
  if (value === undefined) delete process.env.PLAYWRIGHT_JUNIT_OUTPUT_NAME;
  else process.env.PLAYWRIGHT_JUNIT_OUTPUT_NAME = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.PLAYWRIGHT_JUNIT_OUTPUT_NAME;
    else process.env.PLAYWRIGHT_JUNIT_OUTPUT_NAME = prior;
  }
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
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  errorMessage?: string;
}

interface SyntheticTest {
  title: string;
  file: string;
  expectedStatus: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  attempts: SyntheticAttempt[];
}

/**
 * Run Playwright's real Suite, TestCase, and native JUnitReporter without
 * overriding outcome(), ok(), entries(), or allTests().
 */
async function emitNativePlaywrightJunit(
  dir: string,
  tests: SyntheticTest[],
  opts: { suiteId?: string; loadReporter?: boolean } = {},
) {
  const { suiteId = 'test-run-1', loadReporter = false } = opts;
  const { Suite, TestCase } = playwrightTestModel;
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

  const rootSuite = new Suite('', 'root');
  const projectSuite = new Suite('', 'project');
  projectSuite._fullProject = { project: projectObj };
  rootSuite._addSuite(projectSuite);

  const fileSuites = new Map<string, RealPlaywrightSuite>();
  const testCases = new Map<string, RealPlaywrightTestCase>();

  for (const spec of tests) {
    let fileSuite = fileSuites.get(spec.file);
    if (!fileSuite) {
      fileSuite = new Suite(spec.file, 'file');
      fileSuite.location = { file: `/repo/e2e/${spec.file}`, line: 1, column: 1 };
      projectSuite._addSuite(fileSuite);
      fileSuites.set(spec.file, fileSuite);
    }

    const tc = new TestCase(
      spec.title,
      () => {},
      playwrightTestType.rootTestType,
      { file: `/repo/e2e/${spec.file}`, line: 10, column: 1 },
    );
    tc.id = `${spec.file}:${spec.title}`;
    tc.retries = 1;
    tc.timeout = 30_000;
    tc.expectedStatus = spec.expectedStatus;

    for (const attempt of spec.attempts) {
      const result = tc._appendTestResult();
      result.status = attempt.status;
      result.duration = 50;
      result.startTime = new Date('2026-12-06T00:00:00.000Z');
      result.workerIndex = 0;
      result.parallelIndex = 0;
      if (attempt.errorMessage) {
        result.errors = [{ message: attempt.errorMessage }];
        result.error = {
          message: attempt.errorMessage,
          stack: `Error: ${attempt.errorMessage}\n at /secret/file.ts:1:1`,
        };
      }
    }

    fileSuite._addTest(tc);
    testCases.set(spec.title, tc);
  }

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
  const configInternal = { config: fullConfig, configDir: dir, configCLIOverrides: {} };

  const junitRetriesPath = path.join(dir, 'native-junit-retries.xml');
  const junitLegacyPath = path.join(dir, 'native-junit-legacy.xml');

  // loadReporter: also load the shipped reporter by file path through Playwright's own loader
  // (the CLI form used in validate.yml); it then writes to its default location under configDir.
  const reporters = await runnerReporters.createReporters(configInternal, 'merge', [
    ['junit', { outputFile: junitRetriesPath, includeRetries: true }],
    ['junit', { outputFile: junitLegacyPath, includeRetries: false }],
    ...(loadReporter ? [[path.join(__dirname, 'e2e-retry-outcomes-reporter.mjs'), {}] as [string, Record<string, unknown>]] : []),
  ]);

  // PLAYWRIGHT_JUNIT_SUITE_ID is read in onEnd by both the JUnit and the outcomes reporter.
  const priorSuiteId = process.env.PLAYWRIGHT_JUNIT_SUITE_ID;
  process.env.PLAYWRIGHT_JUNIT_SUITE_ID = suiteId;
  const outcomesPath = path.join(dir, 'retry-outcomes.json');
  try {
    for (const reporter of reporters) {
      reporter.onConfigure?.(fullConfig);
      reporter.onBegin?.(rootSuite);
      await reporter.onEnd?.({ status: 'passed', startTime: new Date('2026-12-06T00:00:00.000Z'), duration: 500 });
    }

    // The shipped reporter, fed the same real Suite/TestCase objects Playwright's own reporters see.
    const outcomesReporter = new RetryOutcomesReporter({ outputFile: outcomesPath, configDir: dir });
    outcomesReporter.onBegin(fullConfig, rootSuite);
    outcomesReporter.onEnd();
  } finally {
    if (priorSuiteId === undefined) delete process.env.PLAYWRIGHT_JUNIT_SUITE_ID;
    else process.env.PLAYWRIGHT_JUNIT_SUITE_ID = priorSuiteId;
  }

  const loadedOutcomesPath = path.join(dir, 'test-results', 'retry-outcomes.json');
  return { junitRetriesPath, junitLegacyPath, outcomesPath, loadedOutcomesPath, testCases };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('e2e-retry-summary (#4528)', () => {
  describe('native Playwright reporter controls (Blocker 1)', () => {
    it('proves real Playwright JUnit flaky children prove observed failure+retry ONLY (final outcome unknown) and keeps legacy/expected-fail uncertainty controls', async () => {
      const dir = makeTempDir();
      const { junitRetriesPath, junitLegacyPath, testCases } = await emitNativePlaywrightJunit(dir, [
        {
          file: 'retry-controls.spec.ts',
          title: 'failure then skipped on retry',
          expectedStatus: 'skipped',
          attempts: [
            { status: 'failed', errorMessage: 'SECRET_FAIL_BEFORE_SKIP' },
            { status: 'skipped' },
          ],
        },
        {
          file: 'retry-controls.spec.ts',
          title: 'unexpected pass then expected failure',
          expectedStatus: 'failed',
          attempts: [
            { status: 'passed' },
            { status: 'failed', errorMessage: 'SECRET_EXPECTED_FAIL' },
          ],
        },
        {
          file: 'retry-controls.spec.ts',
          title: 'failure then pass on retry',
          expectedStatus: 'passed',
          attempts: [
            { status: 'failed', errorMessage: 'SECRET_TRANSIENT_FAIL' },
            { status: 'passed' },
          ],
        },
      ]);

      // Verify real Playwright TestCase.outcome() without overrides:
      // failure->skipped with expectedStatus='skipped' evaluates to 'flaky',
      // causing JUnitReporter(includeRetries=true) to emit <flakyError> identically to failure->pass.
      expect(testCases.get('failure then skipped on retry')?.outcome()).toBe('flaky');
      expect(testCases.get('unexpected pass then expected failure')?.outcome()).toBe('flaky');
      expect(testCases.get('failure then pass on retry')?.outcome()).toBe('flaky');

      const rawRetriesXml = readFileSync(junitRetriesPath, 'utf8');
      expect(rawRetriesXml.match(/<flakyError\b/g)?.length).toBe(2);

      // 1. Native JUnit with includeRetries=true:
      //    - failure->skipped and failure->pass both emit <flakyError>: observed failure + retry ONLY, final outcome unknown.
      //    - unexpected-pass->expected-failure omits retry tags: first-attempt status unknown.
      const junitRetries = buildRetryReport(junitRetriesPath, { job: 'E2E Tests (ubuntu-latest, 1/3)' });
      expect(junitRetries.status).toBe('ok');
      expect(junitRetries.sourceFormat).toBe('junit');
      expect(junitRetries.firstAttemptCleanProven).toBe(false);
      expect(junitRetries.counts).toEqual({
        total: 3,
        passedOnFirstAttempt: null,
        noFailureTag: 1,
        retriedAfterFailureOutcomeUnknown: 2,
        passedOnRetry: 0,
        endedSkippedAfterRetry: 0,
        endedExpectedFailureAfterRetry: 0,
        failed: 0,
        failedAfterRetry: 0,
        failedRetryUnknown: 0,
        skipped: 0,
        firstAttemptUnknown: 1,
        finalOutcomeUnknown: 2,
        observedFirstAttemptFailures: 2,
        observedRetryAttempts: 2,
      });
      expect(junitRetries.retriedAfterFailureTests).toEqual([
        {
          file: 'retry-controls.spec.ts',
          name: 'failure then pass on retry',
          observedFailedAttempts: 1,
          observedRetries: 1,
          finalOutcome: 'unknown',
        },
        {
          file: 'retry-controls.spec.ts',
          name: 'failure then skipped on retry',
          observedFailedAttempts: 1,
          observedRetries: 1,
          finalOutcome: 'unknown',
        },
      ]);

      const junitRetriesMd = formatMarkdownSummary(junitRetries);
      expect(junitRetriesMd).toContain('2 retried after failure (final outcome unknown)');
      expect(junitRetriesMd).toContain('1 test first-attempt unknown');
      expect(junitRetriesMd).toContain('2 tests final-outcome unknown');
      expect(junitRetriesMd).toContain('#### Retried after failure (final outcome unknown)');
      expect(junitRetriesMd).toContain('| `retry-controls.spec.ts` | failure then skipped on retry | 1 | unknown |');
      expect(junitRetriesMd).toContain('| `retry-controls.spec.ts` | failure then pass on retry | 1 | unknown |');
      expect(junitRetriesMd).not.toContain('passed on retry');
      expect(junitRetriesMd).not.toContain('passed on first attempt');
      expect(junitRetriesMd).not.toContain('No first-attempt failures or retries.');

      const junitRetriesWarning = formatRetryWarningAnnotation(junitRetries);
      expect(junitRetriesWarning).toContain(
        '::warning title=E2E retried after failure (E2E Tests (ubuntu-latest%2C 1/3))::2 tests retried after failure (final outcome unknown): ',
      );
      expect(junitRetriesWarning).toContain('retry-controls.spec.ts :: failure then skipped on retry');
      expect(junitRetriesWarning).toContain('retry-controls.spec.ts :: failure then pass on retry');
      expect(junitRetriesWarning).not.toContain('passed on retry');

      // 2. Native JUnit with includeRetries=false (legacy): all 3 emit no retry tags -> all 3 first-attempt unknown, 0 clean inferred.
      const junitLegacy = buildRetryReport(junitLegacyPath, { job: 'E2E Tests (ubuntu-latest, 1/3)' });
      expect(junitLegacy.status).toBe('ok');
      expect(junitLegacy.firstAttemptCleanProven).toBe(false);
      expect(junitLegacy.counts.passedOnFirstAttempt).toBeNull();
      expect(junitLegacy.counts.retriedAfterFailureOutcomeUnknown).toBe(0);
      expect(junitLegacy.counts.finalOutcomeUnknown).toBe(0);
      expect(junitLegacy.counts.noFailureTag).toBe(3);
      expect(junitLegacy.counts.firstAttemptUnknown).toBe(3);
      const legacyMd = formatMarkdownSummary(junitLegacy);
      expect(legacyMd).toContain('3 tests first-attempt unknown');
      expect(legacyMd).not.toContain('passed on first attempt');
      expect(legacyMd).not.toContain('passed on retry');
      expect(formatRetryWarningAnnotation(junitLegacy)).toBeNull();

      // Verify raw error text never leaks in any output format.
      const allOutputs = [
        formatJsonReport(junitRetries),
        junitRetriesMd,
        junitRetriesWarning ?? '',
        formatJsonReport(junitLegacy),
        legacyMd,
      ].join('\n');
      for (const secret of ['SECRET_FAIL_BEFORE_SKIP', 'SECRET_EXPECTED_FAIL', 'SECRET_TRANSIENT_FAIL']) {
        expect(allOutputs).not.toContain(secret);
      }
    });
  });

  describe('retried-after-failure, failed, skipped, and unproven classification', () => {
    it('normalizes Windows spec paths, reports observed failure+retry with unknown final outcome, and never leaks error text or stdio', () => {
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
      expect(report.counts.retriedAfterFailureOutcomeUnknown).toBe(2);
      expect(report.counts.finalOutcomeUnknown).toBe(2);
      expect(report.counts.noFailureTag).toBe(1);
      expect(report.counts.passedOnFirstAttempt).toBeNull();
      expect(report.counts.firstAttemptUnknown).toBe(1);
      expect(report.retriedAfterFailureTests).toEqual([
        {
          file: 'annex-v2/minimal-test.spec.ts',
          name: 'app renders UI (not blank screen)',
          observedFailedAttempts: 1,
          observedRetries: 1,
          finalOutcome: 'unknown',
        },
        {
          file: 'annex-v2/minimal-test.spec.ts',
          name: 'recovers after transient error',
          observedFailedAttempts: 1,
          observedRetries: 1,
          finalOutcome: 'unknown',
        },
      ]);

      const markdown = formatMarkdownSummary(report);
      const annotation = formatRetryWarningAnnotation(report);
      expect(annotation).toContain(
        '::warning title=E2E retried after failure (Annex E2E Tests (windows-2022%2C 2/6))::2 tests retried after failure (final outcome unknown):',
      );
      expect(annotation).not.toContain('passed on retry');
      expect(markdown).not.toContain('passed on retry');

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

    it('distinguishes observed failed-after-retry vs retry-unknown failures in JUnit without emitting retry warnings', () => {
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
      expect(report.counts.finalOutcomeUnknown).toBe(0);
      expect(report.failedTests).toEqual([
        { file: 'html-preview.spec.ts', name: 'fails twice', observedRetries: 1 },
        { file: 'html-preview.spec.ts', name: 'fails with no rerun tag', observedRetries: null },
      ]);
      expect(formatRetryWarningAnnotation(report)).toBeNull();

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
    });

    it('preserves genuine empty input semantics and reports missing files honestly with exit code 0', () => {
      const dir = makeTempDir();
      const emptyXmlPath = path.join(dir, 'empty.xml');
      writeFileSync(emptyXmlPath, junitXml([]), 'utf8');
      const emptyReport = buildRetryReport(emptyXmlPath, { job: 'Classic layout E2E Tests (ubuntu-latest, 1/1)' });
      expect(emptyReport.status).toBe('empty');
      expect(formatMarkdownSummary(emptyReport)).toContain('0 tests recorded in Playwright JUnit report');
      expect(formatRetryWarningAnnotation(emptyReport)).toBeNull();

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

      // 300 retried-after-failure tests with long multibyte + escapable names to stress total Markdown, annotation, and JSON caps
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
      expect(report.counts.retriedAfterFailureOutcomeUnknown).toBe(301);
      expect(report.counts.finalOutcomeUnknown).toBe(301);
      expect(utf8Bytes(report.job)).toBeLessThanOrEqual(MAX_JOB_LABEL_BYTES);
      expect(report.truncation.truncatedFields).toBeGreaterThan(300);

      for (const entry of report.retriedAfterFailureTests) {
        expect(utf8Bytes(entry.file)).toBeLessThanOrEqual(MAX_SPEC_PATH_BYTES);
        expect(utf8Bytes(entry.name)).toBeLessThanOrEqual(MAX_TEST_NAME_BYTES);
        expect(entry.finalOutcome).toBe('unknown');
        expect(entry.file).not.toContain('\uFFFD');
        expect(entry.name).not.toContain('\uFFFD');
      }

      // 1. Markdown output byte bound + explicit omission & truncation counts
      const markdown = formatMarkdownSummary(report);
      expect(utf8Bytes(markdown)).toBeLessThanOrEqual(MAX_MARKDOWN_BYTES);
      expect(markdown).toMatch(/omitted\./);
      expect(markdown).toMatch(/truncated to byte limit\./);
      expect(markdown).not.toContain('passed on retry');
      expect(markdown).not.toContain('HIDDEN_HUGE_ERROR');
      expect(markdown).not.toContain('HIDDEN_ERROR');
      expect(markdown).not.toContain('\uFFFD');

      // 2. Annotation byte bound + explicit (+N more, M truncated) counts + no raw newlines
      const annotation = formatRetryWarningAnnotation(report)!;
      expect(annotation).toBeTruthy();
      expect(utf8Bytes(annotation)).toBeLessThanOrEqual(MAX_ANNOTATION_BYTES);
      expect(annotation).not.toContain('\n');
      expect(annotation).toContain('retried after failure (final outcome unknown)');
      expect(annotation).not.toContain('passed on retry');
      expect(annotation).toMatch(/\+\d+ more/);
      expect(annotation).toMatch(/\d+ truncated/);
      expect(annotation).not.toContain('HIDDEN_HUGE_ERROR');
      expect(annotation).not.toContain('\uFFFD');

      // 3. JSON output byte bound + valid parseable JSON + explicit omission counts
      const jsonText = formatJsonReport(report);
      expect(utf8Bytes(jsonText)).toBeLessThanOrEqual(MAX_JSON_BYTES);
      const parsedJson = JSON.parse(jsonText) as typeof report;
      expect(parsedJson.truncation.truncatedByByteLimit).toBe(true);
      expect(parsedJson.truncation.omittedRetriedAfterFailureTests).toBeGreaterThan(0);
      expect(parsedJson.retriedAfterFailureTests.length + parsedJson.truncation.omittedRetriedAfterFailureTests).toBe(301);
      expect(jsonText).not.toContain('HIDDEN_HUGE_ERROR');

      // Direct escaping-expansion unit check: 1000 '%' expand 3x to 3000 bytes, still capped strictly <= 64 bytes with no broken '%2' tail.
      const escapedPct = escapeAndCap('%'.repeat(1000), (ch) => (ch === '%' ? '%25' : ch), 64);
      expect(escapedPct.truncated).toBe(true);
      expect(utf8Bytes(escapedPct.text)).toBeLessThanOrEqual(64);
      expect(escapedPct.text.endsWith('…')).toBe(true);
      expect(escapedPct.text.slice(0, -1).length % 3).toBe(0);
    });

    it('rejects invalid CLI arguments (including removed --playwright-json) and honors --junit + --json', () => {
      expect(() => parseCliArgs(['--junit', 'a.xml'])).toThrow('Usage:');
      expect(() => parseCliArgs(['--playwright-json', 'b.json', '--job', 'J'])).toThrow('Usage:');
      expect(() => parseCliArgs(['--unknown'])).toThrow('Usage:');

      let stderr = '';
      expect(runCli([], { writeStderr: (t) => { stderr += t; } })).toBe(1);
      expect(stderr).toContain('Usage:');

      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([{
        name: 'clean.spec.ts',
        tests: 1,
        body: '<testcase name="no failure tag" classname="clean.spec.ts" time="1.0" />',
      }]), 'utf8');

      let stdout = '';
      expect(runCli(['--junit', xmlPath, '--job', 'Test Job', '--json'], { writeStdout: (t) => { stdout += t; } })).toBe(0);
      const parsed = JSON.parse(stdout) as {
        status: string;
        sourceFormat: string;
        firstAttemptCleanProven: boolean;
        counts: { passedOnFirstAttempt: null; noFailureTag: number; firstAttemptUnknown: number };
      };
      expect(parsed.status).toBe('ok');
      expect(parsed.sourceFormat).toBe('junit');
      expect(parsed.firstAttemptCleanProven).toBe(false);
      expect(parsed.counts.passedOnFirstAttempt).toBeNull();
      expect(parsed.counts.noFailureTag).toBe(1);
      expect(parsed.counts.firstAttemptUnknown).toBe(1);
      expect(MAX_SUMMARY_ROWS).toBeGreaterThan(0);
      expect(MAX_ANNOTATION_ITEMS).toBeGreaterThan(0);
    });
  });

  describe('final retry outcomes from Playwright result metadata (#4528)', () => {
    const JOB = 'E2E Tests (ubuntu-latest, 1/3)';
    const FILE = 'final-outcomes.spec.ts';
    const longTitle = `long ${'x'.repeat(MAX_TEST_NAME_BYTES + 20)}`;

    async function emit(extra: SyntheticTest[] = [], suiteId?: string) {
      const dir = makeTempDir();
      const emitted = await emitNativePlaywrightJunit(dir, [
        { file: FILE, title: 'fail then pass', expectedStatus: 'passed', attempts: [{ status: 'failed', errorMessage: 'SECRET_A' }, { status: 'passed' }] },
        { file: FILE, title: 'timeout then pass', expectedStatus: 'passed', attempts: [{ status: 'timedOut', errorMessage: 'SECRET_B' }, { status: 'passed' }] },
        { file: FILE, title: 'fail then expected skip', expectedStatus: 'skipped', attempts: [{ status: 'failed', errorMessage: 'SECRET_C' }, { status: 'skipped' }] },
        { file: FILE, title: 'timeout then expected failure', expectedStatus: 'failed', attempts: [{ status: 'timedOut', errorMessage: 'SECRET_D' }, { status: 'failed', errorMessage: 'SECRET_E' }] },
        { file: FILE, title: 'unexpected pass then expected failure', expectedStatus: 'failed', attempts: [{ status: 'passed' }, { status: 'failed', errorMessage: 'SECRET_F' }] },
        { file: FILE, title: 'fail interrupted then pass', expectedStatus: 'passed', attempts: [{ status: 'failed', errorMessage: 'SECRET_G' }, { status: 'interrupted' }, { status: 'passed' }] },
        { file: FILE, title: 'fail then fail', expectedStatus: 'passed', attempts: [{ status: 'failed', errorMessage: 'SECRET_H' }, { status: 'failed', errorMessage: 'SECRET_I' }] },
        { file: FILE, title: 'fail then unexpected skip', expectedStatus: 'passed', attempts: [{ status: 'failed', errorMessage: 'SECRET_J' }, { status: 'skipped' }] },
        { file: FILE, title: 'dup title', expectedStatus: 'passed', attempts: [{ status: 'failed' }, { status: 'passed' }] },
        { file: FILE, title: 'dup title', expectedStatus: 'passed', attempts: [{ status: 'failed' }, { status: 'passed' }] },
        { file: FILE, title: longTitle, expectedStatus: 'passed', attempts: [{ status: 'failed' }, { status: 'passed' }] },
        { file: FILE, title: 'clean pass', expectedStatus: 'passed', attempts: [{ status: 'passed' }] },
        ...extra,
      ], { suiteId });
      return { dir, ...emitted };
    }

    const finalOf = (report: ReturnType<typeof buildRetryReport>, name: string) => (
      report.resolvedRetryTests.find((t) => t.name === name)?.finalOutcome
      ?? (report.retriedAfterFailureTests.some((t) => t.name === name) ? 'unknown' : 'absent')
    );

    it('resolves only genuine fail→pass, expected skip and expected failure; everything else stays unknown', async () => {
      const { junitRetriesPath, outcomesPath } = await emit();
      const report = buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath });

      expect(report.outcomeEvidence).toEqual({ status: 'ok', reason: null });
      expect(finalOf(report, 'fail then pass')).toBe('passed');
      expect(finalOf(report, 'timeout then pass')).toBe('passed');
      expect(finalOf(report, 'fail then expected skip')).toBe('skipped');
      expect(finalOf(report, 'timeout then expected failure')).toBe('expected_failure');
      // interrupted attempt and duplicate keys never prove a pass; a long title resolves on its full identity.
      expect(finalOf(report, 'fail interrupted then pass')).toBe('unknown');
      expect(finalOf(report, 'dup title')).toBe('unknown');
      expect(report.retriedAfterFailureTests.filter((t) => t.name === 'dup title')).toHaveLength(2);
      expect(report.resolvedRetryTests.some((t) => t.name.startsWith('long ') && t.finalOutcome === 'passed')).toBe(true);
      // No retry tag, so no claim: unexpected-pass→expected-failure and a clean single pass.
      expect(finalOf(report, 'unexpected pass then expected failure')).toBe('absent');
      expect(finalOf(report, 'clean pass')).toBe('absent');
      // fail→fail and fail→unexpected skip are failures, never "passed on retry".
      expect(finalOf(report, 'fail then fail')).toBe('absent');
      expect(finalOf(report, 'fail then unexpected skip')).toBe('absent');
      expect(report.failedTests.map((t) => t.name).sort()).toEqual(['fail then fail', 'fail then unexpected skip']);

      expect(report.counts.passedOnRetry).toBe(3);
      expect(report.counts.endedSkippedAfterRetry).toBe(1);
      expect(report.counts.endedExpectedFailureAfterRetry).toBe(1);
      expect(report.counts.retriedAfterFailureOutcomeUnknown).toBe(3);
      expect(report.counts.finalOutcomeUnknown).toBe(3);

      const md = formatMarkdownSummary(report);
      expect(md).toContain('**3 passed on retry**');
      expect(md).toContain('#### Passed on retry');
      expect(md).toContain(`| \`${FILE}\` | fail then pass | 1 |`);
      expect(md).toContain(`| \`${FILE}\` | timeout then pass | 1 |`);
      expect(md).toContain(`| \`${FILE}\` | fail then expected skip | 1 | skipped (expected) |`);
      expect(md).toContain(`| \`${FILE}\` | timeout then expected failure | 1 | failed (expected) |`);
      expect(md).toContain('#### Retried after failure (final outcome unknown)');
      expect(md).toContain(`| \`${FILE}\` | fail interrupted then pass | 2 | unknown |`);
      // A passed-on-retry name must not also be listed as unknown.
      expect(md.match(/fail then pass/g)).toHaveLength(1);

      const passedWarning = formatPassedOnRetryAnnotation(report);
      expect(passedWarning).toContain('::warning title=E2E passed on retry (E2E Tests (ubuntu-latest%2C 1/3))::3 tests passed on retry: ');
      expect(passedWarning).toContain(`${FILE} :: fail then pass`);
      expect(passedWarning).not.toContain('expected skip');
      const unknownWarning = formatRetryWarningAnnotation(report);
      expect(unknownWarning).toContain('3 tests retried after failure (final outcome unknown)');
      expect(unknownWarning).not.toContain('fail then pass');

      const json = JSON.parse(formatJsonReport(report));
      expect(json.resolvedRetryTests).toHaveLength(5);
      expect(json.outcomeEvidence.status).toBe('ok');
    });

    it('writes only schema, run id, counts, titles, expected status, outcome and attempt statuses', async () => {
      const { outcomesPath } = await emit();
      const raw = readFileSync(outcomesPath, 'utf8');
      expect(raw).not.toMatch(/SECRET_|\/secret\/|\/repo|stack|attachments|stdout/i);
      const doc = JSON.parse(raw);
      expect(Object.keys(doc).sort()).toEqual(['retried', 'runId', 'schema', 'tests']);
      expect(doc.runId).toBe('test-run-1');
      expect(doc.tests).toBe(12);
      expect(doc.retried).toHaveLength(11);
      for (const entry of doc.retried) {
        expect(Object.keys(entry).sort()).toEqual(['attempts', 'expected', 'file', 'name', 'outcome']);
      }
      const passed = doc.retried.find((e: { name: string }) => e.name === 'fail then pass');
      expect(passed).toEqual({ file: FILE, name: 'fail then pass', expected: 'passed', outcome: 'flaky', attempts: ['failed', 'passed'] });
      const failFail = doc.retried.find((e: { name: string }) => e.name === 'fail then fail');
      expect(failFail.outcome).toBe('unexpected');
    });

    it('keeps explicit unknown when evidence is absent, unusable, mismatched or contradicts the JUnit tags', async () => {
      const { dir, junitRetriesPath, outcomesPath } = await emit();
      const good = JSON.parse(readFileSync(outcomesPath, 'utf8'));
      const unknownAll = (report: ReturnType<typeof buildRetryReport>) => {
        expect(report.resolvedRetryTests).toEqual([]);
        expect(report.counts.passedOnRetry).toBe(0);
        expect(report.counts.retriedAfterFailureOutcomeUnknown).toBe(8);
        expect(formatMarkdownSummary(report)).not.toContain('passed on retry');
        expect(formatPassedOnRetryAnnotation(report)).toBeNull();
      };
      const variant = (name: string, mutate: (doc: typeof good) => unknown) => {
        const file = path.join(dir, `${name}.json`);
        const mutated = mutate(structuredClone(good));
        writeFileSync(file, typeof mutated === 'string' ? mutated : JSON.stringify(mutated));
        return buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath: file });
      };

      // Legacy: no sidecar given or present → unchanged, silent unknown.
      const legacy = buildRetryReport(junitRetriesPath, { job: JOB });
      unknownAll(legacy);
      expect(legacy.outcomeEvidence.status).toBe('none');
      const missing = buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath: path.join(dir, 'absent.json') });
      unknownAll(missing);
      expect(formatMarkdownSummary(missing)).not.toContain('evidence unusable');

      const cases: Array<[string, (doc: typeof good) => unknown, string]> = [
        ['not-json', () => '{not json', 'unreadable'],
        ['bad-schema', (d) => ({ ...d, schema: 2 }), 'malformed'],
        ['bad-entry', (d) => ({ ...d, retried: [{ ...d.retried[0], attempts: ['passed'] }, ...d.retried.slice(1)] }), 'malformed'],
        ['bad-status', (d) => ({ ...d, retried: [{ ...d.retried[0], expected: 'banana' }, ...d.retried.slice(1)] }), 'malformed'],
        ['count-mismatch', (d) => ({ ...d, tests: d.tests + 1 }), 'mismatched'],
        ['other-run', (d) => ({ ...d, runId: 'another-run' }), 'mismatched'],
        ['empty-run', (d) => ({ ...d, runId: '' }), 'mismatched'],
        ['no-run', (d) => { delete d.runId; return d; }, 'malformed'],
      ];
      for (const [name, mutate, status] of cases) {
        const report = variant(name, mutate);
        expect(report.outcomeEvidence.status, name).toBe(status);
        unknownAll(report);
        expect(formatMarkdownSummary(report), name).toContain('every retried test stays unknown');
      }
    });

    it('rejects an entry whose attempts contradict its outcome or the JUnit retry tags', async () => {
      const { dir, junitRetriesPath, outcomesPath } = await emit();
      const good = JSON.parse(readFileSync(outcomesPath, 'utf8'));
      const edit = (name: string, change: (e: Record<string, unknown>) => void) => {
        const doc = structuredClone(good);
        change(doc.retried.find((e: { name: string }) => e.name === name));
        const file = path.join(dir, `edit-${name.replace(/\W+/g, '-')}.json`);
        writeFileSync(file, JSON.stringify(doc));
        return buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath: file });
      };

      // Extra failed attempt: JUnit saw one flaky tag, the entry claims two.
      expect(finalOf(edit('fail then pass', (e) => { e.attempts = ['failed', 'failed', 'passed']; }), 'fail then pass')).toBe('unknown');
      // Recorded outcome disagrees with Playwright's rules for those attempts.
      expect(finalOf(edit('fail then pass', (e) => { e.outcome = 'expected'; }), 'fail then pass')).toBe('unknown');
      // Final attempt is not a pass.
      expect(finalOf(edit('fail then pass', (e) => { e.attempts = ['passed', 'failed']; }), 'fail then pass')).toBe('unknown');
      // Skip expected but the test did not end skipped.
      expect(finalOf(edit('fail then expected skip', (e) => { e.expected = 'passed'; }), 'fail then expected skip')).toBe('unknown');
      // Expected-failure path needs every earlier attempt to be a timeout; an earlier unexpected pass stays unknown.
      expect(finalOf(edit('timeout then expected failure', (e) => { e.attempts = ['passed', 'timedOut', 'failed']; }), 'timeout then expected failure')).toBe('unknown');
      // An untouched control still resolves.
      expect(finalOf(edit('timeout then pass', () => {}), 'fail then pass')).toBe('passed');
    });

    it('rejects sidecar entries that collide on one key, and an entry for a missing test makes the whole sidecar mismatched', async () => {
      const { dir, junitRetriesPath, outcomesPath } = await emit();
      const good = JSON.parse(readFileSync(outcomesPath, 'utf8'));
      const write = (name: string, mutate: (doc: typeof good) => void) => {
        const doc = structuredClone(good);
        // Drop the entry of the failed 'fail then fail' test so the entry count stays within the test count.
        doc.retried = doc.retried.filter((e: { name: string }) => e.name !== 'fail then fail');
        mutate(doc);
        const file = path.join(dir, `${name}.json`);
        writeFileSync(file, JSON.stringify(doc));
        return buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath: file });
      };

      const dup = write('dup', (doc) => {
        doc.retried.push({ ...doc.retried.find((e: { name: string }) => e.name === 'fail then pass') });
      });
      expect(dup.outcomeEvidence.status).toBe('ok');
      expect(finalOf(dup, 'fail then pass')).toBe('unknown');
      expect(finalOf(dup, 'timeout then pass')).toBe('passed');

      const ghost = write('ghost', (doc) => {
        doc.retried.push({ file: FILE, name: 'ghost', expected: 'passed', outcome: 'flaky', attempts: ['failed', 'passed'] });
      });
      expect(ghost.outcomeEvidence.status).toBe('mismatched');
      expect(finalOf(ghost, 'ghost')).toBe('absent');
      expect(finalOf(ghost, 'timeout then pass')).toBe('unknown');
      expect(ghost.resolvedRetryTests).toEqual([]);
    });

    it('binds evidence to the same invocation: a stale pair with identical counts cannot upgrade a current case (run identity)', async () => {
      // Current run: the test failed, then was dynamically skipped. Stale run: the same test failed, then passed.
      const currentDir = makeTempDir();
      const staleDir = makeTempDir();
      const current = await emitNativePlaywrightJunit(currentDir, [
        { file: FILE, title: 'flaky one', expectedStatus: 'skipped', attempts: [{ status: 'failed' }, { status: 'skipped' }] },
        { file: FILE, title: 'clean', expectedStatus: 'passed', attempts: [{ status: 'passed' }] },
      ], { suiteId: '2-1-e2e-ubuntu' });
      const stale = await emitNativePlaywrightJunit(staleDir, [
        { file: FILE, title: 'flaky one', expectedStatus: 'passed', attempts: [{ status: 'failed' }, { status: 'passed' }] },
        { file: FILE, title: 'clean', expectedStatus: 'passed', attempts: [{ status: 'passed' }] },
      ], { suiteId: '1-1-e2e-ubuntu' });

      const own = buildRetryReport(current.junitRetriesPath, { job: JOB, outcomesPath: current.outcomesPath });
      expect(finalOf(own, 'flaky one')).toBe('skipped');

      // Same total, same single flaky tag, same retried count: only the run identity differs.
      const crossed = buildRetryReport(current.junitRetriesPath, { job: JOB, outcomesPath: stale.outcomesPath });
      expect(crossed.outcomeEvidence.status).toBe('mismatched');
      expect(finalOf(crossed, 'flaky one')).toBe('unknown');
      expect(crossed.counts.passedOnRetry).toBe(0);
      expect(formatMarkdownSummary(crossed)).toContain('every retried test stays unknown');

      // Control: with the identity forged equal, counts and tags alone would have accepted the stale pair.
      const forgedPath = path.join(currentDir, 'forged.json');
      writeFileSync(forgedPath, JSON.stringify({ ...JSON.parse(readFileSync(stale.outcomesPath, 'utf8')), runId: '2-1-e2e-ubuntu' }));
      const forged = buildRetryReport(current.junitRetriesPath, { job: JOB, outcomesPath: forgedPath });
      expect(finalOf(forged, 'flaky one')).toBe('passed');
    });

    it('stays unknown when the JUnit file or the sidecar carries no run identity (legacy)', async () => {
      const { junitRetriesPath, outcomesPath } = await emit([], '');
      expect(JSON.parse(readFileSync(outcomesPath, 'utf8')).runId).toBe('');
      expect(readFileSync(junitRetriesPath, 'utf8')).toMatch(/<testsuites id=""/);
      const report = buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath });
      expect(report.outcomeEvidence.status).toBe('mismatched');
      expect(report.resolvedRetryTests).toEqual([]);
      expect(report.counts.retriedAfterFailureOutcomeUnknown).toBe(8);
    });

    it('loads through the real Playwright reporter loader and writes under configDir by default', async () => {
      const dir = makeTempDir();
      const { junitRetriesPath, outcomesPath, loadedOutcomesPath } = await emitNativePlaywrightJunit(dir, [
        { file: FILE, title: 'fail then pass', expectedStatus: 'passed', attempts: [{ status: 'failed' }, { status: 'passed' }] },
        { file: FILE, title: 'clean pass', expectedStatus: 'passed', attempts: [{ status: 'passed' }] },
      ], { suiteId: '9-1-e2e-ubuntu', loadReporter: true });
      expect(JSON.parse(readFileSync(loadedOutcomesPath, 'utf8'))).toEqual(JSON.parse(readFileSync(outcomesPath, 'utf8')));
      const report = buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath: loadedOutcomesPath });
      expect(report.outcomeEvidence.status).toBe('ok');
      expect(finalOf(report, 'fail then pass')).toBe('passed');
    });

    it('matches and measures uniqueness on full identities, never on display-capped or whitespace-collapsed labels', async () => {
      const passOnRetry = [{ status: 'failed' as const }, { status: 'passed' as const }];
      const prefix = 'p'.repeat(MAX_TEST_NAME_BYTES + 50);
      const { junitRetriesPath, outcomesPath } = await emitNativePlaywrightJunit(makeTempDir(), [
        // Distinct titles whose display labels collide (collapsed whitespace; shared 200-byte prefix).
        { file: FILE, title: 'ws  a', expectedStatus: 'passed', attempts: passOnRetry },
        { file: FILE, title: 'ws a', expectedStatus: 'passed', attempts: passOnRetry },
        { file: FILE, title: `${prefix}-A`, expectedStatus: 'passed', attempts: passOnRetry },
        { file: FILE, title: `${prefix}-B`, expectedStatus: 'passed', attempts: passOnRetry },
        // Playwright's JUnit reporter deletes control characters from attribute values.
        // A lone stripped title is unrepresentable in the sidecar; two that collapse to one name collide.
        { file: FILE, title: 'only\u0002ctl', expectedStatus: 'passed', attempts: passOnRetry },
        { file: FILE, title: 'dupctl\u0003x', expectedStatus: 'passed', attempts: passOnRetry },
        { file: FILE, title: 'dupctlx', expectedStatus: 'passed', attempts: passOnRetry },
      ], { suiteId: 'ident-1' });
      const report = buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath });

      expect(report.outcomeEvidence.status).toBe('ok');
      expect(report.counts.passedOnRetry).toBe(4);
      expect(report.resolvedRetryTests).toHaveLength(4);
      expect(new Set(report.resolvedRetryTests.map((t) => t.name)).size).toBeLessThan(4);
      expect(report.retriedAfterFailureTests.map((t) => t.name).sort()).toEqual(['dupctlx', 'dupctlx', 'onlyctl']);
      expect(report.counts.retriedAfterFailureOutcomeUnknown).toBe(3);
    });

    describe('sidecar writer failure never leaves a previous target', () => {
      const emptySuite = { allTests: () => [] };

      it('removes a previous target at onBegin and leaves exactly the target after a clean run', () => {
        withJunitOutputEnv(undefined, () => {
          const dir = makeTempDir();
          const target = path.join(dir, 'test-results', 'retry-outcomes.json');
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, '{"stale":true}');
          const reporter = new RetryOutcomesReporter({ configDir: dir });
          reporter.onBegin({}, emptySuite);
          expect(existsSync(target)).toBe(false);
          reporter.onEnd();
          expect(readdirSync(path.dirname(target))).toEqual(['retry-outcomes.json']);
          expect(JSON.parse(readFileSync(target, 'utf8')).tests).toBe(0);
        });
      });

      it('follows PLAYWRIGHT_JUNIT_OUTPUT_NAME when set', () => {
        const dir = makeTempDir();
        withJunitOutputEnv('custom-out/junit.xml', () => {
          const reporter = new RetryOutcomesReporter({ configDir: dir });
          reporter.onBegin({}, emptySuite);
          reporter.onEnd();
        });
        expect(existsSync(path.join(dir, 'custom-out', 'retry-outcomes.json'))).toBe(true);
        expect(existsSync(path.join(dir, 'test-results'))).toBe(false);
      });

      const injections: Array<[string, Record<string, unknown>]> = [
        ['rename fails after the temp file is written', { renameSync: () => { throw new Error('injected rename failure'); } }],
        ['the write fails after part of the temp file exists', { writeFileSync: (file: string) => { nodeFs.writeFileSync(file, '{"partial"'); throw new Error('injected disk full'); } }],
      ];
      for (const [label, override] of injections) {
        it(`removes the temp file and a previous valid target when ${label}, so the summary stays unknown`, async () => {
          const { dir, junitRetriesPath, outcomesPath } = await emit();
          const valid = readFileSync(outcomesPath, 'utf8');
          // Control: this very sidecar (same run id, same counts) resolves.
          expect(buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath }).counts.passedOnRetry).toBe(3);

          const failing = new RetryOutcomesReporter({
            outputFile: outcomesPath,
            fs: { ...nodeFs, ...override } as unknown as typeof nodeFs,
          });
          failing.onBegin({}, emptySuite);
          writeFileSync(outcomesPath, valid); // a previous target that the onBegin removal could not delete
          failing.onEnd();

          expect(existsSync(outcomesPath)).toBe(false);
          expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
          const report = buildRetryReport(junitRetriesPath, { job: JOB, outcomesPath });
          expect(report.outcomeEvidence.status).toBe('none');
          expect(report.resolvedRetryTests).toEqual([]);
          expect(report.counts.retriedAfterFailureOutcomeUnknown).toBe(8);
        });
      }
    });

    it('runCli reads retry-outcomes.json beside the JUnit file and prints one summary', async () => {
      const { dir, junitRetriesPath, outcomesPath } = await emit();
      const resultsDir = path.join(dir, 'test-results');
      mkdirSync(resultsDir);
      copyFileSync(junitRetriesPath, path.join(resultsDir, 'junit.xml'));
      copyFileSync(outcomesPath, path.join(resultsDir, 'retry-outcomes.json'));
      let out = '';
      const code = runCli(['--junit', path.join(resultsDir, 'junit.xml'), '--job', JOB, '--github-annotations'], {
        env: {},
        writeStdout: (t) => { out += t; },
        writeStderr: () => {},
        appendSummary: () => {},
      });
      expect(code).toBe(0);
      expect(out.match(/### E2E retry summary/g)).toHaveLength(1);
      expect(out).toContain('**3 passed on retry**');
      expect(out).toContain('::warning title=E2E passed on retry');
      expect(out).toContain('::warning title=E2E retried after failure');
      expect(out).not.toMatch(/SECRET_/);
    });
  });

  describe('Validate workflow E2E wiring (#4528)', () => {
    it('preserves all six E2E jobs test commands, policies, gates and artifacts while adding non-gating retry summaries', () => {
      // Run, attempt, a literal job family and every matrix dimension of that job (no github.job).
      const runId = '${{ github.run_id }}-${{ github.run_attempt }}';
      const e2eJobs: Array<[string, string, string, string]> = [
        ['e2e', 'E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/3)', 'playwright-traces-${{ matrix.os }}-${{ matrix.shard }}', `${runId}-e2e-\${{ matrix.os }}-\${{ matrix.shard }}`],
        ['e2e-annex', 'Annex E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/6)', 'annex-traces-${{ matrix.os }}-${{ matrix.shard }}', `${runId}-e2e-annex-\${{ matrix.os }}-\${{ matrix.shard }}`],
        ['e2e-chat', 'Chat E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/3)', 'chat-e2e-traces-${{ matrix.os }}-${{ matrix.shard }}', `${runId}-e2e-chat-\${{ matrix.os }}-\${{ matrix.shard }}`],
        ['e2e-stable', 'Stable-mode E2E Tests (${{ matrix.os }})', 'stable-e2e-traces-${{ matrix.os }}', `${runId}-e2e-stable-\${{ matrix.os }}`],
        ['e2e-classic', 'Classic layout E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/1)', 'classic-e2e-traces-${{ matrix.os }}-${{ matrix.shard }}', `${runId}-e2e-classic-\${{ matrix.os }}-\${{ matrix.shard }}`],
        ['macos-build', 'macOS build + E2E smoke', 'macos-build-results', `${runId}-macos-build`],
      ];

      for (const [jobId, expectedLabel, expectedArtifact, expectedSuiteId] of e2eJobs) {
        const job = workflowJob(jobId);
        expect(job, jobId).toContain('PLAYWRIGHT_JUNIT_OUTPUT_NAME: test-results/junit.xml');
        expect(job, jobId).toContain("PLAYWRIGHT_JUNIT_INCLUDE_RETRIES: '1'");
        // Same nonsecret per-invocation identity for the JUnit root id and the outcomes sidecar.
        expect(job, jobId).toContain(`      PLAYWRIGHT_JUNIT_SUITE_ID: ${expectedSuiteId}\n`);
        expect(job, jobId).not.toContain('github.job');
        expect(job, jobId).toContain('PLAYWRIGHT_JUNIT_OUTPUT_NAME: test-results/junit.xml');
        expect(job, jobId).toContain('--reporter=line,junit,scripts/ci/e2e-retry-outcomes-reporter.mjs');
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
