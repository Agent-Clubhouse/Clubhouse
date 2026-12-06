import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildRetryReport,
  formatFlakyWarningAnnotation,
  formatMarkdownSummary,
  MAX_ANNOTATION_ITEMS,
  MAX_SUMMARY_ROWS,
  parseCliArgs,
  parsePlaywrightJunitXml,
  runCli,
} from './e2e-retry-summary.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-retry-summary-'));
  tempDirs.push(dir);
  return dir;
}

function junitXml(suites: string[]): string {
  return `<testsuites id="" name="" tests="0" failures="0" skipped="0" errors="0" time="1.0">\n${suites.join('\n')}\n</testsuites>\n`;
}

function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('e2e-retry-summary (#4528)', () => {
  describe('flaky (passed on retry) reporting and raw-error omission', () => {
    it('counts flakyFailure and flakyError tests, normalizes Windows paths, and omits all raw error text', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([
        `<testsuite name="annex-v2\\minimal-test.spec.ts" tests="3" failures="0" skipped="0" errors="0" time="12.3">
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
          <testcase name="clean first-attempt pass" classname="annex-v2\\minimal-test.spec.ts" time="1.0" />
        </testsuite>`,
      ]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: 'Annex E2E Tests (windows-2022, 2/6)' });
      expect(report.status).toBe('ok');
      expect(report.counts).toEqual({
        total: 3,
        passed: 1,
        flaky: 2,
        failed: 0,
        failedAfterRetry: 0,
        failedWithoutRetry: 0,
        skipped: 0,
        firstAttemptFailures: 2,
        totalRetryAttempts: 2,
      });
      expect(report.flakyTests).toEqual([
        { file: 'annex-v2/minimal-test.spec.ts', name: 'app renders UI (not blank screen)', retries: 1, attempts: 2 },
        { file: 'annex-v2/minimal-test.spec.ts', name: 'recovers after transient error', retries: 1, attempts: 2 },
      ]);
      expect(report.failedTests).toEqual([]);

      const markdown = formatMarkdownSummary(report);
      expect(markdown).toContain('### E2E retry summary — Annex E2E Tests (windows-2022, 2/6)');
      expect(markdown).toContain('**3 tests**: 1 passed on first attempt, **2 flaky (passed on retry)**, 0 failed, 0 skipped — **2 first-attempt failures**, 2 retry attempts.');
      expect(markdown).toContain('| `annex-v2/minimal-test.spec.ts` | app renders UI (not blank screen) | 2 |');
      expect(markdown).toContain('| `annex-v2/minimal-test.spec.ts` | recovers after transient error | 2 |');

      const annotation = formatFlakyWarningAnnotation(report);
      expect(annotation).toBe(
        '::warning title=E2E passed on retry (Annex E2E Tests (windows-2022%2C 2/6))::2 tests passed only on retry: annex-v2/minimal-test.spec.ts :: app renders UI (not blank screen); annex-v2/minimal-test.spec.ts :: recovers after transient error',
      );

      const serialized = `${JSON.stringify(report)}\n${markdown}\n${annotation ?? ''}`;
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
  });

  describe('failed, skipped, and clean-pass classification', () => {
    it('distinguishes failed-after-retry vs failed-without-retry without emitting flaky warnings or error text', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([
        `<testsuite name="html-preview.spec.ts" tests="3" failures="2" skipped="1" errors="0" time="10.0">
          <testcase name="fails twice" classname="html-preview.spec.ts" time="4.0">
            <rerunFailure message="SECRET_RERUN_MSG" type="FAILURE" time="4.0">
              <stackTrace><![CDATA[SECRET_RERUN_STACK]]></stackTrace>
            </rerunFailure>
            <failure message="SECRET_PRIMARY_FAILURE_MSG" type="FAILURE"><![CDATA[SECRET_PRIMARY_STACK]]></failure>
          </testcase>
          <testcase name="fails without retry" classname="html-preview.spec.ts" time="2.0">
            <error message="SECRET_UNRETRIED_ERROR" type="Error"><![CDATA[SECRET_UNRETRIED_STACK]]></error>
          </testcase>
          <testcase name="skipped on platform" classname="html-preview.spec.ts" time="0">
            <skipped></skipped>
          </testcase>
        </testsuite>`,
      ]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: 'E2E Tests (ubuntu-latest, 1/3)' });
      expect(report.status).toBe('ok');
      expect(report.counts).toEqual({
        total: 3,
        passed: 0,
        flaky: 0,
        failed: 2,
        failedAfterRetry: 1,
        failedWithoutRetry: 1,
        skipped: 1,
        firstAttemptFailures: 2,
        totalRetryAttempts: 1,
      });
      expect(report.flakyTests).toEqual([]);
      expect(report.failedTests).toEqual([
        { file: 'html-preview.spec.ts', name: 'fails twice', retries: 1, attempts: 2 },
        { file: 'html-preview.spec.ts', name: 'fails without retry', retries: 0, attempts: 1 },
      ]);

      const markdown = formatMarkdownSummary(report);
      expect(markdown).toContain('**2 failed** (1 after retry, 1 without retry), 1 skipped');
      expect(markdown).toContain('#### Failed tests');
      expect(markdown).toContain('| `html-preview.spec.ts` | fails twice | 1 |');
      expect(markdown).toContain('| `html-preview.spec.ts` | fails without retry | 0 |');
      expect(formatFlakyWarningAnnotation(report)).toBeNull();

      const serialized = `${JSON.stringify(report)}\n${markdown}`;
      for (const secret of [
        'SECRET_RERUN_MSG',
        'SECRET_RERUN_STACK',
        'SECRET_PRIMARY_FAILURE_MSG',
        'SECRET_PRIMARY_STACK',
        'SECRET_UNRETRIED_ERROR',
        'SECRET_UNRETRIED_STACK',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    });

    it('treats clean passes and skipped tests as clean even when stdout CDATA contains failure-like XML tags', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([
        `<testsuite name="terminal.spec.ts" tests="2" failures="0" skipped="1" errors="0" time="3.5">
          <testcase name="renders xterm output" classname="terminal.spec.ts" time="3.5">
            <system-out><![CDATA[log output: <flakyFailure message="fake" /><failure>fake</failure>]]></system-out>
            <system-err><![CDATA[<rerunError />]]></system-err>
          </testcase>
          <testcase name="macOS only check" classname="terminal.spec.ts" time="0">
            <skipped/>
          </testcase>
        </testsuite>`,
      ]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: 'E2E Tests (ubuntu-latest, 2/3)' });
      expect(report.status).toBe('ok');
      expect(report.counts).toEqual({
        total: 2,
        passed: 1,
        flaky: 0,
        failed: 0,
        failedAfterRetry: 0,
        failedWithoutRetry: 0,
        skipped: 1,
        firstAttemptFailures: 0,
        totalRetryAttempts: 0,
      });
      expect(formatMarkdownSummary(report)).toContain('No first-attempt failures or retries.');
      expect(formatFlakyWarningAnnotation(report)).toBeNull();
    });
  });

  describe('missing, empty, malformed, and unsafe inputs', () => {
    it('reports missing JUnit files honestly and exits 0', () => {
      const dir = makeTempDir();
      const missingPath = path.join(dir, 'does-not-exist.xml');
      const summaries: Array<{ filePath: string; content: string }> = [];
      let stdout = '';

      const code = runCli(
        ['--junit', missingPath, '--job', 'Stable-mode E2E Tests (ubuntu-latest)', '--step-summary', '--github-annotations'],
        {
          env: { GITHUB_STEP_SUMMARY: '/tmp/summary.md' },
          writeStdout: (text) => { stdout += text; },
          appendSummary: (filePath, content) => { summaries.push({ filePath, content }); },
        },
      );

      expect(code).toBe(0);
      expect(summaries).toHaveLength(1);
      expect(summaries[0].content).toContain('No Playwright JUnit report found');
      expect(stdout).not.toContain('::warning');
    });

    it('reports empty JUnit reports with zero testcases cleanly', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: 'Classic layout E2E Tests (ubuntu-latest, 1/1)' });
      expect(report.status).toBe('empty');
      expect(formatMarkdownSummary(report)).toContain('0 tests recorded in Playwright JUnit report');
      expect(formatFlakyWarningAnnotation(report)).toBeNull();
    });

    it('handles malformed XML and rejects DTD/ENTITY declarations without crashing', () => {
      expect(parsePlaywrightJunitXml('<testsuites><testsuite><testcase name="x">').status).toBe('malformed');
      expect(parsePlaywrightJunitXml('<!DOCTYPE foo [<!ENTITY x "y">]><testsuites />').status).toBe('malformed');
      expect(parsePlaywrightJunitXml('<html><body>not junit</body></html>').status).toBe('malformed');

      const dir = makeTempDir();
      const badPath = path.join(dir, 'bad.xml');
      writeFileSync(badPath, '<testsuites><testsuite name="broken">', 'utf8');
      const report = buildRetryReport(badPath, { job: 'macOS build + E2E smoke' });
      expect(report.status).toBe('malformed');
      expect(formatMarkdownSummary(report)).toContain('could not be parsed');
      expect(formatFlakyWarningAnnotation(report)).toBeNull();
    });
  });

  describe('sanitization, bounding, and CLI contract', () => {
    it('escapes Markdown/command characters and bounds long lists', () => {
      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      const cases = Array.from({ length: MAX_SUMMARY_ROWS + 3 }, (_, idx) => {
        const n = String(idx + 1).padStart(2, '0');
        return `<testcase name="test ${n} | 100% &#10; \`pipe\`" classname="suite.spec.ts" time="1.0"><flakyFailure message="HIDDEN" /></testcase>`;
      }).join('\n');
      writeFileSync(xmlPath, junitXml([`<testsuite name="suite.spec.ts">${cases}</testsuite>`]), 'utf8');

      const report = buildRetryReport(xmlPath, { job: 'E2E Tests (ubuntu-latest, 3/3)' });
      const markdown = formatMarkdownSummary(report);
      expect(markdown).toContain('\\| 100% \\`pipe\\`');
      expect(markdown).toContain(`_${3} more passed-on-retry tests omitted._`);

      const annotation = formatFlakyWarningAnnotation(report)!;
      expect(annotation).toContain('100%25');
      expect(annotation).toContain(`(+${MAX_SUMMARY_ROWS + 3 - MAX_ANNOTATION_ITEMS} more)`);
      expect(annotation).not.toContain('\n');
      expect(annotation).not.toContain('HIDDEN');
    });

    it('rejects invalid CLI arguments with exit code 1 and emits JSON with --json', () => {
      expect(() => parseCliArgs(['--junit', 'a.xml'])).toThrow('Usage:');
      expect(() => parseCliArgs(['--unknown'])).toThrow('Usage:');

      let stderr = '';
      expect(runCli([], { writeStderr: (t) => { stderr += t; } })).toBe(1);
      expect(stderr).toContain('Usage:');

      const dir = makeTempDir();
      const xmlPath = path.join(dir, 'junit.xml');
      writeFileSync(xmlPath, junitXml([
        '<testsuite name="a.spec.ts"><testcase name="ok" classname="a.spec.ts" time="1" /></testsuite>',
      ]), 'utf8');

      let stdout = '';
      expect(runCli(['--junit', xmlPath, '--job', 'Test Job', '--json'], { writeStdout: (t) => { stdout += t; } })).toBe(0);
      const parsed = JSON.parse(stdout) as { status: string; counts: { passed: number; flaky: number } };
      expect(parsed.status).toBe('ok');
      expect(parsed.counts.passed).toBe(1);
      expect(parsed.counts.flaky).toBe(0);
    });
  });

  describe('Validate workflow E2E wiring (#4528)', () => {
    it('enables Playwright JUnit retry recording and runs non-gating per-job summaries on all existing E2E jobs', () => {
      const e2eJobs: Array<[string, string]> = [
        ['e2e', 'E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/3)'],
        ['e2e-annex', 'Annex E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/6)'],
        ['e2e-chat', 'Chat E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/3)'],
        ['e2e-stable', 'Stable-mode E2E Tests (${{ matrix.os }})'],
        ['e2e-classic', 'Classic layout E2E Tests (${{ matrix.os }}, ${{ matrix.shard }}/1)'],
        ['macos-build', 'macOS build + E2E smoke'],
      ];

      for (const [jobId, expectedLabel] of e2eJobs) {
        const job = workflowJob(jobId);
        expect(job, jobId).toContain("PLAYWRIGHT_JUNIT_OUTPUT_NAME: test-results/junit.xml");
        expect(job, jobId).toContain("PLAYWRIGHT_JUNIT_INCLUDE_RETRIES: '1'");
        expect(job, jobId).toContain('--reporter=line,junit');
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
