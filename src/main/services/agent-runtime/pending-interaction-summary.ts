/**
 * Shared plain-text formatting, secret scrubbing, and bounded read-only
 * summaries for pending and resolved interactive questions and permissions
 * (#4751).
 *
 * Used by:
 * - chatEventsToText() (read_output and inspect_helper transcripts)
 * - helper-question-tools.ts (parent-routed helper questions)
 * - get_status and inspect_helper (structured pendingQuestions / pendingPermissions)
 * - app-event-bus.ts (agent.waiting payloads)
 *
 * Strictly read-only: never exposes approval optionIds or answer controls.
 */

import type { ChatEvent, ChatEventDataMap, ChatQuestion, ToolCallContent } from '../../../shared/chat';
import { isSecretKey, REDACTED, redactSecretValues } from '../../telemetry/diag-redaction';

const MAX_QUESTIONS_PER_EVENT = 10;
const MAX_OPTIONS_PER_QUESTION = 20;
const MAX_PENDING_ITEMS = 8;
const MAX_SUMMARY_BYTES = 16 * 1024;
const MAX_HEADER_CHARS = 200;
const MAX_PROMPT_CHARS = 1000;
const MAX_OPTION_LABEL_CHARS = 200;
const MAX_OPTION_DESC_CHARS = 400;
const MAX_ANSWER_CHARS = 500;
const MAX_TITLE_CHARS = 300;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_REASON_CHARS = 300;
const MAX_DETAIL_CHARS = 600;
const MAX_RAW_INPUT_FIELDS = 12;

export interface PendingQuestionOptionSummary {
  label: string;
  description?: string;
}

export interface PendingQuestionItemSummary {
  header?: string;
  prompt: string;
  options?: PendingQuestionOptionSummary[];
  multiSelect: boolean;
  allowFreeText: boolean;
  optionsTruncated?: number;
}

export interface PendingQuestionSummary {
  questions: PendingQuestionItemSummary[];
  routedTo?: string;
  questionsTruncated?: number;
  truncated?: boolean;
}

export interface PendingPermissionSummary {
  title: string;
  toolName?: string;
  description?: string;
  reason?: string;
  detail?: string;
  truncated?: boolean;
}

const SECRET_ASSIGNMENT_NAME = String.raw`(?:(?:access|refresh|id|auth|session|bearer)[_-]?)?token|(?:client[_-]?)?secret(?:[_-]?key)?|password|passwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization|cookie|account[_-]?key|shared[_-]?access[_-]?key|pwd`;
/** Anchored at the end of a captured key name so assignment/JSON scans stay strictly linear O(n). */
const SECRET_KEY_SUFFIX_RE = new RegExp(`(?:${SECRET_ASSIGNMENT_NAME})$`, 'i');
const QUOTED_JSON_PAIR_RE = /(["'])([A-Za-z0-9_-]+)\1(\s*:\s*)(["'])(?:(?!\4)[^\n])*\4/g;
const ENV_ASSIGNMENT_RE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(\s*=\s*)(?:(["'])(?:(?!\3)[^\n])*\3|(?![<"'])[^\s"'&,;}]+)/g;

/**
 * High-confidence secret patterns safe for agent-authored natural language:
 * scrubs tokens, credentials, private keys, Bearer/Basic/Token/api_key auth,
 * URL userinfo, CLI secret flags, prefixed `KEY=value` assignments, and
 * prefixed/camelCase quoted JSON secret fields without mangling ordinary prose
 * such as "Auth: Choose authentication flow" or "Token: standard OAuth flow".
 * Every pattern is anchored/bounded so scanning runs in linear O(n) time.
 */
const PROSE_SECRET_RES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`],
  [/\b(authorization\s*:\s*(?:token|api[_-]?key)\s+)(["'])(?:(?!\2)[^\n])*\2/gi, `$1$2${REDACTED}$2`],
  [/\b(authorization\s*:\s*(?:token|api[_-]?key)\s+)(?![<"'])[^\s"'&,;}]+/gi, `$1${REDACTED}`],
  [/(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, `$1${REDACTED}@`],
  [/(--(?:api[_-]?key|token|password|secret|auth[_-]?token))(\s+|=)(?!<)\S+/gi, `$1$2${REDACTED}`],
  // Well-known token and key formats (diag-redaction + handoff-secrets)
  [/\bsk-(?:(?:proj|svcacct|ant-api\d{2})-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g, REDACTED],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, REDACTED],
  [/\b(?:glpat|gloas|glptt|glrt|glcbt|glft|glimt|glsoat)-[A-Za-z0-9_-]{20,}\b/g, REDACTED],
  [/\bnpm_[A-Za-z0-9]{36,}\b/g, REDACTED],
  [/\bpypi-[A-Za-z0-9_-]{40,}\b/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
];

function isSecretAssignmentKey(key: string): boolean {
  // Check only the tail so even an unusually long key tests in constant time.
  const tail = key.length > 64 ? key.slice(-64) : key;
  return SECRET_KEY_SUFFIX_RE.test(tail);
}

/** Scrub secrets from agent-authored prose while keeping normal phrasing as the user sees it. */
export function scrubInteractionText(input: string): string {
  if (!input) return input;
  let out = input;
  // Quoted JSON / structured key-value (including prefixed and camelCase keys):
  // `"db_password": "secret"`, `"githubToken": "abc"`, `"openaiApiKey": "xyz"`
  out = out.replace(QUOTED_JSON_PAIR_RE, (match, keyQuote: string, key: string, sep: string, valQuote: string) =>
    (isSecretAssignmentKey(key) ? `${keyQuote}${key}${keyQuote}${sep}${valQuote}${REDACTED}${valQuote}` : match));
  // Explicit `KEY=value` assignments (including prefixed env vars like DB_PASSWORD=, GITHUB_TOKEN=, AWS_SECRET_ACCESS_KEY=)
  out = out.replace(ENV_ASSIGNMENT_RE, (match, key: string, sep: string, valQuote?: string) => {
    if (!isSecretAssignmentKey(key)) return match;
    return valQuote ? `${key}${sep}${valQuote}${REDACTED}${valQuote}` : `${key}${sep}${REDACTED}`;
  });
  for (const [re, sub] of PROSE_SECRET_RES) out = out.replace(re, sub);
  return out;
}

const PRE_SCRUB_SLACK = 256;

/** The first `end` characters, or one fewer rather than half of a surrogate pair. */
function sliceWhole(input: string, end: number): string {
  const last = input.charCodeAt(end - 1);
  return input.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/**
 * Defense in depth: pre-slice huge strings to a small multiple of `maxChars`
 * before running regex scrubbers so a secret crossing `maxChars` is still
 * whole when scrubbed, while preserving the `truncated` flag.
 */
function scrubAndBound(
  input: string,
  maxChars: number,
  scrubber: (value: string) => string = scrubInteractionText,
): { text: string; truncated: boolean } {
  if (!input) return { text: input, truncated: false };
  const preCutLimit = Math.max(maxChars * 2, maxChars + PRE_SCRUB_SLACK);
  const preTruncated = input.length > preCutLimit;
  const scrubbed = scrubber(preTruncated ? sliceWhole(input, preCutLimit) : input);
  const bounded = boundText(scrubbed, maxChars);
  if (preTruncated && !bounded.truncated) {
    return { text: `${bounded.text}${TRUNCATED_SUFFIX}`, truncated: true };
  }
  return bounded;
}

/** Scrubs and bounds the texts of one summary, and notes in `truncated` whether any was cut. */
function textCutter(scrubber?: (value: string) => string) {
  const cutter = {
    truncated: false,
    text(value: string, maxChars: number): string {
      const bounded = scrubAndBound(value, maxChars, scrubber);
      if (bounded.truncated) cutter.truncated = true;
      return bounded.text;
    },
    /** Undefined when there is no text. */
    optional: (value: unknown, maxChars: number): string | undefined =>
      (typeof value === 'string' && value ? cutter.text(value, maxChars) : undefined),
  };
  return cutter;
}

/** Scrub and bound a routedTo agent display name for rendered transcripts and summaries. */
export function formatRoutedToName(name: string): string {
  return scrubAndBound(name, MAX_HEADER_CHARS).text;
}

/** Scrub secrets from structured tool/permission details (commands, headers, rawInput). */
export function scrubStructuredDetail(input: string): string {
  if (!input) return input;
  return scrubInteractionText(redactSecretValues(input));
}

function boundText(input: string, maxChars: number): { text: string; truncated: boolean } {
  if (input.length <= maxChars) return { text: input, truncated: false };
  return { text: `${input.slice(0, maxChars)}…[truncated]`, truncated: true };
}

function quote(text: string): string {
  return JSON.stringify(text);
}

export interface FormatQuestionLinesOptions {
  scrub?: boolean;
  bounded?: boolean;
  showFreeTextWithoutOptions?: boolean;
}

/**
 * Format a list of ChatQuestion entries into plain-text lines.
 * Shared by helper-question-tools.ts (parent routing) and chatEventsToText().
 */
export function formatQuestionLines(questions: readonly ChatQuestion[], opts: FormatQuestionLinesOptions = {}): string[] {
  const { scrub = false, bounded = false, showFreeTextWithoutOptions = false } = opts;
  const clean = (value: string, maxChars: number): string => {
    if (bounded) return scrub ? scrubAndBound(value, maxChars).text : boundText(value, maxChars).text;
    return scrub ? scrubInteractionText(value) : value;
  };
  const limit = bounded ? MAX_QUESTIONS_PER_EVENT : questions.length;
  const kept = questions.slice(0, limit);
  const lines: string[] = [];
  kept.forEach((q, i) => {
    const header = q.header ? `${clean(q.header, MAX_HEADER_CHARS)}. ` : '';
    const prompt = clean(q.prompt, MAX_PROMPT_CHARS);
    lines.push(`${i + 1}. ${header}${prompt}`);
    if (q.options?.length) {
      const optLimit = bounded ? MAX_OPTIONS_PER_QUESTION : q.options.length;
      const keptOptions = q.options.slice(0, optLimit);
      const options = keptOptions.map((o) => {
        const label = clean(o.label, MAX_OPTION_LABEL_CHARS);
        const desc = o.description ? ` (${clean(o.description, MAX_OPTION_DESC_CHARS)})` : '';
        return `${quote(label)}${desc}`;
      });
      const more = q.options.length > keptOptions.length ? `; (+${q.options.length - keptOptions.length} more)` : '';
      lines.push(`   Options: ${options.join('; ')}${more}`);
      const rule = q.multiSelect ? 'Pick one or more.' : 'Pick one.';
      lines.push(`   ${rule}${q.allowFreeText ? ' Your own text is fine too.' : ''}`);
    } else if (showFreeTextWithoutOptions && q.allowFreeText) {
      lines.push('   Free-text answer allowed.');
    }
  });
  if (questions.length > kept.length) {
    lines.push(`... (+${questions.length - kept.length} more question${questions.length - kept.length === 1 ? '' : 's'})`);
  }
  return lines;
}

function resolveOptionLabel(question: ChatQuestion | undefined, value: string): string {
  const matched = question?.options?.find((o) => o.id === value || o.label === value);
  return matched ? matched.label : value;
}

/** Format a question_resolved event as bounded, secret-scrubbed plain-text lines. */
export function formatQuestionResolvedLines(
  data: ChatEventDataMap['question_resolved'],
  priorQuestions?: readonly ChatQuestion[],
): string[] {
  if (data.cancelled) return ['[question resolved] cancelled'];
  const entries = Object.entries(data.answers ?? {});
  if (entries.length === 0) return ['[question resolved] answered'];

  const formatted: string[] = [];
  for (const [key, rawValue] of entries.slice(0, MAX_QUESTIONS_PER_EVENT)) {
    const question = priorQuestions?.find((q) => q.id === key);
    const labelSource = question?.header || question?.prompt || key;
    const label = scrubAndBound(labelSource, MAX_HEADER_CHARS).text;
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    const renderedValues = values
      .slice(0, MAX_OPTIONS_PER_QUESTION)
      .map((v) => quote(scrubAndBound(resolveOptionLabel(question, String(v)), MAX_ANSWER_CHARS).text));
    if (values.length > MAX_OPTIONS_PER_QUESTION) {
      renderedValues.push(`(+${values.length - MAX_OPTIONS_PER_QUESTION} more)`);
    }
    formatted.push(`${label}: ${renderedValues.join(', ')}`);
  }
  if (formatted.length === 1 && entries.length === 1) {
    return [`[question resolved] ${formatted[0]}`];
  }
  const lines = ['[question resolved]'];
  formatted.forEach((entry, i) => lines.push(`  ${i + 1}. ${entry}`));
  if (entries.length > MAX_QUESTIONS_PER_EVENT) {
    lines.push(`  ... (+${entries.length - MAX_QUESTIONS_PER_EVENT} more)`);
  }
  return lines;
}

function redactRawInput(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return scrubAndBound(value, MAX_DETAIL_CHARS, scrubStructuredDetail).text;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 2) return '[…]';
  if (Array.isArray(value)) {
    return value.slice(0, 8).map((item) => redactRawInput(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, entryVal] of entries.slice(0, MAX_RAW_INPUT_FIELDS)) {
      if (isSecretKey(key) && typeof entryVal !== 'number' && typeof entryVal !== 'boolean' && entryVal !== null && entryVal !== undefined) {
        out[key] = REDACTED;
      } else {
        const redacted = redactRawInput(entryVal, depth + 1);
        if (redacted !== undefined) out[key] = redacted;
      }
    }
    return out;
  }
  return undefined;
}

function summarizeContentBlocks(blocks: readonly ToolCallContent[] | undefined): string | undefined {
  if (!blocks?.length) return undefined;
  const parts: string[] = [];
  for (const block of blocks.slice(0, 4)) {
    if (block.type === 'text' && block.text) parts.push(block.text);
    else if (block.type === 'terminal') parts.push([block.command, block.output].filter(Boolean).join('\n'));
    else if (block.type === 'diff') parts.push(`${block.path}\n${block.unifiedDiff ?? block.newText ?? block.oldText ?? ''}`);
  }
  const joined = parts.filter(Boolean).join('\n').trim();
  return joined || undefined;
}

function permissionDetail(data: ChatEventDataMap['permission_request'], cut = textCutter(scrubStructuredDetail)): string | undefined {
  const fromContent = summarizeContentBlocks(data.content);
  if (fromContent) return cut.text(fromContent, MAX_DETAIL_CHARS);
  const redacted = redactRawInput(data.rawInput);
  const serialized = typeof redacted === 'string' ? redacted : JSON.stringify(redacted);
  return serialized && serialized !== '{}' ? cut.text(serialized, MAX_DETAIL_CHARS) : undefined;
}

/** Format a permission_request event as bounded, secret-scrubbed plain-text lines (strictly read-only). */
export function formatPermissionRequestLines(data: ChatEventDataMap['permission_request']): string[] {
  const title = scrubAndBound(data.title ?? 'Permission requested', MAX_TITLE_CHARS, scrubStructuredDetail).text;
  const lines = [`[needs permission] ${title}`];
  if (data.description) {
    const desc = scrubAndBound(data.description, MAX_DESCRIPTION_CHARS, scrubStructuredDetail).text;
    if (desc && desc !== title) lines.push(`  ${desc}`);
  }
  if (data.reason?.summary) {
    const summary = scrubAndBound(data.reason.summary, MAX_REASON_CHARS, scrubStructuredDetail).text;
    const reasonDetail = data.reason.detail && data.reason.detail !== data.reason.summary
      ? ` (${scrubAndBound(data.reason.detail, MAX_REASON_CHARS, scrubStructuredDetail).text})`
      : '';
    lines.push(`  Reason: ${summary}${reasonDetail}`);
  }
  const detail = permissionDetail(data);
  if (detail) lines.push(`  Details: ${detail}`);
  return lines;
}

const TRUNCATED_SUFFIX = '…[truncated]';

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Trim a string so its JSON-encoded UTF-8 byte length stays within `maxJsonBytes`, without splitting surrogate pairs. */
function boundStringToJsonBytes(input: string, maxJsonBytes: number): { text: string; truncated: boolean } {
  if (jsonBytes(input) <= maxJsonBytes) return { text: input, truncated: false };
  const suffixBytes = jsonBytes(TRUNCATED_SUFFIX) - 2; // exclude outer quotes
  if (maxJsonBytes <= suffixBytes + 2) return { text: '', truncated: true };
  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(`${sliceWhole(input, mid)}${TRUNCATED_SUFFIX}`) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  return { text: `${sliceWhole(input, lo)}${TRUNCATED_SUFFIX}`, truncated: true };
}

/** Summarize one question event into a bounded (<= maxBytes UTF-8), secret-scrubbed, strictly read-only structure. */
export function summarizeQuestionEvent(
  event: Extract<ChatEvent, { type: 'question' }>,
  maxBytes = MAX_SUMMARY_BYTES,
): PendingQuestionSummary | undefined {
  const rawQuestions = event.data?.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return undefined;
  const cut = textCutter();
  let routedTo = cut.optional(event.data.routedTo?.name, MAX_HEADER_CHARS);
  if (routedTo) {
    const byteBounded = boundStringToJsonBytes(routedTo, Math.min(512, Math.max(64, Math.floor(maxBytes / 8))));
    if (byteBounded.truncated) cut.truncated = true;
    routedTo = byteBounded.text;
  }
  /** The summary with these questions, and how many are left out. */
  const summaryOf = (questions: PendingQuestionItemSummary[], truncated: boolean): PendingQuestionSummary => {
    const left = rawQuestions.length - questions.length;
    return {
      questions,
      ...(routedTo && { routedTo }),
      ...(left > 0 && { questionsTruncated: left }),
      ...((truncated || left > 0) && { truncated: true }),
    };
  };

  const questions: PendingQuestionItemSummary[] = [];
  for (const q of rawQuestions.slice(0, MAX_QUESTIONS_PER_EVENT)) {
    const prompt = cut.text(String(q.prompt ?? ''), MAX_PROMPT_CHARS);
    const header = cut.optional(q.header, MAX_HEADER_CHARS);
    const totalOptions = Array.isArray(q.options) ? q.options.length : 0;
    const baseItem: PendingQuestionItemSummary = {
      ...(header !== undefined && { header }),
      prompt,
      multiSelect: q.multiSelect === true,
      allowFreeText: q.allowFreeText !== false,
    };

    // Reserve worst-case marker overhead when checking whether this question fits.
    const baseCandidate = summaryOf(
      [...questions, totalOptions > 0 ? { ...baseItem, optionsTruncated: totalOptions } : baseItem],
      cut.truncated || totalOptions > 0,
    );
    if (jsonBytes(baseCandidate) > maxBytes) {
      cut.truncated = true;
      if (questions.length > 0) break;
      // First question alone exceeded maxBytes (e.g. multi-byte UTF-8): shrink header/prompt to fit.
      const shell: PendingQuestionItemSummary = {
        prompt: '',
        multiSelect: baseItem.multiSelect,
        allowFreeText: baseItem.allowFreeText,
        ...(totalOptions > 0 && { optionsTruncated: totalOptions }),
      };
      const roomForPrompt = Math.max(2, maxBytes - jsonBytes(summaryOf([shell], true)) + 2);
      questions.push({ ...shell, prompt: boundStringToJsonBytes(prompt, roomForPrompt).text });
      break;
    }

    // Fit as many options as the remaining UTF-8 byte budget allows.
    const options: PendingQuestionOptionSummary[] = [];
    for (const o of totalOptions > 0 ? q.options!.slice(0, MAX_OPTIONS_PER_QUESTION) : []) {
      const label = cut.text(String(o.label ?? ''), MAX_OPTION_LABEL_CHARS);
      const description = cut.optional(o.description, MAX_OPTION_DESC_CHARS);
      const nextOpt: PendingQuestionOptionSummary = { label, ...(description !== undefined && { description }) };
      const remainingOpts = totalOptions - (options.length + 1);
      const testItem: PendingQuestionItemSummary = {
        ...baseItem,
        options: [...options, nextOpt],
        ...(remainingOpts > 0 && { optionsTruncated: remainingOpts }),
      };
      if (jsonBytes(summaryOf([...questions, testItem], cut.truncated || remainingOpts > 0)) > maxBytes) break;
      options.push(nextOpt);
    }
    const optionsTruncated = totalOptions - options.length;
    if (optionsTruncated > 0) cut.truncated = true;
    questions.push({
      ...baseItem,
      ...(options.length > 0 && { options }),
      ...(optionsTruncated > 0 && { optionsTruncated }),
    });
  }
  return summaryOf(questions, cut.truncated);
}

/** Summarize one permission_request event into a bounded (<= maxBytes UTF-8), secret-scrubbed, strictly read-only structure. */
export function summarizePermissionRequest(
  event: Extract<ChatEvent, { type: 'permission_request' }>,
  maxBytes = MAX_SUMMARY_BYTES,
): PendingPermissionSummary | undefined {
  const data = event.data;
  if (!data || typeof data.title !== 'string' || !data.title) return undefined;
  const cut = textCutter(scrubStructuredDetail);
  const title = cut.text(data.title, MAX_TITLE_CHARS);
  const description = cut.optional(data.description, MAX_DESCRIPTION_CHARS);
  const reason = cut.optional(data.reason?.summary, MAX_REASON_CHARS);
  const detail = permissionDetail(data, cut);
  // A shortened tool name does not mark the summary as truncated.
  const toolName = textCutter(scrubStructuredDetail).optional(data.toolName, MAX_HEADER_CHARS);

  const summary: PendingPermissionSummary = {
    title,
    ...(toolName && { toolName }),
    ...(description && description !== title && { description }),
    ...(reason && { reason }),
    ...(detail && { detail }),
    ...(cut.truncated && { truncated: true }),
  };

  if (jsonBytes(summary) <= maxBytes) return summary;

  // Enforce strict UTF-8 byte ceiling even for multi-byte / heavily escaped payloads.
  summary.truncated = true;
  for (const field of ['detail', 'description', 'reason'] as const) {
    if (jsonBytes(summary) <= maxBytes) return summary;
    if (summary[field]) {
      const current = summary[field]!;
      delete summary[field];
      const baseBytes = jsonBytes(summary);
      const room = maxBytes - baseBytes - Buffer.byteLength(`,"${field}":`, 'utf8');
      if (room > 32) {
        const fitted = boundStringToJsonBytes(current, room);
        if (fitted.text) summary[field] = fitted.text;
      }
    }
  }
  if (jsonBytes(summary) > maxBytes) {
    const titleOrig = summary.title;
    summary.title = '';
    const room = Math.max(2, maxBytes - jsonBytes(summary) + 2);
    summary.title = boundStringToJsonBytes(titleOrig, room).text;
  }
  return summary;
}

function summarizePending<E, S>(events: readonly E[], summarize: (event: E, maxBytes: number) => S | undefined): S[] {
  const out: S[] = [];
  for (const event of events.slice(0, MAX_PENDING_ITEMS)) {
    const currentBytes = jsonBytes(out);
    const remaining = MAX_SUMMARY_BYTES - currentBytes - (out.length > 0 ? 1 : 0);
    if (remaining < 128) break;
    const summary = summarize(event, remaining);
    if (!summary) continue;
    if (jsonBytes([...out, summary]) > MAX_SUMMARY_BYTES) break;
    out.push(summary);
  }
  return out;
}

/** Build a bounded (<= 16 KiB UTF-8), secret-scrubbed pendingQuestions summary list for read-only MCP/Annex consumers. */
export function summarizePendingQuestions(
  events: readonly Extract<ChatEvent, { type: 'question' }>[],
): PendingQuestionSummary[] {
  return summarizePending(events, summarizeQuestionEvent);
}

/** Build a bounded (<= 16 KiB UTF-8), secret-scrubbed pendingPermissions summary list for read-only MCP/Annex consumers. */
export function summarizePendingPermissions(
  events: readonly Extract<ChatEvent, { type: 'permission_request' }>[],
): PendingPermissionSummary[] {
  return summarizePending(events, summarizePermissionRequest);
}
