// Content-minimal Playwright reporter that records the FINAL result metadata of
// every retried test for scripts/ci/e2e-retry-summary.mjs (#4528).
//
// JUnit cannot say how a retried test ended: <flakyFailure> is written for
// failed->passed and for failed->skipped alike. Playwright's TestCase.outcome(),
// expectedStatus and the per-attempt result statuses can. This reporter keeps
// only those, plus the two title strings the JUnit reporter derives with the
// exact same expressions (file suite title and titlePath().slice(3)). It never
// reads or writes errors, stdout/stderr, attachments, annotations or locations.
//
// Output (default test-results/retry-outcomes.json beside the JUnit file):
//   { "schema": 1, "runId": <PLAYWRIGHT_JUNIT_SUITE_ID>, "tests": <all tests>, "retried": [
//     { "file", "name", "expected", "outcome", "attempts": ["failed", "passed"] } ] }
// "retried" holds only tests with more than one attempt. "runId" is the value the
// JUnit reporter writes as <testsuites id>; the summary accepts the sidecar only
// when both carry the same nonempty id, which binds it to the same invocation.
// The reporter must never
// affect the run, so every failure here is swallowed and no sidecar is written.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const RETRY_OUTCOMES_SCHEMA = 1;
export const DEFAULT_OUTPUT_FILE = 'test-results/retry-outcomes.json';

export default class RetryOutcomesReporter {
  /** @param {{ outputFile?: string, configDir?: string }} [options] */
  constructor(options = {}) {
    this.outputFile = options.outputFile;
    this.configDir = options.configDir;
  }

  printsToStdio() {
    return false;
  }

  /** Playwright calls onBegin(config, suite) on v1 reporters. */
  onBegin(config, suite) {
    this.config = config;
    this.suite = suite;
  }

  onEnd() {
    try {
      const retried = [];
      let tests = 0;
      for (const test of this.suite.allTests()) {
        tests += 1;
        if (test.results.length <= 1) continue;
        const titlePath = test.titlePath();
        retried.push({
          file: titlePath[2] ?? '',
          name: titlePath.slice(3).join(' › '),
          expected: test.expectedStatus,
          outcome: test.outcome(),
          attempts: test.results.map((result) => result.status),
        });
      }
      const baseDir = this.configDir ?? (this.config?.configFile ? path.dirname(this.config.configFile) : process.cwd());
      const target = path.resolve(baseDir, this.outputFile ?? DEFAULT_OUTPUT_FILE);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify({ schema: RETRY_OUTCOMES_SCHEMA, runId: process.env.PLAYWRIGHT_JUNIT_SUITE_ID ?? '', tests, retried })}\n`);
    } catch {
      // Reporting is best effort: absent evidence leaves the summary at "unknown".
    }
  }
}
