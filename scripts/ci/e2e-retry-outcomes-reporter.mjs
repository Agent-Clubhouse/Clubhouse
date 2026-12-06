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
// Output: retry-outcomes.json beside the JUnit file. The JUnit path is taken from
// PLAYWRIGHT_JUNIT_OUTPUT_NAME (all six E2E jobs set test-results/junit.xml, and
// the summary reads the sibling of its --junit argument); without that variable
// it is test-results/retry-outcomes.json under the config directory.
//   { "schema": 1, "runId": <PLAYWRIGHT_JUNIT_SUITE_ID>, "tests": <all tests>, "retried": [
//     { "file", "name", "expected", "outcome", "attempts": ["failed", "passed"] } ] }
// "retried" holds only tests with more than one attempt.
//
// Binding to the JUnit file and limits:
// - "runId" is the value the JUnit reporter writes as <testsuites id>. The
//   workflow gives each job one nonsecret identity (run id, attempt, job family,
//   matrix values), so the summary accepts a sidecar only on an exact nonempty
//   match. It does not make one invocation distinguishable from another that was
//   given the same identity, and no identity is generated here (that would need a
//   value shared with the JUnit reporter before both start).
// - A previous target is removed best effort in onBegin, and onEnd writes a temp
//   file in the same directory then renames it. On any failure the temp file AND
//   the target are removed. A run that dies before onEnd therefore leaves no
//   sidecar, unless that removal itself fails; the identity check is the
//   remaining guard then.
// The reporter must never affect the run, so every failure here is swallowed.

import * as nodeFs from 'node:fs';
import path from 'node:path';

export const RETRY_OUTCOMES_SCHEMA = 1;
export const DEFAULT_OUTPUT_FILE = 'test-results/retry-outcomes.json';
export const OUTCOMES_FILE_NAME = 'retry-outcomes.json';

export default class RetryOutcomesReporter {
  /** @param {{ outputFile?: string, configDir?: string, fs?: typeof nodeFs }} [options] fs: test seam for injected write failures */
  constructor(options = {}) {
    this.outputFile = options.outputFile;
    this.configDir = options.configDir;
    this.fs = options.fs ?? nodeFs;
  }

  printsToStdio() {
    return false;
  }

  /** Playwright calls onBegin(config, suite) on v1 reporters. */
  onBegin(config, suite) {
    this.config = config;
    this.suite = suite;
    this._remove(this._target());
  }

  onEnd() {
    const target = this._target();
    const temp = `${target}.${process.pid}.tmp`;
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
      const doc = { schema: RETRY_OUTCOMES_SCHEMA, runId: process.env.PLAYWRIGHT_JUNIT_SUITE_ID ?? '', tests, retried };
      this.fs.mkdirSync(path.dirname(target), { recursive: true });
      this.fs.writeFileSync(temp, `${JSON.stringify(doc)}\n`);
      this.fs.renameSync(temp, target);
    } catch {
      // Absent evidence leaves the summary at "unknown": never keep a partial or earlier file.
      this._remove(temp);
      this._remove(target);
    }
  }

  _target() {
    const baseDir = this.configDir ?? (this.config?.configFile ? path.dirname(this.config.configFile) : process.cwd());
    const junitOutput = process.env.PLAYWRIGHT_JUNIT_OUTPUT_NAME;
    const relative = this.outputFile ?? (junitOutput ? path.join(path.dirname(junitOutput), OUTCOMES_FILE_NAME) : DEFAULT_OUTPUT_FILE);
    return path.resolve(baseDir, relative);
  }

  _remove(file) {
    try {
      this.fs.rmSync(file, { force: true });
    } catch {
      // best effort
    }
  }
}
