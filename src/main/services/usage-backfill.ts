import * as fs from 'fs';
import * as path from 'path';
import { createInterface } from 'readline';
import { setImmediate } from 'timers/promises';
import {
  isUsageIdentifier, USAGE_LEDGER_PROVIDERS, type UsageBackfillProviderResult, type UsageBackfillState,
  type UsageLedgerProvider, type UsageLedgerTurn,
} from '../../shared/usage-ledger';
import { PROVIDER_DESCRIPTORS, type UsageHistoryFormat } from '../../shared/providers/descriptors';
import { definedFields, isRecord } from '../../shared/records';
import { appLog } from './log-service';
import { readCopilotSqliteUsage } from './usage-copilot-history';
import { readUsageJson, type UsageJson } from './usage-history-json';
import {
  activeUsageStoreDir, projectLedgerTurn, readStoredUsage, readUsageLedgerPreferences, recordBackfilledTurns,
  recordingUsageLedger, replaceUsageStoreMetadata, usageBackfillRecordId, usageCacheSemantics, usageRecordId, usageStoreFiles,
} from './usage-attribution-store';
import { oldestKeptUsageDay, openPlainFile, requirePlainDir, USAGE_BACKFILL_STATE_FILE } from './usage-store-files.mjs';

const MAX_FILES = 512;
const MAX_ENTRIES = 12_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PROVIDER_BYTES = 32 * 1024 * 1024;
const MAX_EVENT_BYTES = 512 * 1024;
const MAX_EVENTS = 25_000;
const MAX_DEPTH = 6;
const WRITES_PER_BATCH = 250;

const CLAUDE_COUNTS = { input_tokens: true, output_tokens: true, cache_read_input_tokens: true, cache_creation_input_tokens: true } as const;
const CODEX_COUNTS = { input_tokens: true, output_tokens: true, cached_input_tokens: true, cache_write_input_tokens: true, reasoning_output_tokens: true } as const;
const SDK_COUNTS = {
  inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheWriteTokens: true, reasoningTokens: true, durationMs: true, model: true, turnId: true, costUsd: true,
} as const;
const META = {
  type: true, id: true, timestamp: true, sessionId: true, turnId: true, requestId: true, isSidechain: true, model: true,
  usage: SDK_COUNTS,
  message: { id: true, model: true, usage: CLAUDE_COUNTS },
  data: SDK_COUNTS,
  payload: {
    type: true, id: true, turn_id: true, response_id: true, model: true, usage: CODEX_COUNTS, source: { subagent: {} },
    info: { last_token_usage: CODEX_COUNTS, total_token_usage: CODEX_COUNTS },
  },
} as const;

const child = (row: UsageJson | undefined, key: string): UsageJson | undefined => {
  const item = row?.[key];
  return item && typeof item === 'object' ? item : undefined;
};
const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const id = (value: unknown): string | undefined => isUsageIdentifier(value) ? value : undefined;
const modelId = (value: unknown): string | undefined => isUsageIdentifier(value, true) ? value : undefined;
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function figures(usage: UsageJson, format: UsageHistoryFormat): Pick<UsageLedgerTurn, 'input' | 'output' | 'cachedInput' | 'cacheWrite' | 'reasoning'> {
  if (format === 'claude_jsonl') return {
    input: count(usage.input_tokens), output: count(usage.output_tokens),
    cachedInput: count(usage.cache_read_input_tokens), cacheWrite: count(usage.cache_creation_input_tokens),
  };
  if (format === 'codex_rollout') return {
    input: count(usage.input_tokens), output: count(usage.output_tokens), cachedInput: count(usage.cached_input_tokens),
    cacheWrite: count(usage.cache_write_input_tokens), reasoning: count(usage.reasoning_output_tokens),
  };
  return {
    input: count(usage.inputTokens), output: count(usage.outputTokens), cachedInput: count(usage.cacheReadTokens),
    cacheWrite: count(usage.cacheWriteTokens), reasoning: count(usage.reasoningTokens),
  };
}

function metadataTurn(provider: UsageLedgerProvider, nativeSessionId: string | undefined, turnId: string | undefined,
  at: string | undefined, usage: UsageJson | undefined, model: unknown): UsageLedgerTurn | undefined {
  if (!nativeSessionId || !turnId || !at || !usage) return undefined;
  const tokens = figures(usage, PROVIDER_DESCRIPTORS[provider].usageLedger.historyFormat);
  if (Object.values(tokens).every((value) => value === undefined)) return undefined;
  const cost = usage.costUsd;
  const row: UsageLedgerTurn = {
    timestamp: at, provider, nativeSessionId, turnId, model: modelId(model), turns: 1, ...tokens,
    durationMs: count(usage.durationMs),
    costUsdEquiv: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    sourceKind: 'backfill', cacheSemantics: usageCacheSemantics(provider),
    completeness: tokens.input === undefined || tokens.output === undefined ? 'partial' : 'complete',
  };
  return { ...row, recordId: usageBackfillRecordId(row) };
}

interface ImportContext {
  session?: string;
  model?: string;
  turn?: string;
  cumulative?: string;
  forked?: boolean;
}

function parseEvent(row: UsageJson, provider: UsageLedgerProvider, format: UsageHistoryFormat, context: ImportContext): UsageLedgerTurn | undefined {
  const at = timestamp(row.timestamp);
  if (format === 'claude_jsonl') {
    if (row.type !== 'assistant') return undefined;
    const message = child(row, 'message');
    return metadataTurn(provider, id(row.sessionId) ?? context.session, id(message?.id) ?? id(row.requestId),
      at, child(message, 'usage'), message?.model);
  }
  if (format === 'codex_rollout') {
    const payload = child(row, 'payload');
    if (row.type === 'session_meta' && !context.session) {
      const source = child(payload, 'source');
      context.session = id(payload?.id);
      context.forked = !!source && Object.prototype.hasOwnProperty.call(source, 'subagent');
    }
    if (context.forked) return undefined;
    if (row.type === 'turn_context') {
      context.model = modelId(payload?.model);
      context.turn = id(payload?.turn_id);
    }
    if (row.type === 'event_msg' && payload?.type === 'task_started') context.turn = id(payload.turn_id);
    if (row.type === 'token_usage_record') {
      const response = metadataTurn(provider, context.session, id(payload?.response_id), at, child(payload, 'usage'), payload?.model ?? context.model);
      // Native response IDs are stable across copied/forked rollouts.
      return response && { ...response, recordId: usageRecordId({ provider, turnId: response.turnId, sourceKind: 'backfill' }, response.timestamp) };
    }
    if (row.type !== 'event_msg' || payload?.type !== 'token_count') return undefined;
    const info = child(payload, 'info');
    const total = child(info, 'total_token_usage');
    if (!total) return undefined;
    const counts = figures(total, format);
    if (counts.input === undefined || counts.output === undefined) return undefined;
    const watermark = JSON.stringify(counts);
    if (watermark === context.cumulative) return undefined;
    context.cumulative = watermark;
    // Repeated rate-limit updates can carry the exact same cumulative
    // watermark. Only count a new last request, never the lifetime total.
    return metadataTurn(provider, context.session, id(payload.response_id) ?? `sample-${at}`, at,
      child(info, 'last_token_usage'), context.model);
  }
  if (format === 'copilot_events' && row.type === 'assistant.usage') {
    const usage = child(row, 'data');
    return metadataTurn(provider, id(row.sessionId) ?? context.session, id(row.id), at, usage, usage?.model);
  }
  if (format === 'antigravity_usage' && (row.type === 'turn_usage' || row.type === 'usage')) {
    const usage = child(row, 'usage');
    return metadataTurn(provider, id(row.sessionId) ?? context.session, id(row.turnId) ?? id(row.id), at, usage, row.model ?? usage?.model);
  }
  return undefined;
}

const SOURCES = {
  claude_jsonl: { root: ['.claude', 'projects'], file: /^[-\w]+\.jsonl$/ },
  codex_rollout: { root: ['.codex', 'sessions'], file: /^rollout-[-\w]+\.jsonl$/ },
  copilot_events: { root: ['.copilot', 'session-state'], file: /^events\.jsonl$/ },
  antigravity_usage: { root: ['.gemini', 'antigravity-cli'], file: /^(history|events|usage)\.jsonl$/ },
} as const;

/** Check each directory from the trusted home root, including intermediate directories. */
function sessionFromFile(format: UsageHistoryFormat, root: string, file: string): string | undefined {
  switch (format) {
    case 'claude_jsonl': return id(path.basename(file, '.jsonl'));
    case 'copilot_events': return id(path.basename(path.dirname(file)));
    case 'codex_rollout': return undefined;
    case 'antigravity_usage': {
      const [directory, session, leaf] = path.relative(root, file).split(path.sep);
      return directory === 'conversations' && leaf ? id(session) : undefined;
    }
  }
}

function checkedPath(home: string, candidate: string): string {
  const relative = path.relative(home, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid history directory.');
  let directory = home;
  const stats = [requirePlainDir(directory)];
  for (const part of relative.split(path.sep).filter(Boolean)) {
    directory = path.join(directory, part);
    stats.push(requirePlainDir(directory));
  }
  return stats.map((stat) => `${stat.dev}:${stat.ino}`).join('/');
}

export function usageNativeSession(turn: UsageLedgerTurn): string | undefined {
  return turn.provider && turn.nativeSessionId ? JSON.stringify([turn.provider, turn.nativeSessionId]) : undefined;
}

/** When live runs with no native session id ran, by provider: [from, to] in ms. */
export type UsageRunSpans = Map<string, Array<readonly [number, number]>>;

/** Clock slack between Clubhouse's run bounds and the CLI's line stamps. */
const RUN_SLACK_MS = 5_000;
/** Assumed length of a run whose line says neither when it started nor how long it took. */
const UNTIMED_RUN_MS = 24 * 60 * 60_000;

/**
 * A live run with no native session id can't be matched to its provider history
 * by session, so it owns its provider's requests made while it ran, and no
 * others. A run that reported no tokens has none to count twice.
 */
export function addUsageRunSpan(spans: UsageRunSpans, turn: UsageLedgerTurn): void {
  if (!turn.provider || turn.completeness === 'unreported') return;
  const end = Date.parse(turn.timestamp);
  // Headless and terminal run lines carry their start in the session id.
  const named = /^(?:headless|terminal):(\d+)$/.exec(turn.sessionId ?? '')?.[1];
  const start = Math.min(end, named ? Number(named) : end - (turn.durationMs ?? UNTIMED_RUN_MS));
  const list = spans.get(turn.provider) ?? [];
  list.push([start - RUN_SLACK_MS, end + RUN_SLACK_MS]);
  spans.set(turn.provider, list);
}

export function coveredByUsageRun(spans: UsageRunSpans, provider: string | undefined, at: number): boolean {
  return spans.get(provider ?? '')?.some(([from, to]) => at >= from && at <= to) === true;
}

interface ScanLimits {
  oldest?: string;
  clearedAt?: number;
  now: number;
  ownedSessions: ReadonlySet<string>;
  ownedRuns: UsageRunSpans;
}

export async function scanProviderUsageHistory(home: string, provider: UsageLedgerProvider, limits: ScanLimits): Promise<{
  report: UsageBackfillProviderResult;
  turns: UsageLedgerTurn[];
}> {
  const format = PROVIDER_DESCRIPTORS[provider].usageLedger.historyFormat;
  const source = SOURCES[format];
  const root = path.join(home, ...source.root);
  const report: UsageBackfillProviderResult = { provider, status: 'unavailable', eligible: 0, skipped: 0, through: null };
  const turns = new Map<string, UsageLedgerTurn>();
  const liveRequestIds = new Set<string>();
  const result = () => ({ report, turns: [...turns.values()] });
  let bounded = false;
  let entries = 0;
  let files = 0;
  let bytes = 0;
  let providerMetadata = false;
  let unsupportedStore = false;
  let attemptedStore = false;

  function admit(turn: UsageLedgerTurn, target: Map<string, UsageLedgerTurn>): void {
    providerMetadata = true;
    const key = turn.recordId!;
    const at = Date.parse(turn.timestamp);
    const session = usageNativeSession(turn);
    const ownedSession = session !== undefined && limits.ownedSessions.has(session);
    // A Claude copy of live-attributed usage is ineligible even when the
    // copy's own session has no live attribution, regardless of scan order.
    if (format === 'claude_jsonl' && ownedSession) {
      liveRequestIds.add(key);
      if (target.delete(key)) report.skipped++;
    }
    if (ownedSession || liveRequestIds.has(key) || at > limits.now || at <= (limits.clearedAt ?? -Infinity)
      || (limits.oldest && turn.timestamp.slice(0, 10) < limits.oldest) || coveredByUsageRun(limits.ownedRuns, provider, at)) {
      report.skipped++;
      return;
    }
    const previous = target.get(key);
    target.set(key, previous ? { ...previous, ...definedFields(turn) } : turn);
  }

  function copilotDatabase(): void {
    const folder = path.join(home, '.copilot');
    const file = path.join(folder, 'session-store.db');
    try {
      const ancestry = checkedPath(home, folder);
      const fd = openPlainFile(file);
      try {
        if (checkedPath(home, folder) !== ancestry) throw new Error('Usage history directory changed.');
        attemptedStore = true;
        const snapshot = readCopilotSqliteUsage(fd);
        if (!snapshot) { unsupportedStore = true; return; }
        bounded ||= snapshot.bounded || (fs.lstatSync(file + '-wal', { throwIfNoEntry: false })?.size ?? 0) > 0;
        for (const row of snapshot.rows) {
          if (turns.size >= MAX_EVENTS) { bounded = true; break; }
          const when = typeof row.created_at === 'string'
            ? row.created_at.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, '$1T$2Z') : undefined;
          const usage: UsageJson = {};
          const fields = {
            inputTokens: row.input_tokens, outputTokens: row.output_tokens, cacheReadTokens: row.cache_read_tokens,
            cacheWriteTokens: row.cache_write_tokens, reasoningTokens: row.reasoning_tokens, durationMs: row.duration_ms,
          };
          for (const [key, value] of Object.entries(fields)) {
            const number = count(value);
            if (number !== undefined) usage[key] = number;
          }
          const turn = metadataTurn(provider, id(row.session_id), id(row.event_id), timestamp(when), usage, row.model);
          if (turn) admit(turn, turns);
          else { bounded = true; report.skipped++; }
        }
      } finally { fs.closeSync(fd); }
    } catch (err) {
      // telemetry-exempt: a missing optional database falls back to the JSONL source.
      if (errno(err) !== 'ENOENT') bounded = true;
    }
  }

  async function scanFile(file: string): Promise<void> {
    const folder = path.dirname(file);
    const ancestry = checkedPath(home, folder);
    const fd = openPlainFile(file, { maxBytes: Math.min(MAX_FILE_BYTES, MAX_PROVIDER_BYTES - bytes) });
    let stream: fs.ReadStream | undefined;
    try {
      const size = fs.fstatSync(fd).size;
      bytes += size;
      if (checkedPath(home, folder) !== ancestry) throw new Error('Usage history directory changed.');
      if (!size) return;
      const context: ImportContext = { session: sessionFromFile(format, root, file) };
      stream = fs.createReadStream(file, { fd, end: size - 1, encoding: 'utf8' });
      const codexRequests = new Map<string, UsageLedgerTurn>();
      const codexCounters = new Map<string, UsageLedgerTurn>();
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line) continue;
        if (Buffer.byteLength(line) > MAX_EVENT_BYTES || turns.size + codexRequests.size + codexCounters.size >= MAX_EVENTS) { bounded = true; break; }
        // Most lines are message events. No content value is decoded even when
        // one of these markers appears inside its text.
        if (!/usage|session_meta|turn_context|task_started|token_count/.test(line)) continue;
        let turn: UsageLedgerTurn | undefined;
        let type: UsageJson[string] | undefined;
        try {
          const event = readUsageJson(line, META);
          type = event.type;
          if (format === 'claude_jsonl' && type === 'assistant' && event.isSidechain === true) {
            if (child(child(event, 'message'), 'usage')) {
              report.excludedSidechainRecords = (report.excludedSidechainRecords ?? 0) + 1;
              report.skipped++;
            }
            continue;
          }
          turn = parseEvent(event, provider, format, context);
          if (context.forked) {
            report.excludedSubagentRollouts = (report.excludedSubagentRollouts ?? 0) + 1;
            report.skipped++;
            break;
          }
        } catch { /* telemetry-exempt: malformed input is counted, never logged */ bounded = true; report.skipped++; }
        if (!turn) continue;
        const target = format !== 'codex_rollout' ? turns : type === 'token_usage_record' ? codexRequests : codexCounters;
        admit(turn, target);
      }
      // Modern Codex writes both representations for the same requests.
      // Use explicit per-response evidence when available, or the legacy
      // counter fallback for older rollouts.
      for (const [key, turn] of codexRequests.size ? codexRequests : codexCounters) turns.set(key, turn);
      // A capped or concurrently truncated stream cannot establish coverage.
      if (!context.forked && stream.bytesRead !== size) bounded = true;
    } finally {
      if (stream) stream.destroy();
      else fs.closeSync(fd);
    }
  }

  async function visit(directory: string, depth: number): Promise<void> {
    checkedPath(home, directory);
    const handle = await fs.promises.opendir(directory);
    for await (const entry of handle) {
      if (++entries > MAX_ENTRIES || files >= MAX_FILES || bytes >= MAX_PROVIDER_BYTES || turns.size >= MAX_EVENTS) { bounded = true; break; }
      const candidate = path.join(directory, entry.name);
      // AGY's home also contains credentials, settings and binary state. Only
      // its explicitly known history file and conversation directory qualify.
      if (format === 'antigravity_usage' && depth === 0 && !['history.jsonl', 'conversations'].includes(entry.name)) continue;
      try {
        if (entry.isSymbolicLink()) { bounded = true; report.skipped++; continue; }
        if (entry.isDirectory() && depth < MAX_DEPTH) await visit(candidate, depth + 1);
        else if (entry.isDirectory()) bounded = true;
        else if (entry.isFile() && source.file.test(entry.name)) {
          files++;
          await scanFile(candidate);
        }
      } catch {
        // telemetry-exempt: unsafe, missing, damaged and oversized files contribute coverage evidence only.
        bounded = true;
        report.skipped++;
      }
    }
  }

  try { await visit(root, 0); }
  catch (err) {
    // telemetry-exempt: distinguish missing from inaccessible or unsafe.
    if (errno(err) !== 'ENOENT') bounded = true;
  }
  if (format === 'claude_jsonl') {
    // This file describes account-level aggregates. It may establish that a
    // history source existed, but adding its counts would duplicate turns.
    try {
      const folder = path.join(home, '.claude');
      checkedPath(home, folder);
      const fd = openPlainFile(path.join(folder, 'stats-cache.json'), { maxBytes: MAX_FILE_BYTES });
      try {
        const stats = readUsageJson(fs.readFileSync(fd, 'utf8'), { firstSessionDate: true, totalSessions: true });
        if (timestamp(stats.firstSessionDate) && count(stats.totalSessions)) providerMetadata = true;
      } finally { fs.closeSync(fd); }
    } catch (err) {
      // telemetry-exempt: optional coverage source only
      if (errno(err) !== 'ENOENT') bounded = true;
    }
  }
  if (format === 'copilot_events') copilotDatabase();
  if (bounded) {
    report.status = 'partial';
    report.reason = 'bounded_or_unreadable';
  } else if (turns.size) {
    report.status = 'complete';
  } else if (unsupportedStore) {
    report.status = 'skipped';
    report.reason = 'unsupported_format';
  } else if (files || providerMetadata || attemptedStore) {
    report.status = 'skipped';
    report.reason = 'no_usage_events';
  } else {
    report.reason = 'no_source';
  }
  if (format === 'antigravity_usage' && !providerMetadata && !bounded) {
    const store = ['.gemini', 'antigravity-cli', 'conversation_summaries.db'];
    try {
      const file = path.join(home, ...store);
      checkedPath(home, path.dirname(file));
      if (fs.lstatSync(file).isFile()) {
        report.status = 'skipped';
        report.reason = 'unsupported_format';
      }
    } catch { /* telemetry-exempt: a binary-store probe is optional */ }
  }
  report.eligible = turns.size;
  for (const turn of turns.values()) if (!report.through || turn.timestamp > report.through) report.through = turn.timestamp;
  return result();
}

export function readUsageBackfillState(dir: string): UsageBackfillState | null {
  try {
    const cutoff = readUsageLedgerPreferences(dir).clearedAt ?? -Infinity;
    const fd = openPlainFile(path.join(dir, USAGE_BACKFILL_STATE_FILE), { maxBytes: 4096 });
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!isRecord(raw) || !Array.isArray(raw.providers)) return null;
      const finishedAt = timestamp(raw.finishedAt);
      if (!finishedAt || Date.parse(finishedAt) <= cutoff) return null;
      const saved: unknown[] = raw.providers;
      const providers = USAGE_LEDGER_PROVIDERS.flatMap<UsageBackfillProviderResult>((provider) => {
        const entry: unknown = saved.find((item: unknown) => isRecord(item) && item.provider === provider);
        if (!isRecord(entry) || (entry.status !== 'complete' && entry.status !== 'partial' && entry.status !== 'skipped' && entry.status !== 'unavailable')) return [];
        const reason = entry.reason;
        const excludedSidechainRecords = count(entry.excludedSidechainRecords);
        const excludedSubagentRollouts = count(entry.excludedSubagentRollouts);
        return [{
          provider, status: entry.status, eligible: count(entry.eligible) ?? 0, skipped: count(entry.skipped) ?? 0, through: timestamp(entry.through) ?? null,
          ...(excludedSidechainRecords && { excludedSidechainRecords }),
          ...(excludedSubagentRollouts && { excludedSubagentRollouts }),
          ...((reason === 'no_source' || reason === 'no_usage_events' || reason === 'unsupported_format' || reason === 'bounded_or_unreadable'
            || reason === 'logging_disabled') && { reason }),
        }];
      });
      const skippedLedgerLines = count(raw.skippedLedgerLines);
      return { finishedAt, providers, ...(skippedLedgerLines && { skippedLedgerLines }) };
    } finally { fs.closeSync(fd); }
  } catch {
    // telemetry-exempt: missing or invalid state means no trustworthy watermark.
    return null;
  }
}

export async function runUsageBackfill(home?: string, now = Date.now()): Promise<UsageBackfillState> {
  const dir = activeUsageStoreDir();
  if (!dir || !recordingUsageLedger()) return {
    finishedAt: new Date(now).toISOString(),
    providers: USAGE_LEDGER_PROVIDERS.map<UsageBackfillProviderResult>((provider) => ({ provider, status: 'skipped', eligible: 0, skipped: 0, through: null, reason: 'logging_disabled' })),
  };

  const { clearedAt, retentionDays } = readUsageLedgerPreferences(dir);
  const ownedSessions = new Set<string>();
  const ownedRuns: UsageRunSpans = new Map();
  const files = usageStoreFiles(dir, undefined, now);
  if (!files) throw new Error('Usage history is unavailable.');
  const importedIds = new Set<string>();
  let skippedLedgerLines = 0;
  const { unreadableDays } = await readStoredUsage(files, (record) => {
    if (record === null) { skippedLedgerLines++; return; }
    const turn = projectLedgerTurn(record);
    if (!turn) return;
    if (turn.sourceKind === 'backfill') {
      if (turn.recordId) importedIds.add(turn.recordId);
      return;
    }
    if (!turn.provider) return;
    const session = usageNativeSession(turn);
    if (session) ownedSessions.add(session);
    else addUsageRunSpan(ownedRuns, turn);
  }, true);
  if (unreadableDays) throw new Error('Usage history contains unreadable days.');
  if (skippedLedgerLines) appLog('core:usage', 'warn', 'Skipped malformed usage ledger records during backfill', { meta: { count: skippedLedgerLines } });
  const providers: UsageBackfillProviderResult[] = [];
  for (const provider of USAGE_LEDGER_PROVIDERS) {
    const { report, turns } = await scanProviderUsageHistory(home ?? path.dirname(path.dirname(dir)), provider, {
      now, oldest: oldestKeptUsageDay(now, retentionDays), clearedAt, ownedSessions, ownedRuns,
    });
    providers.push(report);
    turns.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    for (let begin = 0; begin < turns.length;) {
      const day = turns[begin].timestamp.slice(0, 10);
      let end = begin;
      while (end < turns.length && end - begin < WRITES_PER_BATCH && turns[end].timestamp.startsWith(day)) end++;
      if (!recordingUsageLedger()) throw new Error('Usage recording is disabled.');
      recordBackfilledTurns(turns.slice(begin, end), importedIds);
      begin = end;
      await setImmediate();
    }
  }
  const state = { finishedAt: new Date(now).toISOString(), providers, ...(skippedLedgerLines && { skippedLedgerLines }) };
  replaceUsageStoreMetadata(dir, USAGE_BACKFILL_STATE_FILE, JSON.stringify(state));
  return state;
}
