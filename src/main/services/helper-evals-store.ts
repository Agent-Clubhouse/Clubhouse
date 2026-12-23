/** Device-local, deterministic lifecycle capture (#5937). No model calls or content telemetry. */
import { randomUUID } from 'crypto';
import fs, { constants } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  HELPER_ARTIFACT_KINDS,
  HELPER_CLOSEOUT_MAX_ARTIFACTS,
  HELPER_CLOSEOUT_MAX_BYTES,
  HELPER_CLOSEOUT_MAX_ITEM_CHARS,
  HELPER_CLOSEOUT_MAX_LIST_ITEMS,
  HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS,
  HELPER_CLOSEOUT_MAX_SUMMARY_CHARS,
  HELPER_EVAL_SCHEMA_VERSION,
  type HelperArtifactKind,
  type HelperArtifactRef,
  type HelperCloseoutInput,
  type HelperCloseoutWriteResult,
  type HelperEvalIndexEntry,
  type HelperLifecycleEvalRecord,
  type HelperRoutingSnapshot,
  type HelperVerdict,
} from '../../shared/helper-evals';
import type { HelperDecisionRecord, HelperSpawnResult, HelperTaskProfile } from '../../shared/telemetry/helper-usage-contract';
import type { HelperDisposeChecks, HelperHandoff } from '../../shared/types';
import { getBaseDirPath } from './base-dir';
import { applyHelperUsage, type HelperUsageReading } from './helper-evals-usage';
import { appLog } from './log-service';
import { ensureContainedPrivateDir, isPathContainedIn, validateScribeId, verifyExistingContainedDir } from './scribe/scribe-paths';
import { scrubScribeText, scrubScribeValue } from './scribe/scribe-scrubber';
import { sameExactFileIdentity, type ExactFileIdentity } from '../util/exact-file-identity';

export const DEFAULT_HELPER_EVAL_RETENTION_DAYS = 90;
export const DEFAULT_HELPER_EVAL_MAX_RECORDS = 5_000;
export const HELPER_EVAL_MAX_REROUTES = 16;
export const HELPER_EVAL_MAX_RECORD_BYTES = 256 * 1024;
export const HELPER_EVAL_MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
export const HELPER_EVAL_MAX_SEGMENT_LINES = 10_000;
export const HELPER_EVAL_MAX_REDUNDANT_SNAPSHOTS = 32;
const REPLAY_CHUNK_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
const SEGMENT_RE = /^records-\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLOSEOUT_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.md$/i;
const ARTIFACT_KIND_LABELS: Record<HelperArtifactKind, string> = {
  pr: 'PR',
  commit: 'Commit',
  branch: 'Branch',
  issue: 'Issue',
  artifact: 'Artifact',
};

export interface HelperEvalsStoreOptions {
  baseDir?: string;
  now?: () => number;
  retentionDays?: number;
  maxRecords?: number;
  /** Optional smaller segment budget; the hard 16 MiB replay ceiling cannot be raised. */
  segmentMaxBytes?: number;
}

export interface StartHelperEvalInput {
  helperId: string;
  parentAgentId: string;
  projectId: string | null;
  crossProject: boolean;
  task: string;
  taskProfile?: HelperTaskProfile;
  difficulty?: HelperRoutingSnapshot['requested']['difficulty'];
  templateId?: string;
  addedParts?: string[];
  removedParts?: string[];
  accessLevel?: string;
  decision: HelperDecisionRecord;
}

/** What only the parent knows about the review, given at hand_off. Left out: unknown. */
export interface HelperHandoffReview {
  reviewRounds?: number;
  verdict?: HelperVerdict;
}

/** Capture URL spans before path stripping, with balanced URL/Markdown delimiters. */
export function httpUrlSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const starts = /https?:\/\//gi;
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const contentStart = starts.lastIndex;
    let end = contentStart;
    let parentheses = 0;
    let brackets = 0;
    while (end < text.length) {
      const char = text[end];
      if (/[\s<>"'`\\{}]/.test(char) || (char === ')' && parentheses === 0) || (char === ']' && brackets === 0)) break;
      if (char === '(') parentheses++;
      else if (char === ')') parentheses--;
      else if (char === '[') brackets++;
      else if (char === ']') brackets--;
      end++;
    }
    starts.lastIndex = end;
    // Balanced closing parentheses/brackets belong to the URL; unmatched
    // Markdown closers already stopped the scan. Commas/semicolons are legal
    // internally, while sentence/emphasis punctuation at the end is external.
    while (end > contentStart && /[.,;:!?*_~]/.test(text[end - 1])) end--;
    if (end > contentStart) spans.push({ start: match.index, end });
  }
  return spans;
}

function stripLocalPathsWithCount(text: string): { text: string; count: number } {
  let count = 0;
  const cleaned = text.replace(
    /(?:(^|[\s[\](){}:;,"'`=<>*_~])(?:(?:file:\/\/)?\/+|[A-Za-z]:[\\/]|\\\\|~[\\/])|\/(?:Users|home|root|private|tmp|var|Volumes|mnt)\b|[A-Za-z]:[\\/])[^\s<>"'`[\](){};,]*/gi,
    (_match, prefix: string | undefined) => {
      count++;
      return `${prefix ?? ''}[local-path]`;
    },
  );
  return { text: cleaned, count };
}

/** Bound before regexes, scrub secrets, then strip paths outside complete HTTP(S) spans. */
export function cleanHelperEvalText(value: string, maxChars: number): { text: string; redactionCount: number } {
  const bounded = value.slice(0, 32_768);
  const scrubbed = scrubScribeText(bounded, { maxChars, mode: 'structured' });
  const text = scrubbed.text;
  const spans = httpUrlSpans(text);
  const pieces: string[] = [];
  let cursor = 0;
  let pathRedactions = 0;
  for (const { start, end } of spans) {
    const stripped = stripLocalPathsWithCount(text.slice(cursor, start));
    pathRedactions += stripped.count;
    pieces.push(stripped.text, text.slice(start, end));
    cursor = end;
  }
  const tail = stripLocalPathsWithCount(text.slice(cursor));
  pathRedactions += tail.count;
  pieces.push(tail.text);
  // Original URL slices are restored directly, without collision-prone textual
  // placeholders. Secrets were scrubbed before any span was protected.
  return {
    text: pieces.join('').slice(0, maxChars),
    redactionCount: scrubbed.redactionCount + pathRedactions,
  };
}

function cleanText(value: string, maxChars: number): string {
  return cleanHelperEvalText(value, maxChars).text;
}

/** Scribe's recursive secret rules plus local-path stripping, without changing Scribe. */
function cleanValue<T>(value: T): T {
  const scrubbed = scrubScribeValue(value, { maxStringChars: 2_000, logCounter: false }).value;
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') return cleanText(node, 2_000);
    if (Array.isArray(node)) return node.map(visit);
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, visit(v)]));
    return node;
  };
  return visit(scrubbed) as T;
}

function safeId(id: string, label: string): string {
  validateScribeId(id, label);
  if (cleanText(id, 128) !== id) throw new Error('Sensitive helper eval identifier refused');
  return id;
}

export function helperRoutingSnapshot(
  decision: HelperDecisionRecord,
  event: HelperRoutingSnapshot['event'],
  taskProfile: HelperTaskProfile = decision.taskProfile ?? 'unspecified',
): HelperRoutingSnapshot {
  const chosen = decision.candidates.find((c) => c.chosen);
  return cleanValue({
    decisionId: decision.decisionId,
    atMs: decision.decidedAtMs,
    event,
    mode: decision.mode,
    policyVersion: decision.policyVersion,
    mappingRevision: decision.mappingRevision,
    mappingFingerprint: decision.mappingFingerprint,
    requested: { ...decision.requested, taskProfile },
    resolved: { ...decision.resolved, ...(chosen?.pool && { pool: chosen.pool }) },
    reason: decision.reason,
    fallback: decision.fallback,
    budgetMode: decision.settings?.autoBudgetMode ?? chosen?.autoBudget?.mode,
    pacingUrgency: chosen?.pacing?.urgency,
    pacingPromoted: chosen?.pacing?.promoted,
  });
}

/** Extract only bounded, scrubbed references; no local absolute file references. */
export function helperArtifactRefs(note: string, supplied: HelperArtifactRef[] = []): HelperArtifactRef[] {
  const text = cleanText(note, 2_000);
  const refs: HelperArtifactRef[] = [];
  for (const match of text.matchAll(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(pull|issues)\/\d+\b/g)) {
    refs.push({ kind: match[1] === 'pull' ? 'pr' : 'issue', ref: match[0] });
  }
  for (const match of text.matchAll(/\b[0-9a-f]{7,64}\b/gi)) refs.push({ kind: 'commit', ref: match[0].toLowerCase() });
  for (const match of text.matchAll(/\bbranch\s*[:=]?\s*[`"']?([A-Za-z0-9][A-Za-z0-9._/-]{0,127})/gi)) {
    refs.push({ kind: 'branch', ref: match[1] });
  }
  for (const artifact of supplied.slice(0, 20)) {
    const ref = cleanText(artifact.ref, 500);
    if (!ref || ref.includes('[local-path]') || ref.includes('[REDACTED:')
      || path.posix.isAbsolute(ref) || path.win32.isAbsolute(ref) || ref.split(/[\\/]/).includes('..')) continue;
    refs.push({ kind: artifact.kind, ref });
  }
  return refs.filter((ref, i) => refs.findIndex((other) => other.kind === ref.kind && other.ref === ref.ref) === i).slice(0, 20);
}

function boundRouting(record: HelperLifecycleEvalRecord): void {
  if (record.routing[0]?.event !== 'start' || record.routing.slice(1).some((r) => r.event !== 'wake_reroute')) {
    throw new Error('Invalid helper eval routing history');
  }
  const observed = record.routing.length - 1;
  const total = Math.max(record.totalReroutes ?? observed + (record.routingTruncated ?? 0), observed);
  if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(record.routingTruncated ?? 0)
    || (record.routingTruncated ?? 0) < 0 || (record.routingTruncated ?? 0) > total) throw new Error('Invalid helper eval routing counters');
  const recent = record.routing.slice(1).slice(-HELPER_EVAL_MAX_REROUTES);
  record.routing = [record.routing[0], ...recent];
  record.totalReroutes = total;
  record.routingTruncated = Math.max(record.routingTruncated ?? 0, total - recent.length);
}

function segmentFor(record: HelperLifecycleEvalRecord): string {
  return `records-${new Date(record.execution.createdAtMs).toISOString().slice(0, 7)}.jsonl`;
}

function statusFor(record: HelperLifecycleEvalRecord): HelperEvalIndexEntry['status'] {
  if (record.execution.disposedAtMs === null) return 'active';
  if (record.outcome.dispose?.forced) return 'disposed_forced';
  return record.outcome.handoff ? 'completed' : 'abandoned';
}

function outcomeLabelFor(record: HelperLifecycleEvalRecord): string {
  if (record.outcome.handoff) {
    if (record.outcome.dispose) {
      return `${record.outcome.handoff.how} (${record.outcome.dispose.forced ? 'forced disposal' : 'clean disposal'})`;
    }
    return `${record.outcome.handoff.how} (pre-disposal)`;
  }
  return record.outcome.runOutcome === 'unknown' ? 'in progress' : record.outcome.runOutcome;
}

function sanitizeCloseoutList(
  items: readonly string[] | undefined,
  label: string,
): { items: string[]; redactionCount: number } {
  if (items === undefined) return { items: [], redactionCount: 0 };
  if (!Array.isArray(items)) throw new Error(`${label} must be an array of strings`);
  if (items.length > HELPER_CLOSEOUT_MAX_LIST_ITEMS) {
    throw new Error(`${label} exceeds maximum of ${HELPER_CLOSEOUT_MAX_LIST_ITEMS} items`);
  }
  const cleaned: string[] = [];
  let redactionCount = 0;
  for (const raw of items) {
    if (typeof raw !== 'string') throw new Error(`${label} items must be strings`);
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const singleLine = trimmed.replace(/[\r\n]+/g, ' ');
    const result = cleanHelperEvalText(singleLine, HELPER_CLOSEOUT_MAX_ITEM_CHARS);
    redactionCount += result.redactionCount;
    if (result.text.trim()) cleaned.push(result.text.trim());
  }
  return { items: cleaned, redactionCount };
}

function renderCloseoutMarkdown(params: {
  record: HelperLifecycleEvalRecord;
  summary: string;
  artifacts: readonly HelperArtifactRef[];
  learnings: readonly string[];
  gotchas: readonly string[];
  reviewRounds: number | null;
  reviewNotes: readonly string[];
}): string {
  const lines: string[] = [
    `# Helper Closeout: ${params.record.evalId}`,
    `- **Task Profile:** ${params.record.mission.taskProfile} | **Difficulty:** ${params.record.mission.difficulty ?? 'unspecified'}`,
    `- **Outcome:** ${outcomeLabelFor(params.record)}`,
  ];
  if (params.reviewRounds !== null) {
    lines.push(`- **Review Rounds:** ${params.reviewRounds}`);
  }
  if (params.artifacts.length > 0) {
    lines.push('', '## Links & Artifacts');
    for (const artifact of params.artifacts) {
      lines.push(`- ${ARTIFACT_KIND_LABELS[artifact.kind]}: ${artifact.ref}`);
    }
  }
  lines.push('', '## Summary', params.summary);
  if (params.learnings.length > 0) {
    lines.push('', '## Learnings');
    for (const item of params.learnings) lines.push(`- ${item}`);
  }
  if (params.gotchas.length > 0) {
    lines.push('', '## Gotchas');
    for (const item of params.gotchas) lines.push(`- ${item}`);
  }
  if (params.reviewNotes.length > 0) {
    lines.push('', '## Review Feedback');
    for (const note of params.reviewNotes) lines.push(`- ${note}`);
  }
  return `${lines.join('\n')}\n`;
}

/** The count was given before the helper was last woken, so it leaves out the work since. */
function reviewRoundsStale({ outcome, execution }: HelperLifecycleEvalRecord): boolean {
  return typeof outcome.reviewRounds === 'number' && (outcome.reviewRoundsWakeCount ?? 0) < execution.wakeCount;
}

/** One writer per base directory in the main process. JSONL is authoritative after a crash. */
export class HelperEvalsStore {
  readonly root: string;
  readonly closeoutsRoot: string;
  private readonly baseDir: string;
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly maxRecords: number;
  private readonly segmentMaxBytes: number;
  private segmentLines = new Map<string, number>();
  private tail: Promise<void> = Promise.resolve();
  private loaded = false;
  private records = new Map<string, HelperLifecycleEvalRecord>();
  private rootIdentity?: ExactFileIdentity;
  private closeoutsIdentity?: ExactFileIdentity;

  constructor(options: HelperEvalsStoreOptions = {}) {
    this.baseDir = path.resolve(options.baseDir ?? getBaseDirPath());
    this.root = path.join(this.baseDir, 'helper-evals');
    this.closeoutsRoot = path.join(this.root, 'closeouts');
    this.now = options.now ?? Date.now;
    this.retentionMs = (options.retentionDays ?? DEFAULT_HELPER_EVAL_RETENTION_DAYS) * DAY_MS;
    this.maxRecords = options.maxRecords ?? DEFAULT_HELPER_EVAL_MAX_RECORDS;
    this.segmentMaxBytes = options.segmentMaxBytes ?? HELPER_EVAL_MAX_SEGMENT_BYTES;
    if (!Number.isFinite(this.retentionMs) || this.retentionMs < 0 || !Number.isSafeInteger(this.maxRecords) || this.maxRecords < 1) {
      throw new Error('Invalid helper eval retention configuration');
    }
    if (!Number.isSafeInteger(this.segmentMaxBytes) || this.segmentMaxBytes < 1_024 || this.segmentMaxBytes > HELPER_EVAL_MAX_SEGMENT_BYTES) {
      throw new Error('Invalid helper eval segment byte limit');
    }
  }

  private file(name: string): string {
    validateScribeId(name, 'helper eval filename');
    const file = path.join(this.root, name);
    if (!isPathContainedIn(this.root, file)) throw new Error('Helper eval path escapes storage root');
    return file;
  }

  /** Check storage-root ancestry, both canonical and lexical, before any mkdir/write/read. */
  private async assertOutsideGitWorktree(targetPath: string = this.root): Promise<void> {
    let ancestor = targetPath;
    const missing: string[] = [];
    let canonical = targetPath;
    while (true) {
      const resolved = await fsp.realpath(ancestor).catch((err: NodeJS.ErrnoException): undefined => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      });
      if (resolved) { canonical = path.join(resolved, ...missing.reverse()); break; }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new Error('Helper eval base directory cannot be resolved');
      missing.push(path.basename(ancestor));
      ancestor = parent;
    }
    const checked = new Set<string>();
    for (const base of [targetPath, canonical]) {
      for (let cursor = base; !checked.has(cursor); cursor = path.dirname(cursor)) {
        checked.add(cursor);
        const marker = await fsp.lstat(path.join(cursor, '.git')).catch((err: NodeJS.ErrnoException): undefined => {
          if (err.code === 'ENOENT') return undefined;
          throw err;
        });
        if (marker) throw new Error('Helper eval storage must be outside every git worktree');
        if (path.dirname(cursor) === cursor) break;
      }
    }
  }

  private async verifyRoot(): Promise<void> {
    await this.assertOutsideGitWorktree();
    const identity = await verifyExistingContainedDir(this.baseDir, this.root);
    if (!sameExactFileIdentity(identity, this.rootIdentity)) throw new Error('Helper eval directory identity changed');
  }

  private closeoutFile(name: string): string {
    validateScribeId(name, 'helper eval closeout filename');
    if (!CLOSEOUT_FILE_RE.test(name)) throw new Error('Invalid helper eval closeout filename');
    const file = path.join(this.closeoutsRoot, name);
    if (!isPathContainedIn(this.closeoutsRoot, file) || !isPathContainedIn(this.root, file)) {
      throw new Error('Helper eval closeout path escapes closeouts root');
    }
    return file;
  }

  private async ensureCloseoutsDir(): Promise<void> {
    await this.verifyRoot();
    await this.assertOutsideGitWorktree(this.closeoutsRoot);
    const identity = await ensureContainedPrivateDir(this.root, this.closeoutsRoot);
    if (this.closeoutsIdentity && !sameExactFileIdentity(identity, this.closeoutsIdentity)) {
      throw new Error('Helper eval closeouts directory identity changed');
    }
    this.closeoutsIdentity = identity;
    await this.assertOutsideGitWorktree(this.closeoutsRoot);
  }

  private async verifyCloseoutsDir(): Promise<void> {
    await this.verifyRoot();
    await this.assertOutsideGitWorktree(this.closeoutsRoot);
    const identity = await verifyExistingContainedDir(this.root, this.closeoutsRoot);
    if (this.closeoutsIdentity && !sameExactFileIdentity(identity, this.closeoutsIdentity)) {
      throw new Error('Helper eval closeouts directory identity changed');
    }
    this.closeoutsIdentity = identity;
  }

  private async closeoutStat(name: string) {
    await this.verifyCloseoutsDir();
    const stat = await fsp.lstat(this.closeoutFile(name), { bigint: true }).catch((err: NodeJS.ErrnoException): undefined => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (stat && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n)) throw new Error('Unsafe helper eval closeout file');
    return stat;
  }

  private async atomicWriteCloseout(name: string, body: string): Promise<void> {
    const byteLength = Buffer.byteLength(body, 'utf8');
    if (byteLength > HELPER_CLOSEOUT_MAX_BYTES) {
      throw new Error('Helper closeout exceeds 16 KiB UTF-8 size cap');
    }
    await this.ensureCloseoutsDir();
    await this.closeoutStat(name);
    const tempName = `${name}.${randomUUID()}.tmp`;
    validateScribeId(tempName, 'helper eval closeout temporary filename');
    const tempPath = path.join(this.closeoutsRoot, tempName);
    if (!isPathContainedIn(this.closeoutsRoot, tempPath) || !isPathContainedIn(this.root, tempPath)) {
      throw new Error('Helper eval closeout path escapes closeouts root');
    }
    const targetPath = this.closeoutFile(name);
    const handle = await fs.promises.open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      try {
        await this.verifyCloseoutsDir();
        await handle.writeFile(body, 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      await this.closeoutStat(name);
      await this.verifyCloseoutsDir();
      await fsp.rename(tempPath, targetPath);
    } finally {
      await this.verifyCloseoutsDir();
      await fsp.unlink(tempPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
  }

  private async fileStat(name: string) {
    await this.verifyRoot();
    const stat = await fsp.lstat(this.file(name), { bigint: true }).catch((err: NodeJS.ErrnoException): undefined => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (stat && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n)) throw new Error('Unsafe helper eval file');
    return stat;
  }

  /** Stream bounded byte chunks/lines; never readFile/split an entire monthly segment. */
  private async *replayLines(name: string): AsyncGenerator<{ line: string; terminated: boolean }> {
    const expected = await this.fileStat(name);
    if (!expected) return;
    if (expected.size > BigInt(this.segmentMaxBytes)) throw new Error('Helper eval segment exceeds byte limit');
    const handle = await fs.promises.open(this.file(name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = await handle.stat({ bigint: true });
      if (!sameExactFileIdentity(expected, actual) || actual.nlink !== 1n) throw new Error('Helper eval file identity changed');
      if (actual.size > BigInt(this.segmentMaxBytes)) throw new Error('Helper eval segment exceeds byte limit');
      await this.verifyRoot();
      const buffer = Buffer.alloc(REPLAY_CHUNK_BYTES);
      let pending: Buffer = Buffer.alloc(0);
      let totalBytes = 0;
      let lineCount = 0;
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        totalBytes += bytesRead;
        if (totalBytes > this.segmentMaxBytes) throw new Error('Helper eval segment exceeds byte limit');
        const chunk = buffer.subarray(0, bytesRead);
        let start = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          if (++lineCount > HELPER_EVAL_MAX_SEGMENT_LINES) throw new Error('Helper eval segment exceeds line limit');
          if (pending.length + end - start > HELPER_EVAL_MAX_RECORD_BYTES) throw new Error('Helper eval record exceeds byte limit');
          const line = Buffer.concat([pending, chunk.subarray(start, end)]).toString('utf8');
          pending = Buffer.alloc(0);
          start = end + 1;
          yield { line, terminated: true };
        }
        if (pending.length + chunk.length - start > HELPER_EVAL_MAX_RECORD_BYTES) throw new Error('Helper eval record exceeds byte limit');
        pending = Buffer.concat([pending, chunk.subarray(start)]);
      }
      if (pending.length) {
        if (++lineCount > HELPER_EVAL_MAX_SEGMENT_LINES) throw new Error('Helper eval segment exceeds line limit');
        yield { line: pending.toString('utf8'), terminated: false };
      }
    } finally { await handle.close(); }
  }

  private async atomicWrite(name: string, body: string): Promise<void> {
    await this.fileStat(name);
    const temporary = `${name}.${randomUUID()}.tmp`;
    const handle = await fs.promises.open(this.file(temporary), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      try {
        await this.verifyRoot();
        await handle.writeFile(body, 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      await this.fileStat(name);
      await this.verifyRoot();
      await fsp.rename(this.file(temporary), this.file(name));
    } finally {
      await this.verifyRoot();
      await fsp.unlink(this.file(temporary)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
  }

  private serialize(record: HelperLifecycleEvalRecord): string {
    const body = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(body, 'utf8') > Math.min(HELPER_EVAL_MAX_RECORD_BYTES, this.segmentMaxBytes)) {
      throw new Error('Helper eval record exceeds byte limit');
    }
    return body;
  }

  private async append(record: HelperLifecycleEvalRecord): Promise<void> {
    const name = segmentFor(record);
    const body = this.serialize(record);
    const expected = await this.fileStat(name);
    const liveCount = [...this.records.values()].filter((r) => segmentFor(r) === name).length + (this.records.has(record.helperId) ? 0 : 1);
    const nextLines = (this.segmentLines.get(name) ?? 0) + 1;
    if ((expected?.size ?? 0n) + BigInt(Buffer.byteLength(body, 'utf8')) > BigInt(this.segmentMaxBytes)
      || nextLines - liveCount > HELPER_EVAL_MAX_REDUNDANT_SNAPSHOTS || nextLines > HELPER_EVAL_MAX_SEGMENT_LINES) {
      // Upsert the pending snapshot into the compacted segment without first
      // appending beyond the hard byte/line ceiling. Failures force a replay.
      this.records.set(record.helperId, record);
      await this.compact(name);
      return;
    }
    const handle = await fs.promises.open(this.file(name), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const actual = await handle.stat({ bigint: true });
      const opened = await this.fileStat(name);
      if (!actual.isFile() || actual.nlink !== 1n || !sameExactFileIdentity(opened, actual)
        || (expected && !sameExactFileIdentity(expected, actual))) throw new Error('Unsafe helper eval append target');
      if (actual.size + BigInt(Buffer.byteLength(body, 'utf8')) > BigInt(this.segmentMaxBytes)) throw new Error('Helper eval segment exceeds byte limit');
      await this.verifyRoot();
      await handle.writeFile(body, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    this.records.set(record.helperId, record);
    this.segmentLines.set(name, nextLines);
  }

  private async writeIndex(): Promise<void> {
    const index = Object.create(null) as Record<string, HelperEvalIndexEntry>;
    for (const record of this.records.values()) index[record.helperId] = { evalId: record.evalId, segment: segmentFor(record), status: statusFor(record) };
    await this.atomicWrite('index.json', `${JSON.stringify(index)}\n`);
  }

  private async compact(segment: string): Promise<void> {
    const records = [...this.records.values()].filter((r) => segmentFor(r) === segment)
      .sort((a, b) => a.execution.createdAtMs - b.execution.createdAtMs);
    // Keep at most one segment budget of serialized strings in memory. If
    // live lifecycles alone exceed it, evict oldest ones (the same FIFO rule).
    const lines: string[] = [];
    let bytes = 0;
    let first = 0;
    for (const record of records) {
      const line = this.serialize(record);
      bytes += Buffer.byteLength(line, 'utf8');
      lines.push(line);
      while (bytes > this.segmentMaxBytes || lines.length - first > HELPER_EVAL_MAX_SEGMENT_LINES) {
        bytes -= Buffer.byteLength(lines[first], 'utf8');
        lines[first] = '';
        this.records.delete(records[first].helperId);
        first++;
      }
    }
    const kept = lines.length - first;
    if (kept) await this.atomicWrite(segment, lines.slice(first).join(''));
    else {
      const existing = await this.fileStat(segment);
      if (existing) await fsp.unlink(this.file(segment));
    }
    this.segmentLines.set(segment, kept);
  }

  private evictRecords(): Set<string> {
    const oldest = [...this.records.values()].sort((a, b) => a.execution.createdAtMs - b.execution.createdAtMs);
    const changed = new Set<string>();
    for (const record of oldest) {
      if (record.execution.createdAtMs >= this.now() - this.retentionMs && this.records.size <= this.maxRecords) break;
      this.records.delete(record.helperId);
      changed.add(segmentFor(record));
    }
    return changed;
  }

  private async prune(): Promise<void> {
    // Whole expired monthly segments are deleted FIFO; compact only the boundary
    // segment when a day/count limit falls within a month (including >5,000 starts).
    for (const segment of [...this.evictRecords()].sort()) await this.compact(segment);
  }

  private async initialize(): Promise<void> {
    if (this.loaded) { await this.verifyRoot(); return; }
    await this.assertOutsideGitWorktree();
    this.rootIdentity = await ensureContainedPrivateDir(this.baseDir, this.root);
    this.closeoutsIdentity = undefined;
    this.records.clear();
    this.segmentLines.clear();
    await this.fileStat('index.json'); // Refuse symlinks even when rebuilding an index.
    const segments = (await fsp.readdir(this.root)).filter((name) => SEGMENT_RE.test(name)).sort();
    const compact = new Set<string>();
    for (const segment of segments) {
      let lineCount = 0;
      for await (const { line, terminated } of this.replayLines(segment)) {
        lineCount++;
        if (!terminated) compact.add(segment);
        if (!line) continue;
        let record: HelperLifecycleEvalRecord;
        try { record = JSON.parse(line) as HelperLifecycleEvalRecord; }
        catch (err) {
          if (terminated) throw err;
          // telemetry-exempt: recover a torn final append using preceding durable snapshots
          break;
        }
        if (record.schemaVersion !== HELPER_EVAL_SCHEMA_VERSION || !UUID_RE.test(record.evalId)
          || !record.execution || !Number.isFinite(record.execution.createdAtMs) || segmentFor(record) !== segment
          || !record.mission || !Array.isArray(record.routing) || !record.outcome) throw new Error('Invalid helper eval record');
        safeId(record.helperId, 'helperId');
        safeId(record.parentAgentId, 'parentAgentId');
        if (record.projectId !== null) safeId(record.projectId, 'projectId');
        const routingLength = record.routing.length;
        boundRouting(record);
        if (routingLength !== record.routing.length) compact.add(segment);
        // Apply age/count retention while streaming; do not repeatedly sort
        // every already-retained lifecycle for each line in a monthly replay.
        if (record.execution.createdAtMs < this.now() - this.retentionMs) {
          compact.add(segment);
          continue;
        }
        this.records.set(record.helperId, record);
        if (this.records.size > this.maxRecords) {
          const oldest = [...this.records.values()].reduce((a, b) => a.execution.createdAtMs <= b.execution.createdAtMs ? a : b);
          this.records.delete(oldest.helperId);
          compact.add(segmentFor(oldest));
        }
      }
      this.segmentLines.set(segment, lineCount);
      const live = [...this.records.values()].filter((r) => segmentFor(r) === segment).length;
      if (lineCount - live > HELPER_EVAL_MAX_REDUNDANT_SNAPSHOTS) compact.add(segment);
    }
    for (const segment of [...compact].sort()) await this.compact(segment);
    await this.writeIndex();
    this.loaded = true;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(async () => { await this.initialize(); return operation(); });
    this.tail = pending.then((): void => undefined, (): void => { this.loaded = false; });
    return pending;
  }

  /** `sealed`: also change a disposed helper's record, for facts that arrive after the disposal. */
  private update(helperId: string, mutate: (record: HelperLifecycleEvalRecord) => void, sealed = false): Promise<void> {
    return this.serial(async () => {
      safeId(helperId, 'helperId');
      const existing = this.records.get(helperId);
      // Pre-feature/retention-evicted helpers remain explicitly unknown.
      if (!existing || (!sealed && existing.execution.disposedAtMs !== null)) return;
      const record = structuredClone(existing);
      mutate(record);
      await this.append(record);
      await this.prune();
      await this.writeIndex();
    });
  }

  start(input: StartHelperEvalInput): Promise<void> {
    const createdAtMs = this.now();
    return this.serial(async () => {
      safeId(input.helperId, 'helperId');
      safeId(input.parentAgentId, 'parentAgentId');
      if (input.projectId !== null) safeId(input.projectId, 'projectId');
      if (this.records.has(input.helperId)) return;
      const taskProfile = input.taskProfile ?? input.decision.taskProfile ?? 'unspecified';
      const record: HelperLifecycleEvalRecord = {
        schemaVersion: HELPER_EVAL_SCHEMA_VERSION, evalId: randomUUID(),
        helperId: input.helperId, parentAgentId: input.parentAgentId, projectId: input.projectId, crossProject: input.crossProject,
        mission: {
          ...cleanValue({ templateId: input.templateId, addedParts: input.addedParts, removedParts: input.removedParts, accessLevel: input.accessLevel }),
          summary: cleanText(input.task, 240).split(/[\r\n]/)[0], taskProfile,
          difficulty: input.difficulty ?? input.decision.requested.difficulty,
        },
        routing: [helperRoutingSnapshot(input.decision, 'start', taskProfile)], totalReroutes: 0, routingTruncated: 0, transferredCount: 0,
        execution: {
          createdAtMs, firstStartedAtMs: null, disposedAtMs: null, wallDurationMs: null, activeRunDurationMs: null,
          runCount: 0, wakeCount: 0, spawnResult: null, turns: null, turnsWithoutUsage: null,
          tokens: { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null }, tokenCoverage: 'none',
        },
        outcome: { runOutcome: 'unknown', artifacts: [] },
      };
      await this.append(record);
      await this.prune();
      await this.writeIndex();
    });
  }

  spawn(helperId: string, result: HelperSpawnResult, atMs = this.now()): Promise<void> {
    return this.update(helperId, (record) => {
      record.execution.spawnResult = result;
      if (result === 'started') {
        record.execution.firstStartedAtMs ??= atMs;
        record.execution.runCount++;
      }
    });
  }

  wake(helperId: string): Promise<void> {
    return this.update(helperId, (record) => { record.execution.wakeCount++; });
  }

  reroute(helperId: string, decision: HelperDecisionRecord): Promise<void> {
    return this.update(helperId, (record) => {
      record.routing.push(helperRoutingSnapshot(decision, 'wake_reroute', record.mission.taskProfile));
      record.totalReroutes = (record.totalReroutes ?? 0) + 1;
      boundRouting(record);
    });
  }

  transfer(helperId: string, parentAgentId: string, crossProject: boolean): Promise<void> {
    return this.update(helperId, (record) => {
      record.parentAgentId = safeId(parentAgentId, 'parentAgentId');
      record.crossProject = crossProject;
      record.transferredCount++;
    });
  }

  turnCutOff(helperId: string): Promise<void> {
    return this.update(helperId, (record) => { record.execution.turnCutOff = true; });
  }

  handoff(helperId: string, handoff: HelperHandoff, branch?: string, review: HelperHandoffReview = {}): Promise<void> {
    return this.update(helperId, (record) => {
      if (review.reviewRounds !== undefined) {
        record.outcome.reviewRounds = review.reviewRounds;
        record.outcome.reviewRoundsFromParent = true;
        record.outcome.reviewRoundsWakeCount = record.execution.wakeCount;
      } else if (reviewRoundsStale(record)) {
        delete record.outcome.reviewRounds;
        delete record.outcome.reviewRoundsFromParent;
        delete record.outcome.reviewRoundsWakeCount;
      }
      if (review.verdict !== undefined) {
        record.outcome.verdict = review.verdict;
        record.outcome.verdictWakeCount = record.execution.wakeCount;
      } else if ((record.outcome.verdictWakeCount ?? 0) < record.execution.wakeCount) {
        // Woken and handed off again: the verdict was on the earlier work.
        delete record.outcome.verdict;
        delete record.outcome.verdictWakeCount;
      }
      const atMs = Date.parse(handoff.at);
      record.outcome.handoff = {
        how: handoff.how, atMs: Number.isFinite(atMs) ? atMs : this.now(), note: cleanText(handoff.note, 2_000),
        ...cleanValue({ headSha: handoff.headSha, landingCommit: handoff.landingCommit }),
      };
      const supplied: HelperArtifactRef[] = [...record.outcome.artifacts];
      if (branch) supplied.push({ kind: 'branch', ref: branch });
      for (const sha of [handoff.headSha, handoff.landingCommit]) if (sha) supplied.push({ kind: 'commit', ref: sha });
      record.outcome.artifacts = helperArtifactRefs(handoff.note, supplied);
    });
  }

  /** Add references worked out after the hand-off was recorded, also once the helper is disposed. */
  addArtifacts(helperId: string, refs: HelperArtifactRef[]): Promise<void> {
    return this.update(helperId, (record) => {
      record.outcome.artifacts = helperArtifactRefs('', [...record.outcome.artifacts, ...refs]);
    }, true);
  }

  /** Put a reading of the usage store on the record. It replaces the last one, so repeating it adds nothing. */
  recordUsage(helperId: string, reading: HelperUsageReading): Promise<void> {
    return this.update(helperId, (record) => applyHelperUsage(record, reading), true);
  }

  writeCloseout(helperId: string, input: HelperCloseoutInput): Promise<HelperCloseoutWriteResult> {
    return this.serial(async () => {
      safeId(helperId, 'helperId');
      const existing = this.records.get(helperId);
      if (!existing) throw new Error('Helper eval record not found');
      if (existing.execution.disposedAtMs !== null) throw new Error('Cannot write closeout for a disposed helper');
      if (typeof input.summary !== 'string' || !input.summary.trim()) {
        throw new Error('Closeout summary must be a non-empty string');
      }
      if (input.artifacts !== undefined) {
        if (!Array.isArray(input.artifacts)) throw new Error('Closeout artifacts must be an array');
        if (input.artifacts.length > HELPER_CLOSEOUT_MAX_ARTIFACTS) {
          throw new Error(`Closeout artifacts exceed maximum of ${HELPER_CLOSEOUT_MAX_ARTIFACTS} items`);
        }
        for (const artifact of input.artifacts) {
          if (!artifact || typeof artifact !== 'object'
            || !(HELPER_ARTIFACT_KINDS as readonly string[]).includes(artifact.kind)
            || typeof artifact.ref !== 'string' || !artifact.ref.trim()) {
            throw new Error('Invalid closeout artifact entry');
          }
        }
      }
      const stale = reviewRoundsStale(existing);
      let reviewRounds: number | null = stale ? null : existing.outcome.reviewRounds ?? null;
      let roundsGiven = false;
      let reviewNotes: string[] = [];
      let redactionCount = 0;
      if (input.reviewFeedback !== undefined) {
        if (!input.reviewFeedback || typeof input.reviewFeedback !== 'object' || Array.isArray(input.reviewFeedback)) {
          throw new Error('Closeout reviewFeedback must be an object');
        }
        if (input.reviewFeedback.rounds !== undefined) {
          if (typeof input.reviewFeedback.rounds !== 'number'
            || !Number.isSafeInteger(input.reviewFeedback.rounds)
            || input.reviewFeedback.rounds < 0
            || input.reviewFeedback.rounds > HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS) {
            throw new Error(`Closeout reviewFeedback.rounds must be an integer between 0 and ${HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS}`);
          }
          if (stale || !existing.outcome.reviewRoundsFromParent) {
            reviewRounds = input.reviewFeedback.rounds;
            roundsGiven = true;
          }
        }
        const cleanedNotes = sanitizeCloseoutList(input.reviewFeedback.notes, 'reviewFeedback.notes');
        reviewNotes = cleanedNotes.items;
        redactionCount += cleanedNotes.redactionCount;
      }

      const cleanedSummary = cleanHelperEvalText(input.summary.trim(), HELPER_CLOSEOUT_MAX_SUMMARY_CHARS);
      redactionCount += cleanedSummary.redactionCount;
      const cleanedLearnings = sanitizeCloseoutList(input.learnings, 'learnings');
      redactionCount += cleanedLearnings.redactionCount;
      const cleanedGotchas = sanitizeCloseoutList(input.gotchas, 'gotchas');
      redactionCount += cleanedGotchas.redactionCount;

      const suppliedArtifacts: HelperArtifactRef[] = [];
      for (const artifact of input.artifacts ?? []) {
        const cleanedRef = cleanHelperEvalText(artifact.ref.trim(), 500);
        redactionCount += cleanedRef.redactionCount;
        suppliedArtifacts.push({ kind: artifact.kind, ref: artifact.ref.trim() });
      }
      const artifacts = helperArtifactRefs('', [...existing.outcome.artifacts, ...suppliedArtifacts]);
      const record = structuredClone(existing);
      const markdown = renderCloseoutMarkdown({
        record,
        summary: cleanedSummary.text,
        artifacts,
        learnings: cleanedLearnings.items,
        gotchas: cleanedGotchas.items,
        reviewRounds,
        reviewNotes,
      });
      const bytes = Buffer.byteLength(markdown, 'utf8');
      if (bytes > HELPER_CLOSEOUT_MAX_BYTES) {
        throw new Error('Helper closeout exceeds 16 KiB UTF-8 size cap');
      }

      const file = `${record.evalId}.md`;
      const writtenAtMs = this.now();
      await this.atomicWriteCloseout(file, markdown);

      record.outcome.artifacts = artifacts;
      if (roundsGiven) {
        record.outcome.reviewRounds = reviewRounds;
        record.outcome.reviewRoundsWakeCount = record.execution.wakeCount;
        delete record.outcome.reviewRoundsFromParent;
      }
      record.outcome.closeout = {
        present: true,
        writtenAtMs,
        bytes,
        redactionCount,
        file,
      };
      await this.append(record);
      await this.prune();
      await this.writeIndex();
      return {
        evalId: record.evalId,
        helperId: record.helperId,
        file,
        writtenAtMs,
        bytes,
        redactionCount,
        artifactCount: artifacts.length,
        reviewRounds,
      };
    });
  }

  dispose(helperId: string, forced: boolean, checks: HelperDisposeChecks, atMs = this.now()): Promise<void> {
    return this.update(helperId, (record) => {
      record.execution.disposedAtMs = atMs;
      record.execution.wallDurationMs = Math.max(0, atMs - record.execution.createdAtMs);
      record.outcome.runOutcome = record.outcome.handoff && !forced ? 'completed' : 'disposed';
      record.outcome.dispose = {
        status: forced ? 'forced' : 'disposed', atMs, forced,
        checks: { dirty: checks.dirty, unpushed: checks.unpushed, unmerged: checks.unmerged, hadCheckError: !!checks.error },
      };
    });
  }

  read(helperId: string): Promise<HelperLifecycleEvalRecord | undefined> {
    return this.serial(async () => {
      safeId(helperId, 'helperId');
      const record = this.records.get(helperId);
      return record ? structuredClone(record) : undefined;
    });
  }

  /** Read-only snapshot of all retained eval records without creating storage directories if absent. */
  async listAll(): Promise<HelperLifecycleEvalRecord[]> {
    await this.tail;
    if (!this.loaded) {
      await this.assertOutsideGitWorktree();
      const rootStat = await fsp.lstat(this.root).catch((err: NodeJS.ErrnoException): undefined => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      });
      if (!rootStat) return [];
    }
    return this.serial(async () => (
      [...this.records.values()]
        .sort((a, b) => a.execution.createdAtMs - b.execution.createdAtMs)
        .map((record) => structuredClone(record))
    ));
  }

  /** Read-only closeout Markdown reader with no-follow, identity, and 16 KiB size checks. */
  async readCloseout(evalId: string): Promise<string | undefined> {
    if (!UUID_RE.test(evalId)) throw new Error('Invalid helper eval closeout identifier');
    await this.tail;
    await this.assertOutsideGitWorktree(this.closeoutsRoot);
    const rootStat = await fsp.lstat(this.root).catch((err: NodeJS.ErrnoException): undefined => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (!rootStat) return undefined;
    const closeoutsStat = await fsp.lstat(this.closeoutsRoot).catch((err: NodeJS.ErrnoException): undefined => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (!closeoutsStat) return undefined;
    const rootId = await verifyExistingContainedDir(this.baseDir, this.root);
    if (this.rootIdentity && !sameExactFileIdentity(rootId, this.rootIdentity)) {
      throw new Error('Helper eval directory identity changed');
    }
    const closeoutsId = await verifyExistingContainedDir(this.root, this.closeoutsRoot);
    if (this.closeoutsIdentity && !sameExactFileIdentity(closeoutsId, this.closeoutsIdentity)) {
      throw new Error('Helper eval closeouts directory identity changed');
    }
    const fileName = `${evalId}.md`;
    const filePath = this.closeoutFile(fileName);
    const expected = await fsp.lstat(filePath, { bigint: true }).catch((err: NodeJS.ErrnoException): undefined => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (!expected) return undefined;
    if (expected.isSymbolicLink() || !expected.isFile() || expected.nlink !== 1n) {
      throw new Error('Unsafe helper eval closeout file');
    }
    if (expected.size > BigInt(HELPER_CLOSEOUT_MAX_BYTES)) {
      throw new Error('Helper closeout exceeds 16 KiB UTF-8 size cap');
    }
    const handle = await fs.promises.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = await handle.stat({ bigint: true });
      if (!sameExactFileIdentity(expected, actual) || actual.nlink !== 1n) {
        throw new Error('Helper eval closeout file identity changed');
      }
      if (actual.size > BigInt(HELPER_CLOSEOUT_MAX_BYTES)) {
        throw new Error('Helper closeout exceeds 16 KiB UTF-8 size cap');
      }
      const data = await handle.readFile();
      if (data.length > HELPER_CLOSEOUT_MAX_BYTES) {
        throw new Error('Helper closeout exceeds 16 KiB UTF-8 size cap');
      }
      return data.toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async flush(): Promise<void> { await this.tail; }
}

let defaultStore: HelperEvalsStore | undefined;

export function getHelperEvalsStore(): HelperEvalsStore {
  defaultStore ??= new HelperEvalsStore();
  return defaultStore;
}

/** No disk await on a lifecycle tool's critical path, including synchronous setup failures. */
export function captureHelperEval(operation: (store: HelperEvalsStore) => Promise<void>): void {
  const report = (): void => {
    // Only a fixed diagnostic is logged: native filesystem errors may contain
    // home paths or content. No eval data or caught Error goes to telemetry.
    try {
      appLog('core:orchestration', 'warn', 'Device-local helper eval persistence failed', { meta: { handled: true } });
    } catch {
      // telemetry-exempt: a failing diagnostic sink must not break lifecycle tools or create an unhandled rejection
    }
  };
  try {
    defaultStore ??= new HelperEvalsStore();
    void operation(defaultStore).catch(() => {
      // telemetry-exempt: content-free structured diagnostic, never export local eval content
      report();
    });
  } catch {
    // telemetry-exempt: content-free structured diagnostic, never export local eval content
    report();
  }
}

export function _setHelperEvalsStoreForTesting(store?: HelperEvalsStore): void { defaultStore = store; }
