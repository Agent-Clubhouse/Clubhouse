#!/usr/bin/env node
// Concise per-job Playwright E2E first-attempt failure and retry summary (#4528).
// Reads Playwright JUnit XML generated with PLAYWRIGHT_JUNIT_INCLUDE_RETRIES=1.
// In Playwright JUnit output:
//   - <flakyFailure>/<flakyError> proves an observed earlier failure and retry
//     ONLY — final outcome (passed vs skipped on retry) is unknown.
//   - <failure>/<error> proves a failed test; <rerunFailure>/<rerunError> proves
//     observed retries, whereas absence of rerun tags leaves retries unknown.
//   - Missing failure/retry tags on passing or skipped testcases never prove a
//     clean first attempt (legacy retries-disabled runs and unexpected-pass ->
//     expected-failure retries also omit retry tags).
// Final outcomes: an optional compact sidecar (retry-outcomes.json beside the
// JUnit file, written by e2e-retry-outcomes-reporter.mjs from Playwright's own
// TestCase.outcome(), expectedStatus and attempt statuses) can resolve a JUnit
// flaky case to passed / skipped / expected-failure. It is used only for an
// exact, unique (spec, test) match on the full uncapped identities (display caps
// and whitespace collapsing never enter matching; names Playwright's JUnit reporter
// alters by stripping characters stay unknown) whose attempts agree with the JUnit tags and
// whose recorded Playwright outcome is 'flaky', from the SAME invocation: the sidecar's runId
// must equal the nonempty <testsuites id> (PLAYWRIGHT_JUNIT_SUITE_ID) of the
// JUnit file. Anything else stays explicitly unknown.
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
export const MAX_OUTCOMES_BYTES = 4 * 1024 * 1024;
export const MAX_OUTCOME_ATTEMPTS = 32;
export const MAX_RUN_ID_LENGTH = 200;

const ELLIPSIS = '…';
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS, 'utf8');

const DIRECT_FLAKY_TAGS = new Set(['flakyFailure', 'flakyError']);
const DIRECT_RERUN_TAGS = new Set(['rerunFailure', 'rerunError']);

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
 * - A <flakyFailure>/<flakyError> child proves an observed failure and retry
 *   ONLY (final outcome unknown: passed or skipped on retry).
 * - Missing failure/retry tags never prove a clean first attempt.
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
  let rootId = '';

  /** @type {Array<{ name: string, depth: number, declared: { tests: ReturnType<typeof parseOptionalNonNegInt>, failures: ReturnType<typeof parseOptionalNonNegInt>, errors: ReturnType<typeof parseOptionalNonNegInt>, skipped: ReturnType<typeof parseOptionalNonNegInt> }, actual: { tests: number, failures: number, errors: number, skipped: number } }>} */
  const suiteStack = [];

  /** @type {{ file: string, name: string, flakyAttempts: number, rerunAttempts: number, hasFailure: boolean, hasError: boolean, skipped: boolean, depth: number } | null} */
  let currentCase = null;

  const rootActual = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  /** @type {Array<{ file: string, name: string, identity: string, outcome: 'no_failure_tag' | 'retried_after_failure_outcome_unknown' | 'failed' | 'skipped_unproven', observedRetries: number | null, observedFailedAttempts: number | null }>} */
  const cases = [];
  let truncatedFields = 0;

  const finalizeCase = (tc) => {
    const activeSuite = suiteStack[suiteStack.length - 1];
    const suiteFile = activeSuite ? activeSuite.name : '';
    const fileCapped = capField(tc.file || suiteFile || '(unknown spec)', MAX_SPEC_PATH_BYTES, { normalizeSlashes: true });
    const nameCapped = capField(tc.name, MAX_TEST_NAME_BYTES);
    if (fileCapped.truncated) truncatedFields += 1;
    if (nameCapped.truncated) truncatedFields += 1;
    // Full, uncapped identity (display caps never enter matching): JUnit's own file/name strings.
    const identity = evidenceKey(tc.file || suiteFile, tc.rawName);

    if (activeSuite) activeSuite.actual.tests += 1;
    rootActual.tests += 1;

    if (tc.skipped) {
      if (activeSuite) activeSuite.actual.skipped += 1;
      rootActual.skipped += 1;
      cases.push({
        identity,
        file: fileCapped.text,
        name: nameCapped.text,
        outcome: 'skipped_unproven',
        observedRetries: null,
        observedFailedAttempts: null,
      });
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
      // Without <rerunFailure>/<rerunError>, JUnit cannot prove 0 retries.
      const observedRetries = tc.rerunAttempts > 0 ? tc.rerunAttempts : null;
      const observedFailedAttempts = observedRetries !== null ? 1 + observedRetries : 1;
      cases.push({
        identity,
        file: fileCapped.text,
        name: nameCapped.text,
        outcome: 'failed',
        observedRetries,
        observedFailedAttempts,
      });
      return;
    }

    if (tc.flakyAttempts > 0) {
      // Playwright JUnit emits <flakyFailure>/<flakyError> for both failure->pass
      // AND failure->skipped (expectedStatus='skipped'). It proves an observed
      // failure and retry ONLY — the final outcome is unknown.
      cases.push({
        identity,
        file: fileCapped.text,
        name: nameCapped.text,
        outcome: 'retried_after_failure_outcome_unknown',
        observedRetries: tc.flakyAttempts,
        observedFailedAttempts: tc.flakyAttempts,
      });
      return;
    }

    // No failure/retry/skipped tag: JUnit cannot prove a clean first attempt
    // (legacy includeRetries=false drops failure->pass; includeRetries=true
    // still drops unexpected-pass->expected-failure).
    cases.push({
      identity,
      file: fileCapped.text,
      name: nameCapped.text,
      outcome: 'no_failure_tag',
      observedRetries: null,
      observedFailedAttempts: null,
    });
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
        rootId = attrs.id ?? '';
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
        rawName: attrs.name,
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

  return { status: cases.length === 0 ? 'empty' : 'ok', reason: null, cases, truncatedFields, suiteId: rootId };
}

const ATTEMPT_STATUSES = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);
const TEST_OUTCOMES = new Set(['skipped', 'expected', 'unexpected', 'flaky']);

/**
 * Code point ranges Playwright's JUnit reporter deletes from every attribute value
 * (its discouragedXMLCharacters, same in 1.64.1 and 1.65.1:
 * U+0000-0008, U+000B-000C, U+000E-001F, U+007F-0084, U+0086-009F). It also
 * escapes & " ' < >, which the parser here reverses exactly. Anything else,
 * including whitespace, reaches the file unchanged. Written as ranges, not a
 * regex literal, because eslint's no-control-regex rejects control escapes.
 */
const JUNIT_STRIPPED_RANGES = [[0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x84], [0x86, 0x9f]];

/** @param {string} text */
function stripJunitDiscouraged(text) {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (!JUNIT_STRIPPED_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)) out += ch;
  }
  return out;
}

/** Full-identity key; never built from display-capped strings. @param {string} file @param {string} name */
function evidenceKey(file, name) {
  return JSON.stringify([file, name]);
}

/**
 * Strictly load the compact retry-outcomes sidecar. Any structural doubt makes
 * the whole sidecar unusable so every retried test stays unknown.
 *
 * @param {string} filePath
 * @param {number} expectedTests total tests parsed from the JUnit file
 * @param {string} expectedRunId <testsuites id> of that JUnit file (empty when absent)
 * Entries are keyed by the identity JUnit would write for them (stripped characters removed);
 * an entry whose raw strings lose characters that way is unrepresentable, so it still counts
 * toward collisions but can never be matched.
 * @returns {{ status: 'ok' | 'missing' | 'unreadable' | 'malformed' | 'mismatched', reason: string | null, entries: Map<string, { count: number, representable: boolean, entry: { expected: string, outcome: string, attempts: string[] } }> }}
 */
export function loadRetryOutcomes(filePath, expectedTests, expectedRunId) {
  const entries = new Map();
  const fail = (status, reason) => ({ status, reason, entries: new Map() });
  if (!existsSync(filePath)) return fail('missing', null);

  let doc;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_OUTCOMES_BYTES) return fail('unreadable', 'not a regular file within the size limit');
    doc = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fail('unreadable', 'could not read or parse JSON');
  }

  if (!doc || typeof doc !== 'object' || doc.schema !== 1 || typeof doc.runId !== 'string' || !Number.isSafeInteger(doc.tests) || doc.tests < 0 || !Array.isArray(doc.retried)) {
    return fail('malformed', 'unsupported shape');
  }
  if (!expectedRunId || !doc.runId || expectedRunId.length > MAX_RUN_ID_LENGTH || doc.runId !== expectedRunId) {
    return fail('mismatched', 'run identity missing or differs from JUnit');
  }
  if (doc.tests !== expectedTests) return fail('mismatched', 'test count differs from JUnit');
  if (doc.retried.length > doc.tests) return fail('malformed', 'more retried entries than tests');

  for (const item of doc.retried) {
    const attempts = item?.attempts;
    if (
      !item || typeof item.file !== 'string' || typeof item.name !== 'string'
      || !ATTEMPT_STATUSES.has(item.expected) || !TEST_OUTCOMES.has(item.outcome)
      || !Array.isArray(attempts) || attempts.length < 2 || attempts.length > MAX_OUTCOME_ATTEMPTS
      || !attempts.every((a) => ATTEMPT_STATUSES.has(a))
    ) {
      return fail('malformed', 'invalid retried entry');
    }
    const file = stripJunitDiscouraged(item.file);
    const name = stripJunitDiscouraged(item.name);
    const representable = file === item.file && name === item.name;
    const key = evidenceKey(file, name);
    const seen = entries.get(key);
    if (seen) {
      seen.count += 1;
    } else {
      entries.set(key, { count: 1, representable, entry: { expected: item.expected, outcome: item.outcome, attempts } });
    }
  }
  return { status: 'ok', reason: null, entries };
}

/**
 * Final outcome of a JUnit flaky case from final Playwright metadata across all
 * attempts, or null (unknown) when the attempts do not prove a clean category.
 *
 * @param {{ expected: string, outcome: string, attempts: string[] }} entry
 * @param {number} observedFailedAttempts JUnit flaky tags (earlier attempts that neither passed nor skipped)
 * @returns {'passed' | 'skipped' | 'expected_failure' | null}
 */
function finalOutcomeFromEvidence(entry, observedFailedAttempts) {
  const { expected, outcome, attempts } = entry;
  // outcome is Playwright's own TestCase.outcome() as recorded by the reporter; only 'flaky' is a retry that ended ok.
  if (outcome !== 'flaky') return null;
  if (attempts.includes('interrupted')) return null;
  const last = attempts[attempts.length - 1];
  const earlier = attempts.slice(0, -1);
  if (earlier.filter((s) => s !== 'passed' && s !== 'skipped').length !== observedFailedAttempts) return null;
  const earlierFailed = earlier.every((s) => s === 'failed' || s === 'timedOut');
  if (expected === 'passed' && last === 'passed' && earlierFailed) return 'passed';
  if (expected === 'skipped' && last === 'skipped' && earlierFailed) return 'skipped';
  if (expected === 'failed' && last === 'failed' && earlier.every((s) => s === 'timedOut')) return 'expected_failure';
  return null;
}

function compareTestEntries(a, b) {
  return a.file.localeCompare(b.file) || a.name.localeCompare(b.name);
}

/**
 * Build a structured per-job retry report from a Playwright JUnit XML file.
 *
 * @param {string} junitPath
 * @param {{ job: string, outcomesPath?: string }} options outcomesPath: optional retry-outcomes sidecar
 */
export function buildRetryReport(junitPath, { job, outcomesPath }) {
  let truncatedFields = 0;
  const jobCapped = capField(job || 'E2E', MAX_JOB_LABEL_BYTES);
  if (jobCapped.truncated) truncatedFields += 1;
  const pathCapped = capField(junitPath || '', MAX_SPEC_PATH_BYTES, { normalizeSlashes: true });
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
      junitPath: pathCapped.text,
      sourceFormat: /** @type {const} */ ('junit'),
      firstAttemptCleanProven: false,
      status: /** @type {'ok' | 'empty' | 'missing' | 'unreadable' | 'malformed'} */ (status),
      reason: reasonText,
      counts: {
        total: 0,
        passedOnFirstAttempt: /** @type {null} */ (null),
        noFailureTag: 0,
        retriedAfterFailureOutcomeUnknown: 0,
        passedOnRetry: 0,
        endedSkippedAfterRetry: 0,
        endedExpectedFailureAfterRetry: 0,
        failed: 0,
        failedAfterRetry: 0,
        failedRetryUnknown: 0,
        skipped: 0,
        firstAttemptUnknown: 0,
        finalOutcomeUnknown: 0,
        observedFirstAttemptFailures: 0,
        observedRetryAttempts: 0,
      },
      retriedAfterFailureTests: /** @type {Array<{ file: string, name: string, observedFailedAttempts: number, observedRetries: number, finalOutcome: 'unknown' }>} */ ([]),
      resolvedRetryTests: /** @type {Array<{ file: string, name: string, observedRetries: number, finalOutcome: 'passed' | 'skipped' | 'expected_failure' }>} */ ([]),
      outcomeEvidence: /** @type {{ status: 'none' | 'ok' | 'unreadable' | 'malformed' | 'mismatched', reason: string | null }} */ ({ status: 'none', reason: null }),
      failedTests: /** @type {Array<{ file: string, name: string, observedRetries: number | null }>} */ ([]),
      truncation: {
        truncatedFields,
        omittedRetriedAfterFailureTests: 0,
        omittedResolvedRetryTests: 0,
        omittedFailedTests: 0,
        truncatedByByteLimit: false,
      },
    };
  };

  if (!existsSync(junitPath)) {
    return makeEmptyReport('missing', 'JUnit file not found');
  }

  let content;
  try {
    const st = statSync(junitPath);
    if (!st.isFile()) {
      return makeEmptyReport('unreadable', 'Report path is not a regular file');
    }
    if (st.size > MAX_INPUT_BYTES) {
      return makeEmptyReport('unreadable', `Report exceeds ${MAX_INPUT_BYTES} byte safety limit`);
    }
    content = readFileSync(junitPath, 'utf8');
  } catch {
    return makeEmptyReport('unreadable', 'Failed to read JUnit file');
  }

  const parsed = parsePlaywrightJunitXml(content);
  truncatedFields += parsed.truncatedFields;
  if (parsed.status === 'malformed') return makeEmptyReport('malformed', parsed.reason);
  if (parsed.status === 'empty') return makeEmptyReport('empty', null);

  const report = makeEmptyReport('ok', null);
  report.counts.total = parsed.cases.length;

  const hasRetryCandidates = parsed.cases.some((tc) => tc.outcome === 'retried_after_failure_outcome_unknown');
  /** @type {Map<string, number>} */
  const junitKeyCounts = new Map();
  for (const tc of parsed.cases) {
    junitKeyCounts.set(tc.identity, (junitKeyCounts.get(tc.identity) ?? 0) + 1);
  }
  let evidence = outcomesPath && hasRetryCandidates ? loadRetryOutcomes(outcomesPath, parsed.cases.length, parsed.suiteId ?? '') : null;
  if (evidence?.status === 'ok' && [...evidence.entries.keys()].some((key) => !junitKeyCounts.has(key))) {
    // A sidecar entry for a test the JUnit file does not have: not this run's evidence.
    evidence = { status: 'mismatched', reason: 'sidecar entry without a JUnit test', entries: new Map() };
  }
  if (evidence && evidence.status !== 'missing') {
    report.outcomeEvidence = { status: evidence.status, reason: evidence.reason ? capField(evidence.reason, MAX_REASON_BYTES).text : null };
  }

  for (const tc of parsed.cases) {
    if (tc.outcome === 'no_failure_tag') {
      report.counts.noFailureTag += 1;
      report.counts.firstAttemptUnknown += 1;
    } else if (tc.outcome === 'skipped_unproven') {
      report.counts.skipped += 1;
      report.counts.firstAttemptUnknown += 1;
    } else if (tc.outcome === 'retried_after_failure_outcome_unknown') {
      const retries = tc.observedRetries ?? 1;
      report.counts.observedFirstAttemptFailures += 1;
      report.counts.observedRetryAttempts += retries;
      const hit = evidence?.status === 'ok' && junitKeyCounts.get(tc.identity) === 1 ? evidence.entries.get(tc.identity) : undefined;
      const final = hit && hit.count === 1 && hit.representable ? finalOutcomeFromEvidence(hit.entry, tc.observedFailedAttempts ?? retries) : null;
      if (final) {
        if (final === 'passed') report.counts.passedOnRetry += 1;
        else if (final === 'skipped') report.counts.endedSkippedAfterRetry += 1;
        else report.counts.endedExpectedFailureAfterRetry += 1;
        report.resolvedRetryTests.push({ file: tc.file, name: tc.name, observedRetries: retries, finalOutcome: final });
        continue;
      }
      report.counts.retriedAfterFailureOutcomeUnknown += 1;
      report.counts.finalOutcomeUnknown += 1;
      report.retriedAfterFailureTests.push({
        file: tc.file,
        name: tc.name,
        observedFailedAttempts: tc.observedFailedAttempts ?? retries,
        observedRetries: retries,
        finalOutcome: 'unknown',
      });
    } else if (tc.outcome === 'failed') {
      report.counts.failed += 1;
      report.counts.observedFirstAttemptFailures += 1;
      if (tc.observedRetries !== null && tc.observedRetries > 0) {
        report.counts.failedAfterRetry += 1;
        report.counts.observedRetryAttempts += tc.observedRetries;
      } else {
        report.counts.failedRetryUnknown += 1;
      }
      report.failedTests.push({
        file: tc.file,
        name: tc.name,
        observedRetries: tc.observedRetries,
      });
    }
  }

  report.retriedAfterFailureTests.sort(compareTestEntries);
  report.resolvedRetryTests.sort(compareTestEntries);
  report.failedTests.sort(compareTestEntries);
  return report;
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * Format bounded JSON output strictly <= maxBytes UTF-8 bytes, updating
 * explicit omission counts when test arrays must be trimmed.
 *
 * @param {ReturnType<typeof buildRetryReport>} report
 * @param {number} [maxBytes]
 */
export function formatJsonReport(report, maxBytes = MAX_JSON_BYTES) {
  const clone = {
    ...report,
    counts: { ...report.counts },
    retriedAfterFailureTests: [...report.retriedAfterFailureTests],
    resolvedRetryTests: [...report.resolvedRetryTests],
    failedTests: [...report.failedTests],
    truncation: { ...report.truncation },
  };

  let serialized = `${JSON.stringify(clone, null, 2)}\n`;
  if (utf8Bytes(serialized) <= maxBytes) return serialized;

  clone.truncation.truncatedByByteLimit = true;
  while (utf8Bytes(serialized) > maxBytes) {
    const lists = [
      { arr: clone.retriedAfterFailureTests, key: /** @type {const} */ ('omittedRetriedAfterFailureTests') },
      { arr: clone.resolvedRetryTests, key: /** @type {const} */ ('omittedResolvedRetryTests') },
      { arr: clone.failedTests, key: /** @type {const} */ ('omittedFailedTests') },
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
  const pathCell = escapeAndCap(report.junitPath, escapeMarkdownChar, MAX_SPEC_PATH_BYTES);
  if (pathCell.truncated) truncatedFieldCount += 1;

  const heading = `### E2E retry summary — ${jobCell.text}`;

  if (report.status !== 'ok') {
    const reasonCell = escapeAndCap(report.reason || 'invalid report', escapeMarkdownChar, MAX_REASON_BYTES);
    if (reasonCell.truncated) truncatedFieldCount += 1;

    let detail;
    if (report.status === 'missing') {
      detail = `No Playwright JUnit report found at \`${pathCell.text}\`; retry visibility unavailable (unknown).`;
    } else if (report.status === 'unreadable') {
      detail = `Could not read Playwright JUnit report at \`${pathCell.text}\` (${reasonCell.text}); retry visibility unavailable (unknown).`;
    } else if (report.status === 'malformed') {
      detail = `Playwright JUnit report at \`${pathCell.text}\` could not be parsed (${reasonCell.text}); retry visibility unavailable (unknown).`;
    } else {
      detail = '0 tests recorded in Playwright JUnit report (genuine empty suite).';
    }

    const lines = [heading, '', detail, ''];
    if (truncatedFieldCount > 0) {
      lines.push(`_${plural(truncatedFieldCount, 'label/path field')} truncated to byte limit._`, '');
    }
    const result = `${lines.join('\n')}\n`;
    return utf8Bytes(result) <= maxBytes ? result : `${truncateUtf8(result.trimEnd(), maxBytes - 1).text}\n`;
  }

  const { counts, retriedAfterFailureTests, resolvedRetryTests, failedTests } = report;
  const otherResolved = counts.endedSkippedAfterRetry + counts.endedExpectedFailureAfterRetry;
  const resolvedSegs = [
    counts.passedOnRetry > 0 ? `**${counts.passedOnRetry} passed on retry**` : '',
    otherResolved > 0 ? `${otherResolved} retried then ended skipped or as expected failure` : '',
  ].filter(Boolean);
  const retriedSeg = [...resolvedSegs, counts.retriedAfterFailureOutcomeUnknown > 0
    ? `**${counts.retriedAfterFailureOutcomeUnknown} retried after failure (final outcome unknown)**`
    : resolvedSegs.length > 0 ? '0 retried with unknown final outcome' : '0 observed retried after failure'].join(', ');
  const failedDetail = counts.failed > 0
    ? ` (${counts.failedAfterRetry} after retry, ${counts.failedRetryUnknown} retry unknown)`
    : '';
  const failedSeg = counts.failed > 0 ? `**${counts.failed} failed**${failedDetail}` : '0 failed';
  const noTagSeg = `${counts.noFailureTag} without failure/retry tag (first-attempt status unknown)`;
  const skipSeg = `${counts.skipped} skipped (first-attempt status unknown)`;

  const headerLines = [
    heading,
    '',
    `**${plural(counts.total, 'test')}** (JUnit): ${retriedSeg}, ${failedSeg}, ${noTagSeg}, ${skipSeg} — ${plural(counts.observedFirstAttemptFailures, 'observed first-attempt failure')}, ${plural(counts.observedRetryAttempts, 'observed retry attempt')}, **${plural(counts.firstAttemptUnknown, 'test')} first-attempt unknown**, **${plural(counts.finalOutcomeUnknown, 'test')} final-outcome unknown**.`,
    '',
    '_Playwright JUnit retry tags prove an observed earlier failure and retry only (final outcome could be passed or skipped); missing tags cannot prove clean first attempts (e.g. legacy retries-disabled runs or unexpected-pass→expected-failure retries)._',
    '',
  ];
  if (report.outcomeEvidence.status === 'ok') {
    headerLines.push('_Final outcomes come from Playwright result metadata (retry-outcomes.json), matched by exact unique spec and test name and checked against the JUnit tags; any other retried test stays unknown._', '');
  } else if (report.outcomeEvidence.status !== 'none') {
    const why = escapeAndCap(report.outcomeEvidence.reason || report.outcomeEvidence.status, escapeMarkdownChar, MAX_REASON_BYTES);
    if (why.truncated) truncatedFieldCount += 1;
    headerLines.push(`_Retry final-outcome evidence unusable (${why.text}); every retried test stays unknown._`, '');
  }

  /** @type {Array<{ title: string, headerRow: string, alignRow: string, entries: Array<{ file: string, name: string, extraCols: string[] }>, kindLabel: string }>} */
  const sections = [];
  const passedRetries = resolvedRetryTests.filter((e) => e.finalOutcome === 'passed');
  const otherRetries = resolvedRetryTests.filter((e) => e.finalOutcome !== 'passed');
  if (passedRetries.length > 0) {
    sections.push({
      title: '#### Passed on retry',
      headerRow: '| Spec | Test | Observed retries |',
      alignRow: '| --- | --- | ---: |',
      entries: passedRetries.map((e) => ({ file: e.file, name: e.name, extraCols: [String(e.observedRetries)] })),
      kindLabel: 'passed-on-retry',
    });
  }
  if (otherRetries.length > 0) {
    sections.push({
      title: '#### Retried after failure, ended skipped or as expected failure',
      headerRow: '| Spec | Test | Observed retries | Final outcome |',
      alignRow: '| --- | --- | ---: | --- |',
      entries: otherRetries.map((e) => ({
        file: e.file,
        name: e.name,
        extraCols: [String(e.observedRetries), e.finalOutcome === 'skipped' ? 'skipped (expected)' : 'failed (expected)'],
      })),
      kindLabel: 'retried-other-final',
    });
  }
  if (retriedAfterFailureTests.length > 0) {
    sections.push({
      title: '#### Retried after failure (final outcome unknown)',
      headerRow: '| Spec | Test | Observed retries | Final outcome |',
      alignRow: '| --- | --- | ---: | --- |',
      entries: retriedAfterFailureTests.map((e) => ({
        file: e.file,
        name: e.name,
        extraCols: [String(e.observedRetries), e.finalOutcome],
      })),
      kindLabel: 'retried-after-failure',
    });
  }
  if (failedTests.length > 0) {
    sections.push({
      title: '#### Failed tests',
      headerRow: '| Spec | Test | Observed retries |',
      alignRow: '| --- | --- | ---: |',
      entries: failedTests.map((e) => ({
        file: e.file,
        name: e.name,
        extraCols: [e.observedRetries === null ? 'unknown' : String(e.observedRetries)],
      })),
      kindLabel: 'failed',
    });
  }

  const reservedFooterBytes = 256;
  const outputLines = [...headerLines];
  let usedBytes = utf8Bytes(`${outputLines.join('\n')}\n`);
  let totalOmittedByBudget = 0;

  for (const section of sections) {
    const tableHeader = [section.title, '', section.headerRow, section.alignRow];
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
      const rowLine = `| \`${f.text}\` | ${n.text} | ${entry.extraCols.join(' | ')} |`;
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
 * one or more tests had an observed failure and retry (final outcome unknown).
 * Never claims the retry passed and never includes raw error text.
 *
 * @param {ReturnType<typeof buildRetryReport>} report
 * @param {number} [maxBytes]
 * @returns {string | null}
 */
export function formatRetryWarningAnnotation(report, maxBytes = MAX_ANNOTATION_BYTES) {
  return formatTestListWarning(report, report.retriedAfterFailureTests, 'E2E retried after failure', 'retried after failure (final outcome unknown)', maxBytes);
}

/**
 * One byte-bounded warning naming tests whose final Playwright metadata proves
 * they failed, then passed on retry. Null when none are proven.
 *
 * @param {ReturnType<typeof buildRetryReport>} report
 * @param {number} [maxBytes]
 * @returns {string | null}
 */
export function formatPassedOnRetryAnnotation(report, maxBytes = MAX_ANNOTATION_BYTES) {
  return formatTestListWarning(report, report.resolvedRetryTests.filter((e) => e.finalOutcome === 'passed'), 'E2E passed on retry', 'passed on retry', maxBytes);
}

function formatTestListWarning(report, tests, titleText, phrase, maxBytes) {
  if (report.status !== 'ok' || tests.length === 0) {
    return null;
  }

  let truncatedLabels = report.truncation.truncatedFields;
  const titleCapped = escapeAndCap(`${titleText} (${report.job})`, escapeCommandPropertyChar, MAX_JOB_LABEL_BYTES);
  if (titleCapped.truncated) truncatedLabels += 1;

  const prefix = `::warning title=${titleCapped.text}::${plural(tests.length, 'test')} ${phrase}: `;
  const prefixBytes = utf8Bytes(prefix);
  if (prefixBytes >= maxBytes) {
    return truncateUtf8(prefix, maxBytes).text;
  }

  const maxItems = Math.min(tests.length, MAX_ANNOTATION_ITEMS);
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
    const entry = tests[i];
    const f = escapeAndCap(entry.file, escapeCommandMessageChar, MAX_SPEC_PATH_BYTES);
    const n = escapeAndCap(entry.name, escapeCommandMessageChar, MAX_TEST_NAME_BYTES);
    const nextTrunc = truncatedLabels + (f.truncated ? 1 : 0) + (n.truncated ? 1 : 0);
    const item = `${f.text} :: ${n.text}`;
    const sep = included.length > 0 ? '; ' : '';
    const candidateOmitted = tests.length - (included.length + 1);
    const suffix = makeSuffix(candidateOmitted, nextTrunc);
    const nextTotal = prefixBytes + itemsBytes + utf8Bytes(sep) + utf8Bytes(item) + utf8Bytes(suffix);
    if (nextTotal > maxBytes) {
      break;
    }
    included.push(item);
    itemsBytes += utf8Bytes(sep) + utf8Bytes(item);
    truncatedLabels = nextTrunc;
  }

  const omitted = tests.length - included.length;
  const suffix = makeSuffix(omitted, truncatedLabels);
  const body = included.length > 0
    ? `${included.join('; ')}${suffix}`
    : `${plural(omitted, 'test')} omitted due to byte limit${truncatedLabels > 0 ? ` (${truncatedLabels} truncated)` : ''}`;
  const line = `${prefix}${body}`;
  return utf8Bytes(line) <= maxBytes ? line : truncateUtf8(line, maxBytes).text;
}

/** @param {string[]} argv */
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

  const report = buildRetryReport(options.junit, {
    job: options.job,
    outcomesPath: path.join(path.dirname(options.junit), 'retry-outcomes.json'),
  });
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
      for (const warning of [formatPassedOnRetryAnnotation(report), formatRetryWarningAnnotation(report)]) {
        if (warning) writeStdout(`${warning}\n`);
      }
    }
  }

  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
