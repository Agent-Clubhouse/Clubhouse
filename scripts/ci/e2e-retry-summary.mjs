#!/usr/bin/env node
// Concise per-job Playwright E2E first-attempt failure and retry summary (#4528).
// Reads Playwright JUnit XML generated with PLAYWRIGHT_JUNIT_INCLUDE_RETRIES=1,
// distinguishes passed-on-retry (flaky), failed (with/without retry), skipped,
// clean passes, and missing/malformed inputs, and writes a bounded summary
// without ever emitting raw error messages, stack traces, or stdio logs.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_SUMMARY_ROWS = 25;
export const MAX_ANNOTATION_ITEMS = 10;

const DIRECT_FLAKY_TAGS = new Set(['flakyFailure', 'flakyError']);
const DIRECT_RERUN_TAGS = new Set(['rerunFailure', 'rerunError']);
const DIRECT_FAILURE_TAGS = new Set(['failure', 'error']);

/** @param {string} value */
export function unescapeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** @param {string} rawAttributes @returns {Record<string, string>} */
function parseXmlAttributes(rawAttributes) {
  /** @type {Record<string, string>} */
  const attrs = {};
  const attrPattern = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match = attrPattern.exec(rawAttributes);
  while (match) {
    const rawValue = match[2] ?? match[3] ?? '';
    attrs[match[1]] = unescapeXml(rawValue);
    match = attrPattern.exec(rawAttributes);
  }
  return attrs;
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

/** Strip control chars, ANSI escape sequences, and collapse whitespace. */
function sanitizeLabel(value) {
  const withoutAnsi = String(value ?? '').replace(ANSI_ESCAPE_RE, '');
  let cleaned = '';
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : withoutAnsi[i];
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/** Normalize spec path separators while preserving readable labels. */
function normalizeSpecName(value) {
  return sanitizeLabel(value).replace(/\\/g, '/');
}

/** Escape Markdown table cells so test titles cannot break formatting. */
function escapeMarkdownCell(value) {
  return sanitizeLabel(value)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`');
}

/** Escape GitHub workflow command property/message values. */
function escapeCommandProperty(value) {
  return sanitizeLabel(value)
    .replace(/%/g, '%25')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C');
}

function escapeCommandMessage(value) {
  return sanitizeLabel(value).replace(/%/g, '%25');
}

/**
 * Parse a Playwright JUnit XML document without loading error text or stdio.
 * Skips CDATA and XML comments so arbitrary test output cannot spoof tags.
 *
 * @param {string} xml
 */
export function parsePlaywrightJunitXml(xml) {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    return { status: 'malformed', reason: 'JUnit XML is empty', cases: [] };
  }

  const normalized = xml.replace(/^\uFEFF/, '');
  const upper = normalized.toUpperCase();
  if (upper.includes('<!DOCTYPE') || upper.includes('<!ENTITY')) {
    return { status: 'malformed', reason: 'DTD/ENTITY declarations are not allowed', cases: [] };
  }

  /** @type {string[]} */
  const stack = [];
  /** @type {string | null} */
  let rootTag = null;
  /** @type {string} */
  let currentSuiteName = '';
  /** @type {{ file: string, name: string, flakyAttempts: number, rerunAttempts: number, failed: boolean, skipped: boolean, depth: number } | null} */
  let currentCase = null;
  /** @type {Array<{ file: string, name: string, outcome: 'passed' | 'flaky' | 'failed' | 'skipped', firstAttemptFailed: boolean, retries: number, attempts: number }>} */
  const cases = [];

  const finalizeCase = (tc) => {
    const file = tc.file || currentSuiteName || '(unknown spec)';
    const name = tc.name || '(unnamed test)';
    if (tc.skipped) {
      cases.push({ file, name, outcome: 'skipped', firstAttemptFailed: false, retries: 0, attempts: 0 });
    } else if (tc.failed) {
      cases.push({
        file,
        name,
        outcome: 'failed',
        firstAttemptFailed: true,
        retries: tc.rerunAttempts,
        attempts: 1 + tc.rerunAttempts,
      });
    } else if (tc.flakyAttempts > 0) {
      cases.push({
        file,
        name,
        outcome: 'flaky',
        firstAttemptFailed: true,
        retries: tc.flakyAttempts,
        attempts: 1 + tc.flakyAttempts,
      });
    } else {
      cases.push({ file, name, outcome: 'passed', firstAttemptFailed: false, retries: 0, attempts: 1 });
    }
  };

  let pos = 0;
  const len = normalized.length;

  while (pos < len) {
    const lt = normalized.indexOf('<', pos);
    if (lt === -1) break;

    if (normalized.startsWith('<![CDATA[', lt)) {
      const end = normalized.indexOf(']]>', lt + 9);
      if (end === -1) return { status: 'malformed', reason: 'unterminated CDATA section', cases: [] };
      pos = end + 3;
      continue;
    }

    if (normalized.startsWith('<!--', lt)) {
      const end = normalized.indexOf('-->', lt + 4);
      if (end === -1) return { status: 'malformed', reason: 'unterminated XML comment', cases: [] };
      pos = end + 3;
      continue;
    }

    if (normalized.startsWith('<?', lt)) {
      const end = normalized.indexOf('?>', lt + 2);
      if (end === -1) return { status: 'malformed', reason: 'unterminated XML processing instruction', cases: [] };
      pos = end + 2;
      continue;
    }

    // Find closing '>' outside quoted attribute values.
    let gt = -1;
    let quote = '';
    for (let i = lt + 1; i < len; i += 1) {
      const ch = normalized[i];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = i;
        break;
      }
    }
    if (gt === -1) {
      return { status: 'malformed', reason: 'unterminated XML tag', cases: [] };
    }

    const rawTag = normalized.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) {
      return { status: 'malformed', reason: 'empty XML tag', cases: [] };
    }

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().split(/\s+/)[0];
      const expected = stack.pop();
      if (expected !== closeName) {
        return { status: 'malformed', reason: `mismatched closing tag </${closeName}>`, cases: [] };
      }
      if (currentCase && closeName === 'testcase' && stack.length === currentCase.depth) {
        finalizeCase(currentCase);
        currentCase = null;
      } else if (closeName === 'testsuite') {
        currentSuiteName = '';
      }
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const inner = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = inner.search(/\s/);
    const tagName = spaceIdx === -1 ? inner : inner.slice(0, spaceIdx);
    const rawAttrs = spaceIdx === -1 ? '' : inner.slice(spaceIdx + 1);

    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(tagName)) {
      return { status: 'malformed', reason: `invalid XML tag <${tagName}>`, cases: [] };
    }

    if (rootTag === null) {
      if (tagName !== 'testsuites' && tagName !== 'testsuite') {
        return { status: 'malformed', reason: `unexpected root element <${tagName}>`, cases: [] };
      }
      rootTag = tagName;
    }

    const parentDepth = stack.length;

    if (tagName === 'testsuite') {
      const attrs = parseXmlAttributes(rawAttrs);
      currentSuiteName = normalizeSpecName(attrs.name || attrs.file || '');
    } else if (tagName === 'testcase') {
      const attrs = parseXmlAttributes(rawAttrs);
      const tc = {
        file: normalizeSpecName(attrs.file || attrs.classname || currentSuiteName),
        name: sanitizeLabel(attrs.name || ''),
        flakyAttempts: 0,
        rerunAttempts: 0,
        failed: false,
        skipped: false,
        depth: parentDepth,
      };
      if (selfClosing) {
        finalizeCase(tc);
      } else {
        currentCase = tc;
      }
    } else if (currentCase && parentDepth === currentCase.depth + 1) {
      // Only direct children of <testcase> classify the test outcome and retries.
      if (DIRECT_FLAKY_TAGS.has(tagName)) {
        currentCase.flakyAttempts += 1;
      } else if (DIRECT_RERUN_TAGS.has(tagName)) {
        currentCase.rerunAttempts += 1;
      } else if (DIRECT_FAILURE_TAGS.has(tagName)) {
        currentCase.failed = true;
      } else if (tagName === 'skipped') {
        currentCase.skipped = true;
      }
    }

    if (!selfClosing) {
      stack.push(tagName);
    }
  }

  if (rootTag === null) {
    return { status: 'malformed', reason: 'no JUnit root element found', cases: [] };
  }
  if (stack.length > 0) {
    return { status: 'malformed', reason: `unclosed tag <${stack[stack.length - 1]}>`, cases: [] };
  }

  return { status: cases.length === 0 ? 'empty' : 'ok', reason: null, cases };
}

function compareTestEntries(a, b) {
  return a.file.localeCompare(b.file) || a.name.localeCompare(b.name);
}

/**
 * Build a structured per-job retry report from a JUnit file path.
 *
 * @param {string} junitPath
 * @param {{ job: string }} options
 */
export function buildRetryReport(junitPath, { job }) {
  const safeJob = sanitizeLabel(job) || 'E2E';
  const base = {
    job: safeJob,
    junitPath,
    status: /** @type {'ok' | 'empty' | 'missing' | 'unreadable' | 'malformed'} */ ('missing'),
    reason: /** @type {string | null} */ (null),
    counts: {
      total: 0,
      passed: 0,
      flaky: 0,
      failed: 0,
      failedAfterRetry: 0,
      failedWithoutRetry: 0,
      skipped: 0,
      firstAttemptFailures: 0,
      totalRetryAttempts: 0,
    },
    flakyTests: /** @type {Array<{ file: string, name: string, retries: number, attempts: number }>} */ ([]),
    failedTests: /** @type {Array<{ file: string, name: string, retries: number, attempts: number }>} */ ([]),
  };

  if (!existsSync(junitPath)) {
    return { ...base, status: 'missing', reason: 'JUnit file not found' };
  }

  let xml;
  try {
    xml = readFileSync(junitPath, 'utf8');
  } catch {
    return { ...base, status: 'unreadable', reason: 'Failed to read JUnit file' };
  }

  const parsed = parsePlaywrightJunitXml(xml);
  if (parsed.status === 'malformed') {
    return { ...base, status: 'malformed', reason: parsed.reason };
  }
  if (parsed.status === 'empty') {
    return { ...base, status: 'empty', reason: null };
  }

  const counts = { ...base.counts, total: parsed.cases.length };
  const flakyTests = [];
  const failedTests = [];

  for (const tc of parsed.cases) {
    if (tc.outcome === 'passed') {
      counts.passed += 1;
    } else if (tc.outcome === 'skipped') {
      counts.skipped += 1;
    } else if (tc.outcome === 'flaky') {
      counts.flaky += 1;
      counts.firstAttemptFailures += 1;
      counts.totalRetryAttempts += tc.retries;
      flakyTests.push({ file: tc.file, name: tc.name, retries: tc.retries, attempts: tc.attempts });
    } else if (tc.outcome === 'failed') {
      counts.failed += 1;
      counts.firstAttemptFailures += 1;
      counts.totalRetryAttempts += tc.retries;
      if (tc.retries > 0) {
        counts.failedAfterRetry += 1;
      } else {
        counts.failedWithoutRetry += 1;
      }
      failedTests.push({ file: tc.file, name: tc.name, retries: tc.retries, attempts: tc.attempts });
    }
  }

  flakyTests.sort(compareTestEntries);
  failedTests.sort(compareTestEntries);

  return {
    ...base,
    status: 'ok',
    reason: null,
    counts,
    flakyTests,
    failedTests,
  };
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** @param {ReturnType<typeof buildRetryReport>} report */
export function formatMarkdownSummary(report) {
  const lines = [`### E2E retry summary — ${escapeMarkdownCell(report.job)}`, ''];

  if (report.status === 'missing') {
    lines.push(`No Playwright JUnit report found at \`${escapeMarkdownCell(report.junitPath)}\`; retry visibility unavailable for this job.`, '');
    return `${lines.join('\n')}\n`;
  }
  if (report.status === 'unreadable') {
    lines.push(`Could not read Playwright JUnit report at \`${escapeMarkdownCell(report.junitPath)}\`; retry visibility unavailable for this job.`, '');
    return `${lines.join('\n')}\n`;
  }
  if (report.status === 'malformed') {
    lines.push(`Playwright JUnit report at \`${escapeMarkdownCell(report.junitPath)}\` could not be parsed (${escapeMarkdownCell(report.reason || 'invalid XML')}); retry visibility unavailable for this job.`, '');
    return `${lines.join('\n')}\n`;
  }
  if (report.status === 'empty') {
    lines.push('0 tests recorded in Playwright JUnit report (no first-attempt failures or retries).', '');
    return `${lines.join('\n')}\n`;
  }

  const { counts, flakyTests, failedTests } = report;
  const flakySegment = counts.flaky > 0
    ? `**${counts.flaky} flaky (passed on retry)**`
    : '0 flaky';
  const failedSegment = counts.failed > 0
    ? `**${counts.failed} failed** (${counts.failedAfterRetry} after retry, ${counts.failedWithoutRetry} without retry)`
    : '0 failed';
  const firstAttemptSegment = counts.firstAttemptFailures > 0
    ? `**${plural(counts.firstAttemptFailures, 'first-attempt failure')}**`
    : '0 first-attempt failures';

  lines.push(
    `**${plural(counts.total, 'test')}**: ${counts.passed} passed on first attempt, ${flakySegment}, ${failedSegment}, ${counts.skipped} skipped — ${firstAttemptSegment}, ${plural(counts.totalRetryAttempts, 'retry attempt')}.`,
    '',
  );

  if (flakyTests.length > 0) {
    lines.push('#### Passed on retry (flaky)', '', '| Spec | Test | Attempts |', '| --- | --- | ---: |');
    for (const entry of flakyTests.slice(0, MAX_SUMMARY_ROWS)) {
      lines.push(`| \`${escapeMarkdownCell(entry.file)}\` | ${escapeMarkdownCell(entry.name)} | ${entry.attempts} |`);
    }
    if (flakyTests.length > MAX_SUMMARY_ROWS) {
      lines.push('', `_${flakyTests.length - MAX_SUMMARY_ROWS} more passed-on-retry tests omitted._`);
    }
    lines.push('');
  }

  if (failedTests.length > 0) {
    lines.push('#### Failed tests', '', '| Spec | Test | Retries |', '| --- | --- | ---: |');
    for (const entry of failedTests.slice(0, MAX_SUMMARY_ROWS)) {
      lines.push(`| \`${escapeMarkdownCell(entry.file)}\` | ${escapeMarkdownCell(entry.name)} | ${entry.retries} |`);
    }
    if (failedTests.length > MAX_SUMMARY_ROWS) {
      lines.push('', `_${failedTests.length - MAX_SUMMARY_ROWS} more failed tests omitted._`);
    }
    lines.push('');
  }

  if (flakyTests.length === 0 && failedTests.length === 0) {
    lines.push('No first-attempt failures or retries.', '');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Emit a single concise GitHub Actions warning annotation when one or more tests
 * passed only on retry. Never includes raw error text.
 *
 * @param {ReturnType<typeof buildRetryReport>} report
 * @returns {string | null}
 */
export function formatFlakyWarningAnnotation(report) {
  if (report.status !== 'ok' || report.flakyTests.length === 0) {
    return null;
  }

  const shown = report.flakyTests
    .slice(0, MAX_ANNOTATION_ITEMS)
    .map((entry) => `${entry.file} :: ${entry.name}`);
  const remaining = report.flakyTests.length - shown.length;
  const suffix = remaining > 0 ? ` (+${remaining} more)` : '';
  const title = escapeCommandProperty(`E2E passed on retry (${report.job})`);
  const message = escapeCommandMessage(
    `${plural(report.flakyTests.length, 'test')} passed only on retry: ${shown.join('; ')}${suffix}`,
  );
  return `::warning title=${title}::${message}`;
}

/**
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  /** @type {{ junit?: string, job?: string, summaryPath?: string, useStepSummary: boolean, githubAnnotations: boolean, json: boolean }} */
  const parsed = {
    useStepSummary: false,
    githubAnnotations: false,
    json: false,
  };

  const requireValue = (flag, index) => {
    const value = argv[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith('--')) {
      throw new Error(`Usage: ${flag} requires a value.`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--junit':
        parsed.junit = requireValue(arg, i);
        i += 1;
        break;
      case '--job':
        parsed.job = requireValue(arg, i);
        i += 1;
        break;
      case '--summary':
        parsed.summaryPath = requireValue(arg, i);
        i += 1;
        break;
      case '--step-summary':
        parsed.useStepSummary = true;
        break;
      case '--github-annotations':
        parsed.githubAnnotations = true;
        break;
      case '--json':
        parsed.json = true;
        break;
      default:
        throw new Error(`Usage: unknown argument "${arg}".`);
    }
  }

  if (!parsed.junit || !parsed.job) {
    throw new Error('Usage: --junit <file> and --job <name> are required.');
  }

  return parsed;
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, writeStdout?: (text: string) => void, writeStderr?: (text: string) => void, appendSummary?: (filePath: string, content: string) => void }} [io]
 */
export function runCli(
  argv,
  {
    env = process.env,
    writeStdout = (text) => process.stdout.write(text),
    writeStderr = (text) => process.stderr.write(text),
    appendSummary = (filePath, content) => appendFileSync(filePath, content, 'utf8'),
  } = {},
) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    writeStderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const report = buildRetryReport(options.junit, { job: options.job });
  const markdown = formatMarkdownSummary(report);
  const summaryTarget = options.summaryPath ?? (options.useStepSummary ? env.GITHUB_STEP_SUMMARY : undefined);
  if (summaryTarget) {
    appendSummary(summaryTarget, markdown);
  }

  if (options.json) {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    writeStdout(markdown);
    if (options.githubAnnotations) {
      const warning = formatFlakyWarningAnnotation(report);
      if (warning) {
        writeStdout(`${warning}\n`);
      }
    }
  }

  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
