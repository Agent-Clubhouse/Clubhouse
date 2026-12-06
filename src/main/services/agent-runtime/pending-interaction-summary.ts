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
  let slice = preTruncated ? input.slice(0, preCutLimit) : input;
  if (preTruncated && slice.length > 0 && slice.charCodeAt(slice.length - 1) >= 0xd800 && slice.charCodeAt(slice.length - 1) <= 0xdbff) {
    slice = slice.slice(0, -1);
  }
  const scrubbed = scrubber(slice);
  const bounded = boundText(scrubbed, maxChars);
  if (preTruncated && !bounded.truncated) {
    return { text: `${bounded.text}${TRUNCATED_SUFFIX}`, truncated: true };
  }
  return bounded;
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

function buildPermissionDetail(data: ChatEventDataMap['permission_request']): { detail?: string; truncated: boolean } {
  const fromContent = summarizeContentBlocks(data.content);
  if (fromContent) {
    const bounded = scrubAndBound(fromContent, MAX_DETAIL_CHARS, scrubStructuredDetail);
    return { detail: bounded.text, truncated: bounded.truncated };
  }
  if (data.rawInput !== undefined) {
    const redacted = redactRawInput(data.rawInput);
    if (redacted !== undefined) {
      const serialized = typeof redacted === 'string' ? redacted : JSON.stringify(redacted);
      if (serialized && serialized !== '{}') {
        const bounded = scrubAndBound(serialized, MAX_DETAIL_CHARS, scrubStructuredDetail);
        return { detail: bounded.text, truncated: bounded.truncated };
      }
    }
  }
  return { truncated: false };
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
  const { detail } = buildPermissionDetail(data);
  if (detail) {
    lines.push(`  Details: ${detail}`);
  }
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
    let end = mid;
    if (end > 0 && input.charCodeAt(end - 1) >= 0xd800 && input.charCodeAt(end - 1) <= 0xdbff) end--;
    if (jsonBytes(`${input.slice(0, end)}${TRUNCATED_SUFFIX}`) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0 && input.charCodeAt(end - 1) >= 0xd800 && input.charCodeAt(end - 1) <= 0xdbff) end--;
  return { text: `${input.slice(0, end)}${TRUNCATED_SUFFIX}`, truncated: true };
}

function buildSummaryEnvelope(
  questions: PendingQuestionItemSummary[],
  routedName: string | undefined,
  questionsTruncated: number | undefined,
  truncated: boolean,
): PendingQuestionSummary {
  return {
    questions,
    ...(routedName && { routedTo: routedName }),
    ...(questionsTruncated !== undefined && questionsTruncated > 0 && { questionsTruncated }),
    ...((truncated || (questionsTruncated !== undefined && questionsTruncated > 0)) && { truncated: true }),
  };
}

/** Summarize one question event into a bounded (<= maxBytes UTF-8), secret-scrubbed, strictly read-only structure. */
export function summarizeQuestionEvent(
  event: Extract<ChatEvent, { type: 'question' }>,
  maxBytes = MAX_SUMMARY_BYTES,
): PendingQuestionSummary | undefined {
  const rawQuestions = event.data?.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return undefined;
  let truncated = false;
  const keptQuestions = rawQuestions.slice(0, MAX_QUESTIONS_PER_EVENT);
  if (rawQuestions.length > keptQuestions.length) truncated = true;

  let routedName: string | undefined;
  if (typeof event.data.routedTo?.name === 'string' && event.data.routedTo.name) {
    const charBounded = scrubAndBound(event.data.routedTo.name, MAX_HEADER_CHARS);
    const byteBounded = boundStringToJsonBytes(charBounded.text, Math.min(512, Math.max(64, Math.floor(maxBytes / 8))));
    if (charBounded.truncated || byteBounded.truncated) truncated = true;
    routedName = byteBounded.text || undefined;
  }

  const questions: PendingQuestionItemSummary[] = [];
  for (let qi = 0; qi < keptQuestions.length; qi++) {
    const q = keptQuestions[qi];
    const remainingAfterThis = rawQuestions.length - (qi + 1);
    const promptRes = scrubAndBound(String(q.prompt ?? ''), MAX_PROMPT_CHARS);
    let itemTruncated = promptRes.truncated;

    let header: string | undefined;
    if (typeof q.header === 'string' && q.header) {
      const headerRes = scrubAndBound(q.header, MAX_HEADER_CHARS);
      if (headerRes.truncated) itemTruncated = true;
      header = headerRes.text;
    }

    const totalOptions = Array.isArray(q.options) ? q.options.length : 0;
    const baseItem: PendingQuestionItemSummary = {
      ...(header !== undefined && { header }),
      prompt: promptRes.text,
      multiSelect: q.multiSelect === true,
      allowFreeText: q.allowFreeText !== false,
    };

    // Reserve worst-case marker overhead when checking whether this question fits.
    const reserveTruncated = truncated || itemTruncated || remainingAfterThis > 0 || totalOptions > 0;
    const baseCandidate = buildSummaryEnvelope(
      [...questions, totalOptions > 0 ? { ...baseItem, optionsTruncated: totalOptions } : baseItem],
      routedName,
      remainingAfterThis > 0 ? remainingAfterThis : undefined,
      reserveTruncated,
    );

    if (jsonBytes(baseCandidate) > maxBytes) {
      if (questions.length > 0) {
        truncated = true;
        break;
      }
      // First question alone exceeded maxBytes (e.g. multi-byte UTF-8): shrink header/prompt to fit.
      truncated = true;
      const shell: PendingQuestionItemSummary = {
        prompt: '',
        multiSelect: baseItem.multiSelect,
        allowFreeText: baseItem.allowFreeText,
        ...(totalOptions > 0 && { optionsTruncated: totalOptions }),
      };
      const shellBytes = jsonBytes(buildSummaryEnvelope(
        [shell],
        routedName,
        remainingAfterThis > 0 ? remainingAfterThis : undefined,
        true,
      ));
      const roomForPrompt = Math.max(2, maxBytes - shellBytes + 2);
      const fittedPrompt = boundStringToJsonBytes(baseItem.prompt, roomForPrompt);
      questions.push({ ...shell, prompt: fittedPrompt.text });
      break;
    }

    // Fit as many options as the remaining UTF-8 byte budget allows.
    let options: PendingQuestionOptionSummary[] | undefined;
    let optionsTruncated: number | undefined;
    if (totalOptions > 0) {
      const keptOpts = q.options!.slice(0, MAX_OPTIONS_PER_QUESTION);
      if (totalOptions > keptOpts.length) itemTruncated = true;
      const fittedOptions: PendingQuestionOptionSummary[] = [];
      for (let oi = 0; oi < keptOpts.length; oi++) {
        const o = keptOpts[oi];
        const labelRes = scrubAndBound(String(o.label ?? ''), MAX_OPTION_LABEL_CHARS);
        let optTruncated = labelRes.truncated;
        let description: string | undefined;
        if (typeof o.description === 'string' && o.description) {
          const descRes = scrubAndBound(o.description, MAX_OPTION_DESC_CHARS);
          if (descRes.truncated) optTruncated = true;
          description = descRes.text;
        }
        const nextOpt: PendingQuestionOptionSummary = {
          label: labelRes.text,
          ...(description !== undefined && { description }),
        };
        const remainingOpts = totalOptions - (fittedOptions.length + 1);
        const testItem: PendingQuestionItemSummary = {
          ...baseItem,
          options: [...fittedOptions, nextOpt],
          ...(remainingOpts > 0 && { optionsTruncated: remainingOpts }),
        };
        const testEnvelope = buildSummaryEnvelope(
          [...questions, testItem],
          routedName,
          remainingAfterThis > 0 ? remainingAfterThis : undefined,
          truncated || itemTruncated || optTruncated || remainingOpts > 0,
        );
        if (jsonBytes(testEnvelope) > maxBytes) {
          itemTruncated = true;
          break;
        }
        if (optTruncated) itemTruncated = true;
        fittedOptions.push(nextOpt);
      }
      if (fittedOptions.length > 0) options = fittedOptions;
      if (fittedOptions.length < totalOptions) {
        optionsTruncated = totalOptions - fittedOptions.length;
        itemTruncated = true;
      }
    }

    if (itemTruncated) truncated = true;
    questions.push({
      ...baseItem,
      ...(options !== undefined && { options }),
      ...(optionsTruncated !== undefined && { optionsTruncated }),
    });
  }

  const questionsTruncated = rawQuestions.length > questions.length ? rawQuestions.length - questions.length : undefined;
  return buildSummaryEnvelope(questions, routedName, questionsTruncated, truncated);
}

/** Summarize one permission_request event into a bounded (<= maxBytes UTF-8), secret-scrubbed, strictly read-only structure. */
export function summarizePermissionRequest(
  event: Extract<ChatEvent, { type: 'permission_request' }>,
  maxBytes = MAX_SUMMARY_BYTES,
): PendingPermissionSummary | undefined {
  const data = event.data;
  if (!data || typeof data.title !== 'string' || !data.title) return undefined;
  let truncated = false;
  const titleRes = scrubAndBound(data.title, MAX_TITLE_CHARS, scrubStructuredDetail);
  if (titleRes.truncated) truncated = true;

  let description: string | undefined;
  if (typeof data.description === 'string' && data.description) {
    const descRes = scrubAndBound(data.description, MAX_DESCRIPTION_CHARS, scrubStructuredDetail);
    if (descRes.truncated) truncated = true;
    if (descRes.text !== titleRes.text) description = descRes.text;
  }

  let reason: string | undefined;
  if (typeof data.reason?.summary === 'string' && data.reason.summary) {
    const reasonRes = scrubAndBound(data.reason.summary, MAX_REASON_CHARS, scrubStructuredDetail);
    if (reasonRes.truncated) truncated = true;
    reason = reasonRes.text;
  }

  const detailRes = buildPermissionDetail(data);
  if (detailRes.truncated) truncated = true;

  const toolName = typeof data.toolName === 'string' && data.toolName
    ? scrubAndBound(data.toolName, MAX_HEADER_CHARS, scrubStructuredDetail).text
    : undefined;

  const summary: PendingPermissionSummary = {
    title: titleRes.text,
    ...(toolName && { toolName }),
    ...(description && { description }),
    ...(reason && { reason }),
    ...(detailRes.detail && { detail: detailRes.detail }),
    ...(truncated && { truncated: true }),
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

/** Build a bounded (<= 16 KiB UTF-8), secret-scrubbed pendingQuestions summary list for read-only MCP/Annex consumers. */
export function summarizePendingQuestions(
  events: readonly Extract<ChatEvent, { type: 'question' }>[],
): PendingQuestionSummary[] {
  const out: PendingQuestionSummary[] = [];
  for (const event of events.slice(0, MAX_PENDING_ITEMS)) {
    const currentBytes = jsonBytes(out);
    const remaining = MAX_SUMMARY_BYTES - currentBytes - (out.length > 0 ? 1 : 0);
    if (remaining < 128) break;
    const summary = summarizeQuestionEvent(event, remaining);
    if (!summary) continue;
    if (jsonBytes([...out, summary]) > MAX_SUMMARY_BYTES) break;
    out.push(summary);
  }
  return out;
}

/** Build a bounded (<= 16 KiB UTF-8), secret-scrubbed pendingPermissions summary list for read-only MCP/Annex consumers. */
export function summarizePendingPermissions(
  events: readonly Extract<ChatEvent, { type: 'permission_request' }>[],
): PendingPermissionSummary[] {
  const out: PendingPermissionSummary[] = [];
  for (const event of events.slice(0, MAX_PENDING_ITEMS)) {
    const currentBytes = jsonBytes(out);
    const remaining = MAX_SUMMARY_BYTES - currentBytes - (out.length > 0 ? 1 : 0);
    if (remaining < 128) break;
    const summary = summarizePermissionRequest(event, remaining);
    if (!summary) continue;
    if (jsonBytes([...out, summary]) > MAX_SUMMARY_BYTES) break;
    out.push(summary);
  }
  return out;
}
