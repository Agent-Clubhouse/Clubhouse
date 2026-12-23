/**
 * Deterministic zero-token helper eval rollup and user-initiated Scribe/Dispatcher
 * blinding bridge (#5937 Phase 3).
 *
 * Hard Zero-Auto-Burn Invariant:
 * - Performs ZERO LLM calls, ZERO background Scribe launches, and ZERO automatic
 *   synthesis runs.
 * - Produces strictly proposal-only, read-only outputs (`applyMode: 'proposal_only'`,
 *   `requiresUserApproval: true`, `autoApplied: false`, `memoryMutated: false`).
 * - Preserves `null` / `not_supported` token observability honestly; never invents
 *   token counts or fabricates zeros for absent telemetry.
 */

import type {
  BlindedHelperEvalCoverage,
  BlindedHelperEvalPacket,
  BlindedHelperEvalRecordSummary,
  BlindedHelperEvalRollupBucket,
  BlindedHelperEvalTokens,
  HelperEvalRollupBucket,
  HelperEvalRollupFilters,
  HelperEvalRollupSummary,
  HelperEvalTokenCoverage,
  HelperEvalTokenTotals,
  HelperLaterFixCounts,
  HelperLaterFixes,
  HelperLifecycleEvalRecord,
  HelperRoutingSnapshot,
  HelperUsageGap,
  HelperVerdict,
} from '../../shared/helper-evals';
import { getHelperEvalsStore, type HelperEvalsStore } from './helper-evals-store';
import { findLaterFixes, LATER_FIX_NOTE, LATER_FIX_WINDOW_DAYS } from './helper-later-fixes';
import type { ScribeBlindingSession } from './scribe/scribe-synthesis';

export const DEFAULT_BLINDED_PACKET_LIMIT = 20;
export const MAX_BLINDED_PACKET_LIMIT = 100;
export const MAX_CLOSEOUT_EXCERPT_CHARS = 1_000;
const MAX_LATER_FIX_RECORDS = 50;

function effectiveRouting(record: HelperLifecycleEvalRecord): HelperRoutingSnapshot | undefined {
  if (!Array.isArray(record.routing) || record.routing.length === 0) return undefined;
  return record.routing[record.routing.length - 1];
}

function isCleanLanding(record: HelperLifecycleEvalRecord): boolean {
  const dispose = record.outcome.dispose;
  if (!record.outcome.handoff || !dispose || dispose.forced) return false;
  return dispose.checks.dirty === 0 && dispose.checks.unpushed === 0 && !dispose.checks.hadCheckError;
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function p90Of(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.9) - 1));
  return sorted[idx];
}

function addNullableToken(current: number | null, value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return current;
  const clean = Math.trunc(value);
  return current === null ? clean : current + clean;
}

function aggregateTokenCoverage(counts: Record<HelperEvalTokenCoverage, number>): HelperEvalTokenCoverage {
  const total = counts.complete + counts.partial + counts.none + counts.not_supported;
  if (total === 0) return 'none';
  if (counts.complete === total) return 'complete';
  if (counts.not_supported === total) return 'not_supported';
  if (counts.none === total) return 'none';
  if (counts.complete > 0 || counts.partial > 0) return 'partial';
  return counts.not_supported > 0 ? 'not_supported' : 'none';
}

function normalizeFilterString(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Deterministic filter over device-local helper eval records. */
export function filterHelperEvalRecords(
  records: readonly HelperLifecycleEvalRecord[],
  filters: HelperEvalRollupFilters = {},
): HelperLifecycleEvalRecord[] {
  const projectId = normalizeFilterString(filters.projectId);
  const provider = normalizeFilterString(filters.provider)?.toLowerCase();
  const model = normalizeFilterString(filters.model)?.toLowerCase();
  const effort = normalizeFilterString(filters.effort)?.toLowerCase();
  const mappingRevision = normalizeFilterString(filters.mappingRevision);

  return records.filter((record) => {
    if (projectId !== undefined && record.projectId !== projectId) return false;
    if (filters.taskProfile !== undefined && record.mission.taskProfile !== filters.taskProfile) return false;
    if (filters.difficulty !== undefined && record.mission.difficulty !== filters.difficulty) return false;
    if (filters.fromTs !== undefined && record.execution.createdAtMs < filters.fromTs) return false;
    if (filters.toTs !== undefined && record.execution.createdAtMs > filters.toTs) return false;

    const route = effectiveRouting(record);
    if (provider !== undefined && (route?.resolved.provider ?? '').toLowerCase() !== provider) return false;
    if (model !== undefined && (route?.resolved.model ?? '').toLowerCase() !== model) return false;
    if (effort !== undefined && (route?.resolved.effort ?? '').toLowerCase() !== effort) return false;
    if (mappingRevision !== undefined && (route?.mappingRevision ?? null) !== mappingRevision) return false;
    return true;
  });
}

interface BucketAccumulator {
  key: string;
  taskProfile: HelperLifecycleEvalRecord['mission']['taskProfile'];
  difficulty: HelperLifecycleEvalRecord['mission']['difficulty'];
  provider: string | null;
  model: string | null;
  effort: string | null;
  mappingRevision: string | null;
  sampleCount: number;
  completedCount: number;
  cleanLandingCount: number;
  forcedDisposalCount: number;
  closeoutCount: number;
  activeDurations: number[];
  wallDurations: number[];
  turns: number[];
  reviewRounds: number[];
  quotaWeeklyBp: number[];
  quotaFiveHourBp: number[];
  tokens: HelperEvalTokenTotals;
  tokenCoverageCounts: Record<HelperEvalTokenCoverage, number>;
  multiModelRecordCount: number;
  usageGapCounts: Partial<Record<HelperUsageGap, number>>;
  verdictCounts: Record<HelperVerdict, number>;
  laterFixCandidates: HelperLaterFixCounts;
}

function countLaterFixes(counts: HelperLaterFixCounts, found: HelperLaterFixes): void {
  if (found.status === 'not_applicable') counts.notApplicable++;
  else counts[found.status]++;
  if (found.status !== 'checked') return;
  if (found.candidateCount > 0) counts.checkedWithCandidates++;
  if (found.revertCount > 0) counts.checkedWithReverts++;
  if (found.busyFiles > 0) counts.checkedWithBusyFiles++;
}

function summarizeLaterFixes(
  records: readonly HelperLifecycleEvalRecord[], laterFixes: ReadonlyMap<string, HelperLaterFixes>,
): NonNullable<HelperEvalRollupSummary['laterFixes']> {
  const unknownReasons: NonNullable<HelperEvalRollupSummary['laterFixes']>['unknownReasons'] = {};
  const withCandidates: (HelperLaterFixes & { evalId: string })[] = [];
  for (const { evalId } of [...records].sort((a, b) => b.execution.createdAtMs - a.execution.createdAtMs)) {
    const found = laterFixes.get(evalId);
    if (found?.unknownReason) unknownReasons[found.unknownReason] = (unknownReasons[found.unknownReason] ?? 0) + 1;
    if (found && found.candidates.length > 0) withCandidates.push({ evalId, ...found });
  }
  return {
    note: LATER_FIX_NOTE,
    windowDays: LATER_FIX_WINDOW_DAYS,
    unknownReasons,
    records: withCandidates.slice(0, MAX_LATER_FIX_RECORDS),
    recordsOmitted: Math.max(0, withCandidates.length - MAX_LATER_FIX_RECORDS),
  };
}

/**
 * Pure deterministic zero-token grouped eval summary grouped by
 * `(taskProfile, difficulty, provider, model, effort, mappingRevision)`.
 */
export function buildHelperEvalRollup(
  records: readonly HelperLifecycleEvalRecord[],
  options: { now?: number; laterFixes?: ReadonlyMap<string, HelperLaterFixes> } = {},
): HelperEvalRollupSummary {
  const generatedAt = options.now ?? Date.now();
  const groups = new Map<string, BucketAccumulator>();

  for (const record of records) {
    const route = effectiveRouting(record);
    const taskProfile = record.mission.taskProfile;
    const difficulty = record.mission.difficulty ?? route?.resolved.difficulty ?? null;
    const provider = route?.resolved.provider ?? null;
    const model = route?.resolved.model ?? null;
    const effort = route?.resolved.effort ?? null;
    const mappingRevision = route?.mappingRevision ?? null;
    const key = [
      taskProfile,
      difficulty ?? 'none',
      provider ?? 'unknown',
      model ?? 'unknown',
      effort ?? 'none',
      mappingRevision ?? 'none',
    ].join('|');

    let acc = groups.get(key);
    if (!acc) {
      acc = {
        key,
        taskProfile,
        difficulty,
        provider,
        model,
        effort,
        mappingRevision,
        sampleCount: 0,
        completedCount: 0,
        cleanLandingCount: 0,
        forcedDisposalCount: 0,
        closeoutCount: 0,
        activeDurations: [],
        wallDurations: [],
        turns: [],
        reviewRounds: [],
        quotaWeeklyBp: [],
        quotaFiveHourBp: [],
        tokens: {
          input: null,
          cachedInput: null,
          cacheWrite: null,
          output: null,
          reasoning: null,
        },
        tokenCoverageCounts: {
          complete: 0,
          partial: 0,
          none: 0,
          not_supported: 0,
        },
        multiModelRecordCount: 0,
        usageGapCounts: {},
        verdictCounts: { accepted: 0, accepted_with_changes: 0, rejected: 0 },
        laterFixCandidates: { checked: 0, checkedWithCandidates: 0, checkedWithReverts: 0, checkedWithBusyFiles: 0, pending: 0, unknown: 0, notApplicable: 0 },
      };
      groups.set(key, acc);
    }

    acc.sampleCount++;
    if (record.outcome.runOutcome === 'completed') acc.completedCount++;
    if (isCleanLanding(record)) acc.cleanLandingCount++;
    if (record.outcome.dispose?.forced) acc.forcedDisposalCount++;
    if (record.outcome.closeout?.present) acc.closeoutCount++;

    if (typeof record.execution.activeRunDurationMs === 'number' && Number.isFinite(record.execution.activeRunDurationMs)) {
      acc.activeDurations.push(record.execution.activeRunDurationMs);
    }
    if (typeof record.execution.wallDurationMs === 'number' && Number.isFinite(record.execution.wallDurationMs)) {
      acc.wallDurations.push(record.execution.wallDurationMs);
    }
    if (typeof record.execution.turns === 'number' && Number.isFinite(record.execution.turns) && record.execution.turns > 0) {
      acc.turns.push(record.execution.turns);
    }
    if (typeof record.outcome.reviewRounds === 'number' && Number.isFinite(record.outcome.reviewRounds)) {
      acc.reviewRounds.push(record.outcome.reviewRounds);
    }
    if (typeof record.execution.quotaBurnBp?.weekly === 'number' && Number.isFinite(record.execution.quotaBurnBp.weekly)) {
      acc.quotaWeeklyBp.push(record.execution.quotaBurnBp.weekly);
    }
    if (typeof record.execution.quotaBurnBp?.fiveHour === 'number' && Number.isFinite(record.execution.quotaBurnBp.fiveHour)) {
      acc.quotaFiveHourBp.push(record.execution.quotaBurnBp.fiveHour);
    }

    // Honest token totals: only sum numeric observations; absent remains null, never 0.
    acc.tokens.input = addNullableToken(acc.tokens.input, record.execution.tokens.input);
    acc.tokens.cachedInput = addNullableToken(acc.tokens.cachedInput, record.execution.tokens.cachedInput);
    acc.tokens.cacheWrite = addNullableToken(acc.tokens.cacheWrite, record.execution.tokens.cacheWrite);
    acc.tokens.output = addNullableToken(acc.tokens.output, record.execution.tokens.output);
    acc.tokens.reasoning = addNullableToken(acc.tokens.reasoning, record.execution.tokens.reasoning);

    const usage = record.execution.usage;
    if ((usage?.byModel?.length ?? 0) > 1) acc.multiModelRecordCount++;
    for (const gap of usage?.gaps ?? []) acc.usageGapCounts[gap] = (acc.usageGapCounts[gap] ?? 0) + 1;
    if (record.outcome.verdict) acc.verdictCounts[record.outcome.verdict]++;
    const laterFixes = options.laterFixes?.get(record.evalId);
    if (laterFixes) countLaterFixes(acc.laterFixCandidates, laterFixes);

    const cov = record.execution.tokenCoverage;
    if (Object.prototype.hasOwnProperty.call(acc.tokenCoverageCounts, cov)) {
      acc.tokenCoverageCounts[cov]++;
    } else {
      acc.tokenCoverageCounts.none++;
    }
  }

  const buckets: HelperEvalRollupBucket[] = [...groups.values()]
    .map((acc) => ({
      key: acc.key,
      taskProfile: acc.taskProfile,
      difficulty: acc.difficulty,
      provider: acc.provider,
      model: acc.model,
      effort: acc.effort,
      mappingRevision: acc.mappingRevision,
      sampleCount: acc.sampleCount,
      completedCount: acc.completedCount,
      cleanLandingCount: acc.cleanLandingCount,
      cleanLandingRate: acc.sampleCount > 0 ? acc.cleanLandingCount / acc.sampleCount : null,
      forcedDisposalCount: acc.forcedDisposalCount,
      forcedDisposalRate: acc.sampleCount > 0 ? acc.forcedDisposalCount / acc.sampleCount : null,
      closeoutCount: acc.closeoutCount,
      medianActiveDurationMs: medianOf(acc.activeDurations),
      p90ActiveDurationMs: p90Of(acc.activeDurations),
      medianWallDurationMs: medianOf(acc.wallDurations),
      p90WallDurationMs: p90Of(acc.wallDurations),
      medianTurns: medianOf(acc.turns),
      p90Turns: p90Of(acc.turns),
      medianReviewRounds: medianOf(acc.reviewRounds),
      medianQuotaBurnWeeklyBp: medianOf(acc.quotaWeeklyBp),
      medianQuotaBurnFiveHourBp: medianOf(acc.quotaFiveHourBp),
      tokens: { ...acc.tokens },
      tokenCoverage: aggregateTokenCoverage(acc.tokenCoverageCounts),
      tokenCoverageCounts: { ...acc.tokenCoverageCounts },
      multiModelRecordCount: acc.multiModelRecordCount,
      usageGapCounts: { ...acc.usageGapCounts },
      verdictCounts: { ...acc.verdictCounts },
      ...(options.laterFixes ? { laterFixCandidates: { ...acc.laterFixCandidates } } : {}),
    }))
    .sort((a, b) => b.sampleCount - a.sampleCount || a.key.localeCompare(b.key));

  return {
    generatedAt,
    totalRecords: records.length,
    buckets,
    ...(options.laterFixes ? { laterFixes: summarizeLaterFixes(records, options.laterFixes) } : {}),
    applyMode: 'proposal_only',
    requiresUserApproval: true,
    autoApplied: false,
    memoryMutated: false,
  };
}

/**
 * Zero-token read-only helper eval rollup directly from device-local storage.
 * `laterFixes` also reads each project's local git history, for a person or agent
 * who asked for the roll-up itself. The judge doesn't use it, so it doesn't ask.
 */
export async function getHelperEvalRollup(
  filters: HelperEvalRollupFilters = {},
  options: { store?: HelperEvalsStore; now?: () => number; laterFixes?: boolean } = {},
): Promise<HelperEvalRollupSummary> {
  const store = options.store ?? getHelperEvalsStore();
  const now = options.now ?? Date.now;
  const all = await store.listAll();
  const filtered = filterHelperEvalRecords(all, filters);
  const at = now();
  const laterFixes = options.laterFixes ? await findLaterFixes(filtered, { now: at }) : undefined;
  return buildHelperEvalRollup(filtered, { now: at, ...(laterFixes ? { laterFixes } : {}) });
}

/** Input and output come from every CLI that reports anything; a lone one, a null pattern or `complete` would hint at which it is. */
function blindTokens(tokens: HelperEvalTokenTotals): { tokens: BlindedHelperEvalTokens; tokenCoverage: BlindedHelperEvalCoverage } {
  const { input, output } = tokens;
  return input !== null && output !== null
    ? { tokens: { input, output }, tokenCoverage: 'known' }
    : { tokens: { input: null, output: null }, tokenCoverage: 'unknown' };
}

/**
 * Blind a grouped helper eval rollup through an existing `ScribeBlindingSession`.
 * Replaces `(provider, model)` with opaque `Candidate X` labels and strips `effort`.
 */
export function blindHelperEvalRollup(
  rollup: HelperEvalRollupSummary,
  blinding: ScribeBlindingSession,
): BlindedHelperEvalRollupBucket[] {
  return rollup.buckets.map((bucket): BlindedHelperEvalRollupBucket => {
    const { tokens, tokenCoverage } = blindTokens(bucket.tokens);
    // No known record beside unknown figures: that would say the CLI reports only one of the two.
    const known = tokenCoverage === 'known' ? bucket.tokenCoverageCounts.complete + bucket.tokenCoverageCounts.partial : 0;
    return {
      candidateLabel: blinding.aliasFor({
        provider: bucket.provider,
        model: bucket.model,
        canonicalModelId: bucket.model,
      }),
      taskProfile: bucket.taskProfile,
      difficulty: bucket.difficulty,
      effort: null as null,
      mappingRevision: bucket.mappingRevision,
      sampleCount: bucket.sampleCount,
      completedCount: bucket.completedCount,
      cleanLandingCount: bucket.cleanLandingCount,
      cleanLandingRate: bucket.cleanLandingRate,
      forcedDisposalCount: bucket.forcedDisposalCount,
      forcedDisposalRate: bucket.forcedDisposalRate,
      closeoutCount: bucket.closeoutCount,
      medianActiveDurationMs: bucket.medianActiveDurationMs,
      p90ActiveDurationMs: bucket.p90ActiveDurationMs,
      medianWallDurationMs: bucket.medianWallDurationMs,
      p90WallDurationMs: bucket.p90WallDurationMs,
      // Turns without any figures would point to the one chat CLI that reports none.
      medianTurns: tokenCoverage === 'known' ? bucket.medianTurns : null,
      p90Turns: tokenCoverage === 'known' ? bucket.p90Turns : null,
      medianReviewRounds: bucket.medianReviewRounds,
      medianQuotaBurnWeeklyBp: bucket.medianQuotaBurnWeeklyBp,
      medianQuotaBurnFiveHourBp: bucket.medianQuotaBurnFiveHourBp,
      tokens,
      tokenCoverage,
      tokenCoverageCounts: { known, unknown: bucket.sampleCount - known },
      // usageGapCounts, verdictCounts and laterFixCandidates stay out: a gap can name the CLI (only one driver leaves subagents out).
      multiModelRecordCount: bucket.multiModelRecordCount,
    };
  });
}

/**
 * Build a bounded, paginated, blinded helper-eval packet for user-initiated
 * Scribe or Dispatcher evaluation sessions. Zero LLM calls, strictly read-only.
 */
export async function buildBlindedHelperEvalPacket(
  blinding: ScribeBlindingSession,
  options: {
    store?: HelperEvalsStore;
    filters?: HelperEvalRollupFilters;
    offset?: number;
    limit?: number;
    includeCloseoutExcerpts?: boolean;
    now?: () => number;
  } = {},
): Promise<BlindedHelperEvalPacket> {
  const store = options.store ?? getHelperEvalsStore();
  const now = options.now ?? Date.now;
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0
    ? options.offset
    : 0;
  const rawLimit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1
    ? options.limit
    : DEFAULT_BLINDED_PACKET_LIMIT;
  const limit = Math.min(rawLimit, MAX_BLINDED_PACKET_LIMIT);

  const all = await store.listAll();
  const filtered = filterHelperEvalRecords(all, options.filters);
  const rollup = buildHelperEvalRollup(filtered, { now: now() });
  const blindedBuckets = blindHelperEvalRollup(rollup, blinding);

  const page = filtered.slice(offset, offset + limit);
  const records: BlindedHelperEvalRecordSummary[] = [];
  for (const record of page) {
    const route = effectiveRouting(record);
    const candidateLabel = blinding.aliasFor({
      provider: route?.resolved.provider ?? null,
      model: route?.resolved.model ?? null,
      canonicalModelId: route?.resolved.model ?? null,
    });
    const helperAlias = blinding.agentAliasFor(record.helperId);
    const parentAlias = blinding.agentAliasFor(record.parentAgentId);
    const projectAlias = record.projectId ? blinding.projectAliasFor(record.projectId) : null;

    let closeoutExcerpt: string | undefined;
    if (options.includeCloseoutExcerpts && record.outcome.closeout?.present) {
      try {
        const rawCloseout = await store.readCloseout(record.evalId);
        if (rawCloseout) {
          closeoutExcerpt = blinding.blindText(rawCloseout.slice(0, MAX_CLOSEOUT_EXCERPT_CHARS));
        }
      } catch {
        // telemetry-exempt: unreadable closeout file is omitted fail-softly from blinded packet
      }
    }

    const blinded = blindTokens(record.execution.tokens);
    records.push({
      evalId: record.evalId,
      helperAlias,
      parentAlias,
      projectAlias,
      candidateLabel,
      taskProfile: record.mission.taskProfile,
      difficulty: record.mission.difficulty,
      mappingRevision: route?.mappingRevision ?? null,
      missionSummary: blinding.blindText(record.mission.summary),
      runOutcome: record.outcome.runOutcome,
      cleanLanding: isCleanLanding(record),
      forcedDisposal: Boolean(record.outcome.dispose?.forced),
      activeRunDurationMs: record.execution.activeRunDurationMs,
      wallDurationMs: record.execution.wallDurationMs,
      // Earlier records hold 0 for unknown.
      turns: blinded.tokenCoverage === 'known' ? record.execution.turns || null : null,
      reviewRounds: record.outcome.reviewRounds ?? null,
      ...blinded,
      closeoutPresent: Boolean(record.outcome.closeout?.present),
      ...(closeoutExcerpt !== undefined ? { closeoutExcerpt } : {}),
    });
  }

  return {
    generatedAt: rollup.generatedAt,
    totalRecords: filtered.length,
    offset,
    limit,
    buckets: blindedBuckets,
    records,
    applyMode: 'proposal_only',
    requiresUserApproval: true,
    autoApplied: false,
    memoryMutated: false,
  };
}
