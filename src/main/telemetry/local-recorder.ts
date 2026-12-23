/**
 * Local telemetry recording (spec §6.12): the same `tel.*` signals written
 * to `~/.clubhouse/logs/telemetry-<start>.jsonl`, with no exporter and no
 * network. Runs whether or not an export destination is on.
 *
 * Every signal written goes through the export pipeline's protections: the
 * attribute registry and its formats (redaction.ts), hashed ids (ids.ts),
 * the scrubber, message-free exception types and sanitized stacks. Metrics
 * are aggregated per interval, never written per call.
 *
 * The recorder is also the only sink of the local-only diagnostic tier
 * (diag.ts, #2299): `t:"diag"` lines, redacted but not scrubbed, with their
 * own byte budget. They share the file, rotation, eviction and retention,
 * and never reach an exporter.
 *
 * No OpenTelemetry imports: part of the main bundle.
 */
import { every } from '../services/timing';
import { telemetryInstanceId, telemetryServiceName } from './instance';
import { parseWireTraceparent, scoped } from './trace-context';
import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  ATTR,
  EVENTS,
  METRICS,
  SDK_ATTRIBUTE_KEYS,
  SPANS,
  levelAllows,
  type EventDef,
  type EventName,
  type MetricName,
  type SpanName,
  type TelAttr,
  type TelemetryLevel,
} from '../../shared/telemetry/attributes';
import { DIAG_WINDOW_BYTES } from '../../shared/telemetry/diag';
import { DEFAULT_SESSION_CAPS, SessionCaps } from './caps';
import type { DiagRecord, DiagSink } from './diag-sink';
import { hashId } from './ids';
import { eventExportPolicy } from './event-policy';
import { sanitizeLocalDetail } from './local-detail';
import { sanitizeAttribute, type AttrValue } from './redaction';
import { sanitizeStack, type Scrubber } from './scrubber';
import {
  errorTypeName,
  errorTypeOf,
  type Classification,
  type EventOptions,
  type ExceptionOptions,
  type FlowExtras,
  type FlowOptions,
  type LocalTelemetrySink,
  type ReplaySpan,
  type ReplayTree,
  type SpanHandle,
  type TraceIds,
} from './types';

/** 2: diag/signals. 3: uiChrome. 4: scope/temporality. 5: explicit per-event exportPolicy. */
export const LOCAL_FORMAT_VERSION = 5;
export const LOCAL_FILE_PREFIX = 'telemetry-';
export const LOCAL_FLUSH_INTERVAL_MS = 2_000;
export const LOCAL_FLUSH_AT_LINES = 100;
export const LOCAL_METRIC_INTERVAL_MS = 60_000;
/**
 * A gauge line is written only when the series' value changes, or when this
 * long has passed since its last line (#3125). Between lines the last value
 * holds; the heartbeat shows the series is still alive.
 */
export const LOCAL_GAUGE_HEARTBEAT_MS = 15 * 60_000;
export const LOCAL_MAX_CHUNK_BYTES = 2 * 1024 * 1024;
/** Rolling budget for one run's files: past it, the oldest chunks are deleted (#2297). */
export const LOCAL_MAX_SESSION_BYTES = 10 * 1024 * 1024;
/** The §6.4 item caps apply per window, so a long run keeps recording its tail. */
export const LOCAL_CAPS_WINDOW_MS = 60 * 60 * 1000;
export const LOCAL_MAX_PENDING_LINES = 1_000;
/** Diag lines queued at most, apart from the signal lines' limit, so neither starves the other. */
export const LOCAL_MAX_PENDING_DIAG_LINES = 500;
/** Diag bytes per cap window (see DIAG_WINDOW_BYTES). */
export const LOCAL_DIAG_WINDOW_BYTES = DIAG_WINDOW_BYTES;
const DIAG_FLOOR: Record<DiagRecord['level'], number> = { debug: 0.5, info: 0.8, warn: 1, error: 1, fatal: 1 };
/**
 * Bytes each priority event may use per cap window once the shared budget has
 * no room for it (#2662). About 150 lines at the usual 200 bytes a line.
 */
export const LOCAL_DIAG_PRIORITY_EVENT_BYTES = 32 * 1024;
/**
 * Rare lines that explain a connection incident, kept when busy namespaces
 * have used the shared budget. Each has its own reserve, so a storm of one
 * can't use up another's. local-recorder.test.ts fails when a literal here is
 * no longer logged.
 */
export const LOCAL_DIAG_PRIORITY_EVENTS: Readonly<Record<string, readonly string[]>> = {
  'core:annex': [
    'WebSocket upgrade accepted',
    'WebSocket upgrade rejected — invalid origin',
    'Refused a connection that is not a paired controller',
    'WebSocket client disconnected',
    'Heartbeat: terminating unresponsive WebSocket client',
    'Failed to send snapshot on connect',
    'broadcastSnapshotRefresh failed',
    'Dropping held frames for a socket with no snapshot yet',
    'Snapshot refresh after an agent config change failed',
  ],
  'core:annex-client': ['Connected to satellite', 'Disconnecting satellite'],
};
/** Same per-instrument limit as the SDK's metric views. */
export const LOCAL_METRIC_CARDINALITY_LIMIT = 200;

export interface LocalRecorderOptions {
  dir: string;
  /** Run timestamp shared by this run's chunk files. */
  fileBase: string;
  level: TelemetryLevel;
  /**
   * Record the telemetry signals (`telemetryRecording`). False runs the
   * recorder for diag lines only; it is then never installed as the local
   * sink, and its file starts at the first diag line.
   */
  signals?: boolean;
  hashSalt: Buffer;
  scrub: Scrubber;
  /** `uiChrome` is `clubhouse.ui.chrome`, the shell this session runs. */
  session: { appVersion: string; platform: string; arch: string; uiChrome: 'legacy' | 'v2' };
  now?: () => number;
  flushIntervalMs?: number;
  metricIntervalMs?: number;
  gaugeHeartbeatMs?: number;
  maxChunkBytes?: number;
  maxSessionBytes?: number;
  maxPendingLines?: number;
  maxPendingDiagLines?: number;
  diagWindowBytes?: number;
  diagPriorityEventBytes?: number;
  sessionCaps?: { traces: number; logs: number };
  capsWindowMs?: number;
  /** Called after the recorder starts a new chunk (local-control runs retention then). */
  onRotate?: () => void;
  /** Overrides for tests. */
  appendFile?: (file: string, data: string) => Promise<void>;
  mkdir?: (dir: string) => Promise<void>;
  appendFileSync?: (file: string, data: string) => void;
  mkdirSync?: (dir: string) => void;
  unlink?: (file: string) => Promise<void>;
}

export interface LocalRecorder extends LocalTelemetrySink, DiagSink {
  /** False when only diag lines are recorded. */
  readonly signals: boolean;
  /** Write any aggregated metrics and a drop summary, flush, and stop the timer. */
  stop(): Promise<void>;
  /** This run's files still on disk, oldest first; the last is being written. */
  files(): string[];
  /** Write the queued lines, without ending the metric window (#2920: a reader of the record). */
  flushQueued(): Promise<void>;
  /** The salt this recorder hashes ids with, so a reader can match a known id to its hash. */
  readonly hashSalt: Buffer;
}

type Attrs = Record<string, AttrValue>;

interface Series {
  attrs: Attrs;
  count: number;
  sum: number;
  min: number;
  max: number;
  last: number;
}

interface MetricWindow {
  series: Map<string, Series>;
  overflow?: Series;
}

const newTraceId = (): string => randomBytes(16).toString('hex');
const newSpanId = (): string => randomBytes(8).toString('hex');

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return !!value && typeof (value as { then?: unknown }).then === 'function';
}

export function createLocalRecorder(opts: LocalRecorderOptions): LocalRecorder {
  const now = opts.now ?? Date.now;
  const level = opts.level;
  // Same rule as the SDK: Errors level still records flows, so failures have a duration.
  const spanLevel: TelemetryLevel = level === 'errors' ? 'standard' : level;
  const maxChunkBytes = opts.maxChunkBytes ?? LOCAL_MAX_CHUNK_BYTES;
  const maxSessionBytes = opts.maxSessionBytes ?? LOCAL_MAX_SESSION_BYTES;
  const maxPending = opts.maxPendingLines ?? LOCAL_MAX_PENDING_LINES;
  const maxPendingDiag = opts.maxPendingDiagLines ?? LOCAL_MAX_PENDING_DIAG_LINES;
  const diagBudget = opts.diagWindowBytes ?? LOCAL_DIAG_WINDOW_BYTES;
  const diagPriorityBudget = opts.diagPriorityEventBytes ?? LOCAL_DIAG_PRIORITY_EVENT_BYTES;
  const signals = opts.signals !== false;
  const metricInterval = opts.metricIntervalMs ?? LOCAL_METRIC_INTERVAL_MS;
  const gaugeHeartbeat = opts.gaugeHeartbeatMs ?? LOCAL_GAUGE_HEARTBEAT_MS;
  const appendFile = opts.appendFile ?? ((file: string, data: string) => fsp.appendFile(file, data, 'utf-8'));
  const mkdir = opts.mkdir ?? (async (dir: string) => {
    await fsp.mkdir(dir, { recursive: true });
  });
  const unlink = opts.unlink ?? ((file: string) => fsp.unlink(file));
  const appendFileSync = opts.appendFileSync ?? ((file: string, data: string) => fs.appendFileSync(file, data, 'utf-8'));
  const mkdirSync = opts.mkdirSync ?? ((dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
  });

  const als = new AsyncLocalStorage<TraceIds>();
  const activeSpans = new WeakSet<TraceIds>();
  const remote = new AsyncLocalStorage<{ ids: TraceIds; used: boolean; active: boolean; requestScope: boolean }>();
  let caps = new SessionCaps(opts.sessionCaps ?? DEFAULT_SESSION_CAPS);
  const capsWindow = opts.capsWindowMs ?? LOCAL_CAPS_WINDOW_MS;

  let pending: string[] = [];
  /** Which `pending` lines are diag lines, so a failed write counts them as diag drops. */
  let pendingIsDiag: boolean[] = [];
  /** How many of `pending` are diag lines. */
  let pendingDiag = 0;
  let droppedLines = 0;
  let droppedDiag = 0;
  /** How many of `droppedDiag` were priority events. */
  let droppedDiagPriority = 0;
  /** Diag bytes queued in this cap window. */
  let diagBytes = 0;
  /** Reserve bytes each priority event has used in this cap window. */
  const diagPriorityBytes = new Map<string, number>();
  let headerWritten = false;
  let chunk = 0;
  let chunkBytes = 0;
  let stopped = false;
  let dirReady: Promise<void> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let flushQueued = false;
  /** This run's chunks on disk, oldest first, with the bytes written to each. */
  const runFiles: Array<{ file: string; bytes: number }> = [];
  const runBytes = (): number => runFiles.reduce((sum, f) => sum + f.bytes, 0);
  const reportedDrops = { traces: 0, logs: 0, lines: 0, diag: 0, diagPriority: 0 };

  const startedAt = now();
  let windowStart = startedAt;
  let capsWindowStart = windowStart;
  let metrics = new Map<MetricName, MetricWindow>();
  /** Each gauge series' last written value and when, for change-only writing (#3125). */
  const gaugeWritten = new Map<string, { value: number; at: number }>();

  const fileFor = (n: number): string =>
    path.join(opts.dir, n === 0 ? `${LOCAL_FILE_PREFIX}${opts.fileBase}.jsonl` : `${LOCAL_FILE_PREFIX}${opts.fileBase}.${n}.jsonl`);

  /**
   * Queue one line. `force` (metric aggregates and drop summaries) skips the
   * pending limit: they are already bounded, and a full window must not be
   * cut short.
   */
  function push(record: Record<string, unknown>, force = false): void {
    if (stopped) return;
    if (!force && pending.length - pendingDiag >= maxPending) {
      droppedLines++;
      return;
    }
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      droppedLines++;
      return;
    }
    pending.push(line);
    pendingIsDiag.push(false);
    if (pending.length >= LOCAL_FLUSH_AT_LINES && !flushQueued) void flushLines();
  }

  /** Append to the current chunk and track its size. */
  async function append(data: string, bytes: number): Promise<boolean> {
    const file = fileFor(chunk);
    try {
      await appendFile(file, data);
    } catch {
      return false;
    }
    track(file, bytes);
    return true;
  }

  function track(file: string, bytes: number): void {
    const last = runFiles[runFiles.length - 1];
    if (last?.file === file) last.bytes += bytes;
    else runFiles.push({ file, bytes });
    chunkBytes += bytes;
  }

  /**
   * Write everything queued to the current chunk now, synchronously (#2335):
   * the OS may end the process before an async write lands. Skips rotation
   * and eviction, so the chunk can pass its limit by one queue's worth. A
   * write the async chain already has in flight can still be lost.
   */
  function writeOutSync(): void {
    if (pending.length === 0) return;
    const lines = pending;
    pending = [];
    const data = lines.join('\n') + '\n';
    const file = fileFor(chunk);
    try {
      mkdirSync(opts.dir);
      appendFileSync(file, data);
    } catch {
      droppedLines += lines.length;
      return;
    }
    track(file, Buffer.byteLength(data, 'utf-8'));
  }

  async function writeOut(): Promise<void> {
    flushQueued = false;
    if (pending.length === 0) return;
    const lines = pending;
    const isDiag = pendingIsDiag;
    pending = [];
    pendingIsDiag = [];
    pendingDiag = 0;
    /** Count lines `from..to` that never reached the file. */
    const lost = (from: number, to: number): void => {
      for (let i = from; i < to; i++) {
        if (isDiag[i]) droppedDiag++;
        else droppedLines++;
      }
    };
    if (!dirReady) dirReady = mkdir(opts.dir);
    try {
      await dirReady;
    } catch {
      dirReady = null;
      lost(0, lines.length);
      return;
    }
    // Lines are grouped per chunk so a chunk only passes its limit when a
    // single line is larger than it.
    let batch: string[] = [];
    let batchBytes = 0;
    let batchStart = 0;
    const writeBatch = async (): Promise<void> => {
      if (batch.length === 0) return;
      const data = batch.join('\n') + '\n';
      const from = batchStart;
      const n = batch.length;
      const bytes = batchBytes;
      batchStart += n;
      batch = [];
      batchBytes = 0;
      if (!(await append(data, bytes))) lost(from, from + n);
    };
    let rotated = false;
    for (let i = 0; i < lines.length; i++) {
      const bytes = Buffer.byteLength(lines[i], 'utf-8') + 1;
      if (chunkBytes + batchBytes > 0 && chunkBytes + batchBytes + bytes > maxChunkBytes) {
        await writeBatch();
        chunk++;
        chunkBytes = 0;
        rotated = true;
      }
      batch.push(lines[i]);
      batchBytes += bytes;
    }
    await writeBatch();
    await evictOverBudget();
    if (rotated) {
      try {
        opts.onRotate?.();
      } catch {
        // Retention is best effort.
      }
    }
  }

  /**
   * Rolling eviction (#2297): past the run budget, delete this run's oldest
   * chunks so recording keeps going and the newest data (where a hang or
   * failure is) is kept. The chunk being written is never removed. An
   * `evicted` line in the current chunk reports what went.
   */
  async function evictOverBudget(): Promise<void> {
    let files = 0;
    let bytes = 0;
    while (runFiles.length > 1 && runBytes() > maxSessionBytes) {
      const oldest = runFiles[0];
      try {
        await unlink(oldest.file);
      } catch {
        // Already gone (retention, the user) or locked: stop tracking it either way.
      }
      runFiles.shift();
      files++;
      bytes += oldest.bytes;
    }
    if (files === 0) return;
    const line = JSON.stringify({ t: 'evicted', ts: iso(now()), files, bytes, maxBytes: maxSessionBytes }) + '\n';
    await append(line, Buffer.byteLength(line, 'utf-8'));
  }

  function flushLines(): Promise<void> {
    flushQueued = true;
    chain = chain.then(writeOut, writeOut);
    return chain;
  }

  // --- Attributes ---

  /** An event's local-only detail (#2920): sanitized values, and ids hashed with this run's salt. */
  function detailOf(evOpts: EventOptions | undefined): Record<string, unknown> | undefined {
    if (!evOpts?.detail && !evOpts?.detailIds) return undefined;
    try {
      const out: Record<string, unknown> = { ...sanitizeLocalDetail(evOpts.detail, (s) => opts.scrub(s) === s) };
      for (const [key, ids] of Object.entries(evOpts.detailIds ?? {}).slice(0, 8)) {
        if (/^[A-Za-z][\w.-]{0,63}$/.test(key) && Array.isArray(ids)) out[key] = ids.slice(0, 8).map((id) => hashId(opts.hashSalt, String(id)));
      }
      return Object.keys(out).length > 0 ? out : undefined;
    } catch {
      return undefined;
    }
  }

  function attrsOf(attrs: readonly TelAttr[] | undefined, allow?: readonly string[]): Attrs {
    const out: Attrs = {};
    if (!attrs) return out;
    for (const a of attrs) {
      if (allow && !allow.includes(a.key)) continue;
      try {
        const raw = a.kind === 'hash' ? hashId(opts.hashSalt, String(a.value)) : a.value;
        const clean = sanitizeAttribute(a.key, raw, opts.scrub);
        if (clean !== undefined) out[a.key] = clean;
      } catch {
        // An attribute that can't be validated is dropped, never written raw.
      }
    }
    return out;
  }

  /** ISO time; a value outside the Date range (a bad renderer time) falls back to now. */
  const iso = (ms: number): string => {
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? new Date(now()).toISOString() : d.toISOString();
  };

  // --- Spans ---

  function writeSpan(
    name: SpanName,
    ids: TraceIds,
    parentSpanId: string | undefined,
    startMs: number,
    endMs: number,
    attrs: readonly TelAttr[],
    outcome: ReplaySpan['outcome'],
    errorType: ReplaySpan['errorType'],
  ): void {
    if (!caps.tryAcquire('traces')) return;
    const record: Record<string, unknown> = {
      t: 'span',
      ts: iso(endMs),
      name,
      traceId: ids.traceId,
      spanId: ids.spanId,
    };
    if (parentSpanId) record.parentSpanId = parentSpanId;
    record.startMs = startMs;
    record.durationMs = Math.max(0, endMs - startMs);
    // Through the registry like the SDK's outcome and error.type attributes.
    const clean = attrsOf([ATTR.outcome(outcome), ...(errorType ? [ATTR.errorType(errorType)] : [])]);
    record.outcome = clean[ATTR.outcome('ok').key] ?? 'other';
    if (errorType) record.errorType = clean[ATTR.errorType('unknown').key] ?? 'other';
    record.attrs = attrsOf(attrs);
    push(record);
  }

  /** Ids for a new span: a registered root starts its own trace, anything else joins the active one. */
  function idsFor(name: SpanName, parent: TraceIds | undefined): { ids: TraceIds; parentSpanId?: string } {
    const holder = remote.getStore();
    if (SPANS[name].root && holder?.active) {
      if (!holder.used) { parent = holder.ids; holder.used = true; }
      else if (!holder.requestScope) parent = undefined;
      if (parent) return { ids: { traceId: parent.traceId, spanId: newSpanId() }, parentSpanId: parent.spanId };
    }
    if (SPANS[name].root || !parent) return { ids: { traceId: newTraceId(), spanId: newSpanId() } };
    return { ids: { traceId: parent.traceId, spanId: newSpanId() }, parentSpanId: parent.spanId };
  }

  function outcomeOf(c: Classification): Pick<ReplaySpan, 'outcome' | 'errorType'> {
    if (c === 'ok') return { outcome: 'ok' };
    if ('error' in c) return { outcome: 'error', errorType: c.error };
    return { outcome: c.outcome };
  }

  function wrap<T>(name: SpanName, flowOpts: FlowOptions, fn: (s: SpanHandle) => T, extras?: FlowExtras<T>): (s: SpanHandle) => T {
    return (outer) => {
      if (stopped || !levelAllows(spanLevel, SPANS[name].level)) return fn(outer);
      const { ids, parentSpanId } = idsFor(name, als.getStore());
      activeSpans.add(ids);
      const startMs = now();
      const attrs: TelAttr[] = [...(flowOpts.attrs ?? [])];
      const handle: SpanHandle = {
        set: (...a) => {
          outer.set(...a);
          attrs.push(...a);
        },
      };
      const end = (c: Classification): void => {
        activeSpans.delete(ids);
        try {
          const { outcome, errorType } = flowOpts.signal?.aborted ? { outcome: 'cancelled' as const, errorType: undefined } : outcomeOf(c);
          writeSpan(name, ids, parentSpanId, startMs, now(), attrs, outcome, errorType);
        } catch {
          // Recording must never change what the flow returns or throws.
        }
      };
      const classify = (r: Awaited<T>): Classification => {
        try {
          return extras?.classify ? extras.classify(r) : 'ok';
        } catch {
          return 'ok';
        }
      };
      const onError = (err: unknown): void => {
        try {
          if (!flowOpts.signal?.aborted) writeException(err, { origin: 'main', handled: false }, ids);
        } catch {
          // A hostile error object must not replace the caller's error.
        }
        end({ error: errorTypeOf(err) });
      };
      return als.run(ids, () => {
        let result: T;
        try {
          result = fn(handle);
        } catch (err) {
          onError(err);
          throw err;
        }
        if (isPromiseLike<Awaited<T>>(result)) {
          Promise.resolve(result).then((r) => end(classify(r)), onError);
          return result;
        }
        end(classify(result as Awaited<T>));
        return result;
      });
    };
  }

  function replaySpan(s: ReplaySpan, parent?: TraceIds): TraceIds | undefined {
    if (stopped || !levelAllows(spanLevel, SPANS[s.name].level)) return undefined;
    parent ??= parseWireTraceparent(s.traceparent);
    const { ids, parentSpanId } = parent
      ? { ids: { traceId: parent.traceId, spanId: newSpanId() }, parentSpanId: parent.spanId }
      : idsFor(s.name, als.getStore());
    writeSpan(s.name, ids, parentSpanId, s.startMs, s.endMs, s.attrs, s.outcome, s.errorType);
    return ids;
  }

  // --- Events and exceptions ---

  function withTrace(record: Record<string, unknown>, ids: TraceIds | undefined): Record<string, unknown> {
    if (ids) {
      record.traceId = ids.traceId;
      record.spanId = ids.spanId;
    }
    return record;
  }

  function writeException(error: unknown, exOpts: ExceptionOptions, ids: TraceIds | undefined): void {
    if (!levelAllows(level, EVENTS['clubhouse.exception'].level) || !caps.tryAcquire('logs')) return;
    const type = errorTypeName(error);
    const stack = sanitizeAttribute(
      SDK_ATTRIBUTE_KEYS.exceptionStacktrace,
      sanitizeStack(error instanceof Error ? error.stack : undefined, opts.scrub) ?? `at ${type}`,
      opts.scrub,
    );
    push(withTrace({
      t: 'exception',
      ts: iso(now()),
      // Validated the same way as the exported exception.type: a bare identifier.
      type: sanitizeAttribute(SDK_ATTRIBUTE_KEYS.exceptionType, type, opts.scrub) ?? 'Error',
      stack,
      attrs: attrsOf([ATTR.exceptionOrigin(exOpts.origin), ATTR.exceptionHandled(exOpts.handled), ...(exOpts.attrs ?? [])]),
    }, ids));
  }

  // --- Diag lines (local only, #2299) ---

  /** Count a drop, and whether it was a priority event. */
  function dropDiag(priority: boolean): void {
    droppedDiag++;
    if (priority) droppedDiagPriority++;
  }

  function writeDiag(r: DiagRecord): void {
    if (stopped) return;
    const priority = LOCAL_DIAG_PRIORITY_EVENTS[r.ns]?.includes(r.msg) ?? false;
    // Priority lines are bounded by their reserve, so they may pass the queue limit.
    if (!priority && pendingDiag >= maxPendingDiag) {
      droppedDiag++;
      return;
    }
    const record: Record<string, unknown> = { t: 'diag', ts: iso(now()), ns: r.ns, level: r.level, msg: r.msg };
    if (r.meta) record.meta = r.meta;
    if (r.window) record.window = r.window;
    withTrace(record, als.getStore());
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      dropDiag(priority);
      return;
    }
    const bytes = Buffer.byteLength(line, 'utf-8') + 1;
    if (diagBytes + bytes <= diagBudget * (DIAG_FLOOR[r.level] ?? 1)) {
      diagBytes += bytes;
    } else {
      // Past the shared budget, so the reserve is still there late in the window.
      const key = `${r.ns}\n${r.msg}`;
      const used = diagPriorityBytes.get(key) ?? 0;
      if (!priority || used + bytes > diagPriorityBudget) {
        dropDiag(priority);
        return;
      }
      diagPriorityBytes.set(key, used + bytes);
    }
    writeHeader();
    pending.push(line);
    pendingIsDiag.push(true);
    pendingDiag++;
    if (pending.length >= LOCAL_FLUSH_AT_LINES && !flushQueued) void flushLines();
  }

  // --- Metrics ---

  const seriesKey = (attrs: Record<string, unknown>): string => JSON.stringify(Object.keys(attrs).sort().map((k) => [k, attrs[k]]));

  function recordMetric(name: MetricName, value: number, attrs: readonly TelAttr[] | undefined): void {
    const def = METRICS[name];
    if (!levelAllows(level, def.level) || typeof value !== 'number' || !Number.isFinite(value)) return;
    const clean = attrsOf(attrs, def.attributes);
    const key = seriesKey(clean);
    let win = metrics.get(name);
    if (!win) {
      win = { series: new Map() };
      metrics.set(name, win);
    }
    let s = win.series.get(key);
    if (!s) {
      if (win.series.size >= LOCAL_METRIC_CARDINALITY_LIMIT) {
        s = win.overflow ??= { attrs: {}, count: 0, sum: 0, min: value, max: value, last: value };
      } else {
        s = { attrs: clean, count: 0, sum: 0, min: value, max: value, last: value };
        win.series.set(key, s);
      }
    }
    s.count++;
    s.sum += value;
    if (value < s.min) s.min = value;
    if (value > s.max) s.max = value;
    s.last = value;
  }

  function writeMetrics(): void {
    const endMs = now();
    const startMs = windowStart;
    const windows = metrics;
    metrics = new Map();
    windowStart = endMs;
    for (const [name, win] of windows) {
      const def = METRICS[name];
      const all = win.overflow ? [...win.series.values(), win.overflow] : [...win.series.values()];
      for (const s of all) {
        if (def.kind === 'gauge') {
          // Unchanged since its last line, and that line is recent: the value still holds, so no line.
          const key = `${name}\u0000${s === win.overflow ? '\u0000overflow' : seriesKey(s.attrs)}`;
          const prev = gaugeWritten.get(key);
          if (prev && prev.value === s.last && endMs - prev.at < gaugeHeartbeat) continue;
          gaugeWritten.set(key, { value: s.last, at: endMs });
        }
        const record: Record<string, unknown> = {
          t: 'metric',
          ts: iso(endMs),
          name,
          kind: def.kind,
          startMs,
          durationMs: endMs - startMs,
          attrs: s.attrs,
        };
        if (def.unit) record.unit = def.unit;
        if (s === win.overflow) record.overflow = true;
        if (def.kind === 'counter') record.sum = s.sum;
        else if (def.kind === 'gauge') record.value = s.last;
        else Object.assign(record, { count: s.count, sum: s.sum, min: s.min, max: s.max });
        push(record, true);
      }
    }
  }

  // --- Lifecycle ---

  /** A `dropped` line with what was dropped since the last one, if anything. */
  function writeDrops(): void {
    const total = {
      traces: caps.dropped('traces'),
      logs: caps.dropped('logs'),
      lines: droppedLines,
      diag: droppedDiag,
      diagPriority: droppedDiagPriority,
    };
    const delta = {
      traces: total.traces - reportedDrops.traces,
      logs: total.logs - reportedDrops.logs,
      lines: total.lines - reportedDrops.lines,
      diag: total.diag - reportedDrops.diag,
    };
    const diagPriority = total.diagPriority - reportedDrops.diagPriority;
    if (!delta.traces && !delta.logs && !delta.lines && !delta.diag) return;
    writeHeader();
    Object.assign(reportedDrops, total);
    push({ t: 'dropped', ts: iso(now()), ...delta, ...(diagPriority ? { diagPriority } : {}) }, true);
  }

  /** Start a new item-cap window, after reporting what the last one dropped. */
  function rollCaps(): void {
    writeDrops();
    caps = new SessionCaps(opts.sessionCaps ?? DEFAULT_SESSION_CAPS);
    reportedDrops.traces = 0;
    reportedDrops.logs = 0;
    diagBytes = 0;
    diagPriorityBytes.clear();
    capsWindowStart = now();
  }

  /** The session line, once, before the first record: at start when recording signals, else lazily. */
  function writeHeader(): void {
    if (headerWritten) return;
    headerWritten = true;
    const record: Record<string, unknown> = {
      t: 'session',
      serviceName: telemetryServiceName,
      serviceInstanceId: telemetryInstanceId,
      v: LOCAL_FORMAT_VERSION,
      ts: iso(startedAt),
      appVersion: opts.session.appVersion,
      platform: opts.session.platform,
      arch: opts.session.arch,
      uiChrome: opts.session.uiChrome,
      level,
      // v4 (#2920): how to read the metric lines below: whose they are, and that each sum covers one window.
      scope: 'clubhouse',
      temporality: 'delta',
      // #3125: gauges are written on change; a gap means the last value held, up to this long.
      gaugeHeartbeatMs: gaugeHeartbeat,
    };
    if (!signals) record.signals = false;
    push(record, true);
  }

  if (signals) writeHeader();

  const timer = every(() => {
    try {
      if (now() - windowStart >= metricInterval) {
        writeMetrics();
        // Each window, so a reader can tell lines are missing while it happens (#2662).
        writeDrops();
      }
      if (now() - capsWindowStart >= capsWindow) rollCaps();
      void flushLines();
    } catch {
      // The timer must never throw.
    }
  }, opts.flushIntervalMs ?? LOCAL_FLUSH_INTERVAL_MS);
  timer.start();

  return {
    level,
    signals,
    wrap,

    writeDiag(r) {
      try {
        writeDiag(r);
      } catch {
        // Best effort, like every recorder entry point.
      }
    },

    noteDiagDropped(n) {
      if (!stopped && n > 0) droppedDiag += n;
    },

    count(name, value, attrs) {
      if (stopped) return;
      try {
        recordMetric(name, value, attrs);
      } catch {
        // Best effort, like every recorder entry point.
      }
    },

    event(name: EventName, attrs?: TelAttr[], evOpts?: EventOptions) {
      // An audit event is the record of who changed what (#2920): every level, and never capped or dropped.
      const audit = (EVENTS[name] as EventDef).audit === true;
      if (stopped || (!audit && (!levelAllows(level, EVENTS[name].level) || !caps.tryAcquire('logs')))) return;
      const detail = detailOf(evOpts);
      push(withTrace({
        t: 'event',
        ts: iso(now()),
        name,
        severity: evOpts?.severity ?? 'info',
        exportPolicy: eventExportPolicy(evOpts?.localOnly),
        attrs: attrsOf(attrs),
        ...(detail && { detail }),
      }, evOpts?.trace && /^[0-9a-f]{32}$/.test(evOpts.trace.traceId) && /^[0-9a-f]{16}$/.test(evOpts.trace.spanId) ? evOpts.trace : als.getStore()),
      // Past the pending limit too, but bounded: twice the limit, then dropped and counted like any line.
      audit && pending.length - pendingDiag < maxPending * 2);
    },

    exception(error, exOpts) {
      if (!stopped) writeException(error, exOpts, als.getStore());
    },

    replaySpan(s) {
      replaySpan(s);
    },

    replayTree({ root, children }: ReplayTree) {
      const rootIds = replaySpan(root);
      if (!rootIds) return;
      for (const c of children) replaySpan(c, rootIds);
    },

    withRemoteParent(traceparent, fn, requestScope = false) {
      const ids = parseWireTraceparent(traceparent);
      if (!ids || stopped) return fn();
      const holder = { ids, used: false, active: true, requestScope };
      return remote.run(holder, () => scoped(fn, () => { if (requestScope) holder.active = false; }));
    },

    activeTraceIds() {
      const ids = als.getStore();
      return ids && activeSpans.has(ids) ? ids : undefined;
    },

    hashSalt: opts.hashSalt,

    async flushQueued() {
      await flushLines();
    },

    async flush() {
      // A final flush writes this window's aggregates and drops too, so an exit loses none.
      if (!stopped) {
        try {
          writeMetrics();
          writeDrops();
        } catch {
          // Flush what is queued either way.
        }
      }
      await flushLines();
    },

    flushSync() {
      if (!stopped) {
        try {
          writeMetrics();
          writeDrops();
        } catch {
          // Write what is queued either way.
        }
      }
      writeOutSync();
    },

    async stop() {
      if (stopped) return;
      try {
        writeMetrics();
        writeDrops();
      } catch {
        // Stop either way.
      }
      stopped = true;
      timer.stop();
      await flushLines();
    },

    files: () => runFiles.map((f) => f.file),
  };
}
