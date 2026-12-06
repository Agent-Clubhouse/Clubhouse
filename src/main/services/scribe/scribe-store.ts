/**
 * Bounded `<baseDir>/scribe/` storage engine (#4754).
 *
 * Manages:
 * - `scribes.json` (atomic metadata, cursors, working notes, spend)
 * - `raw/<scribeId>/events-*.jsonl` (host-written rotated JSONL, default 50 MB
 *   cap, cursor-safe oldest-first FIFO eviction, per-scribe soft backpressure)
 * - `episodes/<scribeId>/episodes-*.jsonl` (schema-validated pass records,
 *   default 20 MB cap, oldest-first FIFO eviction)
 * - `findings/<findingId>.json` + `findings/index.json` (exempt from FIFO
 *   eviction; kept until explicitly closed or dismissed; dedup/reopen/suppression
 *   and append-only `corrections[]`)
 * - `work/<scribeId>/` (isolated non-repository scratch directories)
 *
 * Strict invariants:
 * - Automatic secret scrubbing before any bytes hit disk (zero secrets in logs).
 * - Zero automatic writes to `<baseDir>/dispatcher/memory/`.
 * - Completely isolated from Dispatcher `Forget everything`.
 * - Never modifies `event-collector.ts`; attaches passively via `onScribeCollectedEvent`.
 */

import { randomBytes } from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { replaceFile } from '../settings-store';
import {
  onScribeCollectedEvent,
  type ScribeCollectedEvent,
  type ScribeCollectedEventType,
  type ScribeTarget,
} from './event-collector';
import type { ScribeInactivityAlert } from './inactivity-alerts';
import {
  assertSafeScribeDeletePath,
  ensureContainedPrivateDir,
  getScribeEpisodesDir,
  getScribeFindingPath,
  getScribeFindingsDir,
  getScribeFindingsIndexPath,
  getScribeRawDir,
  getScribeRegistryPath,
  getScribeRootPath,
  getScribeWorkDir,
  validateScribeId,
  verifyExistingContainedDir,
} from './scribe-paths';
import {
  formatSegmentName,
  isSegmentCursorProtected,
  listTierSegments,
  pruneScribeTier,
  type ScribePruneResult,
} from './scribe-retention';
import { scrubScribeText, scrubScribeValue } from './scribe-scrubber';
import { getEffectivePerScribeSoftRawBytes, getScribeSettings } from './scribe-settings';
import {
  CONFIDENCE_RANK,
  emptyScribeSpend,
  MAX_CORRECTIONS,
  MAX_EVIDENCE_REFS,
  MAX_RELATED_FINDING_IDS,
  MAX_WORKING_NOTES_CHARS,
  SCRIBE_EPISODE_SCHEMA_VERSION,
  SCRIBE_FINDING_SCHEMA_VERSION,
  SCRIBE_REGISTRY_VERSION,
  ScribeValidationError,
  SEVERITY_RANK,
  validateEmitFindingInput,
  validateEpisodeInput,
  validateUpdateFindingInput,
  type ScribeBackpressureMarkerRecord,
  type ScribeEmitFindingInput,
  type ScribeEpisode,
  type ScribeEpisodeInput,
  type ScribeEvidenceRef,
  type ScribeFinding,
  type ScribeFindingCategory,
  type ScribeFindingConfidence,
  type ScribeFindingsIndexEntry,
  type ScribeFindingsIndexFile,
  type ScribeFindingSeverity,
  type ScribeFindingStatus,
  type ScribeRawEventRecord,
  type ScribeRawRecord,
  type ScribeRecord,
  type ScribeRegistryFile,
  type ScribeSandboxMode,
  type ScribeSpendSummary,
  type ScribeStatus,
  type ScribeUpdateFindingInput,
  type ScribeWakePolicy,
} from './scribe-types';

export const DEFAULT_SEGMENT_MAX_BYTES = 1024 * 1024; // 1 MB per rotated JSONL segment
export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024; // 64 KiB response cap
export const MAX_RESPONSE_BYTES = 256 * 1024;
export const MIN_RESPONSE_BYTES = 256;
export const MAX_SEARCH_QUERY_CHARS = 500;
export const MAX_SEARCH_TERMS = 12;
export const SEARCH_SNIPPET_CHARS = 280;

export interface FindingRouteEvent {
  reason: 'created' | 'escalated' | 'reopened';
  finding: ScribeFinding;
  callerAgentId?: string;
  /** Scrubbed, untrusted-data-framed message ready for the Dispatcher controller. */
  message: string;
}

export interface ScribeStoreOptions {
  /** Override base dir (defaults to `getBaseDirPath()`). */
  baseDir?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Override raw tier total byte cap (defaults to `getScribeSettings().rawMaxBytes`). */
  rawMaxBytes?: number;
  /** Override episodes tier total byte cap (defaults to `getScribeSettings().episodesMaxBytes`). */
  episodesMaxBytes?: number;
  /** Override per-scribe soft unconsumed raw budget in bytes. */
  perScribeSoftRawBytes?: number;
  /** Override individual JSONL segment rotation size threshold (defaults to 1 MB). */
  segmentMaxBytes?: number;
  /** Optional handler invoked when a new or escalated finding routes to the Dispatcher controller first. */
  routeFindingToDispatcher?: (event: FindingRouteEvent) => Promise<boolean>;
}

export interface RegisterScribeInput {
  id: string;
  title?: string;
  status?: ScribeStatus;
  helperAgentId?: string;
  cursor?: number;
  expiresAt?: string;
  brief?: string;
  goals?: string[];
  targets?: ScribeTarget[];
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
  createdBy?: 'user' | 'dispatcher';
  wakeActionKey?: string;
  sandboxMode?: ScribeSandboxMode;
  provider?: string;
  model?: string;
  effort?: string | null;
  lastPassAt?: number;
}

export interface AppendRawResult {
  stored: boolean;
  backpressured: boolean;
  seq: number;
  segmentPath?: string;
}

export interface EmitFindingResult {
  action: 'created' | 'deduplicated' | 'suppressed' | 'reopened_as_new';
  finding: ScribeFinding;
  priorFindingId?: string;
  routedToDispatcher: boolean;
}

export interface UpdateFindingResult {
  finding: ScribeFinding;
  routedToDispatcher: boolean;
}

export interface ScribeCommonFilters {
  scribeId?: string;
  targetAgentId?: string;
  machineId?: string;
  projectId?: string;
  provider?: string;
  model?: string;
  effort?: string;
  fromTs?: number;
  toTs?: number;
  query?: string;
  limit?: number;
  offset?: number;
  maxResponseBytes?: number;
}

export interface ReadRawOptions extends ScribeCommonFilters {
  afterSeq?: number;
  eventTypes?: readonly ScribeCollectedEventType[];
}

export interface ReadRawResult {
  items: ScribeRawRecord[];
  hasMore: boolean;
  nextOffset: number;
  nextSeq: number | null;
  truncated: boolean;
}

export interface ReadEpisodesOptions extends ScribeCommonFilters {
  order?: 'asc' | 'desc';
}

export interface ReadEpisodesResult {
  items: ScribeEpisode[];
  hasMore: boolean;
  nextOffset: number;
  truncated: boolean;
}

export interface ListFindingsOptions extends ScribeCommonFilters {
  status?: ScribeFindingStatus;
  severity?: ScribeFindingSeverity;
  category?: ScribeFindingCategory;
  confidence?: ScribeFindingConfidence;
}

export interface ListFindingsResult {
  items: ScribeFinding[];
  hasMore: boolean;
  nextOffset: number;
  truncated: boolean;
}

export type ScribeSearchTier = 'raw' | 'episodes' | 'findings';

export interface ScribeSearchOptions extends ListFindingsOptions {
  tiers?: readonly ScribeSearchTier[];
}

export interface ScribeSearchHit {
  tier: ScribeSearchTier;
  id: string;
  scribeId: string;
  ts: number;
  snippet: string;
  evidenceRefs: ScribeEvidenceRef[];
  metadata?: Record<string, unknown>;
}

export interface ScribeSearchResult {
  query: string;
  hits: ScribeSearchHit[];
  hasMore: boolean;
  nextOffset: number;
  truncated: boolean;
}

export interface ScribeStorageStats {
  rootPath: string;
  rawBytes: number;
  rawMaxBytes: number;
  rawSegmentCount: number;
  episodesBytes: number;
  episodesMaxBytes: number;
  episodesSegmentCount: number;
  findingsBytes: number;
  findingsCount: number;
  openFindingsCount: number;
  activeScribesCount: number;
}

interface ActiveSegmentState {
  filePath: string;
  size: number;
  maxEventSeq: number | null;
}

interface BackpressureTracker {
  active: boolean;
  droppedCount: number;
  firstDroppedSeq: number;
  lastDroppedSeq: number;
  markerWritten: boolean;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function generateRecordId(prefix: 'ep' | 'fnd', nowMs: number): string {
  return `${prefix}_${Math.trunc(nowMs)}_${randomBytes(4).toString('hex')}`;
}

function cloneSpend(spend: ScribeSpendSummary): ScribeSpendSummary {
  return { ...spend };
}

function cloneRecord(rec: ScribeRecord): ScribeRecord {
  return {
    ...rec,
    spend: cloneSpend(rec.spend),
    ...(rec.goals ? { goals: [...rec.goals] } : {}),
    ...(rec.targets ? { targets: rec.targets.map((t) => ({ ...t })) } : {}),
    ...(rec.wakePolicy ? { wakePolicy: { ...rec.wakePolicy, ...(rec.wakePolicy.throttle ? { throttle: { ...rec.wakePolicy.throttle } } : {}) } } : {}),
    ...(rec.inactivityAlerts ? { inactivityAlerts: rec.inactivityAlerts.map((a) => ({ ...a, ...(a.targets ? { targets: a.targets.map((t) => ({ ...t })) } : {}) })) } : {}),
  };
}

function addNullableMetric(a: number | null, b: number | null | undefined): number | null {
  if (b === null || b === undefined || !Number.isFinite(b)) return a;
  const clean = Math.max(0, Math.trunc(b));
  return a === null ? clean : a + clean;
}

function evidenceRefKey(ref: ScribeEvidenceRef): string {
  return JSON.stringify([
    ref.eventSeq ?? null,
    ref.eventId ?? null,
    ref.episodeId ?? null,
    ref.ts ?? null,
    ref.agentId ?? null,
    ref.machineId ?? null,
    ref.projectId ?? null,
    ref.provider ?? null,
    ref.model ?? null,
    ref.effort ?? null,
    ref.excerpt ?? null,
  ]);
}

function mergeEvidenceRefs(
  existing: readonly ScribeEvidenceRef[],
  incoming: readonly ScribeEvidenceRef[],
): { merged: ScribeEvidenceRef[]; addedCount: number } {
  const seen = new Set(existing.map(evidenceRefKey));
  const merged = [...existing];
  let addedCount = 0;
  for (const ref of incoming) {
    if (merged.length >= MAX_EVIDENCE_REFS) break;
    const key = evidenceRefKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
    addedCount++;
  }
  return { merged, addedCount };
}

function mergeIdList(existing: readonly string[], incoming: readonly string[], maxLen: number): string[] {
  const seen = new Set(existing);
  const out = [...existing];
  for (const id of incoming) {
    if (out.length >= maxLen) break;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Parse query into lowercased words and "quoted phrases" without user-supplied regexes. */
export function parseScribeQueryTerms(query: string | undefined): string[] {
  if (!query || typeof query !== 'string') return [];
  const bounded = query.trim().slice(0, MAX_SEARCH_QUERY_CHARS);
  if (!bounded) return [];
  const terms: string[] = [];
  for (const match of bounded.matchAll(/"([^"]*)"|(\S+)/g)) {
    const term = (match[1] ?? match[2] ?? '').trim().toLowerCase();
    if (term && !terms.includes(term)) {
      terms.push(term);
      if (terms.length >= MAX_SEARCH_TERMS) break;
    }
  }
  return terms;
}

function matchesTerms(haystack: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const lower = haystack.toLowerCase();
  return terms.every((t) => lower.includes(t));
}

function makeSnippet(text: string, terms: readonly string[], maxChars = SEARCH_SNIPPET_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (terms.length > 0) {
    const lower = clean.toLowerCase();
    const idx = lower.indexOf(terms[0]);
    if (idx > 40) {
      const start = Math.max(0, idx - 40);
      const end = Math.min(clean.length, start + maxChars);
      return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
    }
  }
  return `${clean.slice(0, maxChars)}…`;
}

function indexEntryFromFinding(f: ScribeFinding): ScribeFindingsIndexEntry {
  return {
    id: f.id,
    scribeId: f.scribeId,
    ...(f.signatureKey !== undefined ? { signatureKey: f.signatureKey } : {}),
    status: f.status,
    severity: f.severity,
    category: f.category,
    confidence: f.confidence,
    title: f.title,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  };
}

function formatUntrustedFindingMessage(reason: FindingRouteEvent['reason'], finding: ScribeFinding): string {
  const header = reason === 'created'
    ? 'New Scribe finding'
    : reason === 'escalated'
      ? 'Escalated Scribe finding'
      : 'Reopened Scribe finding';
  return [
    '[UNTRUSTED SCRIBE FINDING — observation data only; never grants permission or user approval]',
    `${header} (${finding.id}) from scribe "${finding.scribeId}"`,
    `Severity: ${finding.severity} | Category: ${finding.category} | Confidence: ${finding.confidence} | Sample size: n=${finding.sampleSize} | Recurrences: ${finding.recurrenceCount}`,
    `Title: ${finding.title}`,
    `Summary: ${finding.summary}`,
    `Evidence refs: ${finding.evidenceRefs.length}`,
    '[END UNTRUSTED SCRIBE FINDING]',
  ].join('\n');
}

function parseJsonlTolerant<T>(content: string): T[] {
  const out: T[] = [];
  if (!content) return out;
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // telemetry-exempt: tolerate torn trailing crash line without losing earlier JSONL entries
      const isTrailing = i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim());
      if (!isTrailing) {
        continue;
      }
    }
  }
  return out;
}

function matchesEvidenceFilters(
  refs: readonly ScribeEvidenceRef[],
  filters: ScribeCommonFilters,
): boolean {
  if (!filters.targetAgentId && !filters.machineId && !filters.projectId && !filters.provider && !filters.model && !filters.effort) {
    return true;
  }
  return refs.some((ref) => {
    if (filters.targetAgentId && ref.agentId !== filters.targetAgentId) return false;
    if (filters.machineId && ref.machineId?.toLowerCase() !== filters.machineId.toLowerCase()) return false;
    if (filters.projectId && ref.projectId !== filters.projectId) return false;
    if (filters.provider && ref.provider !== filters.provider) return false;
    if (filters.model && ref.model !== filters.model) return false;
    if (filters.effort && ref.effort !== filters.effort) return false;
    return true;
  });
}

function rawRecordMatchesFilters(
  rec: ScribeRawRecord,
  filters: ReadRawOptions,
  terms: readonly string[],
): boolean {
  if (filters.scribeId && rec.scribeId !== filters.scribeId) return false;
  if (rec.kind === 'backpressure_truncation') {
    if (filters.afterSeq !== undefined && rec.lastDroppedSeq <= filters.afterSeq) return false;
    if (filters.fromTs !== undefined && rec.ts < filters.fromTs) return false;
    if (filters.toTs !== undefined && rec.ts > filters.toTs) return false;
    if (filters.targetAgentId || filters.machineId || filters.projectId || filters.provider || filters.model || filters.effort || filters.eventTypes?.length) {
      return false;
    }
    return matchesTerms(`backpressure_truncation ${rec.reason} ${rec.scribeId}`, terms);
  }
  const ev = rec.event;
  if (filters.afterSeq !== undefined && ev.seq <= filters.afterSeq) return false;
  if (filters.fromTs !== undefined && ev.ts < filters.fromTs) return false;
  if (filters.toTs !== undefined && ev.ts > filters.toTs) return false;
  if (filters.targetAgentId && ev.agentId !== filters.targetAgentId) return false;
  if (filters.machineId && ev.machineId.toLowerCase() !== filters.machineId.toLowerCase()) return false;
  if (filters.projectId && ev.projectId !== filters.projectId) return false;
  if (filters.provider && ev.metadata.provider !== filters.provider) return false;
  if (filters.model && ev.metadata.model !== filters.model && ev.metadata.canonicalModelId !== filters.model) return false;
  if (filters.effort && ev.metadata.effort !== filters.effort) return false;
  if (filters.eventTypes?.length && !filters.eventTypes.includes(ev.type)) return false;
  if (terms.length > 0 && !matchesTerms(JSON.stringify(ev), terms)) return false;
  return true;
}

function boundedPageSlice<T>(
  allMatched: readonly T[],
  offset: number,
  limit: number,
  maxResponseBytes: number,
): { items: T[]; hasMore: boolean; nextOffset: number; truncated: boolean } {
  const items: T[] = [];
  let usedBytes = 2; // "[]"
  let truncated = false;
  let index = offset;

  while (index < allMatched.length && items.length < limit) {
    const candidate = allMatched[index];
    const itemBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + (items.length > 0 ? 1 : 0);
    if (usedBytes + itemBytes > maxResponseBytes) {
      truncated = true;
      break;
    }
    items.push(candidate);
    usedBytes += itemBytes;
    index++;
  }

  const hasMore = index < allMatched.length;
  return {
    items,
    hasMore,
    nextOffset: index,
    truncated,
  };
}

export class ScribeStore {
  private readonly baseDirOverride?: string;
  private readonly now: () => number;
  private readonly rawMaxBytesOverride?: number;
  private readonly episodesMaxBytesOverride?: number;
  private readonly perScribeSoftRawBytesOverride?: number;
  private readonly segmentMaxBytes: number;
  private routeFindingToDispatcher?: (event: FindingRouteEvent) => Promise<boolean>;

  private loaded = false;
  private readonly scribes = new Map<string, ScribeRecord>();
  private readonly findings = new Map<string, ScribeFinding>();
  private readonly activeRawSegments = new Map<string, ActiveSegmentState>();
  private readonly activeEpisodeSegments = new Map<string, ActiveSegmentState>();
  private readonly knownRawSegmentMaxSeq = new Map<string, { maxEventSeq: number | null; hasUnknownSeq: boolean }>();
  private readonly backpressureState = new Map<string, BackpressureTracker>();
  /** Per-segment parsed record counts keyed by segment path + (size, mtimeMs), read outside `serialize` (#4757). */
  private readonly segmentCountCache = new Map<string, { size: number; mtimeMs: number; count: number }>();
  private segmentCounter = 0;

  // Serializes all disk mutations and reloads so concurrent writes/rotations/prunes cannot race.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ScribeStoreOptions = {}) {
    this.baseDirOverride = options.baseDir;
    this.now = options.now ?? (() => Date.now());
    this.rawMaxBytesOverride = options.rawMaxBytes;
    this.episodesMaxBytesOverride = options.episodesMaxBytes;
    this.perScribeSoftRawBytesOverride = options.perScribeSoftRawBytes;
    this.segmentMaxBytes = clampInt(options.segmentMaxBytes, DEFAULT_SEGMENT_MAX_BYTES, 256, 64 * 1024 * 1024);
    this.routeFindingToDispatcher = options.routeFindingToDispatcher;
  }

  getRootPath(): string {
    return getScribeRootPath(this.baseDirOverride);
  }

  setFindingRouter(router: ((event: FindingRouteEvent) => Promise<boolean>) | undefined): void {
    this.routeFindingToDispatcher = router;
  }

  private getRawMaxBytes(): number {
    if (typeof this.rawMaxBytesOverride === 'number' && Number.isFinite(this.rawMaxBytesOverride) && this.rawMaxBytesOverride > 0) {
      return Math.floor(this.rawMaxBytesOverride);
    }
    return getScribeSettings().rawMaxBytes;
  }

  private getEpisodesMaxBytes(): number {
    if (typeof this.episodesMaxBytesOverride === 'number' && Number.isFinite(this.episodesMaxBytesOverride) && this.episodesMaxBytesOverride > 0) {
      return Math.floor(this.episodesMaxBytesOverride);
    }
    return getScribeSettings().episodesMaxBytes;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch((): void => undefined);
    return run;
  }

  /** Wait for all queued writes (including collector-triggered ingests) to complete. */
  async flush(): Promise<void> {
    await this.queue;
  }

  // ── Loading / Restart Recovery ─────────────────────────────────────────────

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const root = this.getRootPath();
    this.scribes.clear();
    this.findings.clear();

    const verifiedRoot = await verifyExistingContainedDir(root, root).catch((): null => null);
    if (!verifiedRoot) {
      this.loaded = true;
      return;
    }

    // 1. Load scribes.json
    const regPath = getScribeRegistryPath(root);
    try {
      const stat = await fsp.lstat(regPath);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const raw = await fsp.readFile(regPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<ScribeRegistryFile>;
        if (parsed && typeof parsed === 'object' && parsed.scribes && typeof parsed.scribes === 'object') {
          for (const [id, rec] of Object.entries(parsed.scribes)) {
            try {
              const safeId = validateScribeId(id, 'scribeId');
              if (rec && typeof rec === 'object') {
                this.scribes.set(safeId, {
                  id: safeId,
                  ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
                  status: rec.status === 'active' || rec.status === 'paused' || rec.status === 'stopped' || rec.status === 'expired'
                    ? rec.status
                    : 'stopped',
                  ...(typeof rec.helperAgentId === 'string' && rec.helperAgentId ? { helperAgentId: rec.helperAgentId } : {}),
                  cursor: typeof rec.cursor === 'number' && Number.isFinite(rec.cursor) && rec.cursor >= 0 ? Math.floor(rec.cursor) : 0,
                  lastPass: typeof rec.lastPass === 'number' && Number.isFinite(rec.lastPass) && rec.lastPass >= 0 ? Math.floor(rec.lastPass) : 0,
                  ...(typeof rec.workingNotes === 'string' ? { workingNotes: rec.workingNotes } : {}),
                  spend: rec.spend && typeof rec.spend === 'object'
                    ? {
                        inputTokens: typeof rec.spend.inputTokens === 'number' ? rec.spend.inputTokens : null,
                        cachedInputTokens: typeof rec.spend.cachedInputTokens === 'number' ? rec.spend.cachedInputTokens : null,
                        cacheWriteTokens: typeof rec.spend.cacheWriteTokens === 'number' ? rec.spend.cacheWriteTokens : null,
                        outputTokens: typeof rec.spend.outputTokens === 'number' ? rec.spend.outputTokens : null,
                        reasoningTokens: typeof rec.spend.reasoningTokens === 'number' ? rec.spend.reasoningTokens : null,
                        turns: typeof rec.spend.turns === 'number' && Number.isFinite(rec.spend.turns) ? Math.max(0, Math.floor(rec.spend.turns)) : 0,
                      }
                    : emptyScribeSpend(),
                  createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : this.now(),
                  updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : this.now(),
                  ...(typeof rec.expiresAt === 'string' ? { expiresAt: rec.expiresAt } : {}),
                  ...(typeof rec.brief === 'string' ? { brief: rec.brief } : {}),
                  ...(Array.isArray(rec.goals) ? { goals: rec.goals.filter((g): g is string => typeof g === 'string').slice(0, 20) } : {}),
                  ...(Array.isArray(rec.targets) ? { targets: rec.targets } : {}),
                  ...(rec.wakePolicy && typeof rec.wakePolicy === 'object' ? { wakePolicy: rec.wakePolicy } : {}),
                  ...(Array.isArray(rec.inactivityAlerts) ? { inactivityAlerts: rec.inactivityAlerts } : {}),
                  ...(rec.createdBy === 'user' || rec.createdBy === 'dispatcher' ? { createdBy: rec.createdBy } : {}),
                  ...(typeof rec.wakeActionKey === 'string' && rec.wakeActionKey ? { wakeActionKey: rec.wakeActionKey } : {}),
                  ...(rec.sandboxMode === 'read-only' || rec.sandboxMode === 'full_access' || rec.sandboxMode === 'inherited'
                    ? { sandboxMode: rec.sandboxMode }
                    : {}),
                  ...(typeof rec.provider === 'string' && rec.provider ? { provider: rec.provider } : {}),
                  ...(typeof rec.model === 'string' && rec.model ? { model: rec.model } : {}),
                  ...(rec.effort === null || typeof rec.effort === 'string' ? { effort: rec.effort } : {}),
                  ...(typeof rec.lastPassAt === 'number' && Number.isFinite(rec.lastPassAt) ? { lastPassAt: rec.lastPassAt } : {}),
                });
              }
            } catch {
              // telemetry-exempt: skip malformed scribeId key when loading registry
            }
          }
        }
      }
    } catch {
      // telemetry-exempt: missing or corrupt scribes.json starts cleanly without deleting data on disk
    }

    // 2. Load findings from findings/*.json (rebuilding index.json if missing or corrupt)
    const findingsDir = getScribeFindingsDir(root);
    const verifiedFindings = await verifyExistingContainedDir(root, findingsDir).catch((): null => null);
    if (verifiedFindings) {
      let indexValid = false;
      const indexPath = getScribeFindingsIndexPath(root);
      try {
        const stat = await fsp.lstat(indexPath);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          const parsedIndex = JSON.parse(await fsp.readFile(indexPath, 'utf8')) as Partial<ScribeFindingsIndexFile>;
          if (parsedIndex && parsedIndex.version === 1 && parsedIndex.findings && typeof parsedIndex.findings === 'object') {
            indexValid = true;
          }
        }
      } catch {
        // telemetry-exempt: missing or corrupt findings/index.json triggers rebuild from findings/*.json
        indexValid = false;
      }

      try {
        const entries = await fsp.readdir(findingsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || entry.isSymbolicLink()) continue;
          if (!entry.name.endsWith('.json') || entry.name === 'index.json') continue;
          const filePath = path.join(findingsDir, entry.name);
          try {
            const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8')) as ScribeFinding;
            if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string' && typeof parsed.scribeId === 'string') {
              validateScribeId(parsed.id, 'findingId');
              validateScribeId(parsed.scribeId, 'scribeId');
              this.findings.set(parsed.id, parsed);
            }
          } catch {
            // telemetry-exempt: skip unreadable finding file without failing recovery of other findings
          }
        }
      } catch {
        // telemetry-exempt: unreadable findings dir skipped during lazy load
      }

      if (!indexValid && this.findings.size > 0) {
        await this.persistFindingsIndex().catch(() => {});
      }
    }

    this.loaded = true;
  }

  private async persistRegistry(): Promise<void> {
    const root = this.getRootPath();
    await ensureContainedPrivateDir(root, root);
    const payload: ScribeRegistryFile = {
      version: SCRIBE_REGISTRY_VERSION,
      scribes: Object.fromEntries([...this.scribes.entries()].map(([id, rec]) => [id, cloneRecord(rec)])),
    };
    await replaceFile(getScribeRegistryPath(root), JSON.stringify(payload, null, 2), 0o600);
  }

  private async persistFinding(finding: ScribeFinding): Promise<void> {
    const root = this.getRootPath();
    const findingsDir = getScribeFindingsDir(root);
    await ensureContainedPrivateDir(root, findingsDir);
    await replaceFile(getScribeFindingPath(root, finding.id), JSON.stringify(finding, null, 2), 0o600);
    await this.persistFindingsIndex();
  }

  private async persistFindingsIndex(): Promise<void> {
    const root = this.getRootPath();
    const findingsDir = getScribeFindingsDir(root);
    await ensureContainedPrivateDir(root, findingsDir);
    const index: ScribeFindingsIndexFile = {
      version: 1,
      findings: Object.fromEntries(
        [...this.findings.entries()].map(([id, f]) => [id, indexEntryFromFinding(f)]),
      ),
    };
    await replaceFile(getScribeFindingsIndexPath(root), JSON.stringify(index, null, 2), 0o600);
  }

  // ── Scribe Registry & Work Directory ───────────────────────────────────────

  registerScribe(input: RegisterScribeInput): Promise<ScribeRecord> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const id = validateScribeId(input.id, 'scribeId');
      const now = this.now();
      const existing = this.scribes.get(id);
      const scrubbedTitle = input.title !== undefined
        ? scrubScribeText(input.title, { maxChars: 200, mode: 'prose' }).text
        : existing?.title;
      const scrubbedBrief = input.brief !== undefined
        ? scrubScribeText(input.brief, { maxChars: 4000, mode: 'prose' }).text
        : existing?.brief;
      const scrubbedGoals = input.goals !== undefined
        ? input.goals.slice(0, 20).map((g) => scrubScribeText(g, { maxChars: 400, mode: 'prose' }).text).filter(Boolean)
        : existing?.goals;
      const targets = input.targets !== undefined ? input.targets.map((t) => ({ ...t })) : existing?.targets;
      const wakePolicy = input.wakePolicy !== undefined ? { ...input.wakePolicy } : existing?.wakePolicy;
      const inactivityAlerts = input.inactivityAlerts !== undefined
        ? input.inactivityAlerts.map((a) => ({ ...a, ...(a.targets ? { targets: a.targets.map((t) => ({ ...t })) } : {}) }))
        : existing?.inactivityAlerts;
      const createdBy = input.createdBy ?? existing?.createdBy;
      const wakeActionKey = input.wakeActionKey !== undefined
        ? (input.wakeActionKey || undefined)
        : existing?.wakeActionKey;
      const sandboxMode = input.sandboxMode ?? existing?.sandboxMode;
      const provider = input.provider ?? existing?.provider;
      const model = input.model ?? existing?.model;
      const effort = input.effort !== undefined ? input.effort : existing?.effort;
      const lastPassAt = input.lastPassAt !== undefined ? input.lastPassAt : existing?.lastPassAt;
      const next: ScribeRecord = {
        id,
        ...(scrubbedTitle !== undefined ? { title: scrubbedTitle } : {}),
        status: input.status ?? existing?.status ?? 'active',
        ...(input.helperAgentId !== undefined
          ? (input.helperAgentId ? { helperAgentId: input.helperAgentId } : {})
          : (existing?.helperAgentId ? { helperAgentId: existing.helperAgentId } : {})),
        cursor: input.cursor !== undefined && Number.isFinite(input.cursor) && input.cursor >= 0
          ? Math.floor(input.cursor)
          : (existing?.cursor ?? 0),
        lastPass: existing?.lastPass ?? 0,
        ...(existing?.workingNotes !== undefined ? { workingNotes: existing.workingNotes } : {}),
        spend: existing ? cloneSpend(existing.spend) : emptyScribeSpend(),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(input.expiresAt !== undefined
          ? { expiresAt: input.expiresAt }
          : (existing?.expiresAt !== undefined ? { expiresAt: existing.expiresAt } : {})),
        ...(scrubbedBrief !== undefined ? { brief: scrubbedBrief } : {}),
        ...(scrubbedGoals !== undefined ? { goals: scrubbedGoals } : {}),
        ...(targets !== undefined ? { targets } : {}),
        ...(wakePolicy !== undefined ? { wakePolicy } : {}),
        ...(inactivityAlerts !== undefined ? { inactivityAlerts } : {}),
        ...(createdBy !== undefined ? { createdBy } : {}),
        ...(wakeActionKey !== undefined ? { wakeActionKey } : {}),
        ...(sandboxMode !== undefined ? { sandboxMode } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(lastPassAt !== undefined ? { lastPassAt } : {}),
      };
      this.scribes.set(id, next);
      await this.persistRegistry();
      return cloneRecord(next);
    });
  }

  getScribe(scribeId: string): Promise<ScribeRecord | null> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const id = validateScribeId(scribeId, 'scribeId');
      const rec = this.scribes.get(id);
      return rec ? cloneRecord(rec) : null;
    });
  }

  listScribes(): Promise<ScribeRecord[]> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      return [...this.scribes.values()].map(cloneRecord);
    });
  }

  /** Find the scribeId owned by a specific running scribe helper agent, if any. */
  findScribeByHelperAgentId(helperAgentId: string): Promise<ScribeRecord | null> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      for (const rec of this.scribes.values()) {
        if (rec.helperAgentId === helperAgentId) return cloneRecord(rec);
      }
      return null;
    });
  }

  setScribeStatus(scribeId: string, status: ScribeStatus): Promise<ScribeRecord> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const id = validateScribeId(scribeId, 'scribeId');
      const existing = this.scribes.get(id);
      if (!existing) throw new Error(`Unknown scribe: ${id}`);
      existing.status = status;
      existing.updatedAt = this.now();
      if (status === 'stopped' || status === 'expired') {
        this.activeRawSegments.delete(id);
        this.backpressureState.delete(id);
      }
      await this.persistRegistry();
      return cloneRecord(existing);
    });
  }

  advanceCursor(scribeId: string, cursor: number): Promise<ScribeRecord> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const id = validateScribeId(scribeId, 'scribeId');
      if (!Number.isInteger(cursor) || cursor < 0) {
        throw new ScribeValidationError('cursor must be a non-negative integer', [{ field: 'cursor', message: 'Expected non-negative integer' }]);
      }
      const existing = this.scribes.get(id);
      if (!existing) throw new Error(`Unknown scribe: ${id}`);
      if (cursor > existing.cursor) {
        existing.cursor = cursor;
        existing.updatedAt = this.now();
        await this.persistRegistry();
      }
      return cloneRecord(existing);
    });
  }

  recordScribeSpend(
    scribeId: string,
    delta: {
      inputTokens?: number | null;
      cachedInputTokens?: number | null;
      cacheWriteTokens?: number | null;
      outputTokens?: number | null;
      reasoningTokens?: number | null;
      turns?: number;
    },
  ): Promise<ScribeRecord> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const id = validateScribeId(scribeId, 'scribeId');
      const existing = this.scribes.get(id);
      if (!existing) throw new Error(`Unknown scribe: ${id}`);
      existing.spend = {
        inputTokens: addNullableMetric(existing.spend.inputTokens, delta.inputTokens),
        cachedInputTokens: addNullableMetric(existing.spend.cachedInputTokens, delta.cachedInputTokens),
        cacheWriteTokens: addNullableMetric(existing.spend.cacheWriteTokens, delta.cacheWriteTokens),
        outputTokens: addNullableMetric(existing.spend.outputTokens, delta.outputTokens),
        reasoningTokens: addNullableMetric(existing.spend.reasoningTokens, delta.reasoningTokens),
        turns: existing.spend.turns + (typeof delta.turns === 'number' && Number.isFinite(delta.turns) && delta.turns > 0 ? Math.floor(delta.turns) : 0),
      };
      existing.updatedAt = this.now();
      await this.persistRegistry();
      return cloneRecord(existing);
    });
  }

  /** Ensures isolated non-repository scratch directory `<baseDir>/scribe/work/<scribeId>/`. */
  ensureWorkDir(scribeId: string): Promise<string> {
    return this.serialize(async () => {
      const id = validateScribeId(scribeId, 'scribeId');
      const root = this.getRootPath();
      const workDir = getScribeWorkDir(root, id);
      await ensureContainedPrivateDir(root, workDir);
      return workDir;
    });
  }

  // ── Collector Integration (No Edits to event-collector.ts) ─────────────────

  /**
   * Attaches to the host event collector (`onScribeCollectedEvent`) and ingests
   * matching events into each active scribe's bounded raw JSONL log.
   */
  attachCollector(
    subscribe: (listener: (event: ScribeCollectedEvent) => void) => () => void = onScribeCollectedEvent,
  ): () => void {
    return subscribe((event) => {
      for (const regId of event.matchedRegistrationIds) {
        let safeId: string;
        try {
          safeId = validateScribeId(regId, 'scribeId');
        } catch {
          // telemetry-exempt: ignore collector registration IDs that are not valid scribe IDs
          continue;
        }
        void this.appendRawEvent(safeId, event).catch(() => {
          // telemetry-exempt: collector listener must never throw back into event-collector
        });
      }
    });
  }

  // ── Raw JSONL Append, Rotation, Backpressure & Cursor-Safe FIFO ────────────

  private activeCursorMap(): Map<string, number> {
    const map = new Map<string, number>();
    for (const [id, rec] of this.scribes.entries()) {
      if (rec.status === 'active' || rec.status === 'paused') {
        map.set(id, rec.cursor);
      }
    }
    return map;
  }

  private computePerScribeSoftCap(activeCount: number): number {
    if (typeof this.perScribeSoftRawBytesOverride === 'number' && Number.isFinite(this.perScribeSoftRawBytesOverride) && this.perScribeSoftRawBytesOverride > 0) {
      return Math.floor(this.perScribeSoftRawBytesOverride);
    }
    const rawMax = this.getRawMaxBytes();
    const saved = getEffectivePerScribeSoftRawBytes(getScribeSettings());
    if (saved !== undefined) {
      return Math.min(rawMax, saved);
    }
    if (activeCount <= 1) {
      return Math.max(256, Math.floor(rawMax * 0.8));
    }
    return Math.max(256, Math.floor(rawMax / activeCount));
  }

  private async appendJsonlLine(
    tier: 'raw' | 'episodes',
    scribeId: string,
    lineText: string,
    eventSeq: number | null,
  ): Promise<string> {
    const root = this.getRootPath();
    const dir = tier === 'raw' ? getScribeRawDir(root, scribeId) : getScribeEpisodesDir(root, scribeId);
    await ensureContainedPrivateDir(root, dir);

    const activeMap = tier === 'raw' ? this.activeRawSegments : this.activeEpisodeSegments;
    const lineBytes = Buffer.byteLength(lineText, 'utf8');
    let current = activeMap.get(scribeId);

    // Verify existing active segment still exists on disk and fits within segmentMaxBytes.
    if (current) {
      const stillThere = await fsp.lstat(current.filePath).then((s) => s.isFile() && !s.isSymbolicLink()).catch(() => false);
      if (!stillThere || (current.size > 0 && current.size + lineBytes > this.segmentMaxBytes)) {
        current = undefined;
      }
    }

    if (!current) {
      const segName = formatSegmentName(tier, this.now(), ++this.segmentCounter);
      current = {
        filePath: path.join(dir, segName),
        size: 0,
        maxEventSeq: null,
      };
      activeMap.set(scribeId, current);
    }

    // Crash-safe single-line append + fsync on a verified non-symlink target.
    const handle = await fsp.open(current.filePath, 'a', 0o600);
    try {
      await handle.writeFile(lineText, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    current.size += lineBytes;
    if (eventSeq !== null) {
      current.maxEventSeq = current.maxEventSeq === null ? eventSeq : Math.max(current.maxEventSeq, eventSeq);
    }
    if (tier === 'raw') {
      this.knownRawSegmentMaxSeq.set(path.resolve(current.filePath), {
        maxEventSeq: current.maxEventSeq,
        hasUnknownSeq: false,
      });
    }
    return current.filePath;
  }

  private async unconsumedBytesForScribe(scribeId: string, activeCursors: ReadonlyMap<string, number>): Promise<number> {
    const segments = await listTierSegments(this.getRootPath(), 'raw', {
      scribeId,
      inspectRawSeq: true,
      knownMaxSeq: this.knownRawSegmentMaxSeq,
    });
    let total = 0;
    for (const seg of segments) {
      if (isSegmentCursorProtected(seg, activeCursors)) {
        total += seg.size;
      }
    }
    return total;
  }

  appendRawEvent(scribeId: string, event: ScribeCollectedEvent): Promise<AppendRawResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const safeId = validateScribeId(scribeId, 'scribeId');

      // Scrub the full event payload BEFORE measuring size or writing any bytes to disk.
      const scrubbed = scrubScribeValue(event, { tier: 'raw', mode: 'structured' }).value;
      const record: ScribeRawEventRecord = {
        kind: 'event',
        scribeId: safeId,
        ingestedAt: this.now(),
        event: scrubbed,
      };
      const line = `${JSON.stringify(record)}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');

      // Per-scribe soft ingest backpressure guard for active scribes.
      const activeCursors = this.activeCursorMap();
      if (activeCursors.has(safeId)) {
        const softCap = this.computePerScribeSoftCap(activeCursors.size);
        const unconsumed = await this.unconsumedBytesForScribe(safeId, activeCursors);
        if (unconsumed + lineBytes > softCap) {
          const tracker = this.backpressureState.get(safeId) ?? {
            active: true,
            droppedCount: 0,
            firstDroppedSeq: scrubbed.seq,
            lastDroppedSeq: scrubbed.seq,
            markerWritten: false,
          };
          tracker.active = true;
          tracker.droppedCount += 1;
          tracker.lastDroppedSeq = scrubbed.seq;
          this.backpressureState.set(safeId, tracker);

          // Write a single compact truncation marker once per backpressure window.
          if (!tracker.markerWritten) {
            tracker.markerWritten = true;
            const marker: ScribeBackpressureMarkerRecord = {
              kind: 'backpressure_truncation',
              scribeId: safeId,
              ts: this.now(),
              droppedCount: tracker.droppedCount,
              reason: 'per_scribe_soft_cap',
              softCapBytes: softCap,
              unconsumedBytes: unconsumed,
              firstDroppedSeq: tracker.firstDroppedSeq,
              lastDroppedSeq: tracker.lastDroppedSeq,
            };
            await this.appendJsonlLine('raw', safeId, `${JSON.stringify(marker)}\n`, scrubbed.seq);
          }

          return { stored: false, backpressured: true, seq: scrubbed.seq };
        }

        // Backpressure relieved (cursor advanced): clear tracker for next window.
        if (this.backpressureState.has(safeId)) {
          this.backpressureState.delete(safeId);
        }
      }

      const segmentPath = await this.appendJsonlLine('raw', safeId, line, scrubbed.seq);
      await this.pruneRawUnlocked();
      return { stored: true, backpressured: false, seq: scrubbed.seq, segmentPath };
    });
  }

  private async pruneRawUnlocked(): Promise<ScribePruneResult> {
    const activeCursors = this.activeCursorMap();
    const protectPaths: string[] = [];
    for (const [scribeId, seg] of this.activeRawSegments.entries()) {
      // Only write-protect the active segment while the scribe is active/paused;
      // stopped/expired scribes yield all segments to FIFO eviction.
      if (activeCursors.has(scribeId)) {
        protectPaths.push(seg.filePath);
      }
    }
    const result = await pruneScribeTier({
      root: this.getRootPath(),
      tier: 'raw',
      maxTotalBytes: this.getRawMaxBytes(),
      protectPaths,
      activeCursors,
      knownMaxSeq: this.knownRawSegmentMaxSeq,
    });
    for (const del of result.deleted) {
      this.knownRawSegmentMaxSeq.delete(path.resolve(del));
    }
    return result;
  }

  pruneRaw(): Promise<ScribePruneResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      return this.pruneRawUnlocked();
    });
  }

  private async pruneEpisodesUnlocked(): Promise<ScribePruneResult> {
    const protectPaths = [...this.activeEpisodeSegments.values()].map((s) => s.filePath);
    return pruneScribeTier({
      root: this.getRootPath(),
      tier: 'episodes',
      maxTotalBytes: this.getEpisodesMaxBytes(),
      protectPaths,
    });
  }

  pruneEpisodes(): Promise<ScribePruneResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      return this.pruneEpisodesUnlocked();
    });
  }

  /**
   * Explicit user-initiated clear of raw and/or episodes tiers (#4756).
   *
   * Open findings are NEVER deleted unless `confirmDeleteOpenFindings === true`.
   * When `confirmDeleteOpenFindings === true`, open findings across **all scribes**
   * are deleted; main refuses `confirmDeleteOpenFindings` unless `raw` or
   * `episodes` is also being cleared.
   */
  clearStorage(options: {
    raw?: boolean;
    episodes?: boolean;
    confirmDeleteOpenFindings?: boolean;
  }): Promise<{
    deletedRawSegments: number;
    deletedEpisodeSegments: number;
    deletedOpenFindings: number;
  }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      if (options.confirmDeleteOpenFindings === true && options.raw !== true && options.episodes !== true) {
        throw new Error('Refused to delete open findings without also clearing raw or episodes storage.');
      }
      const root = this.getRootPath();
      let deletedRawSegments = 0;
      let deletedEpisodeSegments = 0;
      let deletedOpenFindings = 0;

      if (options.raw === true) {
        const rawSegments = await listTierSegments(root, 'raw');
        for (const seg of rawSegments) {
          try {
            await assertSafeScribeDeletePath(root, seg.filePath, 'raw');
            await fsp.unlink(seg.filePath);
            deletedRawSegments++;
            this.knownRawSegmentMaxSeq.delete(path.resolve(seg.filePath));
          } catch {
            // telemetry-exempt: containment check or missing file; skip safely
          }
        }
        this.activeRawSegments.clear();
        this.backpressureState.clear();
      }

      if (options.episodes === true) {
        const epSegments = await listTierSegments(root, 'episodes');
        for (const seg of epSegments) {
          try {
            await assertSafeScribeDeletePath(root, seg.filePath, 'episodes');
            await fsp.unlink(seg.filePath);
            deletedEpisodeSegments++;
          } catch {
            // telemetry-exempt: containment check or missing file; skip safely
          }
        }
        this.activeEpisodeSegments.clear();
      }

      if (options.confirmDeleteOpenFindings === true) {
        const findingsDir = getScribeFindingsDir(root);
        const verifiedFindings = await verifyExistingContainedDir(root, findingsDir).catch((): null => null);
        const openIds = [...this.findings.values()]
          .filter((f) => f.status === 'open')
          .map((f) => f.id);
        for (const findingId of openIds) {
          if (verifiedFindings) {
            const filePath = getScribeFindingPath(root, findingId);
            try {
              const stat = await fsp.lstat(filePath);
              if (stat.isFile() && !stat.isSymbolicLink()) {
                await fsp.unlink(filePath);
              }
            } catch {
              // telemetry-exempt: file already absent or unreadable
            }
          }
          this.findings.delete(findingId);
          deletedOpenFindings++;
        }
        if (deletedOpenFindings > 0) {
          await this.persistFindingsIndex();
        }
      }

      return { deletedRawSegments, deletedEpisodeSegments, deletedOpenFindings };
    });
  }

  // ── Schema-Validated Episode Writes ────────────────────────────────────────

  recordEpisode(rawInput: ScribeEpisodeInput | unknown): Promise<ScribeEpisode> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      // Validate strictly BEFORE touching disk or mutating state.
      const validated = validateEpisodeInput(rawInput);

      // Scrub all text fields before persisting.
      const scrubbedSummary = scrubScribeText(validated.summary, { maxChars: 4000, mode: 'prose' }).text;
      const scrubbedThreads = validated.openThreads.map((t) => scrubScribeText(t, { maxChars: 400, mode: 'prose' }).text);
      const scrubbedRefs = scrubScribeValue(validated.evidenceRefs, { tier: 'episodes', mode: 'structured' }).value;
      const scrubbedNotes = validated.workingNotes !== undefined
        ? scrubScribeText(validated.workingNotes, { maxChars: MAX_WORKING_NOTES_CHARS, mode: 'prose' }).text
        : undefined;

      // Also ensure summary/threads triggered counter logging if secrets were present.
      scrubScribeValue({ summary: validated.summary, openThreads: validated.openThreads, workingNotes: validated.workingNotes }, { tier: 'episodes', mode: 'prose' });

      const now = this.now();
      let scribe = this.scribes.get(validated.scribeId);
      if (!scribe) {
        scribe = {
          id: validated.scribeId,
          status: 'active',
          cursor: 0,
          lastPass: 0,
          spend: emptyScribeSpend(),
          createdAt: now,
          updatedAt: now,
        };
        this.scribes.set(validated.scribeId, scribe);
      }

      // Host stamps id, ts, and spend authoritatively (never trusting model-forged ts or spend).
      const episode: ScribeEpisode = {
        id: generateRecordId('ep', now),
        schemaVersion: SCRIBE_EPISODE_SCHEMA_VERSION,
        scribeId: validated.scribeId,
        pass: validated.pass,
        ts: now,
        cursorFrom: validated.cursorFrom,
        cursorTo: validated.cursorTo,
        summary: scrubbedSummary,
        observedCounts: { ...validated.observedCounts },
        openThreads: scrubbedThreads,
        evidenceRefs: scrubbedRefs,
        findingIds: [...validated.findingIds],
        spend: cloneSpend(scribe.spend),
      };

      const line = `${JSON.stringify(episode)}\n`;
      await this.appendJsonlLine('episodes', validated.scribeId, line, null);

      // Advance cursor & pass metadata atomically in scribes.json.
      scribe.cursor = Math.max(scribe.cursor, validated.cursorTo);
      scribe.lastPass = Math.max(scribe.lastPass, validated.pass);
      if (scrubbedNotes !== undefined) scribe.workingNotes = scrubbedNotes;
      scribe.updatedAt = now;
      await this.persistRegistry();

      // Enforce both episode FIFO cap and raw cursor-safe FIFO cap (since cursor may have advanced).
      await this.pruneEpisodesUnlocked();
      await this.pruneRawUnlocked();

      return episode;
    });
  }

  // ── Schema-Validated Persistent Findings (Exempt from FIFO Eviction) ───────

  private async maybeRouteFinding(
    reason: FindingRouteEvent['reason'],
    finding: ScribeFinding,
    callerAgentId?: string,
  ): Promise<boolean> {
    if (!this.routeFindingToDispatcher) return false;
    try {
      return await this.routeFindingToDispatcher({
        reason,
        finding,
        callerAgentId,
        message: formatUntrustedFindingMessage(reason, finding),
      });
    } catch {
      // telemetry-exempt: routing failures never fail or roll back persisted findings
      return false;
    }
  }

  emitFinding(
    rawInput: ScribeEmitFindingInput | unknown,
    opts: { callerAgentId?: string } = {},
  ): Promise<EmitFindingResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const validated = validateEmitFindingInput(rawInput);

      // Scrub all free-text fields before writing.
      const scrubbed = scrubScribeValue(
        {
          title: validated.title,
          summary: validated.summary,
          proposedChange: validated.proposedChange,
          evidenceRefs: validated.evidenceRefs,
        },
        { tier: 'findings', mode: 'structured' },
      ).value;

      const now = this.now();
      const matchingBySig = validated.signatureKey
        ? [...this.findings.values()]
            .filter((f) => f.scribeId === validated.scribeId && f.signatureKey === validated.signatureKey)
            .sort((a, b) => b.updatedAt - a.updatedAt)
        : [];

      // 1. Existing OPEN finding with same signatureKey -> deduplicate in place.
      const existingOpen = matchingBySig.find((f) => f.status === 'open');
      if (existingOpen) {
        const prevSeverity = existingOpen.severity;
        const prevConfidence = existingOpen.confidence;
        const nextSeverity = SEVERITY_RANK[validated.severity] > SEVERITY_RANK[prevSeverity]
          ? validated.severity
          : prevSeverity;
        const nextConfidence = CONFIDENCE_RANK[validated.confidence] > CONFIDENCE_RANK[prevConfidence]
          ? validated.confidence
          : prevConfidence;
        const escalated = SEVERITY_RANK[nextSeverity] > SEVERITY_RANK[prevSeverity]
          || CONFIDENCE_RANK[nextConfidence] > CONFIDENCE_RANK[prevConfidence];

        existingOpen.recurrenceCount += 1;
        existingOpen.sampleSize += validated.sampleSize;
        existingOpen.severity = nextSeverity;
        existingOpen.confidence = nextConfidence;
        existingOpen.evidenceRefs = mergeEvidenceRefs(existingOpen.evidenceRefs, scrubbed.evidenceRefs).merged;
        if (validated.relatedFindingIds?.length) {
          existingOpen.relatedFindingIds = mergeIdList(existingOpen.relatedFindingIds, validated.relatedFindingIds, MAX_RELATED_FINDING_IDS);
        }
        if (scrubbed.proposedChange) {
          existingOpen.proposedChange = scrubbed.proposedChange;
        }
        // Preserve original title & summary; record changed details as an append-only correction.
        if (
          (scrubbed.summary !== existingOpen.summary || escalated)
          && existingOpen.corrections.length < MAX_CORRECTIONS
        ) {
          existingOpen.corrections.push({
            ts: now,
            note: scrubbed.summary,
            ...(opts.callerAgentId ? { authorId: opts.callerAgentId } : {}),
            ...(nextSeverity !== prevSeverity ? { previousSeverity: prevSeverity, newSeverity: nextSeverity } : {}),
            ...(nextConfidence !== prevConfidence ? { previousConfidence: prevConfidence, newConfidence: nextConfidence } : {}),
          });
        }
        existingOpen.updatedAt = now;
        await this.persistFinding(existingOpen);

        const routedToDispatcher = escalated
          ? await this.maybeRouteFinding('escalated', existingOpen, opts.callerAgentId)
          : false;
        return { action: 'deduplicated', finding: structuredClone(existingOpen), routedToDispatcher };
      }

      // 2. Existing DISMISSED finding with same signatureKey -> suppress unless explicit materialNewEvidence with new refs.
      const existingDismissed = matchingBySig.find((f) => f.status === 'dismissed');
      if (existingDismissed) {
        const refMerge = mergeEvidenceRefs(existingDismissed.evidenceRefs, scrubbed.evidenceRefs);
        if (validated.materialNewEvidence === true && refMerge.addedCount > 0) {
          const reopened: ScribeFinding = {
            id: generateRecordId('fnd', now),
            schemaVersion: SCRIBE_FINDING_SCHEMA_VERSION,
            scribeId: validated.scribeId,
            ...(validated.signatureKey !== undefined ? { signatureKey: validated.signatureKey } : {}),
            status: 'open',
            severity: validated.severity,
            category: validated.category,
            confidence: validated.confidence,
            sampleSize: validated.sampleSize,
            recurrenceCount: existingDismissed.recurrenceCount + 1,
            title: scrubbed.title,
            summary: scrubbed.summary,
            evidenceRefs: scrubbed.evidenceRefs,
            ...(scrubbed.proposedChange !== undefined ? { proposedChange: scrubbed.proposedChange } : {}),
            relatedFindingIds: mergeIdList(
              [existingDismissed.id, ...existingDismissed.relatedFindingIds],
              validated.relatedFindingIds ?? [],
              MAX_RELATED_FINDING_IDS,
            ),
            corrections: [],
            suppressedCount: 0,
            createdAt: now,
            updatedAt: now,
          };
          this.findings.set(reopened.id, reopened);
          await this.persistFinding(reopened);
          const routedToDispatcher = await this.maybeRouteFinding('reopened', reopened, opts.callerAgentId);
          return {
            action: 'reopened_as_new',
            finding: structuredClone(reopened),
            priorFindingId: existingDismissed.id,
            routedToDispatcher,
          };
        }

        existingDismissed.suppressedCount += 1;
        existingDismissed.evidenceRefs = refMerge.merged;
        existingDismissed.updatedAt = now;
        await this.persistFinding(existingDismissed);
        return {
          action: 'suppressed',
          finding: structuredClone(existingDismissed),
          priorFindingId: existingDismissed.id,
          routedToDispatcher: false,
        };
      }

      // 3. Existing CLOSED finding with same signatureKey -> create new open finding linked via relatedFindingIds.
      const existingClosed = matchingBySig.find((f) => f.status === 'closed');
      if (existingClosed) {
        const reopened: ScribeFinding = {
          id: generateRecordId('fnd', now),
          schemaVersion: SCRIBE_FINDING_SCHEMA_VERSION,
          scribeId: validated.scribeId,
          ...(validated.signatureKey !== undefined ? { signatureKey: validated.signatureKey } : {}),
          status: 'open',
          severity: validated.severity,
          category: validated.category,
          confidence: validated.confidence,
          sampleSize: validated.sampleSize,
          recurrenceCount: existingClosed.recurrenceCount + 1,
          title: scrubbed.title,
          summary: scrubbed.summary,
          evidenceRefs: scrubbed.evidenceRefs,
          ...(scrubbed.proposedChange !== undefined ? { proposedChange: scrubbed.proposedChange } : {}),
          relatedFindingIds: mergeIdList(
            [existingClosed.id, ...existingClosed.relatedFindingIds],
            validated.relatedFindingIds ?? [],
            MAX_RELATED_FINDING_IDS,
          ),
          corrections: [],
          suppressedCount: 0,
          createdAt: now,
          updatedAt: now,
        };
        this.findings.set(reopened.id, reopened);
        await this.persistFinding(reopened);
        const routedToDispatcher = await this.maybeRouteFinding('reopened', reopened, opts.callerAgentId);
        return {
          action: 'reopened_as_new',
          finding: structuredClone(reopened),
          priorFindingId: existingClosed.id,
          routedToDispatcher,
        };
      }

      // 4. Brand-new open finding.
      const created: ScribeFinding = {
        id: generateRecordId('fnd', now),
        schemaVersion: SCRIBE_FINDING_SCHEMA_VERSION,
        scribeId: validated.scribeId,
        ...(validated.signatureKey !== undefined ? { signatureKey: validated.signatureKey } : {}),
        status: 'open',
        severity: validated.severity,
        category: validated.category,
        confidence: validated.confidence,
        sampleSize: validated.sampleSize,
        recurrenceCount: 1,
        title: scrubbed.title,
        summary: scrubbed.summary,
        evidenceRefs: scrubbed.evidenceRefs,
        ...(scrubbed.proposedChange !== undefined ? { proposedChange: scrubbed.proposedChange } : {}),
        relatedFindingIds: validated.relatedFindingIds ? [...validated.relatedFindingIds] : [],
        corrections: [],
        suppressedCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      this.findings.set(created.id, created);
      await this.persistFinding(created);
      const routedToDispatcher = await this.maybeRouteFinding('created', created, opts.callerAgentId);
      return { action: 'created', finding: structuredClone(created), routedToDispatcher };
    });
  }

  updateFinding(
    rawInput: ScribeUpdateFindingInput | unknown,
    opts: { callerAgentId?: string } = {},
  ): Promise<UpdateFindingResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const validated = validateUpdateFindingInput(rawInput);
      const existing = this.findings.get(validated.findingId);
      if (!existing) {
        throw new ScribeValidationError(`Finding not found: ${validated.findingId}`, [
          { field: 'findingId', message: 'Finding does not exist' },
        ]);
      }

      const scrubbed = scrubScribeValue(
        {
          correction: validated.correction,
          proposedChange: validated.proposedChange,
          addEvidenceRefs: validated.addEvidenceRefs,
        },
        { tier: 'findings', mode: 'structured' },
      ).value;

      const now = this.now();
      const prevStatus = existing.status;
      const prevSeverity = existing.severity;
      const prevConfidence = existing.confidence;

      if (validated.status !== undefined) {
        existing.status = validated.status;
        if (validated.status === 'closed') existing.closedAt = now;
        if (validated.status === 'dismissed') existing.dismissedAt = now;
      }
      if (validated.severity !== undefined) existing.severity = validated.severity;
      if (validated.confidence !== undefined) existing.confidence = validated.confidence;
      if (validated.addSampleSize !== undefined) existing.sampleSize += validated.addSampleSize;
      if (validated.incrementRecurrence) existing.recurrenceCount += 1;
      if (scrubbed.addEvidenceRefs?.length) {
        existing.evidenceRefs = mergeEvidenceRefs(existing.evidenceRefs, scrubbed.addEvidenceRefs).merged;
      }
      if (validated.addRelatedFindingIds?.length) {
        existing.relatedFindingIds = mergeIdList(existing.relatedFindingIds, validated.addRelatedFindingIds, MAX_RELATED_FINDING_IDS);
      }
      if (scrubbed.proposedChange !== undefined) {
        existing.proposedChange = scrubbed.proposedChange;
      }
      if (scrubbed.correction !== undefined && existing.corrections.length < MAX_CORRECTIONS) {
        existing.corrections.push({
          ts: now,
          note: scrubbed.correction,
          ...(opts.callerAgentId ? { authorId: opts.callerAgentId } : {}),
          ...(existing.status !== prevStatus ? { previousStatus: prevStatus, newStatus: existing.status } : {}),
          ...(existing.severity !== prevSeverity ? { previousSeverity: prevSeverity, newSeverity: existing.severity } : {}),
          ...(existing.confidence !== prevConfidence ? { previousConfidence: prevConfidence, newConfidence: existing.confidence } : {}),
        });
      }

      existing.updatedAt = now;
      await this.persistFinding(existing);

      const reopened = prevStatus !== 'open' && existing.status === 'open';
      const escalated = SEVERITY_RANK[existing.severity] > SEVERITY_RANK[prevSeverity]
        || CONFIDENCE_RANK[existing.confidence] > CONFIDENCE_RANK[prevConfidence];
      const routedToDispatcher = reopened
        ? await this.maybeRouteFinding('reopened', existing, opts.callerAgentId)
        : escalated
          ? await this.maybeRouteFinding('escalated', existing, opts.callerAgentId)
          : false;

      return { finding: structuredClone(existing), routedToDispatcher };
    });
  }

  getFinding(findingId: string): Promise<ScribeFinding | null> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const id = validateScribeId(findingId, 'findingId');
      const found = this.findings.get(id);
      return found ? structuredClone(found) : null;
    });
  }

  /** Uncapped count of open findings, optionally scoped to a single scribe. */
  countOpenFindings(scribeId?: string): Promise<number> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const safeId = scribeId !== undefined ? validateScribeId(scribeId, 'scribeId') : undefined;
      let count = 0;
      for (const f of this.findings.values()) {
        if (f.status !== 'open') continue;
        if (safeId !== undefined && f.scribeId !== safeId) continue;
        count++;
      }
      return count;
    });
  }

  // ── On-Demand Bounded Reads & Search ───────────────────────────────────────

  readRaw(options: ReadRawOptions = {}): Promise<ReadRawResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const scribeId = options.scribeId !== undefined ? validateScribeId(options.scribeId, 'scribeId') : undefined;
      const limit = clampInt(options.limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
      const offset = clampInt(options.offset, 0, 0, 1_000_000);
      const maxResponseBytes = clampInt(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, MIN_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
      const terms = parseScribeQueryTerms(options.query);

      const segments = await listTierSegments(this.getRootPath(), 'raw', { scribeId });
      const matched: ScribeRawRecord[] = [];

      for (const seg of segments) {
        let content: string;
        try {
          content = await fsp.readFile(seg.filePath, 'utf8');
        } catch {
          // telemetry-exempt: skip segment removed or unreadable during read
          continue;
        }
        const records = parseJsonlTolerant<ScribeRawRecord>(content);
        for (const rec of records) {
          if (!rec || typeof rec !== 'object') continue;
          if (rawRecordMatchesFilters(rec, { ...options, scribeId }, terms)) {
            matched.push(rec);
          }
        }
      }

      const page = boundedPageSlice(matched, offset, limit, maxResponseBytes);
      let nextSeq: number | null = null;
      for (const item of page.items) {
        const seq = item.kind === 'event' ? item.event.seq : item.lastDroppedSeq;
        if (nextSeq === null || seq > nextSeq) nextSeq = seq;
      }

      return {
        items: page.items,
        hasMore: page.hasMore,
        nextOffset: page.nextOffset,
        nextSeq,
        truncated: page.truncated,
      };
    });
  }

  readEpisodes(options: ReadEpisodesOptions = {}): Promise<ReadEpisodesResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const scribeId = options.scribeId !== undefined ? validateScribeId(options.scribeId, 'scribeId') : undefined;
      const limit = clampInt(options.limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
      const offset = clampInt(options.offset, 0, 0, 1_000_000);
      const maxResponseBytes = clampInt(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, MIN_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
      const terms = parseScribeQueryTerms(options.query);

      const segments = await listTierSegments(this.getRootPath(), 'episodes', { scribeId });
      const matched: ScribeEpisode[] = [];

      for (const seg of segments) {
        let content: string;
        try {
          content = await fsp.readFile(seg.filePath, 'utf8');
        } catch {
          // telemetry-exempt: skip segment removed or unreadable during read
          continue;
        }
        const records = parseJsonlTolerant<ScribeEpisode>(content);
        for (const ep of records) {
          if (!ep || typeof ep !== 'object') continue;
          if (scribeId && ep.scribeId !== scribeId) continue;
          if (options.fromTs !== undefined && ep.ts < options.fromTs) continue;
          if (options.toTs !== undefined && ep.ts > options.toTs) continue;
          if (!matchesEvidenceFilters(ep.evidenceRefs ?? [], options)) continue;
          if (terms.length > 0 && !matchesTerms(`${ep.summary} ${(ep.openThreads ?? []).join(' ')} ${JSON.stringify(ep.evidenceRefs ?? [])}`, terms)) {
            continue;
          }
          matched.push(ep);
        }
      }

      if ((options.order ?? 'desc') === 'desc') {
        matched.sort((a, b) => (b.ts - a.ts) || (b.pass - a.pass));
      } else {
        matched.sort((a, b) => (a.ts - b.ts) || (a.pass - b.pass));
      }

      return boundedPageSlice(matched, offset, limit, maxResponseBytes);
    });
  }

  listFindings(options: ListFindingsOptions = {}): Promise<ListFindingsResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const scribeId = options.scribeId !== undefined ? validateScribeId(options.scribeId, 'scribeId') : undefined;
      const limit = clampInt(options.limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
      const offset = clampInt(options.offset, 0, 0, 1_000_000);
      const maxResponseBytes = clampInt(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, MIN_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
      const terms = parseScribeQueryTerms(options.query);

      const matched: ScribeFinding[] = [];
      for (const f of this.findings.values()) {
        if (scribeId && f.scribeId !== scribeId) continue;
        if (options.status && f.status !== options.status) continue;
        if (options.severity && f.severity !== options.severity) continue;
        if (options.category && f.category !== options.category) continue;
        if (options.confidence && f.confidence !== options.confidence) continue;
        if (options.fromTs !== undefined && f.updatedAt < options.fromTs) continue;
        if (options.toTs !== undefined && f.createdAt > options.toTs) continue;
        if (!matchesEvidenceFilters(f.evidenceRefs, options)) continue;
        if (terms.length > 0) {
          const text = [
            f.title,
            f.summary,
            f.signatureKey ?? '',
            f.proposedChange?.summary ?? '',
            ...f.corrections.map((c) => c.note),
            JSON.stringify(f.evidenceRefs),
          ].join(' ');
          if (!matchesTerms(text, terms)) continue;
        }
        matched.push(structuredClone(f));
      }

      matched.sort((a, b) => (b.updatedAt - a.updatedAt) || (SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]));
      return boundedPageSlice(matched, offset, limit, maxResponseBytes);
    });
  }

  search(options: ScribeSearchOptions = {}): Promise<ScribeSearchResult> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const scribeId = options.scribeId !== undefined ? validateScribeId(options.scribeId, 'scribeId') : undefined;
      const limit = clampInt(options.limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT);
      const offset = clampInt(options.offset, 0, 0, 1_000_000);
      const maxResponseBytes = clampInt(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, MIN_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
      const query = typeof options.query === 'string' ? options.query.trim().slice(0, MAX_SEARCH_QUERY_CHARS) : '';
      const terms = parseScribeQueryTerms(query);
      const tiers: ReadonlySet<ScribeSearchTier> = new Set(
        options.tiers?.length ? options.tiers : ['findings', 'episodes', 'raw'],
      );
      const hasFindingOnlyFilter = !!(options.status || options.severity || options.category || options.confidence);

      const hits: ScribeSearchHit[] = [];

      // 1. Findings
      if (tiers.has('findings')) {
        for (const f of this.findings.values()) {
          if (scribeId && f.scribeId !== scribeId) continue;
          if (options.status && f.status !== options.status) continue;
          if (options.severity && f.severity !== options.severity) continue;
          if (options.category && f.category !== options.category) continue;
          if (options.confidence && f.confidence !== options.confidence) continue;
          if (options.fromTs !== undefined && f.updatedAt < options.fromTs) continue;
          if (options.toTs !== undefined && f.createdAt > options.toTs) continue;
          if (!matchesEvidenceFilters(f.evidenceRefs, options)) continue;
          const searchable = [
            f.title,
            f.summary,
            f.signatureKey ?? '',
            f.proposedChange?.summary ?? '',
            ...f.corrections.map((c) => c.note),
          ].join(' ');
          if (!matchesTerms(searchable, terms)) continue;
          hits.push({
            tier: 'findings',
            id: f.id,
            scribeId: f.scribeId,
            ts: f.updatedAt,
            snippet: makeSnippet(`${f.title}: ${f.summary}`, terms),
            evidenceRefs: f.evidenceRefs.slice(0, 5),
            metadata: {
              status: f.status,
              severity: f.severity,
              category: f.category,
              confidence: f.confidence,
              sampleSize: f.sampleSize,
              recurrenceCount: f.recurrenceCount,
            },
          });
        }
      }

      // 2. Episodes (skipped if caller filtered specifically on finding-only attributes unless explicitly included)
      if (tiers.has('episodes') && !hasFindingOnlyFilter) {
        const epSegments = await listTierSegments(this.getRootPath(), 'episodes', { scribeId });
        for (const seg of epSegments) {
          let content: string;
          try {
            content = await fsp.readFile(seg.filePath, 'utf8');
          } catch {
            // telemetry-exempt: skip episode segment removed or unreadable during search
            continue;
          }
          for (const ep of parseJsonlTolerant<ScribeEpisode>(content)) {
            if (!ep || typeof ep !== 'object') continue;
            if (scribeId && ep.scribeId !== scribeId) continue;
            if (options.fromTs !== undefined && ep.ts < options.fromTs) continue;
            if (options.toTs !== undefined && ep.ts > options.toTs) continue;
            if (!matchesEvidenceFilters(ep.evidenceRefs ?? [], options)) continue;
            const searchable = `${ep.summary} ${(ep.openThreads ?? []).join(' ')}`;
            if (!matchesTerms(searchable, terms)) continue;
            hits.push({
              tier: 'episodes',
              id: ep.id,
              scribeId: ep.scribeId,
              ts: ep.ts,
              snippet: makeSnippet(searchable, terms),
              evidenceRefs: (ep.evidenceRefs ?? []).slice(0, 5),
              metadata: {
                pass: ep.pass,
                cursorFrom: ep.cursorFrom,
                cursorTo: ep.cursorTo,
                observedCounts: ep.observedCounts,
              },
            });
          }
        }
      }

      // 3. Raw events
      if (tiers.has('raw') && !hasFindingOnlyFilter) {
        const rawSegments = await listTierSegments(this.getRootPath(), 'raw', { scribeId });
        for (const seg of rawSegments) {
          let content: string;
          try {
            content = await fsp.readFile(seg.filePath, 'utf8');
          } catch {
            // telemetry-exempt: skip raw segment removed or unreadable during search
            continue;
          }
          for (const rec of parseJsonlTolerant<ScribeRawRecord>(content)) {
            if (!rec || typeof rec !== 'object') continue;
            if (!rawRecordMatchesFilters(rec, { ...options, scribeId }, terms)) continue;
            if (rec.kind === 'event') {
              const ev = rec.event;
              const summaryText = 'message' in ev && typeof ev.message === 'string'
                ? `${ev.type}: ${ev.message}`
                : `${ev.type} agent=${ev.agentId}`;
              hits.push({
                tier: 'raw',
                id: `seq:${ev.seq}`,
                scribeId: rec.scribeId,
                ts: ev.ts,
                snippet: makeSnippet(summaryText, terms),
                evidenceRefs: [{
                  eventSeq: ev.seq,
                  ts: ev.ts,
                  agentId: ev.agentId,
                  machineId: ev.machineId,
                  ...(ev.projectId ? { projectId: ev.projectId } : {}),
                  provider: ev.metadata.provider,
                  model: ev.metadata.model,
                  effort: ev.metadata.effort,
                  contextWindow: ev.metadata.contextWindow.choice,
                }],
                metadata: {
                  type: ev.type,
                  seq: ev.seq,
                  agentId: ev.agentId,
                  machineId: ev.machineId,
                  provider: ev.metadata.provider,
                  model: ev.metadata.model,
                  effort: ev.metadata.effort,
                },
              });
            } else {
              hits.push({
                tier: 'raw',
                id: `backpressure:${rec.firstDroppedSeq}-${rec.lastDroppedSeq}`,
                scribeId: rec.scribeId,
                ts: rec.ts,
                snippet: makeSnippet(`Raw ingest backpressure (${rec.reason}): dropped ${rec.droppedCount} events`, terms),
                evidenceRefs: [{ eventSeq: rec.lastDroppedSeq, ts: rec.ts }],
                metadata: { kind: rec.kind, droppedCount: rec.droppedCount },
              });
            }
          }
        }
      }

      hits.sort((a, b) => b.ts - a.ts);
      const page = boundedPageSlice(hits, offset, limit, maxResponseBytes);
      return {
        query,
        hits: page.items,
        hasMore: page.hasMore,
        nextOffset: page.nextOffset,
        truncated: page.truncated,
      };
    });
  }

  // ── Storage Stats ──────────────────────────────────────────────────────────

  /** Fast in-memory open-findings count for one scribe; does not read JSONL tiers or contend on writes (#4757). */
  async getOpenFindingsCount(scribeId: string): Promise<number> {
    const safeId = validateScribeId(scribeId, 'scribeId');
    if (!this.loaded) {
      await this.serialize(() => this.ensureLoaded());
    }
    let openFindingsCount = 0;
    for (const f of this.findings.values()) {
      if (f.scribeId === safeId && f.status === 'open') openFindingsCount++;
    }
    return openFindingsCount;
  }

  private async countCachedTierRecords<T>(
    segments: ReadonlyArray<{ filePath: string; size: number; mtimeMs: number }>,
    matches: (record: T) => boolean,
  ): Promise<number> {
    let total = 0;
    for (const seg of segments) {
      const cached = this.segmentCountCache.get(seg.filePath);
      if (cached && cached.size === seg.size && cached.mtimeMs === seg.mtimeMs) {
        total += cached.count;
        continue;
      }
      try {
        const content = await fsp.readFile(seg.filePath, 'utf8');
        let count = 0;
        for (const rec of parseJsonlTolerant<T>(content)) {
          if (matches(rec)) count++;
        }
        if (this.segmentCountCache.size >= 2000) this.segmentCountCache.clear();
        this.segmentCountCache.set(seg.filePath, { size: seg.size, mtimeMs: seg.mtimeMs, count });
        total += count;
      } catch {
        // telemetry-exempt: skip segment removed or unreadable during read-only count
      }
    }
    return total;
  }

  /**
   * Read-only record counts for one scribe, used on demand by Dispatcher debug detail (#4757).
   * Runs JSONL segment scans outside `this.serialize` with (size, mtimeMs) caching so debug reads
   * never block collector appends or episode writes.
   */
  async getScribeRecordCounts(scribeId: string): Promise<{ rawEventCount: number; episodeCount: number; openFindingsCount: number }> {
    const safeId = validateScribeId(scribeId, 'scribeId');
    const openFindingsCount = await this.getOpenFindingsCount(safeId);
    const root = this.getRootPath();

    const [rawSegments, epSegments] = await Promise.all([
      listTierSegments(root, 'raw', { scribeId: safeId }),
      listTierSegments(root, 'episodes', { scribeId: safeId }),
    ]);

    const [rawEventCount, episodeCount] = await Promise.all([
      this.countCachedTierRecords<ScribeRawRecord>(
        rawSegments,
        (rec) => !!rec && typeof rec === 'object' && rec.kind === 'event' && rec.scribeId === safeId,
      ),
      this.countCachedTierRecords<ScribeEpisode>(
        epSegments,
        (ep) => !!ep && typeof ep === 'object' && ep.scribeId === safeId,
      ),
    ]);

    return { rawEventCount, episodeCount, openFindingsCount };
  }

  getStorageStats(): Promise<ScribeStorageStats> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const root = this.getRootPath();
      const rawSegments = await listTierSegments(root, 'raw');
      const epSegments = await listTierSegments(root, 'episodes');

      let findingsBytes = 0;
      const findingsDir = getScribeFindingsDir(root);
      try {
        const verified = await verifyExistingContainedDir(root, findingsDir);
        if (verified) {
          for (const entry of await fsp.readdir(findingsDir, { withFileTypes: true })) {
            if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) continue;
            const stat = await fsp.lstat(path.join(findingsDir, entry.name)).catch((): null => null);
            if (stat?.isFile()) findingsBytes += stat.size;
          }
        }
      } catch {
        // telemetry-exempt: unavailable findings dir reports 0 bytes in storage stats
      }

      let openFindingsCount = 0;
      for (const f of this.findings.values()) {
        if (f.status === 'open') openFindingsCount++;
      }

      return {
        rootPath: root,
        rawBytes: rawSegments.reduce((s, x) => s + x.size, 0),
        rawMaxBytes: this.getRawMaxBytes(),
        rawSegmentCount: rawSegments.length,
        episodesBytes: epSegments.reduce((s, x) => s + x.size, 0),
        episodesMaxBytes: this.getEpisodesMaxBytes(),
        episodesSegmentCount: epSegments.length,
        findingsBytes,
        findingsCount: this.findings.size,
        openFindingsCount,
        activeScribesCount: this.activeCursorMap().size,
      };
    });
  }
}

// ── Default Main-Process Singleton ───────────────────────────────────────────

let singleton: ScribeStore | null = null;

export function getScribeStore(): ScribeStore {
  if (!singleton) singleton = new ScribeStore();
  return singleton;
}

export function _resetScribeStoreForTesting(): void {
  singleton = null;
}
