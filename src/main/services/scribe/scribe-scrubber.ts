/**
 * Automatic host-side secret scrubbing for Scribe storage (#4754).
 *
 * Reuses existing Clubhouse scrubbers and secret detectors without introducing
 * any new unanchored regexes over unbounded input:
 * - `scrubInteractionText` / `scrubStructuredDetail` (`pending-interaction-summary.ts`)
 * - `scanHandoffSecrets` (`shared/handoff-secrets.ts`)
 * - `redactSecretValues` / `containsSecretToken` / `isSecretKey` (`diag-redaction.ts`)
 * - `redactActiveRunText` (`shared/log-redaction.ts`)
 *
 * Every string is strictly length-capped BEFORE any regex executes.
 * Matched secrets are replaced with `[REDACTED:<rule>]`, and only a non-sensitive
 * diagnostic counter (never secret values) is logged via `appLog`.
 */

import { scanHandoffSecrets } from '../../../shared/handoff-secrets';
import { redactActiveRunText } from '../../../shared/log-redaction';
import { containsSecretToken, isSecretKey, REDACTED, redactSecretValues } from '../../telemetry/diag-redaction';
import {
  scrubInteractionText,
  scrubStructuredDetail,
} from '../agent-runtime/pending-interaction-summary';
import { appLog } from '../log-service';

export const DEFAULT_MAX_SCRUB_CHARS = 8192;
export const HARD_MAX_SCRUB_INPUT_CHARS = 32_768;
export const PRE_SCRUB_SLACK = 256;
export const MAX_SCRUB_DEPTH = 8;
export const MAX_SCRUB_ARRAY_ITEMS = 200;
export const MAX_SCRUB_OBJECT_KEYS = 100;

const TRUNCATED_SUFFIX = '…[truncated]';
const SCRIBE_SCAN_PATH = 'scribe-payload.txt';

export type ScribeScrubMode = 'prose' | 'structured';
export type ScribeScrubTier = 'raw' | 'episodes' | 'findings' | 'registry';

export interface ScrubTextOptions {
  maxChars?: number;
  mode?: ScribeScrubMode;
}

export interface ScrubTextResult {
  text: string;
  truncated: boolean;
  redactionCount: number;
  rules: string[];
}

export interface ScrubValueOptions {
  tier?: ScribeScrubTier;
  maxStringChars?: number;
  mode?: ScribeScrubMode;
  logCounter?: boolean;
}

export interface ScrubValueResult<T> {
  value: T;
  redactionCount: number;
  rules: string[];
}

function safeSlice(input: string, limit: number): string {
  if (input.length <= limit) return input;
  let slice = input.slice(0, limit);
  if (slice.length > 0) {
    const last = slice.charCodeAt(slice.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      slice = slice.slice(0, -1);
    }
  }
  return slice;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle || !haystack) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const next = haystack.indexOf(needle, idx);
    if (next === -1) break;
    count++;
    idx = next + needle.length;
  }
  return count;
}

function scanBoundedHandoffSecrets(boundedText: string): Array<{ rule: string; line?: number }> {
  if (!boundedText) return [];
  try {
    const findings = scanHandoffSecrets(SCRIBE_SCAN_PATH, Buffer.from(boundedText, 'utf8'));
    return findings.map((f) => ({ rule: f.rule, line: f.line }));
  } catch {
    // telemetry-exempt: defensive guard if payload contains NUL bytes or encoding anomaly
    return [];
  }
}

/**
 * Scrubs a single string safely with strict pre-capping before any regex runs.
 * Replaces matched secret patterns with `[REDACTED:<rule>]`.
 */
export function scrubScribeText(input: string, opts: ScrubTextOptions = {}): ScrubTextResult {
  if (!input) {
    return { text: '', truncated: false, redactionCount: 0, rules: [] };
  }

  const maxChars = Math.min(
    HARD_MAX_SCRUB_INPUT_CHARS - PRE_SCRUB_SLACK,
    Math.max(16, Math.floor(opts.maxChars ?? DEFAULT_MAX_SCRUB_CHARS)),
  );
  const mode: ScribeScrubMode = opts.mode ?? 'structured';

  // Strictly cap BEFORE any regex/scanner runs, keeping PRE_SCRUB_SLACK beyond maxChars
  // so a secret straddling maxChars is still intact when scrubbed.
  const preCutLimit = Math.min(HARD_MAX_SCRUB_INPUT_CHARS, Math.max(maxChars * 2, maxChars + PRE_SCRUB_SLACK));
  const preTruncated = input.length > preCutLimit;
  const slice = preTruncated ? safeSlice(input, preCutLimit) : input;

  // Strip NUL bytes cleanly before utf8 secret scanning.
  const scanTarget = slice.includes('\0') ? slice.split('\0').join(' ') : slice;

  const matchedRules = new Set<string>();
  let redactionCount = 0;

  // 1. Detect handoff-secrets rules on the strictly bounded slice.
  const preFindings = scanBoundedHandoffSecrets(scanTarget);
  for (const f of preFindings) matchedRules.add(f.rule);

  // 2. Run existing bounded scrubbers (`scrubStructuredDetail` / `scrubInteractionText` + `redactSecretValues`).
  let out = mode === 'structured'
    ? scrubStructuredDetail(scanTarget)
    : scrubInteractionText(scanTarget);

  // For prose mode, also apply `redactSecretValues` if any known token or handoff rule fired.
  if (mode === 'prose' && (preFindings.length > 0 || containsSecretToken(out))) {
    out = redactSecretValues(out);
  }

  // 3. Apply active-run prompt scrubbing via `LogRedactor` registry.
  const afterRunScrub = redactActiveRunText(out, preCutLimit);
  if (afterRunScrub !== out) {
    out = afterRunScrub;
    redactionCount += 1;
    matchedRules.add('active_run_content');
  }

  // 4. Replace `<redacted>` markers produced by diag-redaction / pending-interaction-summary
  //    with `[REDACTED:<rule>]` using plain literal splitting (no regex).
  const markerHits = countOccurrences(out, REDACTED);
  if (markerHits > 0) {
    const primaryRule = preFindings.length === 1 ? preFindings[0].rule : 'secret';
    matchedRules.add(primaryRule);
    redactionCount += markerHits;
    out = out.split(REDACTED).join(`[REDACTED:${primaryRule}]`);
  }

  // 5. Defense-in-depth post-scan: if any handoff-secret pattern remains (e.g. a connection string
  //    format not matched by diag-redaction), redact only the flagged 1-based line(s).
  const postFindings = scanBoundedHandoffSecrets(out);
  if (postFindings.length > 0) {
    const lines = out.split(/\r\n|\r|\n/);
    for (const f of postFindings) {
      matchedRules.add(f.rule);
      redactionCount += 1;
      if (f.line !== undefined && f.line >= 1 && f.line <= lines.length) {
        lines[f.line - 1] = `[REDACTED:${f.rule}]`;
      } else {
        out = `[REDACTED:${f.rule}]`;
      }
    }
    if (postFindings.every((f) => f.line !== undefined)) {
      out = lines.join('\n');
    }
  }

  // 6. Final token check via diag-redaction's `containsSecretToken`.
  if (containsSecretToken(out)) {
    matchedRules.add('secret_token');
    redactionCount += 1;
    out = '[REDACTED:secret_token]';
  }

  // 7. Enforce final maxChars output bound.
  if (out.length > maxChars) {
    return {
      text: `${safeSlice(out, maxChars)}${TRUNCATED_SUFFIX}`,
      truncated: true,
      redactionCount,
      rules: [...matchedRules].sort(),
    };
  }
  if (preTruncated) {
    return {
      text: `${out}${TRUNCATED_SUFFIX}`,
      truncated: true,
      redactionCount,
      rules: [...matchedRules].sort(),
    };
  }
  return {
    text: out,
    truncated: false,
    redactionCount,
    rules: [...matchedRules].sort(),
  };
}

/**
 * Recursively scrubs an arbitrary structured payload before it hits disk.
 * Enforces depth/key/array bounds, redacts `isSecretKey` string/object fields,
 * and logs ONLY a non-sensitive diagnostic counter when secrets were redacted.
 */
export function scrubScribeValue<T>(value: T, opts: ScrubValueOptions = {}): ScrubValueResult<T> {
  const maxStringChars = opts.maxStringChars ?? DEFAULT_MAX_SCRUB_CHARS;
  const mode: ScribeScrubMode = opts.mode ?? 'structured';
  let redactionCount = 0;
  const rules = new Set<string>();

  const visit = (node: unknown, depth: number, seen: WeakSet<object>): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') {
      const res = scrubScribeText(node, { maxChars: maxStringChars, mode });
      redactionCount += res.redactionCount;
      for (const r of res.rules) rules.add(r);
      return res.text;
    }
    if (typeof node === 'number' || typeof node === 'boolean') return node;
    if (typeof node !== 'object') return undefined;
    if (seen.has(node)) return '[circular]';
    if (depth >= MAX_SCRUB_DEPTH) return '[max-depth]';

    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return node.slice(0, MAX_SCRUB_ARRAY_ITEMS).map((item) => visit(item, depth + 1, seen));
      }
      const out: Record<string, unknown> = {};
      const entries = Object.entries(node as Record<string, unknown>).slice(0, MAX_SCRUB_OBJECT_KEYS);
      for (const [key, entryVal] of entries) {
        if (
          isSecretKey(key)
          && typeof entryVal !== 'number'
          && typeof entryVal !== 'boolean'
          && entryVal !== null
          && entryVal !== undefined
        ) {
          out[key] = '[REDACTED:secret_key]';
          redactionCount += 1;
          rules.add('secret_key');
        } else {
          const scrubbed = visit(entryVal, depth + 1, seen);
          if (scrubbed !== undefined) out[key] = scrubbed;
        }
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };

  const cleaned = visit(value, 0, new WeakSet()) as T;
  const sortedRules = [...rules].sort();

  if (redactionCount > 0 && opts.logCounter !== false) {
    // Non-sensitive diagnostic counter ONLY — never echo secret values or field payloads.
    appLog('core:scribe', 'info', 'Scrubbed secret material before Scribe store write', {
      meta: {
        tier: opts.tier ?? 'raw',
        redactionCount,
        ruleCount: sortedRules.length,
        rules: sortedRules.slice(0, 16),
      },
    });
  }

  return {
    value: cleaned,
    redactionCount,
    rules: sortedRules,
  };
}
