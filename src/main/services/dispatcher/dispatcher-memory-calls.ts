/**
 * Voice call logs: a memory kind for what was said on a voice call with the
 * Dispatcher. One page per call under `memory/calls/`:
 *
 *   Kind: voice call log
 *   Call: <session id>
 *   Started / Ended: ISO 8601
 *   End reason: <why it ended>
 *   Summary: written | pending | unavailable
 *   Summary attempts: <n>
 *   Retain: keep | retire
 *   Parts: <n>
 *
 *   ## Summary      a few hundred characters that name the call; the index entry
 *   ## Transcript   both speakers, timestamped, already redacted; text only
 *
 * A long transcript continues on `calls/<stem>-part<N>.md` pages so every page
 * stays readable through read_memory. The timeline gets one line per call with
 * the summary and a link to the page, so the summary works as the pointer and
 * the page as the raw log.
 *
 * Retention is the controller's, like the rest of memory: there is no timer.
 * Upkeep lists call pages nobody read among the neglected pages; the
 * controller keeps, merges or retires them, and a page set to
 * `Retain: retire` is moved into `memory/archive/calls/` by upkeep.
 *
 * Nothing here holds audio: every field is text.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { orIfMissing } from '../../util/missing-file';
import { memoryPaths, memorySlug, memoryWrite, readIfExists, relativeMemoryPage, ensureMemoryLayout } from './dispatcher-memory';
import { appendTimeline, dayKey } from './dispatcher-memory-timeline';
import { MAX_MEMORY_PAGE_CHARS } from './dispatcher-memory-reader';
import { withMemoryWork } from './dispatcher-memory-gate';

export const CALLS_DIR = 'calls';
export const CALL_LOG_KIND = 'voice call log';
const CALL_PART_KIND = 'voice call log part';
/** Room left on each page for its header and headings. */
const TRANSCRIPT_CHARS_PER_PAGE = MAX_MEMORY_PAGE_CHARS - 4_000;
/**
 * The most parts a `Parts:` header is believed for. Readers also stop at the
 * first missing part file, so a hand-edited header can't send them looping.
 */
export const MAX_CALL_PARTS = 1_000;
/** A summary is a pointer, not a copy: a few hundred characters. */
export const CALL_SUMMARY_MAX_CHARS = 1_500;
/** Upkeep stops asking for a summary after this many failed tries; the transcript stays. */
export const CALL_SUMMARY_MAX_ATTEMPTS = 5;
export const CALL_SUMMARY_PENDING_TEXT = 'Summary pending: Clubhouse will write it at the next memory upkeep. Read the transcript below for what was said.';
export const CALL_SUMMARY_UNAVAILABLE_TEXT = 'No summary could be written. Read the transcript below for what was said.';
/** Marks a timeline line whose summary is still to come. */
export const CALL_TIMELINE_PENDING = '(summary pending)';

export type CallSpeaker = 'person' | 'voice';
export type CallSummaryState = 'written' | 'pending' | 'unavailable';

export interface CallTurn {
  speaker: CallSpeaker;
  /** ISO 8601. */
  at: string;
  text: string;
}

/** A finished call, already redacted. Text only. */
export interface CallLog {
  callId: string;
  startedAt: string;
  endedAt: string;
  endReason: string;
  turns: CallTurn[];
  unspokenUpdates?: number;
}

export interface CallLogHeader {
  callId: string;
  startedAt: string;
  endedAt: string;
  endReason: string;
  summary: CallSummaryState;
  attempts: number;
  retain: 'keep' | 'retire';
  parts: number;
}

export interface CallLogPage {
  header: CallLogHeader;
  /** Unknown header lines, kept as written. */
  extraHeaders: string[];
  summaryText: string;
  /** Everything after `## Transcript`, as written. */
  transcript: string;
}

/** The local day and time of `iso`, or null when it isn't a time. */
function localTime(iso: string): { day: string; hours: string; minutes: string } | null {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { day: dayKey(at), hours: pad(at.getHours()), minutes: pad(at.getMinutes()) };
}

/** `calls/<YYYY-MM-DD-HHMM>-<call>.md`, by the call's local start time. */
export function callLogPage(log: Pick<CallLog, 'callId' | 'startedAt'>): string {
  const at = localTime(log.startedAt);
  const stamp = at ? `${at.day}-${at.hours}${at.minutes}` : 'undated';
  return `${CALLS_DIR}/${memorySlug(`${stamp}-${log.callId}`)}.md`;
}

function partPage(page: string, part: number): string {
  return `${page.slice(0, -3)}-part${part}.md`;
}

/** One line per turn, its breaks folded so a turn can't open a heading. */
export function renderTranscriptLines(turns: CallTurn[]): string[] {
  return turns
    .map((t) => ({ ...t, text: t.text.replace(/\s*\n\s*/g, ' ').trim() }))
    .filter((t) => t.text)
    .map((t) => `- [${t.at}] ${t.speaker === 'person' ? 'Person' : 'Voice'}: ${t.text}`);
}

/** Lines split into page-sized chunks; a single overlong line is cut into pieces. */
function chunkLines(lines: string[], budget: number): string[][] {
  const chunks: string[][] = [[]];
  let used = 0;
  for (const whole of lines) {
    const pieces: string[] = [];
    for (let i = 0; i < whole.length; i += budget) pieces.push(whole.slice(i, i + budget));
    for (const line of pieces.length ? pieces : ['']) {
      if (used + line.length + 1 > budget && chunks[chunks.length - 1].length) {
        chunks.push([]);
        used = 0;
      }
      chunks[chunks.length - 1].push(line);
      used += line.length + 1;
    }
  }
  return chunks;
}

function durationText(log: Pick<CallLog, 'startedAt' | 'endedAt'>): string {
  const ms = Date.parse(log.endedAt) - Date.parse(log.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.round(ms / 60_000);
  return min < 1 ? 'under a minute' : `${min} min`;
}

export function callTitle(log: Pick<CallLog, 'startedAt' | 'endedAt'>): string {
  const at = localTime(log.startedAt);
  const when = at ? `${at.day} ${at.hours}:${at.minutes}` : 'undated';
  const length = durationText(log);
  return `Voice call ${when}${length ? ` (${length})` : ''}`;
}

/** A single header value can't break the header. */
function headerValue(value: string): string {
  return value.replace(/\s*\n\s*/g, ' ').trim();
}

export function renderCallLogPage(title: string, page: CallLogPage): string {
  const h = page.header;
  const lines = [
    `Kind: ${CALL_LOG_KIND}`,
    `Call: ${headerValue(h.callId)}`,
    `Started: ${headerValue(h.startedAt)}`,
    `Ended: ${headerValue(h.endedAt)}`,
    `End reason: ${headerValue(h.endReason)}`,
    `Summary: ${h.summary}`,
    `Summary attempts: ${h.attempts}`,
    `Retain: ${h.retain}`,
    `Parts: ${h.parts}`,
    ...page.extraHeaders,
  ];
  return `${lines.join('\n')}\n\n# ${title}\n\n## Summary\n\n${page.summaryText.trim()}\n\n## Transcript\n\n${page.transcript.trim()}\n`;
}

const KNOWN_HEADERS = ['Kind', 'Call', 'Started', 'Ended', 'End reason', 'Summary', 'Summary attempts', 'Retain', 'Parts'];

/** What follows a page's `## Transcript` heading, or null without one. */
function transcriptSection(body: string): string | null {
  const at = body.search(/^## Transcript[ \t]*$/m);
  return at >= 0 ? body.slice(at).replace(/^## Transcript[ \t]*\n?/, '').trim() : null;
}

/** A call page, or null when the text isn't one. Hand edits to the body are kept. */
export function parseCallLogPage(text: string): (CallLogPage & { title: string }) | null {
  const at = text.indexOf('\n\n');
  if (at < 0) return null;
  const headers = new Map<string, string>();
  const extraHeaders: string[] = [];
  for (const line of text.slice(0, at).split('\n')) {
    const match = /^([^:]+):[ \t]*(.*)$/.exec(line);
    if (match && KNOWN_HEADERS.includes(match[1])) headers.set(match[1], match[2].trim());
    else extraHeaders.push(line);
  }
  if (headers.get('Kind') !== CALL_LOG_KIND) return null;
  const body = text.slice(at + 2);
  const title = /^# (.*)$/m.exec(body)?.[1]?.trim() ?? 'Voice call';
  const summaryAt = body.search(/^## Summary[ \t]*$/m);
  const transcriptAt = body.search(/^## Transcript[ \t]*$/m);
  const summaryText = summaryAt >= 0
    ? body.slice(summaryAt, transcriptAt > summaryAt ? transcriptAt : undefined).replace(/^## Summary[ \t]*\n?/, '').trim()
    : '';
  const state = headers.get('Summary');
  const attempts = Number(headers.get('Summary attempts') ?? '0');
  const parts = Number(headers.get('Parts') ?? '1');
  return {
    title,
    header: {
      callId: headers.get('Call') ?? '',
      startedAt: headers.get('Started') ?? '',
      endedAt: headers.get('Ended') ?? '',
      endReason: headers.get('End reason') ?? '',
      summary: state === 'written' || state === 'unavailable' ? state : 'pending',
      attempts: Number.isInteger(attempts) && attempts >= 0 ? attempts : 0,
      retain: headers.get('Retain')?.toLowerCase() === 'retire' ? 'retire' : 'keep',
      parts: Number.isInteger(parts) && parts >= 1 ? Math.min(parts, MAX_CALL_PARTS) : 1,
    },
    extraHeaders,
    summaryText,
    transcript: transcriptSection(body) ?? '',
  };
}

/** A summary as it is kept: one paragraph, at most CALL_SUMMARY_MAX_CHARS. */
export function boundCallSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > CALL_SUMMARY_MAX_CHARS ? `${flat.slice(0, CALL_SUMMARY_MAX_CHARS - 1).trimEnd()}…` : flat;
}

function timelineText(title: string, summary: string | null): string {
  return summary ? `${title}: ${summary}` : `${title} ${CALL_TIMELINE_PENDING}`;
}

export interface WriteCallLogResult {
  page: string;
  parts: string[];
}

/**
 * Store a finished call: its page (and parts), then its timeline line. A
 * summary given here is written at once; without one the page says the
 * summary is pending and upkeep asks again.
 */
export function writeCallLog(log: CallLog, summary: string | null, root?: string): Promise<WriteCallLogResult> {
  return withMemoryWork(() => writeCallLogNow(log, summary, root));
}

async function writeCallLogNow(log: CallLog, summary: string | null, root?: string): Promise<WriteCallLogResult> {
  const paths = await ensureMemoryLayout(root);
  const page = callLogPage(log);
  const chunks = chunkLines(renderTranscriptLines(log.turns), TRANSCRIPT_CHARS_PER_PAGE);
  const title = callTitle(log);
  const parts: string[] = [];
  for (let i = 1; i < chunks.length; i++) {
    const part = partPage(page, i + 1);
    parts.push(part);
    const text = [
      `Kind: ${CALL_PART_KIND}`,
      `Call: ${headerValue(log.callId)}`,
      `Part: ${i + 1} of ${chunks.length}`,
      '',
      `# ${title}, part ${i + 1}`,
      '',
      `Summary and part 1: [${path.posix.basename(page)}](${path.posix.basename(page)})`,
      '',
      '## Transcript',
      '',
      chunks[i].join('\n'),
      '',
    ].join('\n');
    await memoryWrite(part, text, 'voice call log', paths.root);
  }
  const more = parts.length
    ? `\n\nThe transcript continues on ${parts.map((p) => `[${path.posix.basename(p)}](${path.posix.basename(p)})`).join(', ')}.`
    : '';
  const bounded = summary ? boundCallSummary(summary) : null;
  const text = renderCallLogPage(title, {
    header: {
      callId: log.callId,
      startedAt: log.startedAt,
      endedAt: log.endedAt,
      endReason: log.endReason,
      summary: bounded ? 'written' : 'pending',
      // Counted when a try's outcome is recorded (recordCallSummary).
      attempts: 0,
      retain: 'keep',
      parts: chunks.length,
    },
    extraHeaders: log.unspokenUpdates ? [`Updates not spoken: ${log.unspokenUpdates}; still in chat or Needs you`] : [],
    summaryText: bounded ?? CALL_SUMMARY_PENDING_TEXT,
    transcript: `${chunks[0].join('\n') || '_Nothing was said._'}${more}`,
  });
  await memoryWrite(page, text, 'voice call log', paths.root);
  const ended = new Date(log.endedAt);
  await appendTimeline({
    at: Number.isFinite(ended.getTime()) ? ended : new Date(),
    text: timelineText(title, bounded),
    transcript: `../${page}`,
  }, paths.root);
  return { page, parts };
}

/** A call's part files that exist. Numbered from 2 with no gaps: stops at the first missing one, whatever the header says. */
async function storedParts(base: string, page: string, log: CallLogPage): Promise<Array<{ page: string; text: string }>> {
  const parts: Array<{ page: string; text: string }> = [];
  for (let part = 2; part <= log.header.parts; part++) {
    const name = partPage(page, part);
    const text = await readIfExists(path.join(base, name));
    if (text === null) break;
    parts.push({ page: name, text });
  }
  return parts;
}

/** A call page's whole transcript, its parts included, for a summary retry. */
export async function readCallTranscript(page: string, root?: string): Promise<{ log: CallLogPage & { title: string }; transcript: string } | null> {
  const base = memoryPaths(root).root;
  const text = await readIfExists(path.join(base, page));
  const log = text === null ? null : parseCallLogPage(text);
  if (!log) return null;
  const pieces = [log.transcript.replace(/\n\nThe transcript continues on [^\n]*$/, '')];
  for (const part of await storedParts(base, page, log)) {
    const transcript = transcriptSection(part.text);
    if (transcript !== null) pieces.push(transcript);
  }
  return { log, transcript: pieces.join('\n') };
}

/** Call pages in memory (not archived), parts excluded. */
export async function listCallLogPages(root?: string): Promise<string[]> {
  const dir = path.join(memoryPaths(root).root, CALLS_DIR);
  const names = await orIfMissing(fsp.readdir(dir), []);
  return names.filter((n) => n.endsWith('.md') && !/-part\d+\.md$/.test(n)).sort().map((n) => `${CALLS_DIR}/${n}`);
}

async function storedCallLogs(root?: string): Promise<Array<{ page: string; log: CallLogPage }>> {
  const out: Array<{ page: string; log: CallLogPage }> = [];
  for (const page of await listCallLogPages(root)) {
    const log = parseCallLogPage((await readIfExists(path.join(memoryPaths(root).root, page))) ?? '');
    if (log) out.push({ page, log });
  }
  return out;
}

/** Call pages whose summary is still pending, oldest first. */
export async function pendingCallSummaries(root?: string): Promise<string[]> {
  return (await storedCallLogs(root))
    .filter(({ log }) => log.header.summary === 'pending' && log.header.retain === 'keep')
    .map(({ page }) => page);
}

/** Call pages the controller set to `Retain: retire`, with their parts. */
export async function retiredCallLogs(root?: string): Promise<Array<{ page: string; parts: string[] }>> {
  const base = memoryPaths(root).root;
  const out: Array<{ page: string; parts: string[] }> = [];
  for (const { page, log } of await storedCallLogs(root)) {
    if (log.header.retain === 'retire') out.push({ page, parts: (await storedParts(base, page, log)).map((part) => part.page) });
  }
  return out;
}

/**
 * Record the outcome of a summary try on a pending page: the summary, or one
 * more failed attempt (unavailable after CALL_SUMMARY_MAX_ATTEMPTS). Returns
 * the new state, or null when the page is gone or no longer pending.
 */
export function recordCallSummary(
  page: string, summary: string | null, root?: string, options: { countAttempt?: boolean } = {},
): Promise<CallSummaryState | null> {
  // It looks for the page itself, so one held by a reset finds nothing to write.
  return withMemoryWork(() => recordCallSummaryNow(page, summary, root, options), { afterReset: 'run' });
}

async function recordCallSummaryNow(
  page: string, summary: string | null, root: string | undefined, options: { countAttempt?: boolean },
): Promise<CallSummaryState | null> {
  const countAttempt = options.countAttempt ?? true;
  const base = memoryPaths(root).root;
  // Set inside the write callback; cast so the later checks aren't narrowed to null.
  let state = null as CallSummaryState | null;
  let title = '';
  const bounded = summary ? boundCallSummary(summary) : null;
  // Retired or forgotten while the helper ran: never bring the page back.
  if ((await readIfExists(path.join(base, page))) === null) return null;
  await memoryWrite(page, (previous) => {
    const log = previous === null ? null : parseCallLogPage(previous);
    if (!log || log.header.summary !== 'pending') return previous ?? '';
    title = log.title;
    const attempts = log.header.attempts + (countAttempt ? 1 : 0);
    state = bounded ? 'written' : attempts >= CALL_SUMMARY_MAX_ATTEMPTS ? 'unavailable' : 'pending';
    return renderCallLogPage(log.title, {
      ...log,
      header: { ...log.header, summary: state, attempts },
      summaryText: bounded ?? (state === 'unavailable' ? CALL_SUMMARY_UNAVAILABLE_TEXT : log.summaryText),
    });
  }, 'voice call summary', base);
  if (state === 'written' && bounded) await updateTimelineSummary(page, title, bounded, base);
  return state;
}

/** Replace a pending timeline line for the call with its summary, wherever the line has rolled to. */
async function updateTimelineSummary(page: string, title: string, summary: string, root: string): Promise<void> {
  const dir = memoryPaths(root).timeline;
  const names = await orIfMissing(fsp.readdir(dir), []);
  const link = `](../${page})`;
  const pending = timelineText(title, null);
  for (const name of names.filter((n) => n.endsWith('.md'))) {
    const file = path.join(dir, name);
    const text = await readIfExists(file);
    if (!text?.includes(link) || !text.includes(pending)) continue;
    await memoryWrite(relativeMemoryPage(file, root), (current) => (current ?? '')
      .split('\n')
      .map((line) => (line.includes(link) && line.includes(pending) ? line.replace(pending, timelineText(title, summary)) : line))
      .join('\n'), 'voice call summary', root);
  }
}
