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

const SECRET_ASSIGNMENT_NAME = String.raw`(?:(?:access|refresh|id|auth|session|bearer)[_-]?)?token|(?:client[_-]?)?secret|password|passwd|passphrase|api[_-]?key|authorization|cookie|account[_-]?key|shared[_-]?access[_-]?key|pwd`;

/**
 * High-confidence secret patterns safe for agent-authored natural language:
 * scrubs tokens, credentials, private keys, Bearer/Basic auth, URL userinfo,
 * CLI secret flags, `KEY=value` assignments, and quoted JSON secret fields
 * without mangling ordinary prose such as "Auth: Choose authentication flow".
 */
const PROSE_SECRET_RES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, `$1${REDACTED}@`],
  [/(--(?:api[_-]?key|token|password|secret|auth[_-]?token))(\s+|=)(?!<)\S+/gi, `$1$2${REDACTED}`],
  // Quoted JSON / structured key-value: `"apiKey": "secret"`, `"token": "abc"`
  [new RegExp(`(["'](?:${SECRET_ASSIGNMENT_NAME})["']\\s*:\\s*)(["'])(?:(?!\\2)[^\\n])*\\2`, 'gi'), `$1$2${REDACTED}$2`],
  // Explicit `KEY=value` assignments (env vars, query params, connection strings)
  [new RegExp(`\\b((?:${SECRET_ASSIGNMENT_NAME})\\s*=\\s*)(["'])(?:(?!\\2)[^\\n])*\\2`, 'gi'), `$1$2${REDACTED}$2`],
  [new RegExp(`\\b((?:${SECRET_ASSIGNMENT_NAME})\\s*=\\s*)(?![<"'])[^\\s"'&,;}]+`, 'gi'), `$1${REDACTED}`],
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

/** Scrub secrets from agent-authored prose while keeping normal phrasing as the user sees it. */
export function scrubInteractionText(input: string): string {
  if (!input) return input;
  let out = input;
  for (const [re, sub] of PROSE_SECRET_RES) out = out.replace(re, sub);
  return out;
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
    const scrubbed = scrub ? scrubInteractionText(value) : value;
    return bounded ? boundText(scrubbed, maxChars).text : scrubbed;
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
    const label = boundText(scrubInteractionText(labelSource), MAX_HEADER_CHARS).text;
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    const renderedValues = values
      .slice(0, MAX_OPTIONS_PER_QUESTION)
      .map((v) => quote(boundText(scrubInteractionText(resolveOptionLabel(question, String(v))), MAX_ANSWER_CHARS).text));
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
  if (typeof value === 'string') return boundText(scrubStructuredDetail(value), MAX_DETAIL_CHARS).text;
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
    const scrubbed = scrubStructuredDetail(fromContent);
    const bounded = boundText(scrubbed, MAX_DETAIL_CHARS);
    return { detail: bounded.text, truncated: bounded.truncated };
  }
  if (data.rawInput !== undefined) {
    const redacted = redactRawInput(data.rawInput);
    if (redacted !== undefined) {
      const serialized = typeof redacted === 'string' ? redacted : JSON.stringify(redacted);
      if (serialized && serialized !== '{}') {
        const bounded = boundText(scrubStructuredDetail(serialized), MAX_DETAIL_CHARS);
        return { detail: bounded.text, truncated: bounded.truncated };
      }
    }
  }
  return { truncated: false };
}

/** Format a permission_request event as bounded, secret-scrubbed plain-text lines (strictly read-only). */
export function formatPermissionRequestLines(data: ChatEventDataMap['permission_request']): string[] {
  const title = boundText(scrubStructuredDetail(data.title ?? 'Permission requested'), MAX_TITLE_CHARS).text;
  const lines = [`[needs permission] ${title}`];
  if (data.description) {
    const desc = boundText(scrubStructuredDetail(data.description), MAX_DESCRIPTION_CHARS).text;
    if (desc && desc !== title) lines.push(`  ${desc}`);
  }
  if (data.reason?.summary) {
    const summary = boundText(scrubStructuredDetail(data.reason.summary), MAX_REASON_CHARS).text;
    const reasonDetail = data.reason.detail && data.reason.detail !== data.reason.summary
      ? ` (${boundText(scrubStructuredDetail(data.reason.detail), MAX_REASON_CHARS).text})`
      : '';
    lines.push(`  Reason: ${summary}${reasonDetail}`);
  }
  const { detail } = buildPermissionDetail(data);
  if (detail) {
    lines.push(`  Details: ${detail}`);
  }
  return lines;
}

/** Summarize one question event into a bounded, secret-scrubbed, strictly read-only structure. */
export function summarizeQuestionEvent(
  event: Extract<ChatEvent, { type: 'question' }>,
): PendingQuestionSummary | undefined {
  const rawQuestions = event.data?.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return undefined;
  let truncated = false;
  const keptQuestions = rawQuestions.slice(0, MAX_QUESTIONS_PER_EVENT);
  if (rawQuestions.length > keptQuestions.length) truncated = true;

  const questions: PendingQuestionItemSummary[] = keptQuestions.map((q) => {
    const promptRes = boundText(scrubInteractionText(String(q.prompt ?? '')), MAX_PROMPT_CHARS);
    if (promptRes.truncated) truncated = true;

    let header: string | undefined;
    if (typeof q.header === 'string' && q.header) {
      const headerRes = boundText(scrubInteractionText(q.header), MAX_HEADER_CHARS);
      if (headerRes.truncated) truncated = true;
      header = headerRes.text;
    }

    let options: PendingQuestionOptionSummary[] | undefined;
    let optionsTruncated: number | undefined;
    if (Array.isArray(q.options) && q.options.length > 0) {
      const keptOpts = q.options.slice(0, MAX_OPTIONS_PER_QUESTION);
      if (q.options.length > keptOpts.length) {
        optionsTruncated = q.options.length - keptOpts.length;
        truncated = true;
      }
      options = keptOpts.map((o) => {
        const labelRes = boundText(scrubInteractionText(String(o.label ?? '')), MAX_OPTION_LABEL_CHARS);
        if (labelRes.truncated) truncated = true;
        let description: string | undefined;
        if (typeof o.description === 'string' && o.description) {
          const descRes = boundText(scrubInteractionText(o.description), MAX_OPTION_DESC_CHARS);
          if (descRes.truncated) truncated = true;
          description = descRes.text;
        }
        return { label: labelRes.text, ...(description !== undefined && { description }) };
      });
    }

    return {
      ...(header !== undefined && { header }),
      prompt: promptRes.text,
      ...(options !== undefined && { options }),
      multiSelect: q.multiSelect === true,
      allowFreeText: q.allowFreeText !== false,
      ...(optionsTruncated !== undefined && { optionsTruncated }),
    };
  });

  const routedName = typeof event.data.routedTo?.name === 'string' && event.data.routedTo.name
    ? boundText(scrubInteractionText(event.data.routedTo.name), MAX_HEADER_CHARS).text
    : undefined;

  return {
    questions,
    ...(routedName && { routedTo: routedName }),
    ...(rawQuestions.length > keptQuestions.length && { questionsTruncated: rawQuestions.length - keptQuestions.length }),
    ...(truncated && { truncated: true }),
  };
}

/** Summarize one permission_request event into a bounded, secret-scrubbed, strictly read-only structure. */
export function summarizePermissionRequest(
  event: Extract<ChatEvent, { type: 'permission_request' }>,
): PendingPermissionSummary | undefined {
  const data = event.data;
  if (!data || typeof data.title !== 'string' || !data.title) return undefined;
  let truncated = false;
  const titleRes = boundText(scrubStructuredDetail(data.title), MAX_TITLE_CHARS);
  if (titleRes.truncated) truncated = true;

  let description: string | undefined;
  if (typeof data.description === 'string' && data.description) {
    const descRes = boundText(scrubStructuredDetail(data.description), MAX_DESCRIPTION_CHARS);
    if (descRes.truncated) truncated = true;
    if (descRes.text !== titleRes.text) description = descRes.text;
  }

  let reason: string | undefined;
  if (typeof data.reason?.summary === 'string' && data.reason.summary) {
    const reasonRes = boundText(scrubStructuredDetail(data.reason.summary), MAX_REASON_CHARS);
    if (reasonRes.truncated) truncated = true;
    reason = reasonRes.text;
  }

  const detailRes = buildPermissionDetail(data);
  if (detailRes.truncated) truncated = true;

  const toolName = typeof data.toolName === 'string' && data.toolName
    ? boundText(scrubStructuredDetail(data.toolName), MAX_HEADER_CHARS).text
    : undefined;

  return {
    title: titleRes.text,
    ...(toolName && { toolName }),
    ...(description && { description }),
    ...(reason && { reason }),
    ...(detailRes.detail && { detail: detailRes.detail }),
    ...(truncated && { truncated: true }),
  };
}

function capSummariesByBytes<T>(items: readonly T[]): T[] {
  const out: T[] = [];
  let used = 2;
  for (const item of items.slice(0, MAX_PENDING_ITEMS)) {
    const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + (out.length > 0 ? 1 : 0);
    if (out.length > 0 && used + size > MAX_SUMMARY_BYTES) break;
    out.push(item);
    used += size;
  }
  return out;
}

/** Build a bounded, secret-scrubbed pendingQuestions summary list for read-only MCP/Annex consumers. */
export function summarizePendingQuestions(
  events: readonly Extract<ChatEvent, { type: 'question' }>[],
): PendingQuestionSummary[] {
  const summaries = events
    .map((e) => summarizeQuestionEvent(e))
    .filter((s): s is PendingQuestionSummary => s !== undefined);
  return capSummariesByBytes(summaries);
}

/** Build a bounded, secret-scrubbed pendingPermissions summary list for read-only MCP/Annex consumers. */
export function summarizePendingPermissions(
  events: readonly Extract<ChatEvent, { type: 'permission_request' }>[],
): PendingPermissionSummary[] {
  const summaries = events
    .map((e) => summarizePermissionRequest(e))
    .filter((s): s is PendingPermissionSummary => s !== undefined);
  return capSummariesByBytes(summaries);
}
