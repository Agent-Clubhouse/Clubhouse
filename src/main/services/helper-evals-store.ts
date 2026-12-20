/** Device-local, deterministic lifecycle capture (#5937). No model calls or content telemetry. */
import { randomUUID } from 'crypto';
import fs, { constants } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  HELPER_EVAL_SCHEMA_VERSION,
  type HelperArtifactRef,
  type HelperEvalIndexEntry,
  type HelperLifecycleEvalRecord,
  type HelperRoutingSnapshot,
} from '../../shared/helper-evals';
import type { HelperDecisionRecord, HelperSpawnResult, HelperTaskProfile } from '../../shared/telemetry/helper-usage-contract';
import type { HelperDisposeChecks, HelperHandoff } from '../../shared/types';
import { getBaseDirPath } from './base-dir';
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

/** Capture URL spans before path stripping, with balanced URL/Markdown delimiters. */
function httpUrlSpans(text: string): Array<{ start: number; end: number }> {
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

function stripLocalPaths(text: string): string {
  return text.replace(
    /(?:(^|[\s[\](){}:;,"'`=<>*_~])(?:(?:file:\/\/)?\/+|[A-Za-z]:[\\/]|\\\\|~[\\/])|\/(?:Users|home|root|private|tmp|var|Volumes|mnt)\b|[A-Za-z]:[\\/])[^\s<>"'`[\](){};,]*/gi,
    (_match, prefix: string | undefined) => `${prefix ?? ''}[local-path]`,
  );
}

/** Bound before regexes, scrub secrets, then strip paths outside complete HTTP(S) spans. */
function cleanText(value: string, maxChars: number): string {
  const bounded = value.slice(0, 32_768);
  const text = scrubScribeText(bounded, { maxChars, mode: 'structured' }).text;
  const spans = httpUrlSpans(text);
  const pieces: string[] = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    pieces.push(stripLocalPaths(text.slice(cursor, start)), text.slice(start, end));
    cursor = end;
  }
  pieces.push(stripLocalPaths(text.slice(cursor)));
  // Original URL slices are restored directly, without collision-prone textual
  // placeholders. Secrets were scrubbed before any span was protected.
  return pieces.join('').slice(0, maxChars);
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

/** One writer per base directory in the main process. JSONL is authoritative after a crash. */
export class HelperEvalsStore {
  readonly root: string;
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

  constructor(options: HelperEvalsStoreOptions = {}) {
    this.baseDir = path.resolve(options.baseDir ?? getBaseDirPath());
    this.root = path.join(this.baseDir, 'helper-evals');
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

  /** Check storage-root ancestry, both canonical and lexical, before any mkdir/write. */
  private async assertOutsideGitWorktree(): Promise<void> {
    let ancestor = this.root;
    const missing: string[] = [];
    let canonical = this.root;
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
    for (const base of [this.root, canonical]) {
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

  private update(helperId: string, mutate: (record: HelperLifecycleEvalRecord) => void): Promise<void> {
    return this.serial(async () => {
      safeId(helperId, 'helperId');
      const existing = this.records.get(helperId);
      // Pre-feature/retention-evicted helpers remain explicitly unknown.
      if (!existing || existing.execution.disposedAtMs !== null) return;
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
          runCount: 0, wakeCount: 0, spawnResult: null, turns: 0, turnsWithoutUsage: 0,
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

  handoff(helperId: string, handoff: HelperHandoff, branch?: string): Promise<void> {
    return this.update(helperId, (record) => {
      const atMs = Date.parse(handoff.at);
      record.outcome.handoff = {
        how: handoff.how, atMs: Number.isFinite(atMs) ? atMs : this.now(), note: cleanText(handoff.note, 2_000),
        ...cleanValue({ headSha: handoff.headSha, landingCommit: handoff.landingCommit }),
      };
      const supplied: HelperArtifactRef[] = [];
      if (branch) supplied.push({ kind: 'branch', ref: branch });
      for (const sha of [handoff.headSha, handoff.landingCommit]) if (sha) supplied.push({ kind: 'commit', ref: sha });
      record.outcome.artifacts = helperArtifactRefs(handoff.note, supplied);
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

  async flush(): Promise<void> { await this.tail; }
}

let defaultStore: HelperEvalsStore | undefined;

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
