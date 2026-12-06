#!/usr/bin/env node
// Concise per-job Playwright E2E first-attempt failure and retry summary (#4528).
// Supports:
//   - --playwright-json <file>: lossless Playwright JSON reporter output using
//     result.status / result.retry / expectedStatus metadata.
//   - --junit <file>: Playwright JUnit XML (e.g. PLAYWRIGHT_JUNIT_INCLUDE_RETRIES=1),
//     reporting observed retries/failures and marking unproven passing/skipped
//     first-attempt outcomes as unknown (never inferring clean first attempts
//     from missing XML tags).
// Never emits raw error messages, stack traces, or stdio logs. Enforces hard
// UTF-8 byte caps per field and per output format with explicit truncation counts.

import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_SUMMARY_ROWS = 25;
export const MAX_ANNOTATION_ITEMS = 10;

export const MAX_JOB_LABEL_BYTES = 160;
export const MAX_SPEC_PATH_BYTES = 200;
export const MAX_TEST_NAME_BYTES = 200;
export const MAX_REASON_BYTES = 160;

export const MAX_MARKDOWN_BYTES = 16 * 1024;
export const MAX_ANNOTATION_BYTES = 2 * 1024;
export const MAX_JSON_BYTES = 64 * 1024;
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;

const ELLIPSIS = '…';
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS, 'utf8');

const DIRECT_FLAKY_TAGS = new Set(['flakyFailure', 'flakyError']);
const DIRECT_RERUN_TAGS = new Set(['rerunFailure', 'rerunError']);
const VALID_RESULT_STATUSES = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);
const VALID_EXPECTED_STATUSES = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

/** @param {string} value */
export function unescapeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** @param {string} value */
export function utf8Bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

/** Strip ANSI escapes and control characters, collapsing whitespace. */
function sanitizeText(value) {
  const withoutAnsi = String(value ?? '').replace(ANSI_ESCAPE_RE, '');
  let cleaned = '';
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : withoutAnsi[i];
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting
 * multibyte characters or surrogate pairs.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (utf8Bytes(text) <= maxBytes) return { text, truncated: false };
  if (maxBytes < ELLIPSIS_BYTES) return { text: '', truncated: true };

  const budget = maxBytes - ELLIPSIS_BYTES;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const b = utf8Bytes(ch);
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return { text: `${out}${ELLIPSIS}`, truncated: true };
}

/**
 * Escape each Unicode code point with `escapeChar` while capping the escaped
 * output to at most `maxBytes` UTF-8 bytes (never splitting an escape sequence
 * or multibyte code point).
 *
 * @param {string} raw
 * @param {(ch: string) => string} escapeChar
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
export function escapeAndCap(raw, escapeChar, maxBytes) {
  const sanitized = sanitizeText(raw);
  if (maxBytes <= 0) return { text: '', truncated: sanitized.length > 0 };

  let full = '';
  let fullBytes = 0;
  let exceeded = false;
  for (const ch of sanitized) {
    const piece = escapeChar(ch);
    const b = utf8Bytes(piece);
    if (fullBytes + b > maxBytes) {
      exceeded = true;
      break;
    }
    full += piece;
    fullBytes += b;
  }
  if (!exceeded) {
    return { text: full, truncated: false };
  }
  if (maxBytes < ELLIPSIS_BYTES) {
    return { text: '', truncated: true };
  }

  const budget = maxBytes - ELLIPSIS_BYTES;
  let out = '';
  let used = 0;
  for (const ch of sanitized) {
    const piece = escapeChar(ch);
    const b = utf8Bytes(piece);
    if (used + b > budget) break;
    out += piece;
    used += b;
  }
  return { text: `${out}${ELLIPSIS}`, truncated: true };
}

/** @param {string} ch */
function escapeMarkdownChar(ch) {
  if (ch === '\\') return '\\\\';
  if (ch === '|') return '\\|';
  if (ch === '`') return '\\`';
  return ch;
}

/** @param {string} ch */
function escapeCommandPropertyChar(ch) {
  if (ch === '%') return '%25';
  if (ch === ':') return '%3A';
  if (ch === ',') return '%2C';
  return ch;
}

/** @param {string} ch */
function escapeCommandMessageChar(ch) {
  if (ch === '%') return '%25';
  return ch;
}

/**
 * Sanitize and cap a field before storing it in the structured report.
 *
 * @param {string} raw
 * @param {number} maxBytes
 * @param {{ normalizeSlashes?: boolean }} [opts]
 */
function capField(raw, maxBytes, { normalizeSlashes = false } = {}) {
  const sanitized = sanitizeText(raw);
  const normalized = normalizeSlashes ? sanitized.replace(/\\/g, '/') : sanitized;
  return truncateUtf8(normalized, maxBytes);
}

/**
 * Parse XML attributes strictly; returns null on malformed attribute syntax.
 *
 * @param {string} rawAttributes
 * @returns {Record<string, string> | null}
 */
function parseXmlAttributes(rawAttributes) {
  /** @type {Record<string, string>} */
  const attrs = {};
  let i = 0;
  const len = rawAttributes.length;
  while (i < len) {
    while (i < len && /\s/.test(rawAttributes[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && /[A-Za-z0-9_.:-]/.test(rawAttributes[i])) i += 1;
    const name = rawAttributes.slice(nameStart, i);
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name)) return null;

    while (i < len && /\s/.test(rawAttributes[i])) i += 1;
    if (rawAttributes[i] !== '=') return null;
    i += 1;
    while (i < len && /\s/.test(rawAttributes[i])) i += 1;

    const quote = rawAttributes[i];
    if (quote !== '"' && quote !== "'") return null;
    i += 1;
    const valStart = i;
    while (i < len && rawAttributes[i] !== quote) i += 1;
    if (i >= len) return null;
    const rawValue = rawAttributes.slice(valStart, i);
    i += 1;

    attrs[name] = unescapeXml(rawValue);
  }
  return attrs;
}

/** @param {Record<string, string>} attrs @param {string} key */
function parseOptionalNonNegInt(attrs, key) {
  if (!(key in attrs) || attrs[key] === '') return { present: false, value: 0, valid: true };
  if (!/^\d+$/.test(attrs[key])) return { present: true, value: 0, valid: false };
  const value = Number.parseInt(attrs[key], 10);
  if (!Number.isSafeInteger(value) || value < 0) return { present: true, value: 0, valid: false };
  return { present: true, value, valid: true };
}

/**
 * Strictly parse a single Playwright JUnit XML document without loading error
 * messages, stack traces, or stdio logs. Enforces:
 * - Single root element (<testsuites> or <testsuite>), no trailing content or
 *   second root element.
 * - No DTD/ENTITY declarations.
 * - Valid <testcase> nesting (inside <testsuite>, never nested, non-empty name).
 * - Consistency between declared tests/failures/errors/skipped counts and actual
 *   parsed <testcase> elements.
 * - Never infers clean first attempts from missing XML tags.
 *
 * @param {string} xml
 */
export function parsePlaywrightJunitXml(xml) {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    return { status: 'malformed', reason: 'JUnit XML is empty', cases: [], truncatedFields: 0 };
  }

  const normalized = xml.replace(/^\uFEFF/, '');
  const upper = normalized.toUpperCase();
  if (upper.includes('<!DOCTYPE') || upper.includes('<!ENTITY')) {
    return { status: 'malformed', reason: 'DTD/ENTITY declarations are not allowed', cases: [], truncatedFields: 0 };
  }

  /** @type {string[]} */
  const stack = [];
  /** @type {string | null} */
  let rootTag = null;
  let rootClosed = false;
  /** @type {{ tests: ReturnType<typeof parseOptionalNonNegInt>, failures: ReturnType<typeof parseOptionalNonNegInt>, errors: ReturnType<typeof parseOptionalNonNegInt>, skipped: ReturnType<typeof parseOptionalNonNegInt> } | null} */
  let rootDeclared = null;

  /** @type {Array<{ name: string, depth: number, declared: { tests: ReturnType<typeof parseOptionalNonNegInt>, failures: ReturnType<typeof parseOptionalNonNegInt>, errors: ReturnType<typeof parseOptionalNonNegInt>, skipped: ReturnType<typeof parseOptionalNonNegInt> }, actual: { tests: number, failures: number, errors: number, skipped: number } }>} */
  const suiteStack = [];

  /** @type {{ file: string, name: string, flakyAttempts: number, rerunAttempts: number, hasFailure: boolean, hasError: boolean, skipped: boolean, depth: number } | null} */
  let currentCase = null;

  const rootActual = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  /** @type {Array<{ file: string, name: string, outcome: 'passed_unproven' | 'flaky' | 'failed' | 'skipped_unproven', retries: number | null, attempts: number | null }>} */
  const cases = [];
  let truncatedFields = 0;

  const finalizeCase = (tc) => {
    const activeSuite = suiteStack[suiteStack.length - 1];
    const suiteFile = activeSuite ? activeSuite.name : '';
    const fileCapped = capField(tc.file || suiteFile || '(unknown spec)', MAX_SPEC_PATH_BYTES, { normalizeSlashes: true });
    const nameCapped = capField(tc.name, MAX_TEST_NAME_BYTES);
    if (fileCapped.truncated) truncatedFields += 1;
    if (nameCapped.truncated) truncatedFields += 1;

    if (activeSuite) activeSuite.actual.tests += 1;
    rootActual.tests += 1;

    if (tc.skipped) {
      if (activeSuite) activeSuite.actual.skipped += 1;
      rootActual.skipped += 1;
      // Playwright JUnit drops prior failed attempts when a retry ends in skipped.
      cases.push({ file: fileCapped.text, name: nameCapped.text, outcome: 'skipped_unproven', retries: null, attempts: null });
      return;
    }

    if (tc.hasFailure || tc.hasError) {
      if (tc.hasFailure) {
        if (activeSuite) activeSuite.actual.failures += 1;
        rootActual.failures += 1;
      } else {
        if (activeSuite) activeSuite.actual.errors += 1;
        rootActual.errors += 1;
      }
      // Without a <rerunFailure>/<rerunError>, JUnit cannot prove 0 retries (could be retries disabled or retry->skipped).
      const retries = tc.rerunAttempts > 0 ? tc.rerunAttempts : null;
      const attempts = retries !== null ? 1 + retries : null;
      cases.push({ file: fileCapped.text, name: nameCapped.text, outcome: 'failed', retries, attempts });
      return;
    }

    if (tc.flakyAttempts > 0) {
      cases.push({
        file: fileCapped.text,
        name: nameCapped.text,
        outcome: 'flaky',
        retries: tc.flakyAttempts,
        attempts: 1 + tc.flakyAttempts,
      });
      return;
    }

    // Passing testcase with no retry tags: JUnit cannot prove a clean first attempt
    // (legacy includeRetries=false drops failure->pass; includeRetries=true still drops
    // unexpected-pass->expected-failure).
    cases.push({ file: fileCapped.text, name: nameCapped.text, outcome: 'passed_unproven', retries: null, attempts: null });
  };

  const validateDeclared = (declared, actual, label) => {
    if (declared.tests.present && declared.tests.value !== actual.tests) {
      return `${label} declared tests=${declared.tests.value} but parsed ${actual.tests}`;
    }
    if (declared.skipped.present && declared.skipped.value !== actual.skipped) {
      return `${label} declared skipped=${declared.skipped.value} but parsed ${actual.skipped}`;
    }
    if (declared.failures.present && declared.errors.present) {
      if (declared.failures.value !== actual.failures || declared.errors.value !== actual.errors) {
        return `${label} declared failures=${declared.failures.value}/errors=${declared.errors.value} but parsed ${actual.failures}/${actual.errors}`;
      }
    } else if (declared.failures.present) {
      if (declared.failures.value !== actual.failures && declared.failures.value !== actual.failures + actual.errors) {
        return `${label} declared failures=${declared.failures.value} but parsed ${actual.failures}`;
      }
    } else if (declared.errors.present) {
      if (declared.errors.value !== actual.errors) {
        return `${label} declared errors=${declared.errors.value} but parsed ${actual.errors}`;
      }
    }
    return null;
  };

  let pos = 0;
  const len = normalized.length;

  while (pos < len) {
    const lt = normalized.indexOf('<', pos);
    const textChunk = lt === -1 ? normalized.slice(pos) : normalized.slice(pos, lt);
    if (stack.length === 0 && textChunk.trim().length > 0) {
      return {
        status: 'malformed',
        reason: rootClosed ? 'trailing content after root element' : 'unexpected content before root element',
        cases: [],
        truncatedFields: 0,
      };
    }
    if (lt === -1) break;

    if (normalized.startsWith('<![CDATA[', lt)) {
      if (stack.length === 0) {
        return { status: 'malformed', reason: 'CDATA outside root element', cases: [], truncatedFields: 0 };
      }
      const end = normalized.indexOf(']]>', lt + 9);
      if (end === -1) return { status: 'malformed', reason: 'unterminated CDATA section', cases: [], truncatedFields: 0 };
      pos = end + 3;
      continue;
    }

    if (normalized.startsWith('<!--', lt)) {
      const end = normalized.indexOf('-->', lt + 4);
      if (end === -1) return { status: 'malformed', reason: 'unterminated XML comment', cases: [], truncatedFields: 0 };
      pos = end + 3;
      continue;
    }

    if (normalized.startsWith('<?', lt)) {
      const end = normalized.indexOf('?>', lt + 2);
      if (end === -1) return { status: 'malformed', reason: 'unterminated XML processing instruction', cases: [], truncatedFields: 0 };
      pos = end + 2;
      continue;
    }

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
      return { status: 'malformed', reason: 'unterminated XML tag', cases: [], truncatedFields: 0 };
    }

    const rawTag = normalized.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) {
      return { status: 'malformed', reason: 'empty XML tag', cases: [], truncatedFields: 0 };
    }

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(closeName)) {
        return { status: 'malformed', reason: 'invalid closing XML tag', cases: [], truncatedFields: 0 };
      }
      const expected = stack.pop();
      if (expected !== closeName) {
        return { status: 'malformed', reason: `mismatched closing tag </${closeName}>`, cases: [], truncatedFields: 0 };
      }

      if (currentCase && closeName === 'testcase' && stack.length === currentCase.depth) {
        finalizeCase(currentCase);
        currentCase = null;
      } else if (closeName === 'testsuite' && suiteStack.length > 0 && stack.length === suiteStack[suiteStack.length - 1].depth) {
        const closed = suiteStack.pop();
        if (closed) {
          const mismatch = validateDeclared(closed.declared, closed.actual, 'testsuite');
          if (mismatch) {
            return { status: 'malformed', reason: mismatch, cases: [], truncatedFields: 0 };
          }
          // Roll nested suite counts into parent testsuite if nested.
          const parentSuite = suiteStack[suiteStack.length - 1];
          if (parentSuite) {
            parentSuite.actual.tests += closed.actual.tests;
            parentSuite.actual.failures += closed.actual.failures;
            parentSuite.actual.errors += closed.actual.errors;
            parentSuite.actual.skipped += closed.actual.skipped;
          }
        }
      }

      if (stack.length === 0) {
        rootClosed = true;
      }
      continue;
    }

    if (rootClosed) {
      return { status: 'malformed', reason: 'multiple root elements', cases: [], truncatedFields: 0 };
    }

    const selfClosing = rawTag.endsWith('/');
    const inner = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = inner.search(/\s/);
    const tagName = spaceIdx === -1 ? inner : inner.slice(0, spaceIdx);
    const rawAttrs = spaceIdx === -1 ? '' : inner.slice(spaceIdx + 1);

    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(tagName)) {
      return { status: 'malformed', reason: `invalid XML tag <${tagName}>`, cases: [], truncatedFields: 0 };
    }

    const parentDepth = stack.length;
    const isStructural = tagName === 'testsuites' || tagName === 'testsuite' || tagName === 'testcase';
    const attrs = isStructural ? parseXmlAttributes(rawAttrs) : {};
    if (attrs === null) {
      return { status: 'malformed', reason: `malformed attributes on <${tagName}>`, cases: [], truncatedFields: 0 };
    }

    if (rootTag === null) {
      if (tagName !== 'testsuites' && tagName !== 'testsuite') {
        return { status: 'malformed', reason: `unexpected root element <${tagName}>`, cases: [], truncatedFields: 0 };
      }
      rootTag = tagName;
      if (tagName === 'testsuites') {
        const declared = {
          tests: parseOptionalNonNegInt(attrs, 'tests'),
          failures: parseOptionalNonNegInt(attrs, 'failures'),
          errors: parseOptionalNonNegInt(attrs, 'errors'),
          skipped: parseOptionalNonNegInt(attrs, 'skipped'),
        };
        if (!declared.tests.valid || !declared.failures.valid || !declared.errors.valid || !declared.skipped.valid) {
          return { status: 'malformed', reason: 'invalid numeric count attribute on <testsuites>', cases: [], truncatedFields: 0 };
        }
        rootDeclared = declared;
      }
    } else if (tagName === 'testsuites') {
      return { status: 'malformed', reason: 'nested <testsuites> element is not allowed', cases: [], truncatedFields: 0 };
    }

    if (tagName === 'testsuite') {
      if (currentCase) {
        return { status: 'malformed', reason: '<testsuite> cannot appear inside <testcase>', cases: [], truncatedFields: 0 };
      }
      const declared = {
        tests: parseOptionalNonNegInt(attrs, 'tests'),
        failures: parseOptionalNonNegInt(attrs, 'failures'),
        errors: parseOptionalNonNegInt(attrs, 'errors'),
        skipped: parseOptionalNonNegInt(attrs, 'skipped'),
      };
      if (!declared.tests.valid || !declared.failures.valid || !declared.errors.valid || !declared.skipped.valid) {
        return { status: 'malformed', reason: 'invalid numeric count attribute on <testsuite>', cases: [], truncatedFields: 0 };
      }
      const entry = {
        name: attrs.name || attrs.file || '',
        depth: parentDepth,
        declared,
        actual: { tests: 0, failures: 0, errors: 0, skipped: 0 },
      };
      if (selfClosing) {
        const mismatch = validateDeclared(entry.declared, entry.actual, 'testsuite');
        if (mismatch) {
          return { status: 'malformed', reason: mismatch, cases: [], truncatedFields: 0 };
        }
      } else {
        suiteStack.push(entry);
      }
    } else if (tagName === 'testcase') {
      if (currentCase) {
        return { status: 'malformed', reason: 'nested <testcase> element is not allowed', cases: [], truncatedFields: 0 };
      }
      if (suiteStack.length === 0) {
        return { status: 'malformed', reason: '<testcase> must appear inside <testsuite>', cases: [], truncatedFields: 0 };
      }
      const testName = sanitizeText(attrs.name || '');
      if (!testName) {
        return { status: 'malformed', reason: '<testcase> is missing a non-empty name attribute', cases: [], truncatedFields: 0 };
      }
      const tc = {
        file: attrs.file || attrs.classname || '',
        name: testName,
        flakyAttempts: 0,
        rerunAttempts: 0,
        hasFailure: false,
        hasError: false,
        skipped: false,
        depth: parentDepth,
      };
      if (selfClosing) {
        finalizeCase(tc);
      } else {
        currentCase = tc;
      }
    } else if (currentCase && parentDepth === currentCase.depth + 1) {
      if (DIRECT_FLAKY_TAGS.has(tagName)) {
        currentCase.flakyAttempts += 1;
      } else if (DIRECT_RERUN_TAGS.has(tagName)) {
        currentCase.rerunAttempts += 1;
      } else if (tagName === 'failure') {
        currentCase.hasFailure = true;
      } else if (tagName === 'error') {
        currentCase.hasError = true;
      } else if (tagName === 'skipped') {
        currentCase.skipped = true;
      }
    }

    if (!selfClosing) {
      stack.push(tagName);
    } else if (stack.length === 0) {
      rootClosed = true;
    }
  }

  if (rootTag === null || !rootClosed) {
    return { status: 'malformed', reason: 'incomplete JUnit XML document', cases: [], truncatedFields: 0 };
  }
  if (stack.length > 0) {
    return { status: 'malformed', reason: `unclosed tag <${stack[stack.length - 1]}>`, cases: [], truncatedFields: 0 };
  }

  if (rootDeclared) {
    const mismatch = validateDeclared(rootDeclared, rootActual, 'testsuites');
    if (mismatch) {
      return { status: 'malformed', reason: mismatch, cases: [], truncatedFields: 0 };
    }
  }

  return { status: cases.length === 0 ? 'empty' : 'ok', reason: null, cases, truncatedFields };
}

/**
 * Parse a Playwright native JSON reporter file using exact result.status,
 * result.retry, and expectedStatus metadata (never reading errors or stdio).
 *
 * @param {string} rawJson
 */
export function parsePlaywrightJsonReport(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    return { status: 'malformed', reason: 'Playwright JSON report is empty', cases: [], truncatedFields: 0 };
  }

  let doc;
  try {
    doc = JSON.parse(rawJson);
  } catch {
    return { status: 'malformed', reason: 'Playwright JSON report is invalid JSON', cases: [], truncatedFields: 0 };
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.suites)) {
    return { status: 'malformed', reason: 'Playwright JSON report is missing suites array', cases: [], truncatedFields: 0 };
  }

  /** @type {Array<{ file: string, name: string, outcome: 'passed' | 'flaky' | 'failed' | 'skipped' | 'skipped_after_failure', retries: number, attempts: number, pwOutcome: 'expected' | 'unexpected' | 'flaky' | 'skipped' }>} */
  const cases = [];
  let truncatedFields = 0;

  /**
   * @param {unknown} suite
   * @param {string} inheritedFile
   * @param {string[]} titleParts
   */
  const walkSuite = (suite, inheritedFile, titleParts) => {
    if (!suite || typeof suite !== 'object' || Array.isArray(suite)) {
      return 'suite entry must be an object';
    }
    const s = /** @type {Record<string, unknown>} */ (suite);
    const suiteFile = typeof s.file === 'string' && s.file ? s.file : inheritedFile;
    const nextTitles = typeof s.title === 'string' && s.title && s.title !== suiteFile
      ? [...titleParts, s.title]
      : titleParts;

    if (s.specs !== undefined) {
      if (!Array.isArray(s.specs)) return 'suite.specs must be an array';
      for (const spec of s.specs) {
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return 'spec entry must be an object';
        const sp = /** @type {Record<string, unknown>} */ (spec);
        const specTitle = typeof sp.title === 'string' ? sp.title : '';
        const specFile = typeof sp.file === 'string' && sp.file ? sp.file : suiteFile;
        if (!Array.isArray(sp.tests)) return 'spec.tests must be an array';

        for (const test of sp.tests) {
          if (!test || typeof test !== 'object' || Array.isArray(test)) return 'test entry must be an object';
          const t = /** @type {Record<string, unknown>} */ (test);
          const expectedStatus = typeof t.expectedStatus === 'string' ? t.expectedStatus : '';
          if (!VALID_EXPECTED_STATUSES.has(expectedStatus)) {
            return 'test.expectedStatus is missing or invalid';
          }
          if (!Array.isArray(t.results)) return 'test.results must be an array';

          /** @type {Array<{ retry: number, status: string }>} */
          const parsedResults = [];
          for (const res of t.results) {
            if (!res || typeof res !== 'object' || Array.isArray(res)) return 'test result must be an object';
            const r = /** @type {Record<string, unknown>} */ (res);
            if (typeof r.retry !== 'number' || !Number.isInteger(r.retry) || r.retry < 0) {
              return 'test result.retry must be a non-negative integer';
            }
            if (typeof r.status !== 'string' || !VALID_RESULT_STATUSES.has(r.status)) {
              return 'test result.status is missing or invalid';
            }
            parsedResults.push({ retry: r.retry, status: r.status });
          }

          parsedResults.sort((a, b) => a.retry - b.retry);
          const fullTitle = [...nextTitles, specTitle].filter(Boolean).join(' › ');
          if (!sanitizeText(fullTitle)) return 'spec is missing a non-empty title';

          const fileCapped = capField(specFile || '(unknown spec)', MAX_SPEC_PATH_BYTES, { normalizeSlashes: true });
          const nameCapped = capField(fullTitle, MAX_TEST_NAME_BYTES);
          if (fileCapped.truncated) truncatedFields += 1;
          if (nameCapped.truncated) truncatedFields += 1;

          const attempts = parsedResults.length;
          const retries = attempts > 0 ? Math.max(0, attempts - 1) : 0;
          const first = parsedResults[0];
          const last = parsedResults[parsedResults.length - 1];
          const statusMatchesExpected = (st) => st === expectedStatus;

          // Classify strictly from result.status + result.retry + expectedStatus.
          if (attempts === 0 || (attempts === 1 && first.status === 'skipped')) {
            cases.push({
              file: fileCapped.text,
              name: nameCapped.text,
              outcome: 'skipped',
              retries: 0,
              attempts: attempts === 0 ? 0 : 1,
              pwOutcome: 'skipped',
            });
            continue;
          }

          const firstMissedExpectation = first.status !== 'skipped' && !statusMatchesExpected(first.status);
          const lastMatchedExpected = statusMatchesExpected(last.status);

          if (last.status === 'skipped') {
            cases.push({
              file: fileCapped.text,
              name: nameCapped.text,
              outcome: firstMissedExpectation ? 'skipped_after_failure' : 'skipped',
              retries,
              attempts,
              pwOutcome: 'skipped',
            });
          } else if (attempts === 1 && lastMatchedExpected) {
            cases.push({
              file: fileCapped.text,
              name: nameCapped.text,
              outcome: 'passed',
              retries: 0,
              attempts: 1,
              pwOutcome: 'expected',
            });
          } else if (lastMatchedExpected && firstMissedExpectation) {
            cases.push({
              file: fileCapped.text,
              name: nameCapped.text,
              outcome: 'flaky',
              retries,
              attempts,
              pwOutcome: 'flaky',
            });
          } else if (lastMatchedExpected) {
            cases.push({
              file: fileCapped.text,
              name: nameCapped.text,
              outcome: 'passed',
              retries,
              attempts,
              pwOutcome: 'expected',
            });
          } else {
            cases.push({
              file: fileCapped.text,
              name: nameCapped.text,
              outcome: 'failed',
              retries,
              attempts,
              pwOutcome: 'unexpected',
            });
          }
        }
      }
    }

    if (s.suites !== undefined) {
      if (!Array.isArray(s.suites)) return 'suite.suites must be an array';
      for (const child of s.suites) {
        const err = walkSuite(child, suiteFile, nextTitles);
        if (err) return err;
      }
    }
    return null;
  };

  for (const suite of doc.suites) {
    const err = walkSuite(suite, '', []);
    if (err) {
      return { status: 'malformed', reason: err, cases: [], truncatedFields: 0 };
    }
  }

  // Validate declared stats if present.
  if (doc.stats !== undefined) {
    if (!doc.stats || typeof doc.stats !== 'object' || Array.isArray(doc.stats)) {
      return { status: 'malformed', reason: 'Playwright JSON stats must be an object', cases: [], truncatedFields: 0 };
    }
    const st = /** @type {Record<string, unknown>} */ (doc.stats);
    const keys = ['expected', 'unexpected', 'flaky', 'skipped'];
    const hasAll = keys.every((k) => typeof st[k] === 'number' && Number.isInteger(st[k]) && /** @type {number} */ (st[k]) >= 0);
    if (!hasAll) {
      return { status: 'malformed', reason: 'Playwright JSON stats counts are invalid', cases: [], truncatedFields: 0 };
    }
    const actualStats = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
    for (const c of cases) actualStats[c.pwOutcome] += 1;
    for (const k of keys) {
      if (st[k] !== actualStats[k]) {
        return {
          status: 'malformed',
          reason: `Playwright JSON stats.${k}=${st[k]} does not match parsed count ${actualStats[k]}`,
          cases: [],
          truncatedFields: 0,
        };
      }
    }
  }

  return { status: cases.length === 0 ? 'empty' : 'ok', reason: null, cases, truncatedFields };
}

function compareTestEntries(a, b) {
  return a.file.localeCompare(b.file) || a.name.localeCompare(b.name);
}

/**
 * Build a structured per-job retry report from a Playwright JSON or JUnit file.
 *
 * @param {string} inputPath
 * @param {{ job: string, format?: 'junit' | 'playwright-json' }} options
 */
export function buildRetryReport(inputPath, { job, format = 'junit' }) {
  let truncatedFields = 0;
  const jobCapped = capField(job || 'E2E', MAX_JOB_LABEL_BYTES);
  if (jobCapped.truncated) truncatedFields += 1;
  const pathCapped = capField(inputPath || '', MAX_SPEC_PATH_BYTES, { normalizeSlashes: true });
  if (pathCapped.truncated) truncatedFields += 1;

  const makeEmptyReport = (status, reason) => {
    let reasonText = null;
    if (reason) {
      const rCapped = capField(reason, MAX_REASON_BYTES);
      if (rCapped.truncated) truncatedFields += 1;
      reasonText = rCapped.text;
    }
    return {
      job: jobCapped.text || 'E2E',
      inputPath: pathCapped.text,
      sourceFormat: format,
      firstAttemptCleanProven: format === 'playwright-json' && (status === 'ok' || status === 'empty'),
      status: /** @type {'ok' | 'empty' | 'missing' | 'unreadable' | 'malformed'} */ (status),
      reason: reasonText,
      counts: {
        total: 0,
        passedOnFirstAttempt: /** @type {number | null} */ (format === 'playwright-json' ? 0 : null),
        passedUnproven: 0,
        flaky: 0,
        failed: 0,
        failedAfterRetry: 0,
        failedWithoutRetry: 0,
        failedRetryUnknown: 0,
        skipped: 0,
        skippedAfterFailure: 0,
        firstAttemptUnknown: 0,
        observedFirstAttemptFailures: 0,
        observedRetryAttempts: 0,
      },
      flakyTests: /** @type {Array<{ file: string, name: string, retries: number | null, attempts: number | null }>} */ ([]),
      failedTests: /** @type {Array<{ file: string, name: string, retries: number | null, attempts: number | null }>} */ ([]),
      skippedAfterFailureTests: /** @type {Array<{ file: string, name: string, retries: number, attempts: number }>} */ ([]),
      truncation: {
        truncatedFields,
        omittedFlakyTests: 0,
        omittedFailedTests: 0,
        omittedSkippedAfterFailureTests: 0,
        truncatedByByteLimit: false,
      },
    };
  };

  if (!existsSync(inputPath)) {
    return makeEmptyReport('missing', format === 'playwright-json' ? 'Playwright JSON report not found' : 'JUnit file not found');
  }

  let content;
  try {
    const st = statSync(inputPath);
    if (!st.isFile()) {
      return makeEmptyReport('unreadable', 'Report path is not a regular file');
    }
    if (st.size > MAX_INPUT_BYTES) {
      return makeEmptyReport('unreadable', `Report exceeds ${MAX_INPUT_BYTES} byte safety limit`);
    }
    content = readFileSync(inputPath, 'utf8');
  } catch {
    return makeEmptyReport('unreadable', format === 'playwright-json' ? 'Failed to read Playwright JSON report' : 'Failed to read JUnit file');
  }

  if (format === 'playwright-json') {
    const parsed = parsePlaywrightJsonReport(content);
    truncatedFields += parsed.truncatedFields;
    if (parsed.status === 'malformed') return makeEmptyReport('malformed', parsed.reason);
    if (parsed.status === 'empty') return makeEmptyReport('empty', null);

    const report = makeEmptyReport('ok', null);
    report.counts.total = parsed.cases.length;
    report.counts.passedOnFirstAttempt = 0;

    for (const tc of parsed.cases) {
      if (tc.outcome === 'passed') {
        report.counts.passedOnFirstAttempt += 1;
      } else if (tc.outcome === 'skipped') {
        report.counts.skipped += 1;
      } else if (tc.outcome === 'skipped_after_failure') {
        report.counts.skipped += 1;
        report.counts.skippedAfterFailure += 1;
        report.counts.observedFirstAttemptFailures += 1;
        report.counts.observedRetryAttempts += tc.retries;
        report.skippedAfterFailureTests.push({ file: tc.file, name: tc.name, retries: tc.retries, attempts: tc.attempts });
      } else if (tc.outcome === 'flaky') {
        report.counts.flaky += 1;
        report.counts.observedFirstAttemptFailures += 1;
        report.counts.observedRetryAttempts += tc.retries;
        report.flakyTests.push({ file: tc.file, name: tc.name, retries: tc.retries, attempts: tc.attempts });
      } else if (tc.outcome === 'failed') {
        report.counts.failed += 1;
        report.counts.observedFirstAttemptFailures += 1;
        report.counts.observedRetryAttempts += tc.retries;
        if (tc.retries > 0) report.counts.failedAfterRetry += 1;
        else report.counts.failedWithoutRetry += 1;
        report.failedTests.push({ file: tc.file, name: tc.name, retries: tc.retries, attempts: tc.attempts });
      }
    }

    report.flakyTests.sort(compareTestEntries);
    report.failedTests.sort(compareTestEntries);
    report.skippedAfterFailureTests.sort(compareTestEntries);
    return report;
  }

  const parsed = parsePlaywrightJunitXml(content);
  truncatedFields += parsed.truncatedFields;
  if (parsed.status === 'malformed') return makeEmptyReport('malformed', parsed.reason);
  if (parsed.status === 'empty') return makeEmptyReport('empty', null);

  const report = makeEmptyReport('ok', null);
  report.counts.total = parsed.cases.length;
  report.counts.passedOnFirstAttempt = null;

  for (const tc of parsed.cases) {
    if (tc.outcome === 'passed_unproven') {
      report.counts.passedUnproven += 1;
      report.counts.firstAttemptUnknown += 1;
    } else if (tc.outcome === 'skipped_unproven') {
      report.counts.skipped += 1;
      report.counts.firstAttemptUnknown += 1;
    } else if (tc.outcome === 'flaky') {
      report.counts.flaky += 1;
      report.counts.observedFirstAttemptFailures += 1;
      report.counts.observedRetryAttempts += tc.retries ?? 0;
      report.flakyTests.push({ file: tc.file, name: tc.name, retries: tc.retries, attempts: tc.attempts });
    } else if (tc.outcome === 'failed') {
      report.counts.failed += 1;
      report.counts.observedFirstAttemptFailures += 1;
      if (tc.retries !== null && tc.retries > 0) {
        report.counts.failedAfterRetry += 1;
        report.counts.observedRetryAttempts += tc.retries;
      } else {
        report.counts.failedRetryUnknown += 1;
      }
      report.failedTests.push({ file: tc.file, name: tc.name, retries: tc.retries, attempts: tc.attempts });
    }
  }

  report.flakyTests.sort(compareTestEntries);
  report.failedTests.sort(compareTestEntries);
  return report;
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * Format bounded JSON output strictly <= MAX_JSON_BYTES UTF-8 bytes, updating
 * explicit omission counts when test arrays must be trimmed.
 *
 * @param {ReturnType<typeof buildRetryReport>} report
 * @param {number} [maxBytes]
 */
export function formatJsonReport(report, maxBytes = MAX_JSON_BYTES) {
  const clone = {
    ...report,
    counts: { ...report.counts },
    flakyTests: [...report.flakyTests],
    failedTests: [...report.failedTests],
    skippedAfterFailureTests: [...report.skippedAfterFailureTests],
    truncation: { ...report.truncation },
  };

  let serialized = `${JSON.stringify(clone, null, 2)}\n`;
  if (utf8Bytes(serialized) <= maxBytes) return serialized;

  clone.truncation.truncatedByByteLimit = true;
  // Iteratively trim the longest list until serialized UTF-8 byte length fits.
  while (utf8Bytes(serialized) > maxBytes) {
    const lists = [
      { arr: clone.flakyTests, key: /** @type {const} */ ('omittedFlakyTests') },
      { arr: clone.failedTests, key: /** @type {const} */ ('omittedFailedTests') },
      { arr: clone.skippedAfterFailureTests, key: /** @type {const} */ ('omittedSkippedAfterFailureTests') },
    ].filter((l) => l.arr.length > 0);
    if (lists.length === 0) break;

    lists.sort((a, b) => b.arr.length - a.arr.length);
    const target = lists[0];
    const drop = Math.max(1, Math.ceil(target.arr.length / 2));
    target.arr.splice(target.arr.length - drop, drop);
    clone.truncation[target.key] += drop;
    serialized = `${JSON.stringify(clone, null, 2)}\n`;
  }

  if (utf8Bytes(serialized) > maxBytes) {
    serialized = `${JSON.stringify(clone)}\n`;
  }
  return serialized;
}

/**
 * Render a bounded Markdown summary strictly <= maxBytes UTF-8 bytes, with
 * explicit omission and field-truncation counts.
 *
 * @param {ReturnType<typeof buildRetryReport>} report
 * @param {number} [maxBytes]
 */
export function formatMarkdownSummary(report, maxBytes = MAX_MARKDOWN_BYTES) {
  let truncatedFieldCount = report.truncation.truncatedFields;
  const jobCell = escapeAndCap(report.job, escapeMarkdownChar, MAX_JOB_LABEL_BYTES);
  if (jobCell.truncated) truncatedFieldCount += 1;
  const pathCell = escapeAndCap(report.inputPath, escapeMarkdownChar, MAX_SPEC_PATH_BYTES);
  if (pathCell.truncated) truncatedFieldCount += 1;

  const heading = `### E2E retry summary — ${jobCell.text}`;
  const kindLabel = report.sourceFormat === 'playwright-json' ? 'Playwright JSON report' : 'Playwright JUnit report';

  if (report.status !== 'ok') {
    const reasonCell = escapeAndCap(report.reason || 'invalid report', escapeMarkdownChar, MAX_REASON_BYTES);
    if (reasonCell.truncated) truncatedFieldCount += 1;

    let detail;
    if (report.status === 'missing') {
      detail = `No ${kindLabel} found at \`${pathCell.text}\`; retry visibility unavailable (unknown).`;
    } else if (report.status === 'unreadable') {
      detail = `Could not read ${kindLabel} at \`${pathCell.text}\` (${reasonCell.text}); retry visibility unavailable (unknown).`;
    } else if (report.status === 'malformed') {
      detail = `${kindLabel} at \`${pathCell.text}\` could not be parsed (${reasonCell.text}); retry visibility unavailable (unknown).`;
    } else {
      detail = `0 tests recorded in ${kindLabel} (genuine empty suite).`;
    }

    const lines = [heading, '', detail, ''];
    if (truncatedFieldCount > 0) {
      lines.push(`_${plural(truncatedFieldCount, 'label/path field')} truncated to byte limit._`, '');
    }
    const result = `${lines.join('\n')}\n`;
    return utf8Bytes(result) <= maxBytes ? result : `${truncateUtf8(result.trimEnd(), maxBytes - 1).text}\n`;
  }

  const { counts, flakyTests, failedTests, skippedAfterFailureTests } = report;
  /** @type {string[]} */
  const headerLines = [heading, ''];

  if (report.sourceFormat === 'playwright-json') {
    const flakySeg = counts.flaky > 0 ? `**${counts.flaky} flaky (passed on retry)**` : '0 flaky';
    const failedSeg = counts.failed > 0
      ? `**${counts.failed} failed** (${counts.failedAfterRetry} after retry, ${counts.failedWithoutRetry} without retry)`
      : '0 failed';
    const skipSeg = counts.skippedAfterFailure > 0
      ? `${counts.skipped} skipped (**${counts.skippedAfterFailure} after first-attempt failure**)`
      : `${counts.skipped} skipped`;
    const firstSeg = counts.observedFirstAttemptFailures > 0
      ? `**${plural(counts.observedFirstAttemptFailures, 'first-attempt failure')}**`
      : '0 first-attempt failures';
    headerLines.push(
      `**${plural(counts.total, 'test')}** (Playwright JSON): ${counts.passedOnFirstAttempt} passed on first attempt, ${flakySeg}, ${failedSeg}, ${skipSeg} — ${firstSeg}, ${plural(counts.observedRetryAttempts, 'retry attempt')}.`,
      '',
    );
  } else {
    const flakySeg = counts.flaky > 0 ? `**${counts.flaky} observed flaky (passed on retry)**` : '0 observed flaky';
    const failedDetail = counts.failed > 0
      ? ` (${counts.failedAfterRetry} after retry, ${counts.failedRetryUnknown} retry unknown)`
      : '';
    const failedSeg = counts.failed > 0 ? `**${counts.failed} failed**${failedDetail}` : '0 failed';
    const passedSeg = `${counts.passedUnproven} passed (first-attempt status unknown)`;
    const skipSeg = `${counts.skipped} skipped (first-attempt status unknown)`;
    headerLines.push(
      `**${plural(counts.total, 'test')}** (JUnit): ${flakySeg}, ${failedSeg}, ${passedSeg}, ${skipSeg} — ${plural(counts.observedFirstAttemptFailures, 'observed first-attempt failure')}, ${plural(counts.observedRetryAttempts, 'observed retry attempt')}, **${plural(counts.firstAttemptUnknown, 'test')} unknown**.`,
      '',
    );
    if (counts.firstAttemptUnknown > 0) {
      headerLines.push(
        '_JUnit cannot prove clean first attempts for passing or skipped tests (missing tags can hide retries-disabled runs, failure→skipped retries, or unexpected-pass→expected-failure retries)._',
        '',
      );
    }
  }

  /** @type {Array<{ title: string, col3: string, entries: Array<{ file: string, name: string, col3: string }>, kindLabel: string }>} */
  const sections = [];
  if (flakyTests.length > 0) {
    sections.push({
      title: report.sourceFormat === 'playwright-json' ? '#### Passed on retry (flaky)' : '#### Observed passed on retry (flaky)',
      col3: 'Attempts',
      entries: flakyTests.map((e) => ({ file: e.file, name: e.name, col3: e.attempts === null ? 'unknown' : String(e.attempts) })),
      kindLabel: 'passed-on-retry',
    });
  }
  if (skippedAfterFailureTests.length > 0) {
    sections.push({
      title: '#### Skipped after first-attempt failure',
      col3: 'Attempts',
      entries: skippedAfterFailureTests.map((e) => ({ file: e.file, name: e.name, col3: String(e.attempts) })),
      kindLabel: 'skipped-after-failure',
    });
  }
  if (failedTests.length > 0) {
    sections.push({
      title: '#### Failed tests',
      col3: 'Retries',
      entries: failedTests.map((e) => ({ file: e.file, name: e.name, col3: e.retries === null ? 'unknown' : String(e.retries) })),
      kindLabel: 'failed',
    });
  }

  if (sections.length === 0 && report.sourceFormat === 'playwright-json') {
    headerLines.push('No first-attempt failures or retries.', '');
  }

  // Reserve room for trailing omission/truncation notes so we never exceed maxBytes.
  const reservedFooterBytes = 256;
  const outputLines = [...headerLines];
  let usedBytes = utf8Bytes(`${outputLines.join('\n')}\n`);
  let totalOmittedByBudget = 0;

  for (const section of sections) {
    const tableHeader = [section.title, '', `| Spec | Test | ${section.col3} |`, '| --- | --- | ---: |'];
    const headerCost = utf8Bytes(`${tableHeader.join('\n')}\n`);
    if (usedBytes + headerCost + reservedFooterBytes > maxBytes) {
      totalOmittedByBudget += section.entries.length;
      continue;
    }

    outputLines.push(...tableHeader);
    usedBytes += headerCost;

    let rendered = 0;
    const rowLimit = Math.min(section.entries.length, MAX_SUMMARY_ROWS);
    for (let i = 0; i < rowLimit; i += 1) {
      const entry = section.entries[i];
      const f = escapeAndCap(entry.file, escapeMarkdownChar, MAX_SPEC_PATH_BYTES);
      const n = escapeAndCap(entry.name, escapeMarkdownChar, MAX_TEST_NAME_BYTES);
      if (f.truncated) truncatedFieldCount += 1;
      if (n.truncated) truncatedFieldCount += 1;
      const rowLine = `| \`${f.text}\` | ${n.text} | ${entry.col3} |`;
      const rowCost = utf8Bytes(`${rowLine}\n`);
      if (usedBytes + rowCost + reservedFooterBytes > maxBytes) {
        break;
      }
      outputLines.push(rowLine);
      usedBytes += rowCost;
      rendered += 1;
    }

    const omitted = section.entries.length - rendered;
    if (omitted > 0) {
      const omitLine = `_${omitted} more ${section.kindLabel} tests omitted._`;
      outputLines.push('', omitLine);
      usedBytes += utf8Bytes(`\n${omitLine}\n`);
    }
    outputLines.push('');
    usedBytes += 1;
  }

  if (totalOmittedByBudget > 0) {
    outputLines.push(`_${totalOmittedByBudget} additional test rows omitted due to ${maxBytes}-byte summary limit._`, '');
  }
  if (truncatedFieldCount > 0) {
    outputLines.push(`_${plural(truncatedFieldCount, 'label/path field')} truncated to byte limit._`, '');
  }

  let markdown = `${outputLines.join('\n')}\n`;
  if (utf8Bytes(markdown) > maxBytes) {
    markdown = `${truncateUtf8(markdown.trimEnd(), maxBytes - 1).text}\n`;
  }
  return markdown;
}

/**
 * Emit a single concise, byte-bounded GitHub Actions warning annotation when
 * one or more tests passed only on retry. Never includes raw error text.
 *
 * @param {ReturnType<typeof buildRetryReport>} report
 * @param {number} [maxBytes]
 * @returns {string | null}
 */
export function formatFlakyWarningAnnotation(report, maxBytes = MAX_ANNOTATION_BYTES) {
  if (report.status !== 'ok' || report.flakyTests.length === 0) {
    return null;
  }

  let truncatedLabels = report.truncation.truncatedFields;
  const titleCapped = escapeAndCap(`E2E passed on retry (${report.job})`, escapeCommandPropertyChar, MAX_JOB_LABEL_BYTES);
  if (titleCapped.truncated) truncatedLabels += 1;

  const prefix = `::warning title=${titleCapped.text}::${plural(report.flakyTests.length, 'test')} passed only on retry: `;
  const prefixBytes = utf8Bytes(prefix);
  if (prefixBytes >= maxBytes) {
    return truncateUtf8(prefix, maxBytes).text;
  }

  const maxItems = Math.min(report.flakyTests.length, MAX_ANNOTATION_ITEMS);
  /** @type {string[]} */
  const included = [];
  let itemsBytes = 0;

  const makeSuffix = (omittedCount, truncCount) => {
    const parts = [];
    if (omittedCount > 0) parts.push(`+${omittedCount} more`);
    if (truncCount > 0) parts.push(`${truncCount} truncated`);
    return parts.length > 0 ? ` (${parts.join(', ')})` : '';
  };

  for (let i = 0; i < maxItems; i += 1) {
    const entry = report.flakyTests[i];
    const f = escapeAndCap(entry.file, escapeCommandMessageChar, MAX_SPEC_PATH_BYTES);
    const n = escapeAndCap(entry.name, escapeCommandMessageChar, MAX_TEST_NAME_BYTES);
    const nextTrunc = truncatedLabels + (f.truncated ? 1 : 0) + (n.truncated ? 1 : 0);
    const item = `${f.text} :: ${n.text}`;
    const sep = included.length > 0 ? '; ' : '';
    const candidateOmitted = report.flakyTests.length - (included.length + 1);
    const suffix = makeSuffix(candidateOmitted, nextTrunc);
    const nextTotal = prefixBytes + itemsBytes + utf8Bytes(sep) + utf8Bytes(item) + utf8Bytes(suffix);
    if (nextTotal > maxBytes) {
      break;
    }
    included.push(item);
    itemsBytes += utf8Bytes(sep) + utf8Bytes(item);
    truncatedLabels = nextTrunc;
  }

  const omitted = report.flakyTests.length - included.length;
  const suffix = makeSuffix(omitted, truncatedLabels);
  const body = included.length > 0 ? `${included.join('; ')}${suffix}` : `${plural(omitted, 'test')} omitted due to byte limit${truncatedLabels > 0 ? ` (${truncatedLabels} truncated)` : ''}`;
  const line = `${prefix}${body}`;
  return utf8Bytes(line) <= maxBytes ? line : truncateUtf8(line, maxBytes).text;
}

/** @param {string[]} argv */
export function parseCliArgs(argv) {
  /** @type {{ junit?: string, playwrightJson?: string, job?: string, summaryPath?: string, useStepSummary: boolean, githubAnnotations: boolean, json: boolean }} */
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
      case '--playwright-json':
        parsed.playwrightJson = requireValue(arg, i);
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

  if (Boolean(parsed.junit) === Boolean(parsed.playwrightJson)) {
    throw new Error('Usage: provide exactly one of --junit <file> or --playwright-json <file>.');
  }
  if (!parsed.job) {
    throw new Error('Usage: --job <name> is required.');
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

  const report = options.playwrightJson
    ? buildRetryReport(options.playwrightJson, { job: options.job, format: 'playwright-json' })
    : buildRetryReport(options.junit, { job: options.job, format: 'junit' });

  const markdown = formatMarkdownSummary(report);
  const summaryTarget = options.summaryPath ?? (options.useStepSummary ? env.GITHUB_STEP_SUMMARY : undefined);
  if (summaryTarget) {
    appendSummary(summaryTarget, markdown);
  }

  if (options.json) {
    writeStdout(formatJsonReport(report));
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
